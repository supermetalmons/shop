import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {existsSync, lstatSync, readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {hashMessage, keccak256, parseAbi, parseEventLogs, parseTransaction, recoverAddress, recoverMessageAddress, recoverTransactionAddress} from 'viem';
import {DMX_REDEMPTION_PATHS} from '../../shared/ethereum/dmxRedemption.ts';
import {ETHEREUM_API_PATHS} from '../../shared/ethereum/api.ts';
import {ETHEREUM_AUTH_CHALLENGE_TTL_MS, ethereumSignInMessage} from '../../shared/ethereum/signIn.ts';
import {dmxRedemptionDigest} from '../../shared/ethereum/tarotCrypto.ts';
import {dmxRedemptionReceiptTokenId, encodeDmxRedeem} from '../../shared/ethereum/dmx.ts';
import {fulfillmentOrderFromRecord} from '../../shared/fulfillmentReadModel.ts';
import {createD1MaintenanceRunner, loadD1Credentials} from '../shared/d1MaintenanceRunner.ts';
import {writeOwnershipFile} from '../shared/ownershipFile.ts';
import {withMetadataLock} from '../ethereum-metadata/lock.ts';
import {writeJsonOnce} from '../shared/durableJsonJournal.ts';
import {privateDirectory} from '../tarot/claimLinks.ts';
import {boundedFees, perTxCap} from '../dmx-sale/deployment.mjs';
import {nativePurchaseDraft, replacementJournal} from '../dmx-sale/adminNonce.mjs';
import {validateNativeAttempt} from '../dmx-sale/native-smoke.mjs';
import {root} from '../dmx-sale/controller-build.mjs';
import {canonicalAttempt, waitForWinner} from '../dmx-sale/releaseRecovery.mjs';
import {withRedemptionNonce} from '../dmx-sale/releaseNonce.mjs';
import {signAdminDigest, signSepoliaAdmin} from '../dmx-sale/signing.mjs';
import {activationPin, activationProvider, readActivationState} from './activation.mjs';
import {retrySmokeSource, smokeRetryBudget} from './smokeRetry.mjs';
import {inspectSmokeTransaction} from './smokeFailure.mjs';
import {cancelSmokeNonce, smokeCancellations} from './smokeCancellation.mjs';
import {readSmokeRetrySuccessor, writeSmokeRetrySuccessor} from './smokeRetryJournal.mjs';

const dropId = 'divination_machina_x_testnet';
const origin = 'https://mons.shop';
const gasCap = 1_200_000n;
const pin = activationPin('sepolia');
let directory = resolve(root, '.operations/dmx-redemption-sepolia-v1/smoke');
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const abi = parseAbi(['function ownerOf(uint256) view returns(address)', 'function redeemedByOrder(uint256) view returns(uint256)',
  'event CardsRedeemed(uint256 indexed orderId,address indexed wallet,address indexed recipient,uint256 fee,uint256[] inputCardIds,uint256[] outputCardIds,uint256[] receiptIds,uint256 configId)']);

function read(name, fromDirectory = directory) {
  const file = resolve(fromDirectory, `${name}.json`);
  if (!existsSync(file)) return null;
  const stat = lstatSync(file);
  assert.ok(stat.isFile() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0, 'Unsafe smoke journal');
  return JSON.parse(readFileSync(file, 'utf8'));
}
const save = (name, value) => writeJsonOnce(resolve(directory, `${name}.json`), value);

function addressHash(address) {
  return digest({id: address.id, encrypted: address.encrypted, country: address.country,
    countryCode: address.countryCode ?? null, hint: address.hint, email: address.email ?? null});
}

async function api(path, body, session) {
  const response = await fetch(`https://api.mons.shop${path}`, {method: body === undefined ? 'GET' : 'POST',
    headers: {Origin: origin, ...(body === undefined ? {} : {'Content-Type': 'application/json', 'X-Mons-CSRF': '1'}),
      ...(session ? {'X-Mons-Ethereum-Session': session.token} : {})},
    ...(body === undefined ? {} : {body: JSON.stringify(body)}), cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(55_000)});
  assert.ok(response.ok, `DMX smoke API request failed (${response.status}) at ${path.split('?')[0]}`);
  const text = await response.text();
  assert.ok(text.length <= 512_000, 'DMX smoke API response is too large');
  return JSON.parse(text);
}

function source(fromDirectory = directory) {
  const value = read('source', fromDirectory);
  assert.ok(value, 'Freeze the smoke operation first');
  assert.equal(value.version, 1);
  assert.equal(value.chainId, 11155111);
  assert.equal(value.collection, pin.collection);
  assert.equal(value.holder, pin.admin);
  assert.equal(value.dropId, dropId);
  assert.ok(Number.isInteger(value.cardId) && value.cardId >= 1 && value.cardId <= 777);
  assert.match(value.addressId, /^[A-Za-z0-9]{20}$/);
  assert.match(value.addressHash, /^[a-f0-9]{64}$/);
  assert.match(value.requestId, /^[a-f0-9-]{36}$/);
  assert.ok(BigInt(value.maximumFeeWei) > 0n && BigInt(value.originalMaximumFeeWei ?? value.maximumFeeWei) <= perTxCap);
  smokeRetryBudget(value);
  return value;
}

export function validateSmokeChallenge(challenge, input, nowMs = Date.now()) {
  assert.match(challenge.challengeId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.ok(Number.isSafeInteger(challenge.expiresAtMs) && challenge.expiresAtMs > nowMs &&
    challenge.expiresAtMs <= nowMs + ETHEREUM_AUTH_CHALLENGE_TTL_MS, 'Invalid sign-in challenge expiry');
  assert.equal(challenge.message, ethereumSignInMessage({wallet: input.holder, chainId: 11155111, dropId, origin,
    challengeId: challenge.challengeId, nowMs: challenge.expiresAtMs - ETHEREUM_AUTH_CHALLENGE_TTL_MS}),
  'Unexpected sign-in message');
}

async function authenticate(input) {
  const prior = read('session');
  if (prior?.expiresAtMs > Date.now() + 30_000) {
    assert.equal(prior.address, input.holder);
    assert.equal(prior.chainId, 11155111);
    assert.equal(prior.dropId, dropId);
    return prior;
  }
  const challenge = await api(ETHEREUM_API_PATHS.authChallenge, {address: input.holder, chainId: 11155111, dropId});
  validateSmokeChallenge(challenge, input);
  const signature = signAdminDigest(hashMessage(challenge.message), {directory, admin: input.holder});
  assert.equal((await recoverMessageAddress({message: challenge.message, signature})).toLowerCase(), input.holder);
  const session = await api(ETHEREUM_API_PATHS.authVerify, {challengeId: challenge.challengeId, signature});
  assert.equal(session.address, input.holder);
  assert.equal(session.chainId, 11155111);
  assert.equal(session.dropId, dropId);
  assert.ok(session.expiresAtMs > Date.now());
  await writeOwnershipFile(resolve(directory, 'session.json'), session);
  return session;
}

async function freeze(maximumFeeWei) {
  if (read('source')) {
    const frozen = source();
    if (maximumFeeWei !== undefined) assert.equal(maximumFeeWei, frozen.maximumFeeWei, 'The original smoke gas budget is frozen');
    return {frozen: true, chainId: 11155111, selectedCards: 1, existingAddressReused: true};
  }
  assert.match(maximumFeeWei ?? '', /^[1-9][0-9]*$/, 'Provide --maximum-fee-wei');
  assert.ok(BigInt(maximumFeeWei) <= perTxCap, 'Sepolia fee ceiling exceeded');
  assert.ok(!read('prepared') && !read('signed'), 'The original smoke source is missing');
  const nativeRoot = resolve(root, '.operations/dmx-sale-sepolia-v2/native-acceptance');
  const native = replacementJournal(nativeRoot);
  const {plan:purchase} = await nativePurchaseDraft(native);
  assert.ok(purchase, 'Missing native purchase plan');
  const signed = native.record('purchase-signed');
  await validateNativeAttempt(signed, purchase);
  const proof = native.record('purchase-complete');
  assert.equal(proof.transactionHash, signed.hash, 'Native purchase evidence differs from the signed transaction');
  assert.equal(purchase.chainId, 11155111);
  assert.equal(purchase.collection, pin.collection);
  assert.equal(purchase.admin, pin.admin);
  loadD1Credentials(root);
  const addresses = createD1MaintenanceRunner('ops').query(`SELECT address_id, address_json FROM ethereum_profile_addresses
    WHERE wallet = '${pin.admin}' AND json_extract(address_json, '$.email') IS NOT NULL ORDER BY created_at_ms DESC LIMIT 1`);
  assert.equal(addresses.length, 1, 'An existing operator shipping address with email is required');
  const address = JSON.parse(addresses[0].address_json);
  assert.equal(address.id, addresses[0].address_id);
  assert.ok(typeof address.email === 'string' && address.email.length > 0 && typeof address.encrypted === 'string');
  save('source', {version: 1, chainId: 11155111, dropId, collection: pin.collection, holder: pin.admin,
    cardId: proof.cardId, nativePurchaseHash: proof.transactionHash, addressId: address.id, addressHash: addressHash(address),
    requestId: randomUUID(), maximumFeeWei, createdAtMs: Date.now()});
  source();
  return {frozen: true, chainId: 11155111, selectedCards: 1, existingAddressReused: true};
}


async function retry(fromDirectory) {
  assert.notEqual(fromDirectory, directory, 'Use a new directory for the replacement attempt');
  privateDirectory(fromDirectory, root, 'existing');
  return withMetadataLock(resolve(fromDirectory, 'operation.lock'), async () => {
    const input = source(fromDirectory);
    const attempt = read('signed', fromDirectory);
    const successor = readSmokeRetrySuccessor(fromDirectory, directory, input);
    if (successor) {
      save('source', successor);
      return {frozen: true, chainId: 11155111, selectedCards: 1, retry: true};
    }
    assert.ok(!read('source'), 'This retry has no parent record; inspect its existing history before continuing');
    const session = await authenticate(input);
    const query = new URLSearchParams({chainId: '11155111', requestId: input.requestId});
    const status = await api(`${DMX_REDEMPTION_PATHS.status}?${query}`, undefined, session);
    let gasFeeWei = '0';
    if (attempt) {
      const prepared = read('prepared', fromDirectory), fees = read('fees', fromDirectory);
      assert.ok(prepared && fees, 'Recover the original signed smoke evidence');
      await validateSigned(attempt, input, prepared, fees);
      const cancellations = await smokeCancellations(input, attempt, replacementJournal(fromDirectory));
      const {failure} = await inspectSmokeTransaction(activationProvider('sepolia'), input, prepared, attempt, fees, status, cancellations);
      assert.ok(failure?.retryEligible, failure?.retryReason ?? 'The original signed attempt is not a finalized failure');
      gasFeeWei = failure.gasFeeWei;
      save('retry-proof', {requestId: input.requestId, ...failure});
    }
    const replacement = retrySmokeSource(input, status, Date.now(), gasFeeWei);
    writeSmokeRetrySuccessor(fromDirectory, directory, input, replacement);
    save('source', replacement);
    return {frozen: true, chainId: 11155111, selectedCards: 1, retry: true};
  });
}

export async function validateSmokePreparation(prepared, input, expectedSigner = pin.quoteSigner) {
  assert.ok(Number.isInteger(prepared.orderId) && prepared.orderId > 0 && prepared.orderId <= 0x7fff_ffff);
  assert.equal(prepared.requestId, input.requestId);
  assert.equal(prepared.quote.orderId, prepared.orderId);
  assert.equal(prepared.quote.wallet, input.holder);
  assert.equal(prepared.quote.recipient, input.holder);
  assert.equal(prepared.quote.fee, 0);
  assert.equal(prepared.quote.configId, 0);
  assert.ok(Number.isSafeInteger(prepared.quote.deadline) && prepared.quote.deadline > 0);
  assert.equal(prepared.expiresAtMs, prepared.quote.deadline * 1000);
  assert.equal(prepared.transaction.chainId, 11155111);
  assert.equal(prepared.transaction.to, input.collection);
  assert.equal(BigInt(prepared.transaction.value), 0n);
  const data = encodeDmxRedeem([input.cardId], [], prepared.quote, prepared.signature);
  assert.equal(prepared.transaction.data, data);
  const hash = dmxRedemptionDigest({...prepared.quote, chainId: 11155111, contractAddress: input.collection,
    inputCardIds: [input.cardId], outputCardIds: []});
  assert.equal((await recoverAddress({hash, signature: prepared.signature})).toLowerCase(), expectedSigner);
  return data;
}

async function prepare() {
  const input = source();
  const client = activationProvider('sepolia');
  const current = await readActivationState(client, pin);
  assert.equal(current.redemptionsPaused, false, 'Deploy and activate Sepolia before smoke preparation');
  const owner = await client.readContract({address: input.collection, abi, functionName: 'ownerOf', args: [BigInt(input.cardId)]});
  assert.equal(owner.toLowerCase(), input.holder, 'The frozen acceptance card is no longer held by the operator');
  const session = await authenticate(input);
  const profile = await api(ETHEREUM_API_PATHS.profile, undefined, session);
  const address = profile.addresses.find(value => value.id === input.addressId);
  assert.ok(address && addressHash(address) === input.addressHash, 'The frozen existing shipping address changed');
  const prepared = await api(DMX_REDEMPTION_PATHS.prepare, {chainId: 11155111, tokenIds: [String(input.cardId)],
    addressId: input.addressId, requestId: input.requestId}, session);
  await validateSmokePreparation(prepared, input);
  assert.ok(prepared.expiresAtMs > Date.now(), 'The redemption quote expired');
  save('prepared', prepared);
  return {prepared: true, chainId: 11155111, selectedCards: 1, transactionValueWei: '0'};
}

function validateFees(fees, input, data) {
  assert.ok(fees && Number.isSafeInteger(fees.nonce) && fees.nonce >= 0);
  assert.equal(fees.to, input.collection);
  assert.equal(fees.value, '0');
  assert.equal(fees.dataHash, keccak256(data));
  assert.ok(BigInt(fees.gasLimit) > 0n && BigInt(fees.gasLimit) <= gasCap && BigInt(fees.gasPrice) > 0n);
  assert.equal((BigInt(fees.gasLimit) * BigInt(fees.gasPrice)).toString(), fees.maximumFeeWei);
  assert.ok(BigInt(fees.maximumFeeWei) <= BigInt(input.maximumFeeWei));
}

async function validateSigned(attempt, input, prepared, fees) {
  const data = await validateSmokePreparation(prepared, input);
  validateFees(fees, input, data);
  assert.equal(attempt.hash, keccak256(attempt.raw));
  assert.deepEqual(attempt.step, fees);
  const transaction = parseTransaction(attempt.raw);
  assert.equal(transaction.type, 'legacy');
  assert.equal(transaction.chainId, 11155111);
  assert.equal((await recoverTransactionAddress({serializedTransaction: attempt.raw})).toLowerCase(), input.holder);
  assert.equal(transaction.to?.toLowerCase(), input.collection);
  assert.equal(transaction.nonce, fees.nonce);
  assert.equal(transaction.value ?? 0n, 0n);
  assert.equal(transaction.data, data);
  assert.equal(transaction.gas?.toString(), fees.gasLimit);
  assert.equal(transaction.gasPrice?.toString(), fees.gasPrice);
  assert.ok(transaction.gas <= gasCap && transaction.gas > 0n);
  assert.equal((transaction.gas * transaction.gasPrice).toString(), fees.maximumFeeWei);
  assert.ok(BigInt(fees.maximumFeeWei) <= BigInt(input.maximumFeeWei));
}

async function submit(client) {
  assert.ok(!read('cancel-signed'), 'Resume the signed cancellation with cancel or check its outcome with verify');
  const input = source(), prepared = read('prepared');
  assert.ok(prepared, 'Prepare the API redemption first');
  const data = await validateSmokePreparation(prepared, input);
  const check = async () => {
    assert.equal(await client.getChainId(), 11155111);
    const block = await client.getBlock({blockTag: 'latest'});
    assert.ok(BigInt(prepared.quote.deadline) > block.timestamp, 'The frozen redemption quote expired; reconcile this request');
    const state = await readActivationState(client, pin);
    assert.equal(state.redemptionsPaused, false);
    assert.equal((await client.readContract({address: input.collection, abi, functionName: 'ownerOf', args: [BigInt(input.cardId)]})).toLowerCase(), input.holder);
  };
  if (!read('signed')) {
    await check();
    if (!read('fees')) {
      const nonces = await Promise.all(['latest', 'pending'].map(blockTag => client.getTransactionCount({address: input.holder, blockTag})));
      assert.equal(nonces[0], nonces[1], 'Resolve the preceding administrator transaction before smoke submission');
      const estimate = await client.estimateGas({account: input.holder, to: input.collection, data, value: 0n});
      const fees = boundedFees(estimate, await client.getGasPrice(), gasCap);
      assert.ok(BigInt(fees.maximumFeeWei) <= BigInt(input.maximumFeeWei), 'Smoke transaction exceeds the frozen budget');
      save('fees', {...fees, nonce: nonces[0], to: input.collection, value: '0', dataHash: keccak256(data)});
    }
    const fees = read('fees');
    validateFees(fees, input, data);
    assert.deepEqual(await Promise.all(['latest', 'pending'].map(blockTag => client.getTransactionCount({address: input.holder, blockTag}))),
      [fees.nonce, fees.nonce], 'Administrator nonce changed before smoke signing');
    assert.ok(BigInt(fees.gasPrice) >= await client.getGasPrice(), 'Smoke fee quote expired');
    assert.ok(await client.getBalance({address: input.holder}) >= BigInt(fees.maximumFeeWei));
    await client.call({account: input.holder, to: input.collection, data, value: 0n, gas: BigInt(fees.gasLimit)});
    const raw = signSepoliaAdmin(fees, data, {directory, admin: input.holder});
    const attempt = {raw, hash: keccak256(raw), step: fees};
    await validateSigned(attempt, input, prepared, fees);
    save('signed', attempt);
  }
  const attempt = read('signed');
  await validateSigned(attempt, input, prepared, read('fees'));
  await waitForWinner(client, [attempt], {address: input.holder, chainId: 11155111, timeoutMs: 55_000, beforeBroadcast: check});
}

async function cancel(client, offer) {
  const input = source(), prepared = read('prepared'), original = read('signed');
  assert.ok(prepared && original, 'Cancellation requires the original signed smoke transaction');
  await validateSigned(original, input, prepared, read('fees'));
  return cancelSmokeNonce({client, input, prepared, original, offer, journal:replacementJournal(directory),
    sign:step => signSepoliaAdmin(step, '0x', {directory, admin:input.holder})});
}

function commerceEvidence(input, prepared, transactionHash) {
  loadD1Credentials(root);
  const path = `drops/${dropId}/deliveryOrders/${prepared.orderId}`;
  const rows = createD1MaintenanceRunner('commerce').query(`SELECT document_json FROM commerce_documents
    WHERE document_path = '${path}'`);
  assert.equal(rows.length, 1, 'Expected exactly one redemption delivery');
  const order = JSON.parse(rows[0].document_json);
  assert.equal(order.source, 'dmx_redemption');
  assert.equal(order.owner, input.holder);
  assert.equal(order.addressId, input.addressId);
  assert.equal(addressHash(order.addressSnapshot), input.addressHash);
  assert.equal(order.requestId, input.requestId);
  assert.equal(order.deliverySignature, transactionHash);
  assert.equal(order.status, 'ready_to_ship');
  assert.equal(order.deliveryFeeWei, '0');
  assert.equal(order.testnet, true);
  assert.equal(order.items.length, 1);
  assert.equal(order.items[0].refId, input.cardId);
  const fulfillment = fulfillmentOrderFromRecord(String(prepared.orderId), order,
    {canViewSensitiveAddress: false, decryptAddress: () => null, dropId});
  assert.ok(fulfillment, 'The redemption is missing from the fulfillment read model');
  assert.equal(fulfillment.ethereumTransaction?.hash, transactionHash);
  const outbox = createD1MaintenanceRunner('commerce').query(`SELECT state, entries_json FROM commerce_notification_outbox
    WHERE parent_path = '${path}' AND family = 'ready'`);
  assert.equal(outbox.length, 1, 'Expected exactly one ready-notification outbox');
  const entries = JSON.parse(outbox[0].entries_json);
  assert.equal(entries.length, 1, 'Testnet must notify only the buyer');
  assert.equal(entries[0].kind, 'buyer_order_received');
  assert.equal(entries[0].idempotencyKey, `${dropId}:${prepared.orderId}:order_received`);
  return {deliveryCount: 1, fulfillmentProjectionValid: true, buyerNotificationCount: 1,
    buyerNotificationQueued: entries[0].state === 'queued', productionShipperNotifications: 0};
}

async function verify() {
  const input = source(), prepared = read('prepared'), attempt = read('signed');
  assert.ok(prepared && attempt, 'The smoke transaction has not been signed');
  await validateSigned(attempt, input, prepared, read('fees'));
  const client = activationProvider('sepolia');
  const session = await authenticate(input);
  const cancellations = await smokeCancellations(input, attempt, replacementJournal(directory));
  const observeOnly = cancellations.length > 0 && !await canonicalAttempt(client, [attempt], await client.getBlockNumber({cacheTime:0}));
  const status = observeOnly
    ? await api(DMX_REDEMPTION_PATHS.status + '?' + new URLSearchParams({chainId:'11155111', requestId:input.requestId}), undefined, session)
    : await api(DMX_REDEMPTION_PATHS.confirm, {chainId:11155111, orderId:prepared.orderId, transactionHash:attempt.hash}, session);
  assert.equal(status.orderId, prepared.orderId);
  assert.equal(status.requestId, input.requestId);
  assert.deepEqual(status.tokenIds, [String(input.cardId)]);
  assert.ok(status.transactionHash === null || status.transactionHash === attempt.hash);
  await writeOwnershipFile(resolve(directory, 'status.json'), status);
  const {finalized, winner, failure} = await inspectSmokeTransaction(client, input, prepared, attempt, read('fees'), status, cancellations);
  if (failure) {
    await writeOwnershipFile(resolve(directory, 'failure.json'), {...failure, checkedAtMs: Date.now()});
    return failure;
  }
  if (!winner || !status.finalized || !status.orderPublished) return {complete: false, chainId: 11155111,
    transactionHash: attempt.hash, state: status.state, finalized: status.finalized, orderPublished: status.orderPublished};
  assert.equal(winner.receipt.status, '0x1');
  assert.equal(winner.receipt.from.toLowerCase(), input.holder);
  assert.equal(winner.receipt.to.toLowerCase(), input.collection);
  const fees = read('fees');
  assert.ok(BigInt(winner.receipt.gasUsed) <= BigInt(fees.gasLimit));
  assert.equal(BigInt(winner.receipt.effectiveGasPrice), BigInt(fees.gasPrice));
  const gasFeeWei = (BigInt(winner.receipt.gasUsed) * BigInt(winner.receipt.effectiveGasPrice)).toString();
  assert.ok(BigInt(gasFeeWei) <= BigInt(fees.maximumFeeWei));
  const events = parseEventLogs({abi, eventName: 'CardsRedeemed', logs: winner.receipt.logs.filter(log => log.address === input.collection)});
  assert.equal(events.length, 1);
  const event = events[0].args;
  assert.equal(event.orderId, BigInt(prepared.orderId));
  assert.equal(event.wallet.toLowerCase(), input.holder);
  assert.equal(event.recipient.toLowerCase(), input.holder);
  assert.equal(event.fee, 0n);
  assert.equal(event.configId, 0n);
  assert.deepEqual(event.inputCardIds, [BigInt(input.cardId)]);
  assert.deepEqual(event.outputCardIds, []);
  assert.deepEqual(event.receiptIds, [dmxRedemptionReceiptTokenId(input.cardId)]);
  const receiptOwner = await client.readContract({address: input.collection, abi, functionName: 'ownerOf',
    args: [dmxRedemptionReceiptTokenId(input.cardId)], blockNumber: finalized.number});
  assert.equal(receiptOwner.toLowerCase(), input.holder);
  const shipments = await api(ETHEREUM_API_PATHS.shipments, undefined, session);
  const matching = shipments.orders.filter(order => order.dropId === dropId && order.deliveryId === prepared.orderId);
  assert.equal(matching.length, 1, 'The holder must see exactly one matching shipment');
  assert.deepEqual(matching[0].items, [{kind: 'dude', refId: input.cardId}]);
  const commerce = commerceEvidence(input, prepared, attempt.hash);
  const result = {complete: commerce.buyerNotificationQueued, checkedAtMs: Date.now(), chainId: 11155111,
    transactionHash: attempt.hash, burnedCards: 1, redemptionReceipts: 1, feeWei: '0', transactionValueWei: '0', gasFeeWei,
    finalized: true, orderPublished: true, shipmentCount: matching.length, existingAddressReused: true, ...commerce};
  await writeOwnershipFile(resolve(directory, 'verification.json'), result);
  if (result.complete && !read('first-complete')) save('first-complete', result);
  return result;
}

async function observe() {
  const first = read('first-complete');
  assert.ok(first?.complete, 'Complete the initial verification before scheduler observation');
  assert.ok(Date.now() >= first.checkedAtMs + 300_000, 'Observe after at least one five-minute scheduler interval');
  const result = await verify();
  assert.ok(result.complete, 'The completed redemption changed during observation');
  assert.equal(result.transactionHash, first.transactionHash);
  const observation = {...result, observationStartedAtMs: first.checkedAtMs, observationIntervalElapsed: true};
  await writeOwnershipFile(resolve(directory, 'observation.json'), observation);
  return observation;
}

async function command(args = process.argv.slice(2)) {
  const {positionals, values} = parseArgs({args, allowPositionals: true, options: {
    'maximum-fee-wei': {type: 'string'}, directory: {type: 'string'}, from: {type: 'string'},
    'replace-hash': {type:'string'}, 'gas-price-wei': {type:'string'},
  }});
  const [action] = positionals;
  assert.ok(positionals.length === 1 && ['freeze', 'retry', 'prepare', 'submit', 'cancel', 'verify', 'observe'].includes(action),
    'Use freeze, retry, prepare, submit, cancel, verify or observe');
  let offer;
  if (values['replace-hash'] !== undefined || values['gas-price-wei'] !== undefined) {
    assert.ok(action === 'cancel' && /^0x[0-9a-f]{64}$/.test(values['replace-hash']) && /^[1-9]\d{0,30}$/.test(values['gas-price-wei']),
      'Use cancel --replace-hash HASH --gas-price-wei PRICE');
    offer = {hash:values['replace-hash'], price:BigInt(values['gas-price-wei'])};
  }
  assert.ok(action === 'freeze' || values['maximum-fee-wei'] === undefined, 'The smoke budget is frozen before preparation');
  assert.ok(action === 'retry' ? values.from && values.directory : values.from === undefined,
    'Retry requires --from and a new --directory');
  if (values.directory) directory = resolve(root, values.directory);
  privateDirectory(directory, root, action === 'freeze' || action === 'retry' ? 'create' : 'existing');
  return withMetadataLock(resolve(directory, 'operation.lock'), async () => {
    if (action === 'submit') {
      const client = activationProvider('sepolia');
      await withRedemptionNonce(client, directory, 'signed', () => submit(client));
      return verify();
    }
    if (action === 'cancel') {
      const client = activationProvider('sepolia');
      return withRedemptionNonce(client, directory, 'signed', () => cancel(client, offer));
    }
    return ({freeze: () => freeze(values['maximum-fee-wei']), retry: () => retry(resolve(root, values.from)),
      prepare, verify, observe})[action]();
  });
}

if (import.meta.main) {
  try { console.log(JSON.stringify(await command(), null, 2)); }
  catch (error) { console.error(error.name === 'AssertionError' ? error.message : 'DMX smoke failed; resume the private operation after inspection.'); process.exitCode = 1; }
}
