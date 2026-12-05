import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { keccak256, parseTransaction } from 'viem';
import { nativePurchaseDraft, replacementJournal, withAdminNonceLock } from './adminNonce.mjs';
import { validateNativeAttempt } from './native-smoke.mjs';
import { ReplacementRelease, replacementDirectory } from './replacement.mjs';
import { replacementSteps } from './replacementSupport.mjs';
import { admin } from './sepolia.mjs';

export async function releaseReservesNonce(client, nonce, {release = replacementJournal(replacementDirectory),
  purchase = replacementJournal(resolve(replacementDirectory, 'native-acceptance')), resumingSigned = false} = {}) {
  const {plan} = await nativePurchaseDraft(purchase, client);
  if (!release.has('source') && !plan) return false;
  const finalized = await client.getBlock({blockTag: 'finalized'});
  let lastReserved = -1;
  if (release.has('source')) {
    const source = release.record('source');
    const openNonce = source.startNonce + replacementSteps.indexOf('open');
    assert.ok(source.chainId === 11155111 && source.admin === admin && Number.isSafeInteger(source.startNonce) &&
      source.startNonce >= 0 && Number.isSafeInteger(openNonce), 'Invalid replacement nonce reservation');
    if (!resumingSigned || nonce >= source.startNonce) {
      if (nonce <= openNonce || !release.has('open-verified') || !release.has('open-signed')) return true;
      const proof = await new ReplacementRelease({client, journal:release}).canonicalProof('open', finalized, false);
      if (proof?.nonce !== openNonce) return true;
      lastReserved = openNonce;
    }
  }
  if (plan) {
    if (purchase.has('purchase-signed')) await validateNativeAttempt(purchase.record('purchase-signed'),plan);
    if (!resumingSigned || nonce >= plan.nonce) {
      if (nonce <= plan.nonce) return true;
      lastReserved = Math.max(lastReserved, plan.nonce);
    }
  }
  if (lastReserved < 0) return false;
  const count = await client.getTransactionCount({address:admin, blockNumber:finalized.number});
  assert.equal((await client.getBlock({blockNumber:finalized.number})).hash, finalized.hash, 'Administrator finality checkpoint changed; retry');
  return count <= lastReserved;
}

export function withRedemptionNonce(client, directory, signedName, work,
  {lock = withAdminNonceLock, reserved = releaseReservesNonce} = {}) {
  const journal = replacementJournal(directory);
  const attempt = journal.has(signedName) ? journal.record(signedName) : null;
  const nonce = attempt ? parseTransaction(attempt.raw).nonce : undefined;
  return lock(async () => {
    if (attempt && await client.getTransactionCount({address: admin, blockTag: 'finalized'}) > nonce) return work();
    const next = nonce ?? await client.getTransactionCount({address: admin, blockTag: 'latest'});
    assert.ok(!await reserved(client, next, {resumingSigned: !!attempt}),
      'Administrator nonce is reserved by the replacement or native purchase');
    return work();
  }, client, nonce ?? Infinity, attempt ? keccak256(attempt.raw) : undefined);
}
