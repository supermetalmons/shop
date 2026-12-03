import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';

export function smokeRetryBudget(input, gasFeeWei = '0') {
  assert.match(gasFeeWei, /^(0|[1-9][0-9]*)$/);
  const remaining = BigInt(input.maximumFeeWei);
  const spent = BigInt(input.spentFeeWei ?? '0');
  const original = BigInt(input.originalMaximumFeeWei ?? input.maximumFeeWei);
  const cost = BigInt(gasFeeWei);
  assert.ok(remaining > 0n && spent >= 0n && remaining + spent === original, 'Invalid frozen smoke budget');
  assert.ok(cost < remaining, 'The original smoke gas budget is exhausted');
  const tracked = cost > 0n || input.originalMaximumFeeWei !== undefined;
  return {maximumFeeWei: (remaining - cost).toString(), ...(tracked ? {
    originalMaximumFeeWei: original.toString(), spentFeeWei: (spent + cost).toString(), retryGasFeeWei: cost.toString(),
  } : {})};
}

export function retrySmokeSource(input, status, nowMs = Date.now(), gasFeeWei = '0') {
  assert.equal(status.chainId, input.chainId, 'Wrong replacement network');
  assert.equal(status.requestId, input.requestId, 'Wrong expired request');
  assert.deepEqual(status.tokenIds, [String(input.cardId)], 'Wrong expired selection');
  assert.equal(status.state, 'failed', 'The original request has not failed');
  assert.equal(status.finalized, true, 'The original request is not finalized');
  assert.equal(status.orderPublished, false, 'The original request already created a shipment');
  assert.equal(status.transactionHash, null, 'Reconcile the original transaction before replacing its request');
  assert.ok(Number.isSafeInteger(status.expiresAtMs) && status.expiresAtMs <= nowMs, 'The original quote has not expired');
  return {...input, ...smokeRetryBudget(input, gasFeeWei), requestId: randomUUID(), createdAtMs: nowMs, retryOf: input.requestId};
}
