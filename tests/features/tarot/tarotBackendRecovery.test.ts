import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveTarotConfig, tarotReceiptTokenId, type TarotBackendClaim, type TarotStatus } from '../../../shared/ethereum/tarot.ts';
import {
  planTarotRecovery, reconcileTarotClaim, reconcileTarotHistory, shouldPersistClaim, tarotClaimView,
  type TarotClaimIntent, WALLET_RETRY,
} from '../../../src/ethereum/tarotBackendRecovery.ts';

const recipient = '0x' + '1'.repeat(40);
const hash = '0x' + '2'.repeat(64);
const requestId = '00000000-0000-4000-8000-000000000001';
const otherId = '00000000-0000-4000-8000-000000000002';
const config = resolveTarotConfig({ testnet: true, enabled: true, contractAddress: '0x' + '3'.repeat(40) });
const status: TarotStatus = {
  config, tokenId: 1, receiptTokenId: tarotReceiptTokenId(1), claimed: false,
  observedBlock: 10, observedTimestamp: 100, blockHash: '0x' + '4'.repeat(64),
};
const context = { status, passkey: false, sponsorshipLimited: false, cardFinalized: false };
const saved: TarotClaimIntent = { requestId, recipient: 'buyer.eth', operation: null };
const pending: TarotBackendClaim = { requestId, recipient, state: 'pending', revision: 2, transactionHash: hash };
const confirmed: TarotBackendClaim = { ...pending, state: 'confirmed', revision: 3 };
const failed: TarotBackendClaim = { ...pending, state: 'failed', finalized: true };

test('only a newer revision of the same signed transaction can reopen provisional success', () => {
  const previous = { ...saved, operation: confirmed };
  const rollback = { ...pending, revision: 4 };
  for (const revision of [undefined, 2, 3]) {
    assert.equal(reconcileTarotClaim(previous, { ...pending, revision }, context), null);
  }
  assert.equal(reconcileTarotClaim(previous, { ...rollback, transactionHash: '0x' + '5'.repeat(64) }, context), null);
  assert.equal(reconcileTarotClaim({ ...saved, operation: { ...confirmed, finalized: true } }, rollback, context), null);
  const restored = reconcileTarotClaim(previous, rollback, context);
  assert.deepEqual(restored?.intent, { ...saved, operation: rollback });
  assert.equal(restored?.form, 'close');
});

test('a different finalized failure requires wallet retry without displacing an active signature', () => {
  const other = { ...failed, requestId: otherId };
  assert.equal(reconcileTarotClaim({ ...saved, operation: pending }, other, context), null);
  const result = reconcileTarotClaim(saved, other, context);
  assert.equal(result?.intent.rejected, 'wallet');
  assert.equal(result?.intent.recipient, recipient);
  assert.equal(result?.error, WALLET_RETRY);
  assert.equal(result?.form, 'close');
});

test('an unsigned rejection preserves an edited recipient and cleared feedback', () => {
  const previous = { ...saved, rejected: 'retry' as const, rejectionError: null };
  const unsigned = { ...failed, transactionHash: null, error: 'Old error' };
  const result = reconcileTarotClaim(previous, unsigned, context);
  assert.ok(result);
  assert.equal(result.intent.recipient, saved.recipient);
  assert.equal(result.error, null);
  assert.equal(result.form, 'recover');
  assert.equal(shouldPersistClaim(result.intent), true);
  assert.equal(reconcileTarotClaim(result.intent, { ...unsigned, state: 'submitting' }, context), null);
});

test('passkey recovery ignores global claims and links only its own confirmed wallet', () => {
  const passkey: TarotClaimIntent = { ...saved, recipient, passkey: 'uncertain' };
  const claimed = { ...status, claimed: true, backendClaim: confirmed };
  assert.equal(reconcileTarotClaim(passkey, confirmed, context), null);
  assert.equal(tarotClaimView(passkey, claimed).claimedPasskeyWallet, null);
  const result = reconcileTarotClaim(passkey, confirmed, { ...context, passkey: true, status: claimed });
  assert.ok(result);
  assert.equal(result.intent.passkey, 'observing');
  assert.equal(tarotClaimView(result.intent, claimed).claimedPasskeyWallet, recipient);
  const paused = tarotClaimView({ ...result.intent, needsSignIn: true }, claimed);
  assert.equal(paused.watching, false);
  assert.equal(paused.claimedPasskeyWallet, null);
});

test('a visible claim observes finality without blocking the holder or resending', () => {
  const claimed = { ...status, claimed: true };
  const intent = { ...saved, operation: confirmed };
  const view = tarotClaimView(intent, claimed);
  assert.equal(view.pending, false);
  assert.equal(view.watching, true);
  assert.equal(shouldPersistClaim(intent), true);
  assert.equal(planTarotRecovery(intent, claimed, true).action, 'history');
  const finalized = { ...intent, operation: { ...confirmed, finalized: true } };
  assert.equal(shouldPersistClaim(finalized), false);
  assert.equal(tarotClaimView(finalized, claimed).watching, false);
  assert.equal(tarotClaimView(finalized, status).watching, true);
  assert.equal(tarotClaimView(intent, { ...claimed, config: { ...config, confirmationBlocks: 3 } }).watching, false);
});

test('polling retries a missing submission but checks history for a displaced pending request', () => {
  const snapshot = { ...status, backendClaim: { ...failed, requestId: otherId } };
  assert.equal(planTarotRecovery(saved, snapshot, false).action, 'send');
  assert.equal(planTarotRecovery({ ...saved, rejected: 'retry' }, snapshot, false).action, 'wait');
  assert.deepEqual(planTarotRecovery({ ...saved, operation: pending }, snapshot, false),
    { action: 'history', query: { requestId } });
  assert.deepEqual(planTarotRecovery(saved, { ...snapshot, claimed: true }, true),
    { action: 'history', query: { requestId, background: true, includeFinalized: true } });
});

test('finalized history clears only an unchanged observer of the same deployment and still-claimed card', () => {
  const snapshot = { ...status, claimed: true };
  const history = { ...snapshot, finalizedState: { claimed: true, blockNumber: 10, blockHash: status.blockHash, timestamp: 100 } };
  assert.equal(reconcileTarotHistory(saved, saved, snapshot, history, true)?.finalized, true);
  assert.equal(reconcileTarotHistory(saved, saved, snapshot, history, false)?.finalized, false);
  assert.equal(reconcileTarotHistory(saved, { ...saved, operation: pending }, snapshot, history, true)?.finalized, false);
  assert.equal(reconcileTarotHistory(saved, { ...saved, requestId: otherId }, snapshot, history, true), null);
  assert.equal(reconcileTarotHistory(saved, saved, snapshot, { ...history, config: { ...config, chainId: 1 } }, true), null);
  assert.equal(reconcileTarotHistory(saved, saved, status, history, true), null);
});
