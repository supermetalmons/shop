import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { passkeySafeTransfer } from '../../shared/passkeySafe.ts';
import { acceptanceApproval, acceptanceOperations, checkAcceptanceSubmission, observeAdmittedMint, recordedTransferState, waitForAcceptanceSubmission, withAcceptanceJournal } from './acceptance-journal.mjs';

const scope = { chainId: 11155111, collection: '0x' + '11'.repeat(20), token: 6, recipient: '0x' + '22'.repeat(20) };
const saved = { ...scope, holder: '0x' + '33'.repeat(20), receipt: 1000005, verified: true };
const put = (dir, name, value) => writeFileSync(join(dir, name), JSON.stringify(value), { mode: 0o600 });

test('a missing submit times out or ends on page closure without removing the journal', async t => {
  const {parent} = setup(t);
  const page = Object.assign(new EventEmitter(), {isClosed:() => false});
  const id = crypto.randomUUID();
  acceptanceOperations(parent, saved).record(id);
  const missing = new Promise(() => {});
  await assert.rejects(waitForAcceptanceSubmission(page, missing, () => {}, 10), /Timed out/);
  await assert.rejects(waitForAcceptanceSubmission(page, missing, () => page.emit('close')), /page closed/);
  assert.equal(page.listenerCount('close'), 0);
  assert.equal(page.listenerCount('crash'), 0);
  assert.equal(acceptanceOperations(parent, saved).records[0].id, id);
});
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'passkey-scope-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const parent = join(dir, '.operations/passkey-safe-sepolia/acceptance-6');
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  return { dir, parent };
}

function operationStatus(id, state) {
  return { httpStatus: 200, body: { operationId: id, state, transactionHash: state === 'confirmed' ? '0x' + 'ab'.repeat(32) : null,
    ...(state === 'failed' ? {privateApprovalClosed:true} : {}) } };
}

test('only the scoped Safe challenge can be journaled and forwarded', t => {
  const {parent} = setup(t);
  const id = crypto.randomUUID();
  const {transfer} = passkeySafeTransfer(saved.holder, saved.collection, saved.token, saved.recipient, '1', id);
  const challenge = Buffer.from(transfer.hash.slice(2), 'hex').toString('base64url');
  const prepared = {challengeId:id, nonce:'1', digestVersion:2, reviewVersion:2,
    wallet:{chainId:saved.chainId,address:saved.holder}, collection:saved.collection, tokenId:saved.token, recipient:saved.recipient,
    options:{rpId:'mons.shop',userVerification:'required',challenge}};
  const approved = acceptanceApproval(saved, prepared);
  for (const changed of [{nonce:'2'}, {tokenId:7}, {recipient:saved.collection}, {challengeId:crypto.randomUUID()}]) {
    assert.throws(() => acceptanceApproval(saved, {...prepared,...changed}));
  }
  const assertion = signed => Buffer.from(JSON.stringify({challenge:signed,origin:'https://mons.shop',type:'webauthn.get'})).toString('base64url');
  const submission = clientDataJSON => ({expectedWallet:saved.holder, challengeId:id, response:{id:'credential',response:{clientDataJSON}}});
  assert.doesNotThrow(() => checkAcceptanceSubmission(submission(assertion(challenge)), saved.holder, 'credential', approved));
  assert.throws(() => checkAcceptanceSubmission(submission(assertion('other')), saved.holder, 'credential', approved));
  assert.throws(() => checkAcceptanceSubmission(submission(assertion(challenge)), saved.holder, 'other', approved));
  acceptanceOperations(parent, saved).record(id, approved);
  assert.equal(acceptanceOperations(parent, saved).records[0].digest, transfer.hash);
});

test('local mainnet acceptance keeps the reviewed approval and submission on chain one', () => {
  const scope = {...saved,chainId:1};
  const id = crypto.randomUUID();
  const {transfer} = passkeySafeTransfer(scope.holder,scope.collection,scope.token,scope.recipient,'1',id,1);
  const challenge = Buffer.from(transfer.hash.slice(2),'hex').toString('base64url');
  const prepared = {challengeId:id,nonce:'1',digestVersion:2,reviewVersion:2,wallet:{chainId:1,address:scope.holder},
    collection:scope.collection,tokenId:scope.token,recipient:scope.recipient,options:{rpId:'mons.shop',userVerification:'required',challenge}};
  const approved = acceptanceApproval(scope,prepared);
  assert.throws(()=>acceptanceApproval(scope,{...prepared,wallet:{...prepared.wallet,chainId:11155111}}));
  const operations = acceptanceOperations(undefined,scope);
  operations.record(id,approved);
  assert.equal(operations.records[0].digest,transfer.hash);
  const body = {chainId:1,expectedWallet:scope.holder,challengeId:id,response:{id:'credential',response:{
    clientDataJSON:Buffer.from(JSON.stringify({type:'webauthn.get',origin:'https://mons.shop',challenge})).toString('base64url'),
  }}};
  assert.doesNotThrow(()=>checkAcceptanceSubmission(body,scope.holder,'credential',approved,1));
  assert.throws(()=>checkAcceptanceSubmission({...body,chainId:11155111},scope.holder,'credential',approved,1));
});

test('an interrupted mint observes the admitted request for the saved holder and collection', async () => {
  const requestId = crypto.randomUUID();
  const scope = {collection:saved.collection, tokenId:saved.token, holder:saved.holder};
  const pending = {config:{chainId:saved.chainId, contractAddress:saved.collection}, tokenId:saved.token, claimed:false,
    backendClaim:{requestId, recipient:saved.holder, state:'submitting', transactionHash:null}};
  const confirmed = {...pending, claimed:true, backendClaim:{...pending.backendClaim, state:'confirmed', transactionHash:'0x' + 'ab'.repeat(32)}};
  let polls = 0;
  await observeAdmittedMint(pending, scope, id => {
    assert.equal(id, requestId);
    return ++polls === 1 ? pending : confirmed;
  }, 0);
  assert.equal(polls, 2);
  await assert.rejects(observeAdmittedMint(pending, {...scope, holder:saved.recipient}, assert.fail, 0), /another request or wallet/);
  await assert.rejects(observeAdmittedMint(pending, scope, () => ({...confirmed, config:{...confirmed.config, contractAddress:saved.recipient}}), 0), /another collection/);
  await assert.rejects(observeAdmittedMint(pending, scope, () => ({...confirmed, backendClaim:{...confirmed.backendClaim, state:'failed'}}), 0), /mint failed/);
});

test('an interrupted submit keeps its operation until the original transfer settles', async t => {
  const { parent } = setup(t);
  const operationId = crypto.randomUUID();
  const earlier = crypto.randomUUID();
  const first = acceptanceOperations(parent, saved, () => [{id: earlier, deadlineMs: Date.now()}]);
  first.record(operationId);
  const resumed = acceptanceOperations(parent, saved);
  assert.deepEqual(resumed.records.map(row => row.id), [earlier, operationId]);
  assert.equal(resumed.records[1].deadlineMs, first.records[1].deadlineMs);
  const state = current => recordedTransferState(resumed.records, async id => operationStatus(id, id === earlier ? 'failed' : current));
  for (const current of ['prepared', 'pending', 'recovery-required']) assert.equal(await state(current), 'pending');
  assert.equal(await state('confirmed'), 'confirmed');
  assert.equal(await state('failed'), 'ready');
  const signedFailure = {operationId, state:'failed', transactionHash:'0x' + 'ab'.repeat(32)};
  for (const consumed of [false, true]) {
    const status = async () => ({httpStatus:200, body:{...signedFailure, ...(consumed ? {safeNonceConsumed:true} : {})}});
    assert.equal(await recordedTransferState([{id:operationId, deadlineMs:Date.now()}], status), consumed ? 'ready' : 'pending');
  }
  await assert.rejects(recordedTransferState(resumed.records, async () => operationStatus('unknown', 'failed')), /another operation/);
  assert.throws(() => acceptanceOperations(parent, {...saved, token: 8}), /another acceptance run/);
});

test('read-only replay of a legacy journal and a separate new collection with the same token number', async (t) => {
  const { dir, parent } = setup(t);
  put(parent, 'transactions.json', { firstBlock: 10, collection: scope.collection, tokenId: 6 });
  put(parent, 'verified.json', saved);
  const verify = (record) => assert.deepEqual(record, saved);
  await withAcceptanceJournal(dir, scope, {
    verify,
    execute: () => assert.fail('Completed legacy run must never execute')
  });
  const other = { ...scope, collection: '0x' + '44'.repeat(20) };
  await withAcceptanceJournal(dir, other, {
    verify: () => assert.fail(),
    execute: (target) => {
      assert.equal(target, join(parent, other.chainId + '-' + other.collection));
      put(target, 'verified.json', { ...saved, ...other });
    }
  });
  await withAcceptanceJournal(dir, other, {
    verify: (record) => assert.equal(record.collection, other.collection),
    execute: () => assert.fail()
  });
  await withAcceptanceJournal(dir, scope, { verify, execute: () => assert.fail() });
});

test('failed verification never reopens the signing flow and an incomplete matching legacy journal resumes in place', async (t) => {
  const { dir, parent } = setup(t);
  put(parent, 'transactions.json', { firstBlock: 10, collection: scope.collection, tokenId: 6 });
  await withAcceptanceJournal(dir, scope, {
    verify: () => assert.fail(),
    execute: (target) => assert.equal(target, parent)
  });
  put(parent, 'verified.json', saved);
  await assert.rejects(
    withAcceptanceJournal(dir, scope, {
      verify: () => {
        throw Error('wrong receipt');
      },
      execute: () => assert.fail()
    }),
    /wrong receipt/
  );
});

test('contradictory legacy completion evidence prevents opening a different collection', async (t) => {
  const { dir, parent } = setup(t);
  put(parent, 'transactions.json', { firstBlock: 10, collection: scope.collection, tokenId: 6 });
  put(parent, 'verified.json', { ...saved, collection: '0x' + '66'.repeat(20) });
  const other = { ...scope, collection: '0x' + '44'.repeat(20) };
  const actions = { verify: () => assert.fail(), execute: () => assert.fail() };
  await assert.rejects(withAcceptanceJournal(dir, other, actions), /Contradictory legacy/);
  put(parent, 'verified.json', { ...saved, chainId: 1 });
  await assert.rejects(withAcceptanceJournal(dir, other, actions), /Invalid legacy/);
  put(parent, 'verified.json', { ...saved, token: 7 });
  await assert.rejects(withAcceptanceJournal(dir, other, actions), /Invalid legacy/);
});

test('only an aged, authenticated missing intent permits a fresh finalized scan before another approval', async () => {
  const now = Date.now();
  const retained = 30 * 86_400_000;
  const old = {id: crypto.randomUUID(), deadlineMs: now - retained};
  const other = {id: crypto.randomUUID(), deadlineMs: now};
  const missing = {httpStatus: 404, body: {ok: false, error: {code:'not-found', details:{kind:'passkey-transfer-not-found'}}}};
  const checked = [];
  let later = 'pending';
  let proof = false;
  const scan = async () => { checked.push('scan'); return proof; };
  const status = async id => { checked.push(id); return id === old.id ? missing : operationStatus(id, later); };

  assert.equal(await recordedTransferState([old,other], status, scan, now), 'pending');
  assert.deepEqual(checked.splice(0), [old.id,other.id,'scan']);
  proof = true;
  assert.equal(await recordedTransferState([old,other], status, scan, now), 'confirmed');
  assert.deepEqual(checked.splice(0), [old.id,other.id,'scan']);
  proof = false;
  later = 'failed';
  assert.equal(await recordedTransferState([old,other], status, scan, now), 'ready');
  assert.deepEqual(checked.splice(0), [old.id,other.id,'scan']);
  proof = true;
  assert.equal(await recordedTransferState([old,other], status, scan, now), 'confirmed');
  assert.deepEqual(checked.splice(0), [old.id,other.id,'scan']);
  await assert.rejects(recordedTransferState([old], status, scan, now - 1), /unexpectedly missing/);
  assert.deepEqual(checked.splice(0), [old.id]);

  for (const response of [
    {httpStatus:404, body:null}, {httpStatus:404, body:{ok:false,error:{code:'not-found'}}},
    {...missing,httpStatus:403}, {...missing,httpStatus:503},
    {httpStatus:404, body:{ok:false,error:{code:'not-found',details:{kind:'passkey-wallet-changed'}}}},
    {httpStatus:200, body:{operationId:old.id,state:'pruned',transactionHash:null}},
  ]) {
    await assert.rejects(recordedTransferState([old], async () => response, scan, now));
  }
  assert.deepEqual(checked, []);
  await assert.rejects(recordedTransferState([old,other], async id =>
    id === old.id ? missing : operationStatus(old.id, 'failed'), scan, now), /another operation/);
  assert.deepEqual(checked, []);
  await assert.rejects(recordedTransferState([old], status, async () => { throw new Error('Cannot verify finalized evidence'); }, now), /Cannot verify/);
});
