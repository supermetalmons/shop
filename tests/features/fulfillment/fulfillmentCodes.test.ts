import test from 'node:test';
import assert from 'node:assert/strict';
import { fulfillmentBoxSecretCode, fulfillmentCardClaimSecretCode } from '../../../src/lib/fulfillmentCodes.ts';

test('fulfillmentBoxSecretCode prefers receipt claim codes', () => {
  assert.equal(
    fulfillmentBoxSecretCode({
      receiptClaimCode: 'stripe-receipt-code',
      claimCode: 'legacy-box-code',
    }, 'solana'),
    'stripe-receipt-code',
  );
});

test('fulfillmentBoxSecretCode falls back to legacy claim codes', () => {
  assert.equal(
    fulfillmentBoxSecretCode({
      claimCode: 'legacy-box-code',
    }, 'solana'),
    'legacy-box-code',
  );
});

test('fulfillmentBoxSecretCode returns empty string when no code exists', () => {
  assert.equal(fulfillmentBoxSecretCode({}, 'solana'), '');
});

test('disabled products suppress both box code sources and card claims', () => {
  const box = { claimCode: 'legacy', receiptClaimCode: 'receipt' };
  assert.equal(fulfillmentBoxSecretCode(box, 'none'), '');
  assert.equal(fulfillmentBoxSecretCode({ claimCode: box.claimCode }, 'none'), '');
  assert.equal(fulfillmentCardClaimSecretCode(box, 'none'), '');
  assert.equal(fulfillmentCardClaimSecretCode(box, 'crate_receipt'), '');
  assert.equal(fulfillmentCardClaimSecretCode(box, 'solana'), 'receipt');
});
