import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import test from 'node:test';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import { isoCBOR } from '@simplewebauthn/server/helpers';
import { getAddress, type Hex } from 'viem';
import { passkeyNetwork, passkeyProfile, passkeySafeTransfer, passkeySequenceReviewDigest, PASSKEY_SAFE_PROFILE, type PasskeyChainId } from '../../../../shared/passkeySafe.ts';
import { d1Database } from './commerceD1Harness.ts';
import { createOpsTestDatabase } from './opsTestDatabase.ts';
import { EthereumApiError } from '../src/ethereumError.ts';
import { handlePasskeyRequest } from '../src/passkeyRoutes.ts';
import { loginOptions, loginVerify, logout, provisionWallet, registerOptions, registerVerify, sessionIdentity, sessionSummary } from '../src/passkeyAuth.ts';
import { finishTransfer, inventory, openTransfers, prepareTransfer, readClaimOperation, reconcilePasskeyMints, reconcilePasskeyTransfers, requireExpectedWallet, retryPasskeyApproval } from '../src/passkeyWallet.ts';
import { tarotConfig } from '../src/tarotClaimSupport.ts';
import { PASSKEY_TRANSFER_WORK_SQL } from '../src/passkeyTransferQueries.ts';

const address = '0x' + '11'.repeat(20);
const recipient = '0x' + '22'.repeat(20);
const collection = '0x' + '33'.repeat(20);
const transferHash = '0x' + 'aa'.repeat(32);
const now = 1_800_000_000_000;
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest();
const rp = hash('mons.shop');
const backupFlags = 1 | 4 | 8 | 16;

function authenticator() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  const credentialId = randomBytes(32);
  const id = credentialId.toString('base64url');
  const cosePublicKey = isoCBOR.encode(new Map<number, number | Uint8Array>([[1, 2], [3, -7], [-1, 1],
    [-2, Buffer.from(x!, 'base64url')], [-3, Buffer.from(y!, 'base64url')]]));
  const client = (type: string, challenge: string, origin: string) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  function registration(challenge: string, flags = backupFlags): RegistrationResponseJSON {
    const bytes = Buffer.concat([rp, Buffer.from([flags | 0x40]), Buffer.alloc(4), Buffer.alloc(16), Buffer.from([0, 32]), credentialId, cosePublicKey]);
    const attestation = isoCBOR.encode(new Map<string, string | Uint8Array | Map<never, never>>([
      ['fmt', 'none'], ['authData', bytes], ['attStmt', new Map<never, never>()],
    ]));
    return { id, rawId: id, type: 'public-key', clientExtensionResults: {}, response: { attestationObject: Buffer.from(attestation).toString('base64url'),
      clientDataJSON: client('webauthn.create', challenge, 'https://mons.shop').toString('base64url') } };
  }
  function assertion(challenge: string, origin = 'https://mons.shop', flags = backupFlags, counter = 0): AuthenticationResponseJSON {
    const data = client('webauthn.get', challenge, origin);
    const auth = Buffer.concat([rp, Buffer.from([flags]), Buffer.alloc(4)]);
    auth.writeUInt32BE(counter, 33);
    return { id, rawId: id, type: 'public-key', clientExtensionResults: {}, response: { authenticatorData: auth.toString('base64url'),
      clientDataJSON: data.toString('base64url'), signature: sign('SHA256', Buffer.concat([auth, hash(data)]), privateKey).toString('base64url') } };
  }
  return { registration, assertion };
}

function fixture(db = createOpsTestDatabase()) {
  let sends = 0;
  let clock = now;
  let activeHash = '';
  let state: { status: string; transactionHash: string; safeNonceConsumed?: true } | null = null;
  const env = { OPS_DB: d1Database(db), ETHEREUM_SEPOLIA_PASSKEYS_ENABLED: 'true', ETHEREUM_TAROT_SEPOLIA_CONTRACT_ADDRESS: collection,
    ETHEREUM_TAROT_SEPOLIA_ENABLED: 'true', PASSKEY_SAFE_SPONSOR: { getByName: () => ({
      watchSequencedApproval: async () => true,
      walletInfo: async () => ({ profile: PASSKEY_SAFE_PROFILE, address, signer: address, status: 'undeployed' }),
      prepareSequencedTransfer: async ({tokenId, intentId}: {tokenId: number; intentId:string}) => {
        if (state?.status === 'failed') throw new EthereumApiError('failed-precondition', 'This transfer failed onchain. Choose another recipient, or retry after a different transaction from this wallet succeeds.');
        return passkeySafeTransfer(getAddress(address), getAddress(collection), tokenId, recipient, '2', intentId).transfer;
      },
      ownership: async () => [1_000_005], transferStatus: async ({hash,deadlineMs}: {hash:string;deadlineMs?:number}) =>
        hash === activeHash && state ? {...state,hash} : deadlineMs !== undefined && clock >= deadlineMs
          ? {hash,status:'failed',transactionHash:null,error:'This transfer approval expired.'} : null,
      submitSequencedTransfer: async ({tokenId, intentId}: {tokenId:number;intentId:string}) => {
        if (state?.status === 'failed') throw new EthereumApiError('failed-precondition', 'This transfer failed onchain. Choose another recipient, or retry after a different transaction from this wallet succeeds.');
        activeHash = passkeySafeTransfer(getAddress(address), getAddress(collection), tokenId, recipient, '2', intentId).transfer.hash;
        sends += 1; state = { status: 'pending', transactionHash: '0x' + '99'.repeat(32) }; return {...state,hash:activeHash};
      },
    }) }, TAROT_CLAIM_RELAYER: { getByName: () => ({ status: async () => ({ recipient: address, requestId: 'claim', state: 'confirmed', finalized: true }) }) },
  } as unknown as Env;
  const context = { env, nowMs: now, signal: new AbortController().signal, config: tarotConfig(env, true), fetch };
  return { env, db, context, advance(to:number) { clock=to; }, get sends() { return sends; }, failTransfer() { state = {status: 'failed', transactionHash: '0x' + '77'.repeat(32), safeNonceConsumed: true}; } };
}

test('credential registration requires sync and fresh holder proof before the session can claim', async t => {
  const { env, db } = fixture(); t.after(() => db.close());
  const key = authenticator();
  const registration = await registerOptions(env, now);
  assert.deepEqual(registration.options.pubKeyCredParams.map(alg => alg.alg), [-7]);
  const register = (flags?: number) => registerVerify(env, registration.challengeId, key.registration(registration.options.challenge, flags), now);
  await assert.rejects(register(1 | 4 | 8), /synced passkey/);
  const registered = await register();
  assert.equal(registered.needsAuthentication, true);
  assert.equal(registered.wallet.address, address);
  assert.deepEqual(await register(), registered);
  await assert.rejects(register(1 | 4 | 8), /already used/);
  const login = await loginOptions(env, registered.credentialId, now);
  await assert.rejects(loginVerify(env, login.challengeId, key.assertion(login.options.challenge, 'https://www.mons.shop'), now), /verification failed/);
  await assert.rejects(loginVerify(env, login.challengeId, key.assertion('unrelated'), now), /verification failed/);
  await assert.rejects(loginVerify(env, login.challengeId, key.assertion(login.options.challenge, 'https://mons.shop', 1 | 4), now), /verification failed/);
  const signed = key.assertion(login.options.challenge, 'https://mons.shop', 1 | 4 | 8);
  const response = await loginVerify(env, login.challengeId, signed, now);
  await assert.rejects(loginVerify(env, login.challengeId, signed, now), /already used/);
  const cookie = response.headers.get('set-cookie')!;
  assert.match(cookie, /HttpOnly; Secure; SameSite=Strict/);
  const request = new Request('https://mons.shop/api/passkeys/session', { headers: { cookie: cookie.split(';')[0] } });
  const identity = await sessionIdentity(request, env, now);
  assert.equal(identity.address, address);
  assert.throws(() => requireExpectedWallet(identity, recipient), /wallet changed/);
  await assert.rejects(sessionIdentity(request, env, now + 3_600_000), /Sign in/);
  await logout(request, env);
  await assert.rejects(sessionIdentity(request, env, now), /Sign in/);
});

test('inventory and sponsored transfers require a Mons claim plus present ownership and transaction approval', async t => {
  const setup = fixture(); const { env, db, context } = setup; t.after(() => db.close());
  const key = authenticator();
  const registration = await registerOptions(env, now);
  await registerVerify(env, registration.challengeId, key.registration(registration.options.challenge), now);
  const login = await loginOptions(env, undefined, now);
  const response = await loginVerify(env, login.challengeId, key.assertion(login.options.challenge), now);
  const request = new Request('https://mons.shop', { headers: { cookie: response.headers.get('set-cookie')!.split(';')[0] } });
  const identity = await sessionIdentity(request, env, now);
  assert.deepEqual((await inventory(context, identity)).assets, []);
  await assert.rejects(prepareTransfer(context, identity, 1_000_005, recipient), /Only NFTs claimed/);
  db.prepare('INSERT INTO passkey_nfc_claims(network,collection,wallet,token_id,request_id) VALUES (?,?,?,?,?)')
    .run('eip155:11155111', collection, address, 6, 'claim');
  const page = await inventory(context, identity);
  assert.deepEqual(page.assets, [{ tokenId: 1_000_005, kind: 'receipt' }]);
  assert.equal(page.nextCursor, null);
  const otherSafe = '0x' + 'ab'.repeat(20);
  db.prepare('INSERT INTO passkey_accounts VALUES (?, ?)').run('other', now);
  db.prepare('INSERT INTO passkey_credentials VALUES (?,?,?,?,?,?,?)').run('other-key', 'other', 'cose', transferHash, transferHash, 0, now);
  db.prepare('INSERT INTO passkey_wallets VALUES (?,?,?,?,?)').run('other', 'eip155:11155111', otherSafe, PASSKEY_SAFE_PROFILE, 'other-key');
  await assert.rejects(prepareTransfer(context, identity, 1_000_005, getAddress(otherSafe)), /Mons passkey wallets can only manage NFTs they claimed/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM passkey_transfer_intents').get()!.n, 0);
  const wrongProof = await prepareTransfer(context, identity, 1_000_005, recipient);
  const separate = await prepareTransfer(context, identity, 1_000_005, recipient);
  assert.notEqual(separate.options.challenge, wrongProof.options.challenge);
  for (const [target, challenge] of [[separate.challengeId, wrongProof.options.challenge], [wrongProof.challengeId, login.options.challenge]]) {
    const failed = await finishTransfer(context, identity, target, key.assertion(challenge));
    assert.equal(failed.state, 'failed');
    assert.ok('assertionRejected' in failed && failed.assertionRejected);
    assert.deepEqual(await finishTransfer(context, identity, target), failed);
  }
  const prepared = await prepareTransfer(context, identity, 1_000_005, recipient);
  assert.equal((await finishTransfer(context, identity, prepared.challengeId)).state, 'prepared');
  assert.deepEqual((await openTransfers(env.OPS_DB, identity)).tickets, []);

  assert.equal((await finishTransfer(context, identity, prepared.challengeId, key.assertion(prepared.options.challenge, 'https://mons.shop', 1 | 4 | 8))).state, 'pending');
  assert.equal((await finishTransfer(context, identity, prepared.challengeId)).state, 'pending');
  assert.deepEqual(await openTransfers(env.OPS_DB, identity), {
    tickets: [{operationId:prepared.challengeId, recipient, asset:{kind:'receipt', collection, tokenId:1_000_005}}], nextCursor:null,
  });
  assert.deepEqual((await openTransfers(env.OPS_DB, {...identity, user_id:'other', address:otherSafe})).tickets, []);
  assert.equal(setup.sends, 1);
  const stale = await prepareTransfer(context, identity, 1_000_005, recipient);
  setup.advance(now + 300_001);
  assert.equal((await finishTransfer({ ...context, nowMs: now + 300_001 }, identity, separate.challengeId)).state, 'failed');
  setup.failTransfer();
  assert.equal((await finishTransfer(context, identity, prepared.challengeId)).state, 'failed');
  assert.equal((await finishTransfer(context, identity, prepared.challengeId, key.assertion(prepared.options.challenge))).state, 'failed');
  assert.equal(setup.sends, 1);
  await assert.rejects(prepareTransfer(context, identity, 1_000_005, recipient), /different transaction/);
  assert.equal((await finishTransfer({ ...context, nowMs: now + 300_001 }, identity, stale.challengeId)).state, 'failed');
  assert.equal(setup.sends, 1);
});

test('login and transfer approvals require a fresh counter at commit time', async t => {
  const { env, db, context } = fixture();
  t.after(() => db.close());
  const key = authenticator();
  const setup = await registerOptions(env, now);
  const account = await registerVerify(env, setup.challengeId, key.registration(setup.options.challenge), now);
  const login = async (count: number) => {
    const challenge = await loginOptions(env, account.credentialId, now);
    return loginVerify(env, challenge.challengeId, key.assertion(challenge.options.challenge, undefined, undefined, count), now);
  };
  const session = await login(1);
  const row = await sessionIdentity(new Request('https://mons.shop', { headers: { cookie: session.headers.get('set-cookie')! } }), env, now);
  assert.equal(row.sign_count, 1);
  const advanceCounter = (count: number) => db.prepare('UPDATE passkey_credentials SET sign_count = ? WHERE credential_id = ?').run(count, row.credential_id);
  env.OPS_DB = d1Database(db, undefined, undefined, undefined, () => { advanceCounter(2); });
  await assert.rejects(login(2), /verification failed/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM passkey_sessions').get()?.n, 1);

  db.prepare('INSERT INTO passkey_nfc_claims(network,collection,wallet,token_id,request_id,finalized) VALUES (?,?,?,?,?,1)')
    .run('eip155:11155111', collection, address, 6, 'claim');
  const transfer = await prepareTransfer(context, row, 6, recipient);
  const approve = (count: number) => finishTransfer(context, row, transfer.challengeId,
    key.assertion(transfer.options.challenge, undefined, undefined, count));
  const failed = await approve(2);
  assert.equal(failed.state, 'failed');
  assert.ok('assertionRejected' in failed && failed.assertionRejected);
  assert.equal(db.prepare('SELECT authorization FROM passkey_transfer_intents').get()?.authorization, null);
  assert.deepEqual(await finishTransfer(context,row,transfer.challengeId), failed);
  assert.equal(db.prepare('SELECT count(*) AS n FROM passkey_sessions').get()?.n, 1);
  env.OPS_DB = d1Database(db);
  const fresh = await prepareTransfer(context,row,6,recipient);
  assert.notEqual(fresh.challengeId,transfer.challengeId);
  assert.equal((await finishTransfer(context,row,fresh.challengeId,key.assertion(fresh.options.challenge,undefined,undefined,3))).state, 'pending');
  assert.equal(db.prepare('SELECT sign_count FROM passkey_credentials').get()?.sign_count, 3);
});

test('a new transfer must acknowledge the still-live approvals on its Safe nonce', async t => {
  const { env, db, context } = fixture();
  t.after(() => db.close());
  const key = authenticator();
  const setup = await registerOptions(env, now);
  await registerVerify(env, setup.challengeId, key.registration(setup.options.challenge), now);
  const login = await loginOptions(env, undefined, now);
  const session = await loginVerify(env, login.challengeId, key.assertion(login.options.challenge), now);
  const row = await sessionIdentity(new Request('https://mons.shop', { headers: { cookie: session.headers.get('set-cookie')! } }), env, now);
  db.prepare('INSERT INTO passkey_nfc_claims(network,collection,wallet,token_id,request_id,finalized) VALUES (?,?,?,?,?,1)')
    .run('eip155:11155111', collection, address, 6, 'claim');
  const outstanding = [{ hash: transferHash as Hex, tokenId: 7, collection:getAddress(collection), recipient:getAddress(recipient), nonce:'2' }];
  const sponsor = env.PASSKEY_SAFE_SPONSOR.getByName('sepolia');
  Object.assign(env, { PASSKEY_SAFE_SPONSOR: { getByName: () => ({ ...sponsor,
    prepareSequencedTransfer: async (input: Parameters<typeof sponsor.prepareSequencedTransfer>[0]) =>
      ({ ...await sponsor.prepareSequencedTransfer(input), outstandingApprovals: outstanding }),
    submitSequencedTransfer: (input: Parameters<typeof sponsor.submitSequencedTransfer>[0]) => {
      assert.equal(input.sequenceReviewDigest, passkeySequenceReviewDigest(address,'2',outstanding));
      return sponsor.submitSequencedTransfer(input);
    },
  }) } });
  await assert.rejects(prepareTransfer(context, row, 6, recipient), (error: unknown) => {
    assert.ok(error instanceof EthereumApiError);
    assert.equal(error.code, 'failed-precondition');
    assert.deepEqual(error.details, {kind: 'passkey-outstanding-approvals', nonce:'2', approvals: outstanding});
    return true;
  });
  assert.equal(db.prepare('SELECT count(*) AS n FROM passkey_transfer_intents').get()?.n, 0);
  const earlierId = crypto.randomUUID();
  db.prepare(`INSERT INTO passkey_transfer_intents (intent_id,user_id,network,collection,token_id,recipient,safe_nonce,safe_hash,deadline_ms,digest_version)
    VALUES (?,?,?,?,?,?,?,?,?,2)`).run(earlierId,row.user_id,'eip155:11155111',collection,7,recipient,'1',transferHash,now+30_000);
  await assert.rejects(prepareTransfer(context,row,6,recipient,collection,undefined,earlierId), /earlier transfer to settle/);
  await assert.rejects(prepareTransfer(context,row,6,recipient,collection,{nonce:'1',digest:passkeySequenceReviewDigest(address,'1',outstanding)!}), /earlier transfer to settle/);
  const futureId = crypto.randomUUID();
  outstanding[0].nonce = '3';
  db.prepare(`INSERT INTO passkey_transfer_intents (intent_id,user_id,network,collection,token_id,recipient,safe_nonce,safe_hash,deadline_ms,digest_version)
    VALUES (?,?,?,?,?,?,?,?,?,2)`).run(futureId,row.user_id,'eip155:11155111',collection,7,recipient,'3',transferHash,now+30_000);
  await assert.rejects(prepareTransfer(context,row,6,recipient,collection,undefined,futureId), (error:unknown) => {
    assert.ok(error instanceof EthereumApiError);
    assert.deepEqual(error.details,{kind:'passkey-outstanding-approvals',nonce:'2',approvals:outstanding});
    return true;
  });
  const futureReview = {nonce:'2',digest:passkeySequenceReviewDigest(address,'2',outstanding)!};
  const advancing = await prepareTransfer(context,row,6,recipient,collection,futureReview,futureId);
  assert.equal(advancing.nonce,'2');
  assert.equal(db.prepare('SELECT acknowledged_approvals FROM passkey_transfer_intents WHERE intent_id=?').get(advancing.challengeId)?.acknowledged_approvals,
    JSON.stringify(['review-v2',futureReview.digest]));
  outstanding[0].nonce = '2';
  const prepared = await prepareTransfer(context, row, 6, recipient, collection, {nonce:'2',digest:passkeySequenceReviewDigest(address,'2',outstanding)!});
  assert.equal((await finishTransfer(context, row, prepared.challengeId, key.assertion(prepared.options.challenge))).state, 'pending');
});

test('passkey APIs reject alternate origins, disabled admissions and absent sessions', async t => {
  const { env, db } = fixture(); t.after(() => db.close());
  const limiter = { limit: async () => ({ success: true }) };
  Object.assign(env, { TAROT_ACCESS_IP_RATE_LIMITER: limiter, TAROT_CONFIRM_IP_RATE_LIMITER: limiter });
  const call = (action: Parameters<typeof handlePasskeyRequest>[1], body: object, origin = 'https://mons.shop') =>
    handlePasskeyRequest({ env, request: new Request('https://api.mons.shop/passkeys/' + action, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Mons-CSRF': '1', 'Origin': origin, 'CF-Connecting-IP': '192.0.2.1' },
      body: JSON.stringify(body) }), dependencies: { providerFetch: fetch }, metrics: {} } as Parameters<typeof handlePasskeyRequest>[0], action);
  assert.equal((await call('login/options', {}, 'https://www.mons.shop')).status, 403);
  assert.equal((await call('session', {})).status, 401);
  assert.equal((await call('register/options', { testnet: false, tokenId: 6, code: crypto.randomUUID() })).status, 503);
  assert.equal((await call('login/options', {})).status, 200);
  env.ETHEREUM_SEPOLIA_PASSKEYS_ENABLED = 'false';
  assert.equal((await call('login/options', {})).status, 200);
});

test('credentials belong to accounts and deployment signers stay within their account and network', () => {
  const { db } = fixture();
  try {
    const user = db.prepare('INSERT INTO passkey_accounts VALUES (?, ?)');
    const credential = db.prepare('INSERT INTO passkey_credentials VALUES (?, ?, ?, ?, ?, ?, ?)');
    const wallet = db.prepare('INSERT INTO passkey_wallets (user_id,network,address,deployment_profile,signing_credential_id) VALUES (?,?,?,?,?)');
    user.run('first', now);
    user.run('second', now);
    for (const [id, account] of [['keyA', 'first'], ['keyB', 'first'], ['keyC', 'second']]) {
      credential.run(id, account, 'cose', transferHash, transferHash, 0, now);
    }
    wallet.run('first', 'eip155:11155111', address, PASSKEY_SAFE_PROFILE, 'keyA');
    wallet.run('first', 'solana:test-fixture', 'test-address', 'example', 'keyB');
    assert.throws(() => wallet.run('second', 'eip155:11155111', recipient, PASSKEY_SAFE_PROFILE, 'keyA'), /FOREIGN KEY/);
    assert.throws(() => wallet.run('second', 'eip155:11155111', address, PASSKEY_SAFE_PROFILE, 'keyC'), /UNIQUE/);
    assert.throws(() => wallet.run('first', 'eip155:11155111', recipient, PASSKEY_SAFE_PROFILE, 'keyB'), /UNIQUE/);
  } finally { db.close(); }
});

test('multi-collection inventory and transfer recovery use the collection frozen in each claim and intent', async t => {
  const { env, context, db } = fixture(); t.after(() => db.close());
  const oldCollection = '0x' + '00'.repeat(19) + 'a1';
  const newerCollection = '0x' + '44'.repeat(20);
  const key = authenticator();
  const options = await registerOptions(env, now);
  await registerVerify(env, options.challengeId, key.registration(options.options.challenge), now);
  const login = await loginOptions(env, undefined, now);
  const session = await loginVerify(env, login.challengeId, key.assertion(login.options.challenge), now);
  const cookie = session.headers.get('set-cookie')!.split(';')[0];
  const row = await sessionIdentity(new Request('https://mons.shop', { headers: {cookie} }), env, now);
  const saved = db.prepare('INSERT INTO passkey_nfc_claims (network,collection,wallet,token_id,request_id) VALUES (?,?,?,?,?)');
  for (let card = 1; card <= 16; card++) saved.run('eip155:11155111', oldCollection, address, card, 'old-' + card);
  saved.run('eip155:11155111', collection, address, 6, 'current-6');
  const scopes: Array<{contractAddress: string; tokenId: number; requestId: string}> = [];
  const checkedCollections: string[] = [];
  let submitted: string | undefined;
  Object.assign(env, {
    TAROT_CLAIM_RELAYER: { getByName: () => ({ status: async (scope: typeof scopes[number]) => {
      scopes.push(scope);
      if (scope.tokenId !== 6) return null;
      return { state: 'confirmed', requestId: scope.requestId, recipient: address, finalized: true };
    } }) },
    PASSKEY_SAFE_SPONSOR: { getByName: () => ({
      watchSequencedApproval: async () => true,
      ownership: async (input: {collection: string; tokenIds: number[]}) => {
        checkedCollections.push(input.collection);
        return input.tokenIds.filter(id => id === 6);
      },
      prepareSequencedTransfer: async (input: {collection: string; tokenId: number; intentId:string}) =>
        passkeySafeTransfer(getAddress(address),getAddress(input.collection),input.tokenId,recipient,'2',input.intentId).transfer,
      transferStatus: async ({hash}: {hash:string}) => submitted ? {hash,status:'recovery-required',transactionHash: transferHash, error: 'Reconciliation is in progress.'} : null,
      submitSequencedTransfer: async (input: {collection: string;tokenId:number;intentId:string}) => {
        submitted = input.collection;
        const {transfer} = passkeySafeTransfer(getAddress(address),getAddress(input.collection),input.tokenId,recipient,'2',input.intentId);
        return {hash:transfer.hash,status: 'pending',transactionHash:transferHash};
      },
    }) },
  });
  const first = await inventory(context, row, {allCollections:true});
  assert.deepEqual(first.assets, [{collection:oldCollection, tokenId:6,kind:'card'}]);
  assert.deepEqual(first.nextCursor, {collection:oldCollection,tokenId:16});
  assert.ok(first.nextCursor && typeof first.nextCursor === 'object');
  const second = await inventory(context, row, {allCollections:true,cursor:first.nextCursor});
  assert.deepEqual(second.assets, [{collection,tokenId:6,kind:'card'}]);
  assert.equal(second.nextCursor,null);
  assert.ok(scopes.some(scope => scope.contractAddress === oldCollection && scope.requestId === 'old-6'));
  assert.deepEqual(checkedCollections, [oldCollection, collection]);
  assert.deepEqual((await inventory(context,row)).assets, [{tokenId:6,kind:'card'}]);
  const plan = await prepareTransfer(context,row,6,recipient,oldCollection);
  assert.equal(plan.collection, oldCollection);
  const replacement = { ...context, config:{...context.config,contractAddress:newerCollection} };
  assert.equal((await finishTransfer(replacement,row,plan.challengeId,undefined,address)).state,'prepared');
  assert.equal((await finishTransfer(replacement,row,plan.challengeId,key.assertion(plan.options.challenge),address)).state,'pending');
  assert.equal(submitted,oldCollection);
  const observed = await finishTransfer(replacement,row,plan.challengeId,undefined,address);
  assert.equal(observed.state,'recovery-required');
  assert.equal('error' in observed && observed.error, 'Reconciliation is in progress.');
});

test('a transfer is missing only for an authenticated, explicitly matched wallet', async t => {
  const { env, db } = fixture(); t.after(() => db.close());
  const key = authenticator();
  const options = await registerOptions(env, Date.now());
  await registerVerify(env, options.challengeId, key.registration(options.options.challenge), Date.now());
  const login = await loginOptions(env, undefined, Date.now());
  const session = await loginVerify(env, login.challengeId, key.assertion(login.options.challenge), Date.now());
  const cookie = session.headers.get('set-cookie')!.split(';')[0];
  const limiter = {limit:async () => ({success:true})};
  Object.assign(env,{TAROT_CONFIRM_IP_RATE_LIMITER:limiter,TAROT_ACCESS_IP_RATE_LIMITER:limiter});
  const operationId = crypto.randomUUID();
  const call = async (expectedWallet?: string) => {
    const request = new Request('https://api.mons.shop/passkeys/transfer/status',{method:'POST',
      headers:{Origin:'https://mons.shop','Content-Type':'application/json','X-Mons-CSRF':'1','CF-Connecting-IP':'192.0.2.4',cookie},
      body:JSON.stringify({operationId,expectedWallet})});
    const reply = await handlePasskeyRequest({env,request,dependencies:{providerFetch:fetch},metrics:{}} as Parameters<typeof handlePasskeyRequest>[0], 'transfer/status');
    return {status:reply.status, error:(await reply.json() as {error:{details?:{kind?:string}}}).error};
  };
  const missing = await call(address);
  assert.equal(missing.status,404);
  assert.equal(missing.error.details?.kind,'passkey-transfer-not-found');
  const mismatch = await call(recipient);
  assert.equal(mismatch.status,409);
  assert.equal(mismatch.error.details?.kind,'passkey-wallet-changed');
  assert.equal((await call()).status,409);
  env.ETHEREUM_SEPOLIA_PASSKEYS_ENABLED='false';
  assert.equal((await call(address)).status,404);
});

test('registration and login challenge consumption rolls back with the corresponding persistence failure', async t => {
  const {db,env} = fixture(); t.after(() => db.close());
  const key = authenticator();
  const registration = await registerOptions(env, now);
  const proof = key.registration(registration.options.challenge);
  db.exec("CREATE TRIGGER temporary_failure BEFORE INSERT ON passkey_wallets BEGIN SELECT RAISE(ABORT,'temporary write failure'); END;");
  await assert.rejects(registerVerify(env, registration.challengeId, proof, now), /temporary write failure/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM passkey_accounts').get()?.n, 0);
  assert.equal(db.prepare('SELECT registration_hash FROM passkey_challenges WHERE challenge_id=?').get(registration.challengeId)?.registration_hash, null);
  db.exec('DROP TRIGGER temporary_failure');
  const [first, duplicate] = await Promise.all([registerVerify(env, registration.challengeId, proof, now), registerVerify(env, registration.challengeId, proof, now)]);
  assert.deepEqual(first, duplicate);
  assert.equal(db.prepare('SELECT count(*) AS n FROM passkey_accounts').get()?.n, 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM passkey_sessions').get()?.n, 0);
  await assert.rejects(registerVerify(env, registration.challengeId, authenticator().registration(registration.options.challenge), now), /already used/);

  const login = await loginOptions(env, first.credentialId, now);
  const assertion = key.assertion(login.options.challenge);
  db.exec("CREATE TRIGGER temporary_failure BEFORE DELETE ON passkey_challenges BEGIN SELECT RAISE(ABORT,'temporary write failure'); END;");
  await assert.rejects(loginVerify(env, login.challengeId, assertion, now), /temporary write failure/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM passkey_sessions').get()?.n, 0);
  db.exec('DROP TRIGGER temporary_failure');
  const competing = await Promise.allSettled([loginVerify(env, login.challengeId, assertion, now), loginVerify(env, login.challengeId, assertion, now)]);
  assert.equal(competing.filter(item => item.status === 'fulfilled').length, 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM passkey_sessions').get()?.n, 1);
});

test('a request-scoped pre-dispatch rejection only describes the current NFC request', async t => {
  const {env,db} = fixture(); t.after(() => db.close());
  env.TAROT_ACCESS_IP_RATE_LIMITER = {limit: async () => ({success:false})};
  for (const enabled of [true,false]) {
    env.ETHEREUM_SEPOLIA_PASSKEYS_ENABLED = String(enabled);
    for (const aware of [true,false]) {
      const input = new Request('https://mons.shop/passkeys/claim', {method:'POST',headers:{
        Origin:'https://mons.shop','X-Mons-CSRF':'1','CF-Connecting-IP':'192.0.2.8',...(aware ? {'X-Mons-Claim-Intake':'1'} : {}),
      },body:'{}'});
      const response = await handlePasskeyRequest({env,request:input,dependencies:{providerFetch:fetch},metrics:{}} as Parameters<typeof handlePasskeyRequest>[0], 'claim');
      assert.equal(response.status,429);
      const reply = await response.json() as {error:{details?:object}};
      assert.deepEqual(reply.error.details, aware ? {claimAccepted:false,requestNotDispatched:true} : undefined);
    }
  }
});

test('migration retains authorized legacy transfers and protects writes from a previous Worker until journal resolution', async t => {
  const legacyInsert = `INSERT INTO passkey_transfer_intents
    (intent_id,user_id,network,collection,token_id,recipient,safe_nonce,safe_hash,deadline_ms,expires_at_ms)
    VALUES (?,'owner','eip155:11155111',?,6,?,'0',?,?,?)`;
  const before = crypto.randomUUID(), during = crypto.randomUUID(), unused = crypto.randomUUID();
  const assertion = JSON.stringify({response:{authenticatorData:'data',clientDataJSON:'client',signature:'signature'}});
  const deadline = now+300_000;
  const db = createOpsTestDatabase(26, (db, version) => {
    if (version !== 25) return;
    db.prepare('INSERT INTO passkey_accounts VALUES (?,?)').run('owner',now);
    db.prepare('INSERT INTO passkey_credentials VALUES (?,?,?,?,?,?,?)').run('cred','owner','cose',transferHash,transferHash,0,now);
    db.prepare('INSERT INTO passkey_wallets VALUES (?,?,?,?,?)').run('owner','eip155:11155111',address,PASSKEY_SAFE_PROFILE,'cred');
    db.prepare(legacyInsert).run(before,collection,recipient,transferHash,deadline,deadline+1);
    db.prepare('UPDATE passkey_transfer_intents SET authorization = ? WHERE intent_id = ?').run(assertion,before);
  });
  t.after(() => db.close());
  for (const id of [during,unused]) db.prepare(legacyInsert).run(id,collection,recipient,transferHash,deadline,deadline+1);
  db.prepare('UPDATE passkey_transfer_intents SET authorization = ? WHERE intent_id = ?').run(assertion,during);
  db.prepare('DELETE FROM passkey_transfer_intents WHERE expires_at_ms <= ?').run(deadline+2);
  assert.equal(db.prepare('SELECT count(*) AS n FROM passkey_transfer_intents').get()?.n,2);
  const find = (id:string) => db.prepare('SELECT * FROM passkey_transfer_intents WHERE intent_id=?').get(id);
  for (const id of [before,during]) {
    assert.equal(find(id)?.authorization,assertion);
    assert.equal(find(id)?.expires_at_ms,null);
  }
  let journaled = false;
  let finalized = false;
  const env = { OPS_DB:d1Database(db), PASSKEY_SAFE_SPONSOR:{getByName:() => ({
    watchSequencedApproval: async () => true,
    transferStatus: async () => journaled ? {hash:transferHash,status:finalized?'confirmed':'recovery-required',transactionHash:transferHash} : null,
    submitSequencedTransfer: async (input: {intentId?:string;legacyOperationId?:string;deadlineMs:number;assertion:unknown}) => {
      assert.equal(input.intentId,undefined);
      assert.equal(input.legacyOperationId,before);
      assert.equal(input.deadlineMs,deadline);
      assert.deepEqual(input.assertion,JSON.parse(assertion));
      journaled = true;
      return {hash:transferHash,status:'pending',transactionHash:transferHash};
    },
  })}} as unknown as Env;
  const context = {env,nowMs:now,signal:new AbortController().signal,config:tarotConfig(env,true)} as Parameters<typeof finishTransfer>[0];
  const row = {user_id:'owner',address,x:transferHash,y:transferHash} as Parameters<typeof finishTransfer>[1];
  assert.equal((await finishTransfer(context,row,before)).state,'pending');
  assert.equal(find(before)?.authorization,null);
  const later = deadline+40*86_400_000;
  await reconcilePasskeyTransfers(env,later,context.signal);
  assert.equal(find(during)?.authorization,null);
  assert.equal(find(during)?.expires_at_ms,null);
  finalized = true;
  await reconcilePasskeyTransfers(env,later+300_001,context.signal);
  assert.ok(Number(find(during)?.expires_at_ms)>later+300_001);
  assert.equal(JSON.parse(String(find(before)?.terminal_result)).state,'confirmed');
  db.prepare('DELETE FROM passkey_transfer_intents WHERE expires_at_ms <= ?').run(later+31*86_400_000);
  assert.equal(find(before),undefined);
});

for (const admitted of [false, true]) test(`expiry and delayed transfer admission agree on the terminal result (admitted=${admitted})`, async t => {
  const {env,context,db} = fixture(); t.after(() => db.close());
  let clock = now;
  t.mock.method(Date, 'now', () => clock);
  const key = authenticator();
  const setup = await registerOptions(env, now);
  await registerVerify(env, setup.challengeId, key.registration(setup.options.challenge), now);
  const login = await loginOptions(env, undefined, now);
  const signed = await loginVerify(env, login.challengeId, key.assertion(login.options.challenge), now);
  const wallet = await sessionIdentity(new Request('https://mons.shop', {headers:{cookie:signed.headers.get('set-cookie')!.split(';')[0]}}), env, now);
  db.prepare('INSERT INTO passkey_nfc_claims(network,collection,wallet,token_id,request_id,finalized) VALUES (?,?,?,?,?,1)')
    .run('eip155:11155111',collection,address,6,'claim');
  const prepare = await prepareTransfer(context,wallet,6,recipient);
  const release = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  let queue: Promise<unknown> = Promise.resolve();
  function serial<T>(work: () => Promise<T>) {
    const item = queue.then(work);
    queue = item.catch(() => {});
    return item;
  }
  const deadline = now + 300_000;
  const hash = Buffer.from(prepare.options.challenge,'base64url').toString('hex');
  const paid = {hash:'0x'+hash,status:'pending',transactionHash:transferHash};
  const expired = {hash:'0x'+hash,status:'failed',transactionHash:null,error:'This transfer approval expired.'};
  let journaled = false;
  const observe = () => journaled ? paid : expired;
  Object.assign(env, {PASSKEY_SAFE_SPONSOR:{getByName:() => ({
    watchSequencedApproval: async () => true,
    transferStatus: ({deadlineMs}: {deadlineMs:number}) => serial(async () => {
      assert.equal(deadlineMs,deadline);
      return !journaled && clock < deadline ? null : observe();
    }),
    submitSequencedTransfer: ({deadlineMs,intentId}: {deadlineMs:number;intentId:string}) => serial(async () => {
      assert.equal(deadlineMs,deadline); assert.equal(intentId,prepare.challengeId);
      journaled = admitted;
      entered.resolve(); await release.promise;
      return observe();
    }),
  })}});
  const sending = finishTransfer(context,wallet,prepare.challengeId,key.assertion(prepare.options.challenge),address);
  await entered.promise;
  clock = deadline + 1;
  let completed = false;
  const checking = finishTransfer({...context,nowMs:clock},wallet,prepare.challengeId,undefined,address).then(result => {completed=true; return result;});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(completed,false);
  release.resolve();
  const [send,poll] = await Promise.all([sending,checking]);
  assert.equal(send.state,admitted ? 'pending':'failed');
  assert.deepEqual(poll,send);
  assert.deepEqual(await finishTransfer({...context,nowMs:clock},wallet,prepare.challengeId,undefined,address),send);
});

test('an expired unsigned legacy sibling cannot claim another intent’s matching sponsored hash', async t => {
  const {env, context, db} = fixture(createOpsTestDatabase(26)); t.after(() => db.close());
  db.prepare('INSERT INTO passkey_accounts VALUES (?,?)').run('owner',now);
  const id = crypto.randomUUID();
  db.prepare(`INSERT INTO passkey_transfer_intents(intent_id,user_id,network,collection,token_id,recipient,safe_nonce,safe_hash,deadline_ms,expires_at_ms)
    VALUES (?,'owner','eip155:11155111',?,6,?,'0',?,?,?)`).run(id,collection,recipient,transferHash,now-1,now+5_000);
  let statusReads = 0;
  Object.assign(env,{PASSKEY_SAFE_SPONSOR:{getByName:()=>({
    transferStatus: async () => { statusReads++; return {status:'confirmed',hash:transferHash,transactionHash:transferHash}; },
  })}});
  const row = {user_id:'owner',address,x:transferHash,y:transferHash} as Parameters<typeof finishTransfer>[1];
  const result = await finishTransfer(context,row,id,undefined,address);
  assert.equal(result.state,'failed');
  assert.equal(result.transactionHash,null);
  assert.equal(statusReads,0);
});

test('no approval is persisted unless the autonomous sponsor watch is already durable', async t => {
  const {env,context,db} = fixture(); t.after(() => db.close());
  const holder=authenticator();
  const setup=await registerOptions(env,now);
  await registerVerify(env,setup.challengeId,holder.registration(setup.options.challenge),now);
  const login=await loginOptions(env,undefined,now);
  const signed=await loginVerify(env,login.challengeId,holder.assertion(login.options.challenge),now);
  const identity=await sessionIdentity(new Request('https://mons.shop',{headers:{cookie:signed.headers.get('set-cookie')!.split(';')[0]}}),env,now);
  db.prepare('INSERT INTO passkey_nfc_claims(network,collection,wallet,token_id,request_id,finalized) VALUES (?,?,?,?,?,1)')
    .run('eip155:11155111',collection,address,6,'claim');
  const approval=await prepareTransfer(context,identity,6,recipient);
  const assertion=holder.assertion(approval.options.challenge);
  const read=()=>db.prepare('SELECT authorization FROM passkey_transfer_intents WHERE intent_id=?').get(approval.challengeId)?.authorization;
  let allowed = false;
  Object.assign(env,{PASSKEY_SAFE_SPONSOR:{getByName:()=>({
    transferStatus:async()=>null,
    watchSequencedApproval:async(input:{id:string;hash:string;deadlineMs:number})=>{
      assert.equal(read(),null);
      assert.equal(input.id,approval.challengeId);
      assert.equal(input.hash,'0x'+Buffer.from(approval.options.challenge,'base64url').toString('hex'));
      if (!allowed) return undefined;
      return true;
    },
    submitSequencedTransfer:async()=>{assert.ok(read()); throw new Error('First submission interrupted');},
  })}});
  await assert.rejects(finishTransfer(context,identity,approval.challengeId,assertion));
  assert.equal(read(),null);
  allowed = true;
  assert.deepEqual(await finishTransfer(context,identity,approval.challengeId,assertion),
    {operationId:approval.challengeId,state:'pending',transactionHash:null});
  assert.ok(read());
});

test('a retained historical approval survives deferred submission and stays observable through finality', async t => {
  t.mock.method(Date, 'now', () => now);
  const identity = { user_id: 'owner', credential_id: 'cred', cose_public_key: 'cose', x: transferHash, y: transferHash,
    sign_count: 0, address, network: passkeyNetwork(11155111), deployment_profile: PASSKEY_SAFE_PROFILE };
  const id = crypto.randomUUID();
  const {transfer} = passkeySafeTransfer(getAddress(address), getAddress(collection), 6, recipient, '0', id);
  const proof = JSON.stringify({response:{authenticatorData:'auth', signature:'signature', clientDataJSON:'client'}});
  const deadline = now + 300_000;
  const {env, context, db} = fixture(createOpsTestDatabase(33, (db, version) => {
    if (version !== 28) return;
    db.prepare('INSERT INTO passkey_accounts VALUES (?,?)').run(identity.user_id, now);
    db.prepare('INSERT INTO passkey_credentials VALUES (?,?,?,?,?,?,?)').run(identity.credential_id, identity.user_id,
      identity.cose_public_key, identity.x, identity.y, identity.sign_count, now);
    db.prepare('INSERT INTO passkey_wallets VALUES (?,?,?,?,?)').run(identity.user_id, identity.network, address,
      identity.deployment_profile, identity.credential_id);
    db.prepare(`INSERT INTO passkey_transfer_intents
      (intent_id,user_id,network,collection,token_id,recipient,safe_nonce,safe_hash,digest_version,deadline_ms,reconcile_at_ms,authorization)
      VALUES (?,?,'eip155:11155111',?,6,?,'0',?,2,?,0,?)`).run(id, identity.user_id, collection, recipient, transfer.hash, deadline, proof);
  }));
  t.after(() => db.close());
  const exposed = {hash:transfer.hash,status:'recovery-required',approvalOutstanding:true,transactionHash:null} as const;
  let confirmed = false;
  let admitted = false;
  let imports = 0;
  Object.assign(env, {PASSKEY_SAFE_SPONSOR:{getByName:() => ({
    observeHistoricalApproval: async (input: {transfer:typeof transfer}) => {
      assert.deepEqual(input.transfer, transfer);
      imports++;
      if (confirmed) return {hash:transfer.hash,status:'confirmed',transactionHash:transferHash};
      return admitted ? {hash:transfer.hash,status:'pending',transactionHash:transferHash} : exposed;
    },
    watchSequencedApproval: async () => true,
    submitSequencedTransfer: async () => exposed,
    transferStatus: async () => assert.fail('A historical approval must use the versioned observer on every read'),
  })}});
  await reconcilePasskeyTransfers(env, now, context.signal);
  const retained = db.prepare('SELECT terminal_result,approval_tracking,expires_at_ms FROM passkey_transfer_intents WHERE intent_id=?').get(id);
  assert.deepEqual({...retained}, {terminal_result:null,approval_tracking:3,expires_at_ms:null});
  assert.equal((await finishTransfer(context, identity, id)).state, 'recovery-required');
  assert.equal(await retryPasskeyApproval(env.OPS_DB, id, transfer.hash, deadline, async () => exposed), false);
  assert.equal(db.prepare('SELECT authorization FROM passkey_transfer_intents WHERE intent_id=?').get(id)?.authorization, proof);
  db.function('unixepoch', _precision=>now/1000);
  db.prepare('UPDATE passkey_transfer_intents SET authorization=NULL, expires_at_ms=NULL, reconcile_at_ms=? WHERE intent_id=?')
    .run(now+300_000,id);
  assert.equal(db.prepare('SELECT authorization FROM passkey_transfer_intents WHERE intent_id=?').get(id)?.authorization,proof);
  admitted=true;
  assert.equal((await finishTransfer(context,identity,id)).state,'pending');
  assert.deepEqual({...db.prepare('SELECT authorization,sponsor_admission_hash FROM passkey_transfer_intents WHERE intent_id=?').get(id)},
    {authorization:null,sponsor_admission_hash:transferHash});
  confirmed = true;
  const status = await finishTransfer(context, identity, id);
  assert.equal(status.state, 'confirmed');
  assert.equal(status.transactionHash, transferHash);
  assert.equal(imports, 4);
});

test('a historical sponsor refusal stays recoverable and a concurrent terminal write wins over a stale RPC response', async t => {
  const {env,context,db} = fixture();
  t.after(() => db.close());
  const id = crypto.randomUUID();
  const {transfer} = passkeySafeTransfer(getAddress(address),getAddress(collection),6,recipient,'0',id);
  db.prepare('INSERT INTO passkey_accounts VALUES (?,?)').run('holder',now);
  db.prepare(`INSERT INTO passkey_transfer_intents(intent_id,user_id,network,collection,token_id,recipient,safe_nonce,safe_hash,
    deadline_ms,digest_version,reconcile_at_ms,approval_tracking) VALUES (?,'holder','eip155:11155111',?,6,?,'0',?,?,2,0,3)`)
    .run(id,collection,recipient,transfer.hash,now-1);
  const identity = {user_id:'holder',address,x:transferHash,y:transferHash} as Parameters<typeof finishTransfer>[1];
  const refusal = {status:'failed',hash:transfer.hash,transactionHash:null,error:'The wallet transaction changed. Approve the transfer again.'};
  const confirmed = {operationId:id,state:'confirmed',transactionHash:transferHash};
  let raced = false;
  Object.assign(env,{PASSKEY_SAFE_SPONSOR:{getByName:()=>({
    observeHistoricalApproval:async()=>{
      if (raced) db.prepare('UPDATE passkey_transfer_intents SET terminal_result=?, reconcile_at_ms=NULL WHERE intent_id=?').run(JSON.stringify(confirmed),id);
      return refusal;
    },
    transferStatus:async()=>assert.fail('The legacy status response cannot settle historical approvals'),
  })}});
  const first = await finishTransfer(context,identity,id);
  assert.equal(first.state,'recovery-required');
  assert.ok('approvalOutstanding' in first && first.approvalOutstanding);
  assert.equal(db.prepare('SELECT terminal_result FROM passkey_transfer_intents WHERE intent_id=?').get(id)?.terminal_result,null);
  raced=true;
  assert.deepEqual(await finishTransfer(context,identity,id),confirmed);
  assert.deepEqual(await finishTransfer(context,identity,id),confirmed);
});

test('a recovery login issues a session only for the expected wallet and paused logout revokes only the presented account', async t => {
  const { env, db } = fixture();
  t.after(() => db.close());
  const limiter = { limit: async () => ({ success: true }) };
  let nextAddress = address;
  Object.assign(env, {
    TAROT_ACCESS_IP_RATE_LIMITER: limiter, TAROT_CONFIRM_IP_RATE_LIMITER: limiter,
    PASSKEY_SAFE_SPONSOR: { getByName: () => ({ walletInfo: async () => ({ address: nextAddress, profile: PASSKEY_SAFE_PROFILE }) }) },
  });
  const first = authenticator();
  const second = authenticator();
  for (const [holder, target] of [[first, address], [second, recipient]] as const) {
    nextAddress = target;
    const enrollment = await registerOptions(env, Date.now());
    await registerVerify(env, enrollment.challengeId, holder.registration(enrollment.options.challenge), Date.now());
  }
  type Action = Parameters<typeof handlePasskeyRequest>[1];
  const call = (action: Action, body: object, cookie?: string, origin = 'https://mons.shop', csrf = '1') =>
    handlePasskeyRequest({ env, dependencies: { providerFetch: fetch }, metrics: {}, request: new Request('https://api.mons.shop/passkeys/' + action, {
      method: 'POST', headers: { Origin: origin, 'X-Mons-CSRF': csrf, 'CF-Connecting-IP': '192.0.2.5', 'Content-Type': 'application/json',
        ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body),
    }) } as Parameters<typeof handlePasskeyRequest>[0], action);
  const options = async (body: object) => {
    const reply = await call('login/options', body);
    assert.equal(reply.status, 200);
    return await reply.json() as Awaited<ReturnType<typeof loginOptions>>;
  };
  const cookie = (reply: Response) => reply.headers.get('set-cookie')!.split(';')[0];
  const sessions = () => db.prepare('SELECT COUNT(*) AS n FROM passkey_sessions').get()!.n;
  const b = await options({});
  const current = await call('login/verify', { challengeId: b.challengeId, response: second.assertion(b.options.challenge) });
  assert.equal(current.status, 200);
  const cookieB = cookie(current);
  const recovery = await options({ expectedWallet: address });
  const unknown = await options({ expectedWallet: '0x' + 'a1'.repeat(20) });
  assert.deepEqual(unknown.options.allowCredentials, recovery.options.allowCredentials);
  assert.ok(!recovery.options.allowCredentials?.length);
  const wrongProof = second.assertion(recovery.options.challenge);
  for (const verifyBody of [{}, { expectedWallet: address }, { expectedWallet: recipient }]) {
    const wrong = await call('login/verify', { challengeId: recovery.challengeId, response: wrongProof, ...verifyBody }, cookieB);
    assert.equal(wrong.status, 409);
    assert.equal(wrong.headers.get('set-cookie'), null);
    assert.equal(sessions(), 1);
  }
  assert.equal((await call('session', {}, cookieB)).status, 200);
  const recovered = await call('login/verify', { challengeId: recovery.challengeId, expectedWallet: address,
    response: first.assertion(recovery.options.challenge) }, cookieB);
  assert.equal(recovered.status, 200);
  const cookieA = cookie(recovered);
  assert.equal(sessions(), 2);

  env.ETHEREUM_SEPOLIA_PASSKEYS_ENABLED = 'false';
  Reflect.deleteProperty(env, 'PASSKEY_SAFE_SPONSOR');
  assert.equal((await call('login/options', {})).status, 200);
  assert.equal((await call('session', {}, cookieA)).status, 200);
  assert.equal((await call('inventory', {}, cookieA)).status, 200);
  assert.equal((await call('logout', {}, cookieA, 'https://other.example')).status, 403);
  assert.equal((await call('logout', {}, cookieA, 'https://mons.shop', '')).status, 403);
  assert.equal((await call('logout', { unexpected: true }, cookieA)).status, 400);
  const mismatch = await call('logout', { expectedWallet: address }, cookieB);
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.headers.get('set-cookie'), null);
  assert.equal(sessions(), 2);
  const loggedOut = await call('logout', { expectedWallet: address }, cookieA);
  assert.equal(loggedOut.status, 200);
  assert.equal(loggedOut.headers.get('set-cookie'), null);
  assert.equal(sessions(), 1);
  assert.equal((await call('session', {}, cookieA)).status, 401);
  const identity = (value: string) => sessionIdentity(new Request('https://mons.shop', { headers: { Cookie: value } }), env, Date.now());
  await assert.rejects(identity(cookieA), /Sign in with your passkey/);
  assert.equal((await identity(cookieB)).address, recipient);
  const legacy = await call('logout', {}, cookieB);
  assert.equal(legacy.status, 200);
  assert.equal(legacy.headers.get('set-cookie'), null);
  assert.equal((await call('logout', {}, cookieB)).status, 200);
  assert.equal(sessions(), 0);
});

test('a delayed invalid assertion cannot close a transfer that another holder assertion already authorized', async t => {
  const {env,db,context} = fixture();
  t.after(()=>db.close());
  const key=authenticator();
  const registration=await registerOptions(env,now);
  const account=await registerVerify(env,registration.challengeId,key.registration(registration.options.challenge),now);
  const login=await loginOptions(env,account.credentialId,now);
  const response=await loginVerify(env,login.challengeId,key.assertion(login.options.challenge),now);
  const request=new Request('https://mons.shop',{headers:{Cookie:response.headers.get('set-cookie')!.split(';')[0]}});
  const row=await sessionIdentity(request,env,now);
  db.prepare('INSERT INTO passkey_nfc_claims(network,collection,wallet,token_id,request_id,finalized) VALUES (?,?,?,?,?,1)')
    .run('eip155:11155111',collection,address,6,'claim');
  const prepared=await prepareTransfer(context,row,6,recipient);
  const sponsor=env.PASSKEY_SAFE_SPONSOR.getByName('sepolia');
  const started=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
  let first=true;
  Object.assign(env,{PASSKEY_SAFE_SPONSOR:{getByName:()=>({...sponsor,transferStatus:async (input:Parameters<typeof sponsor.transferStatus>[0])=>{
    if(first){first=false;started.resolve();await release.promise;return null;}
    return sponsor.transferStatus(input);
  }})}});
  const invalid=finishTransfer(context,row,prepared.challengeId,key.assertion(login.options.challenge));
  await started.promise;
  try {
    const valid=await finishTransfer(context,row,prepared.challengeId,key.assertion(prepared.options.challenge));
    assert.equal(valid.state,'pending');
  } finally { release.resolve(); }
  assert.equal((await invalid).state,'pending');
  assert.equal(db.prepare('SELECT terminal_result FROM passkey_transfer_intents WHERE intent_id=?').get(prepared.challengeId)?.terminal_result,null);
  assert.equal((await sessionIdentity(request,env,now)).address,address);
});

test('one passkey can authenticate without a target wallet and explicitly provision either network', async t => {
  const {env,db} = fixture(); t.after(() => db.close());
  const key = authenticator();
  const enrollment = await registerOptions(env, now);
  const assertion = key.registration(enrollment.options.challenge);
  await assert.rejects(registerVerify(env,enrollment.challengeId,assertion,now,1), /expired or was already used/);
  const registered = await registerVerify(env,enrollment.challengeId,assertion,now);
  assert.equal(db.prepare('SELECT network_id FROM passkey_challenges WHERE challenge_id=?').get(enrollment.challengeId)?.network_id,11155111);
  const login = await loginOptions(env,registered.credentialId,now,undefined,1);
  await assert.rejects(loginVerify(env,login.challengeId,key.assertion(login.options.challenge),now), /expired or was already used/);
  const authenticated = await loginVerify(env,login.challengeId,key.assertion(login.options.challenge),now,undefined,1);
  assert.deepEqual(await authenticated.json(), {wallet:null,credentialId:registered.credentialId,chainId:1,needsProvisioning:true});
  const request = new Request('https://mons.shop',{headers:{Cookie:authenticated.headers.get('set-cookie')!.split(';')[0]}});
  assert.equal((await sessionIdentity(request,env,now)).network,passkeyNetwork(11155111));
  assert.deepEqual(await sessionSummary(request,env,now,1), {wallet:null,credentialId:registered.credentialId,chainId:1,needsProvisioning:true});
  await assert.rejects(sessionIdentity(request,env,now,1), error => error instanceof EthereumApiError &&
    (error.details as {kind:string}).kind === 'passkey-wallet-not-provisioned');
  let walletLookups = 0;
  Object.assign(env,{ETHEREUM_MAINNET_PASSKEYS_ENABLED:'false',PASSKEY_SAFE_SPONSOR:{getByName:(name:string) => ({walletInfo:async () => {
    ++walletLookups;
    assert.equal(name,'mainnet');
    return {address,profile:passkeyProfile(1)};
  }})}});
  await assert.rejects(provisionWallet(request,env,now,1,registered.credentialId), /temporarily unavailable/);
  assert.equal(walletLookups,0);
  env.ETHEREUM_MAINNET_PASSKEYS_ENABLED='true';
  await assert.rejects(provisionWallet(request,env,now,1,'another-passkey'), /active passkey changed/);
  assert.equal(walletLookups,0);
  const [first,second] = await Promise.all([provisionWallet(request,env,now,1,registered.credentialId),provisionWallet(request,env,now,1,registered.credentialId)]);
  assert.deepEqual(first,second);
  assert.deepEqual(first,{wallet:{address,chainId:1},credentialId:registered.credentialId});
  assert.equal(db.prepare('SELECT count(*) AS n FROM passkey_accounts').get()?.n,1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM passkey_credentials').get()?.n,1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM passkey_wallets').get()?.n,2);
  assert.equal((await sessionIdentity(request,env,now,1)).deployment_profile,passkeyProfile(1));
  assert.equal((await sessionIdentity(request,env,now)).deployment_profile,PASSKEY_SAFE_PROFILE);
  const calls = walletLookups;
  assert.deepEqual(await provisionWallet(request,env,now,1,registered.credentialId),first);
  assert.equal(walletLookups,calls);
  env.ETHEREUM_MAINNET_PASSKEYS_ENABLED='false';
  assert.deepEqual(await sessionSummary(request,env,now,1),first);
  await assert.rejects(provisionWallet(request,env,now,1,registered.credentialId), /temporarily unavailable/);
});

test('an enrollment challenge issued before the network migration remains a Sepolia enrollment', async t => {
  const id=crypto.randomUUID(), userId=crypto.randomUUID(), challenge=randomBytes(32).toString('base64url');
  const {env,db} = fixture(createOpsTestDatabase(36, (db, version) => {
    if (version === 35) db.prepare('INSERT INTO passkey_challenges (challenge_id,purpose,challenge,user_id,expires_at_ms) VALUES (?,?,?,?,?)')
      .run(id,'register',challenge,userId,now+300_000);
  }));
  t.after(() => db.close());
  const key=authenticator(), response=key.registration(challenge);
  await assert.rejects(registerVerify(env,id,response,now,1),/expired or was already used/);
  const result=await registerVerify(env,id,response,now);
  assert.equal(result.wallet.chainId,11155111);
  assert.equal(db.prepare('SELECT network FROM passkey_wallets WHERE user_id=?').get(userId)?.network,passkeyNetwork(11155111));
});

test('mainnet admission is off by default while network-scoped login and read endpoints remain available', async t => {
  const {env,db} = fixture(); t.after(() => db.close());
  const limiter = {limit:async () => ({success:true})};
  Object.assign(env,{TAROT_ACCESS_IP_RATE_LIMITER:limiter,TAROT_CONFIRM_IP_RATE_LIMITER:limiter});
  const key = authenticator();
  const registration = await registerOptions(env,now);
  const account = await registerVerify(env,registration.challengeId,key.registration(registration.options.challenge),now);
  const login = await loginOptions(env,account.credentialId,now);
  const response = await loginVerify(env,login.challengeId,key.assertion(login.options.challenge),now);
  const cookie = response.headers.get('set-cookie')!.split(';')[0];
  const call = (action:Parameters<typeof handlePasskeyRequest>[1],payload:object) => handlePasskeyRequest({env,dependencies:{providerFetch:fetch},metrics:{},
    request:new Request('https://mons.shop/api/passkeys/'+action,{method:'POST',headers:{Origin:'https://mons.shop','X-Mons-CSRF':'1',
      'CF-Connecting-IP':'192.0.2.4','Content-Type':'application/json',Cookie:cookie},body:JSON.stringify(payload)})
  } as Parameters<typeof handlePasskeyRequest>[0],action);
  for (const action of ['register/verify','wallet/provision','transfer/prepare'] as const) assert.equal((await call(action,{chainId:1})).status,503);
  const claim = {testnet:false,chainId:1,expectedCollection:collection,expectedWallet:address,tokenId:6,code:crypto.randomUUID(),requestId:crypto.randomUUID()};
  const refused = await call('claim/submit',claim);
  assert.equal(refused.status,503);
  assert.deepEqual((await refused.json() as {error:{details:object}}).error.details,{claimAccepted:false,requestNotDispatched:true});
  assert.equal((await call('register/options',claim)).status,503);
  assert.equal((await call('claim/submit',{...claim,testnet:true})).status,400);
  assert.equal((await call('session',{chainId:5})).status,400);
  assert.equal((await call('login/options',{chainId:1})).status,200);
  assert.deepEqual(await (await call('session',{chainId:1})).json(),{wallet:null,credentialId:account.credentialId,chainId:1,needsProvisioning:true});
  db.prepare('INSERT INTO passkey_wallets (user_id,network,address,deployment_profile,signing_credential_id) SELECT user_id,?,?,?,credential_id FROM passkey_credentials WHERE credential_id=?')
    .run(passkeyNetwork(1),address,passkeyProfile(1),account.credentialId);
  assert.equal((await call('inventory',{chainId:1,expectedWallet:address})).status,200);
  assert.equal((await call('transfer/open',{chainId:1,expectedWallet:address})).status,200);
  assert.equal((await call('transfer/status',{chainId:1,expectedWallet:address,operationId:crypto.randomUUID()})).status,404);
  assert.equal((await call('wallet/provision',{chainId:1,expectedCredentialId:account.credentialId})).status,503);
  assert.equal((await call('logout',{chainId:1,expectedCredentialId:'another-passkey'})).status,409);
  assert.equal((await call('session',{chainId:1})).status,200);
  assert.equal((await call('logout',{chainId:1,expectedCredentialId:account.credentialId})).status,200);
  assert.equal((await call('session',{chainId:1})).status,401);
});

test('wallet inventory, transfer approvals and recovery stay separated when both networks use the same Safe address', async t => {
  const {env,db,context:sepolia} = fixture(); t.after(() => db.close());
  const key = authenticator();
  const registration = await registerOptions(env,now);
  const account = await registerVerify(env,registration.challengeId,key.registration(registration.options.challenge),now);
  const login = await loginOptions(env,account.credentialId,now);
  const response = await loginVerify(env,login.challengeId,key.assertion(login.options.challenge),now);
  const request = new Request('https://mons.shop',{headers:{Cookie:response.headers.get('set-cookie')!.split(';')[0]}});
  db.prepare('INSERT INTO passkey_wallets (user_id,network,address,deployment_profile,signing_credential_id) SELECT user_id,?,?,?,credential_id FROM passkey_credentials WHERE credential_id=?')
    .run(passkeyNetwork(1),address,passkeyProfile(1),account.credentialId);
  Object.assign(env,{ETHEREUM_MAINNET_PASSKEYS_ENABLED:'true',ETHEREUM_TAROT_MAINNET_ENABLED:'true',ETHEREUM_TAROT_MAINNET_CONTRACT_ADDRESS:collection});
  const mainnet = {...sepolia,config:tarotConfig(env,false)};
  const rows = {mainnet:await sessionIdentity(request,env,now,1),sepolia:await sessionIdentity(request,env,now)};
  const observed:string[] = [], submitted:string[] = [];
  const statuses = new Map<string,{hash:Hex;status:'pending';transactionHash:Hex}>();
  Object.assign(env,{PASSKEY_SAFE_SPONSOR:{getByName:(name:string) => {
    const chainId:PasskeyChainId = name === 'mainnet' ? 1 : 11155111;
    return {
      ownership:async ({tokenIds}:{tokenIds:number[]}) => {observed.push(name);return tokenIds;},
      watchSequencedApproval:async () => true,
      prepareSequencedTransfer:async ({tokenId,intentId}:{tokenId:number;intentId:string}) =>
        passkeySafeTransfer(getAddress(address),getAddress(collection),tokenId,recipient,'2',intentId,chainId).transfer,
      transferStatus:async ({hash}:{hash:string}) => {observed.push(name);return statuses.get(name+hash) ?? null;},
      submitSequencedTransfer:async ({tokenId,intentId}:{tokenId:number;intentId:string}) => {
        submitted.push(name);
        const transfer = passkeySafeTransfer(getAddress(address),getAddress(collection),tokenId,recipient,'2',intentId,chainId).transfer;
        const status = {hash:transfer.hash,status:'pending' as const,transactionHash:transferHash as Hex};
        statuses.set(name+transfer.hash,status);
        return status;
      },
    };
  }}});
  const seed = db.prepare('INSERT INTO passkey_nfc_claims(network,collection,wallet,token_id,request_id,finalized) VALUES (?,?,?,?,?,1)');
  seed.run(passkeyNetwork(11155111),collection,address,6,crypto.randomUUID());
  seed.run(passkeyNetwork(1),collection,address,7,crypto.randomUUID());
  assert.deepEqual((await inventory(mainnet,rows.mainnet)).assets.map(asset=>asset.tokenId),[7,1_000_006]);
  assert.deepEqual((await inventory(sepolia,rows.sepolia)).assets.map(asset=>asset.tokenId),[6,1_000_005]);
  seed.run(passkeyNetwork(1),collection,address,6,crypto.randomUUID());
  const [a,b] = await Promise.all([prepareTransfer(mainnet,rows.mainnet,6,recipient),prepareTransfer(sepolia,rows.sepolia,6,recipient)]);
  assert.notEqual(a.options.challenge,b.options.challenge);
  assert.equal(a.wallet.chainId,1);
  assert.equal(b.wallet.chainId,11155111);
  await assert.rejects(finishTransfer(mainnet,rows.mainnet,b.challengeId,undefined,address),/Transfer not found/);
  await assert.rejects(finishTransfer(sepolia,rows.sepolia,a.challengeId,undefined,address),/Transfer not found/);
  await assert.rejects(finishTransfer(mainnet,rows.sepolia,a.challengeId,undefined,address),/wallet network changed/);
  assert.equal((await finishTransfer(sepolia,rows.sepolia,b.challengeId,key.assertion(a.options.challenge),address)).state,'failed');
  assert.equal(submitted.length,0);
  assert.equal((await finishTransfer(mainnet,rows.mainnet,a.challengeId,key.assertion(a.options.challenge),address)).state,'pending');
  assert.deepEqual(submitted,['mainnet']);
  const fresh = await prepareTransfer(mainnet,rows.mainnet,7,recipient);
  env.ETHEREUM_MAINNET_PASSKEYS_ENABLED='false';
  await assert.rejects(finishTransfer(mainnet,rows.mainnet,fresh.challengeId,key.assertion(fresh.options.challenge),address),/temporarily unavailable/);
  assert.equal(db.prepare('SELECT authorization FROM passkey_transfer_intents WHERE intent_id=?').get(fresh.challengeId)?.authorization,null);
  assert.equal((await finishTransfer(mainnet,rows.mainnet,a.challengeId,undefined,address)).state,'pending');
  assert.equal((await finishTransfer(mainnet,rows.mainnet,fresh.challengeId,undefined,address)).state,'prepared');
  assert.equal((await inventory(mainnet,rows.mainnet)).wallet.chainId,1);
  assert.deepEqual((await openTransfers(env.OPS_DB,rows.mainnet)).tickets.map(ticket=>ticket.operationId),[a.challengeId]);
  assert.equal((await openTransfers(env.OPS_DB,rows.sepolia)).tickets.length,0);
  observed.length=0;
  await reconcilePasskeyTransfers(env,now+400_000,sepolia.signal);
  assert.ok(observed.includes('mainnet'));
  assert.deepEqual(submitted,['mainnet']);
});

test('the indexed transfer probe includes expired approvals even without a reconciliation deadline', async t => {
  const { env, db, context } = fixture();
  t.after(() => db.close());
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${PASSKEY_TRANSFER_WORK_SQL}`)
    .all(now, passkeyNetwork(11155111), passkeyNetwork(1)).map(row => row.detail).join('\n');
  assert.match(plan, /SEARCH .*passkey_transfer_assertion_expiry \(deadline_ms</);
  assert.match(plan, /SEARCH .*passkey_transfer_reconciliation \(network=\? AND reconcile_at_ms</);
  const approval = JSON.stringify({ version: 2, assertion: { response: {
    clientDataJSON: 'data', authenticatorData: 'auth', signature: 'signature',
  } } });
  db.prepare('INSERT INTO passkey_accounts VALUES (?, ?)').run('owner', now);
  db.prepare(`INSERT INTO passkey_transfer_intents
    (intent_id,user_id,network,collection,token_id,recipient,safe_nonce,safe_hash,deadline_ms,authorization,digest_version,approval_tracking)
    VALUES ('test','owner',?,?,6,?,'0',?,?,?,2,2)`)
    .run(passkeyNetwork(1), collection, recipient, transferHash, now, approval);
  const status = () => db.prepare("SELECT authorization,reconcile_at_ms FROM passkey_transfer_intents WHERE intent_id='test'").get();
  await reconcilePasskeyTransfers(env, now - 1, context.signal);
  assert.deepEqual({ ...status() }, { authorization: approval, reconcile_at_ms: null });
  await reconcilePasskeyTransfers(env, now, context.signal);
  assert.deepEqual({ ...status() }, { authorization: null, reconcile_at_ms: now });
});

test('a failed transfer probe falls back to bounded cleanup and both networks', async t => {
  const { env, db, context } = fixture();
  t.after(() => db.close());
  const errors: unknown[] = [];
  t.mock.method(console, 'error', (entry: unknown) => { errors.push(entry); });
  const calls: string[] = [];
  env.OPS_DB = d1Database(db, undefined, undefined, call => {
    calls.push(call.method);
    if (call.method === 'first') throw new Error('Probe unavailable');
  });
  assert.equal(await reconcilePasskeyTransfers(env, now, context.signal), false);
  assert.deepEqual(calls, ['first', 'run', 'all', 'all']);
  assert.deepEqual(errors, [{ event: 'passkey_transfer_probe_failed', error: { name: 'Error' } }]);
});

test('mint discovery seeks the pending and historical retry indexes on each network', async t => {
  const { env, db, context } = fixture();
  t.after(() => db.close());
  const plans: string[] = [];
  env.OPS_DB = d1Database(db, ({ sql }) => {
    plans.push(db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => row.detail).join('\n'));
  });
  await reconcilePasskeyMints(env, context.signal, { nowMs: now });
  assert.equal(plans.length, 2);
  assert.match(plans[0], /SEARCH passkey_nfc_claims USING INDEX passkey_nfc_legacy_observer_due \(retry_at_ms</);
  assert.match(plans[1], /SEARCH passkey_nfc_claims USING INDEX passkey_nfc_mainnet_observer_due \(retry_at_ms</);
  for (const plan of plans) {
    assert.match(plan, /SEARCH i USING INDEX passkey_nfc_mints_due .*retry_at_ms</);
    assert.doesNotMatch(plan, /passkey_nfc_claims_wallet_inventory|SCAN passkey_nfc_claims/);
  }
});

test('failed mint discovery on Sepolia does not prevent mainnet reconciliation', async t => {
  const { env, db, context } = fixture();
  t.after(() => db.close());
  db.prepare(`INSERT INTO passkey_nfc_claims(network,collection,wallet,token_id,request_id,finalized,retry_at_ms)
    VALUES (?,?,?,6,'claim',0,0)`).run(passkeyNetwork(1), collection, address);
  const failure = new Error('Sepolia unavailable');
  env.OPS_DB = d1Database(db, ({ sql }) => {
    if (sql.includes(passkeyNetwork(11155111))) throw failure;
  });
  await assert.rejects(reconcilePasskeyMints(env, context.signal, { nowMs: now }),
    error => error instanceof AggregateError && error.errors.length === 1 && error.errors[0] === failure);
  assert.equal(db.prepare('SELECT retry_at_ms FROM passkey_nfc_claims').get()?.retry_at_ms, null);
});

test('claim operation lookup uses the selected network and both disabled-network observers continue independently', async t => {
  const {env,db} = fixture(); t.after(() => db.close());
  const sepId=crypto.randomUUID(),mainId=crypto.randomUUID();
  const insert=db.prepare('INSERT INTO passkey_nfc_claims(network,collection,wallet,token_id,request_id,finalized,retry_at_ms) VALUES (?,?,?,?,?,0,0)');
  insert.run(passkeyNetwork(11155111),collection,address,6,sepId);
  insert.run(passkeyNetwork(1),collection,address,6,mainId);
  const started=Promise.withResolvers<void>(),blocked=Promise.withResolvers<void>();
  const lookedUp:string[]=[];
  Object.assign(env,{ETHEREUM_SEPOLIA_PASSKEYS_ENABLED:'false',ETHEREUM_MAINNET_PASSKEYS_ENABLED:'false',
    TAROT_CLAIM_RELAYER:{getByName:(name:string) => ({
      readPasskeyClaim:async (input:{chainId:number;requestId:string;indexed:boolean}) => {
        lookedUp.push(name);
        assert.equal(name,'tarot-claims:'+input.chainId);
        return input.indexed ? {state:'queued'} : null;
      },
      status:async (input:{chainId:number;requestId:string}) => {
        assert.equal(name,'tarot-claims:'+input.chainId);
        if(input.chainId===11155111){await blocked.promise;throw new EthereumApiError('unavailable','Sepolia RPC unavailable');}
        started.resolve();
        return {requestId:mainId,recipient:address,state:'confirmed',finalized:true,transactionHash:transferHash};
      },
    })}});
  const scope={operationId:mainId,tokenId:6,expectedCollection:collection};
  assert.equal((await readClaimOperation(env,address,scope,1)).chainId,1);
  await assert.rejects(readClaimOperation(env,address,scope),/Claim operation not found/);
  assert.deepEqual(lookedUp,['tarot-claims:1','tarot-claims:11155111']);
  const running=reconcilePasskeyMints(env,new AbortController().signal,{nowMs:now,fetch:async()=>assert.fail('Unexpected provider call')});
  await started.promise;
  blocked.resolve();
  const result=await running;
  assert.equal(result.completed,1);
  assert.equal(result.deferred,1);
  assert.equal(db.prepare('SELECT retry_at_ms FROM passkey_nfc_claims WHERE request_id=?').get(mainId)?.retry_at_ms,null);
  assert.ok(Number(db.prepare('SELECT retry_at_ms FROM passkey_nfc_claims WHERE request_id=?').get(sepId)?.retry_at_ms)>now);
});

test('mainnet status polling preserves an approved transfer until the shared sponsor commits its signature or the approval expires', async t => {
  const {env,db,context:sepolia} = fixture(); t.after(() => db.close());
  const key=authenticator();
  const registration=await registerOptions(env,now);
  const account=await registerVerify(env,registration.challengeId,key.registration(registration.options.challenge),now);
  const login=await loginOptions(env,account.credentialId,now);
  const response=await loginVerify(env,login.challengeId,key.assertion(login.options.challenge),now);
  const request=new Request('https://mons.shop',{headers:{Cookie:response.headers.get('set-cookie')!.split(';')[0]}});
  db.prepare('INSERT INTO passkey_wallets (user_id,network,address,deployment_profile,signing_credential_id) SELECT user_id,?,?,?,credential_id FROM passkey_credentials WHERE credential_id=?')
    .run(passkeyNetwork(1),address,passkeyProfile(1),account.credentialId);
  db.prepare('INSERT INTO passkey_nfc_claims (network,collection,wallet,token_id,request_id,finalized) VALUES (?,?,?,?,?,1)')
    .run(passkeyNetwork(1),collection,address,6,crypto.randomUUID());
  Object.assign(env,{ETHEREUM_MAINNET_PASSKEYS_ENABLED:'true',ETHEREUM_TAROT_MAINNET_ENABLED:'true',ETHEREUM_TAROT_MAINNET_CONTRACT_ADDRESS:collection});
  const context={...sepolia,config:tarotConfig(env,false)};
  const row=await sessionIdentity(request,env,now,1);
  const pending=new Map<string,Hex|null>();
  let canCommit=false;
  const submit=async (input:{intentId?:string;tokenId:number}) => {
    const transfer=passkeySafeTransfer(getAddress(address),getAddress(collection),input.tokenId,recipient,'2',input.intentId,1).transfer;
    pending.set(transfer.hash,null);
    if (!canCommit) throw new EthereumApiError('unavailable','The shared claim sponsor is temporarily unavailable.');
    assert.ok(db.prepare('SELECT authorization FROM passkey_transfer_intents WHERE intent_id=?').get(input.intentId!)?.authorization,
      'The shared sponsor must still be able to authenticate the queued authorization');
    pending.set(transfer.hash,transferHash as Hex);
    return {hash:transfer.hash,status:'pending' as const,transactionHash:transferHash as Hex};
  };
  Object.assign(env,{PASSKEY_SAFE_SPONSOR:{getByName:(name:string) => {
    assert.equal(name,'mainnet');
    return {watchSequencedApproval:async()=>true,
      prepareSequencedTransfer:async ({tokenId,intentId}:{tokenId:number;intentId:string}) =>
        passkeySafeTransfer(getAddress(address),getAddress(collection),tokenId,recipient,'2',intentId,1).transfer,
      submitSequencedTransfer:submit,
      transferStatus:async ({hash}:{hash:Hex}) => pending.has(hash) ? {hash,status:'pending',transactionHash:pending.get(hash)} : null};
  }}});
  const prepared=await prepareTransfer(context,row,6,recipient);
  assert.equal((await finishTransfer(context,row,prepared.challengeId,key.assertion(prepared.options.challenge),address)).state,'pending');
  const saved=() => db.prepare('SELECT authorization,safe_hash,deadline_ms FROM passkey_transfer_intents WHERE intent_id=?').get(prepared.challengeId)!;
  const approval=saved().authorization;
  assert.ok(approval);
  assert.equal((await finishTransfer(context,row,prepared.challengeId,undefined,address)).state,'pending');
  assert.equal(saved().authorization,approval);
  canCommit=true;
  assert.equal(await retryPasskeyApproval(env.OPS_DB,prepared.challengeId,String(saved().safe_hash),Number(saved().deadline_ms),submit,1),true);
  assert.equal(saved().authorization,null);
  assert.equal((await finishTransfer(context,row,prepared.challengeId,undefined,address)).transactionHash,transferHash);
  canCommit=false;
  const expiring=await prepareTransfer(context,row,6,recipient);
  await finishTransfer(context,row,expiring.challengeId,key.assertion(expiring.options.challenge),address);
  await finishTransfer({...context,nowMs:now+300_001},row,expiring.challengeId,undefined,address);
  assert.equal(db.prepare('SELECT authorization FROM passkey_transfer_intents WHERE intent_id=?').get(expiring.challengeId)?.authorization,null);
});
