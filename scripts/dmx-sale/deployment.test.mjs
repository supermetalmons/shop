import assert from 'node:assert/strict';
import { test } from 'node:test';
import { boundedFees, transactionGasCap } from './deployment.mjs';

test('deployment quotes fit transaction gas and authorized fee ceilings', () => {
  const fees = boundedFees(16_600_000n, 100n);
  assert.equal(BigInt(fees.gasLimit), transactionGasCap);
  assert.equal(BigInt(fees.maximumFeeWei), transactionGasCap * BigInt(fees.gasPrice));
  assert.throws(() => boundedFees(transactionGasCap + 1n, 100n));
  assert.throws(() => boundedFees(10_000_000n, 10_000_000_000n));
});

test('the live-sized deployment remains inside its fee ceiling after the gas clamp', () => {
  const fee = boundedFees(16_630_825n, 180_000_000n);
  assert.equal(fee.gasLimit, '16777216');
  assert.equal(fee.maximumFeeWei, (16_777_216n * 270_000_000n).toString());
});
