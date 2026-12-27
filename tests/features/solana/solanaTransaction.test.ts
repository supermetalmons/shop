import assert from 'node:assert/strict';
import test from 'node:test';
import bs58 from 'bs58';
import { SendTransactionError, TransactionExpiredTimeoutError } from '@solana/web3.js';
import { WalletSendTransactionError } from '@solana/wallet-adapter-base';
import {
  PotentiallySubmittedTransactionError,
  SubmittedTransactionFailureError,
  TransactionFailure,
  transactionFailure,
  unresolvedSubmission,
} from '../../../src/lib/solanaTransaction.ts';
import { isRetryableBlockhashExpiry, isUserRejectedError } from '../../../src/shop/commerce/transactionSupport.ts';

const local = bs58.encode(new Uint8Array(64).fill(8));
const other = bs58.encode(new Uint8Array(64).fill(9));
const stages = [
  { stage: 'preflight' }, { stage: 'signing' }, { stage: 'wallet-send' },
  { stage: 'broadcast', signature: local }, { stage: 'submitted', signature: local },
] as const;
const expiry = new Error('Blockhash expired');
const preflight = new SendTransactionError({ action: 'simulate', signature: '', transactionMessage: 'BlockhashNotFound' });
const timeout = new TransactionExpiredTimeoutError(other, 30);

for (const [label, cause, expected] of [
  ['a definitive blockhash expiry', expiry, ['expired', 'expired', 'expired', 'expired', local]],
  ['an uncontradicted SDK preflight expiry', new WalletSendTransactionError(preflight.message, preflight),
    ['expired', 'expired', 'expired', 'expired', local]],
  ['a web3.js simulateTransaction RPC expiry',
    new Error('failed to simulate transaction: Transaction simulation failed: Blockhash not found'),
    ['expired', 'failed', 'failed', 'failed', local]],
  ['a refusal with an expiry cause', Object.assign(new Error('Cancelled', { cause: expiry }), { code: 4001 }),
    ['rejected', 'rejected', 'rejected', 'rejected', local]],
  ['an ambiguous transport failure', new Error('Provider timeout'), ['failed', 'failed', 'unresolved', local, local]],
  ['a transport failure wrapping an SDK preflight expiry', new WalletSendTransactionError('Provider timeout', preflight),
    ['failed', 'failed', 'unresolved', local, local]],
  ['a network error wrapping an SDK preflight expiry', new WalletSendTransactionError('Failed to fetch', preflight),
    ['failed', 'failed', 'unresolved', local, local]],
  ['a network error wrapping a cloned preflight expiry', new WalletSendTransactionError('Failed to fetch', structuredClone(preflight)),
    ['failed', 'failed', 'unresolved', local, local]],
  ['an expiry wrapping a different failure', new WalletSendTransactionError('Blockhash expired', new Error('Connection closed')),
    ['failed', 'failed', 'unresolved', local, local]],
  ['a provider error code wrapping an SDK preflight expiry', Object.assign(new Error('Wallet failed', { cause: preflight }), { code: -32099 }),
    ['failed', 'failed', 'unresolved', local, local]],
  ['a preflight expiry wrapping a transport failure', new WalletSendTransactionError(preflight.message, new Error('Provider unavailable')),
    ['failed', 'failed', 'unresolved', local, local]],
  ['an expiry buried in transport metadata', Object.assign(new Error('Connection closed'), { data: { message: 'Blockhash expired' } }),
    ['failed', 'failed', 'unresolved', local, local]],
  ['a duplicate without a reported signature', new Error('Already been processed', { cause: expiry }),
    ['failed', 'failed', 'unresolved', local, local]],
  ['a wallet confirmation timeout', new WalletSendTransactionError('Blockhash expired', new TransactionExpiredTimeoutError(other, 30)),
    ['failed', 'failed', other, local, local]],
  ['generic rejection text wrapping a confirmation timeout', new WalletSendTransactionError('Transaction was rejected', timeout),
    ['rejected', 'rejected', other, local, local]],
  ['a generic rejection during signed broadcast', new Error('Request was rejected'),
    ['rejected', 'rejected', 'rejected', local, local]],
  ['a generic rejection wrapping a provider timeout',
    new WalletSendTransactionError('Transaction was rejected', { code: -32098, message: 'Provider timeout' }),
    ['rejected', 'rejected', 'unresolved', local, local]],
  ['generic rejection text with no submission evidence', new WalletSendTransactionError('Transaction was rejected', preflight),
    ['rejected', 'rejected', 'rejected', 'rejected', local]],
  ['an explicit rejection wrapping a confirmation timeout', new WalletSendTransactionError('User rejected the transaction', timeout),
    ['rejected', 'rejected', 'rejected', 'rejected', local]],
  ['a rejection code wrapping a confirmation timeout', Object.assign(new WalletSendTransactionError('Transaction was rejected', timeout), { code: 4001 }),
    ['rejected', 'rejected', 'rejected', 'rejected', local]],
  ['a wallet timeout with only a textual signature',
    new WalletSendTransactionError('Blockhash expired', structuredClone(new TransactionExpiredTimeoutError(other, 30))),
    ['failed', 'failed', 'unresolved', local, local]],
  ['conflicting wallet references', new WalletSendTransactionError(`Check signature ${local}`, new TransactionExpiredTimeoutError(other, 30)),
    ['failed', 'failed', 'unresolved', local, local]],
] as const) {
  test(`transaction stages handle ${label}`, () => {
    for (const [index, step] of stages.entries()) {
      const failure = transactionFailure(step, cause);
      assert.equal(failure instanceof TransactionFailure ? failure.kind : failure.signature, expected[index], step.stage);
      const submission = unresolvedSubmission(failure);
      assert.equal(Boolean(submission), expected[index] === 'unresolved' || expected[index] === local || expected[index] === other, step.stage);
      if (expected[index] === 'unresolved') assert.equal(submission?.signature, null, step.stage);
      assert.equal(isRetryableBlockhashExpiry(failure), expected[index] === 'expired', step.stage);
      assert.equal(isUserRejectedError(failure), expected[index] === 'rejected', step.stage);
    }
  });
}

test('only a classified preflight failure permits another approval', () => {
  assert.equal(isRetryableBlockhashExpiry(expiry), false);
  const before = transactionFailure({ stage: 'preflight' }, expiry);
  assert.equal(isRetryableBlockhashExpiry(before), true);
  const after = transactionFailure({ stage: 'submitted', signature: local }, before);
  assert.ok(after instanceof PotentiallySubmittedTransactionError);
  assert.equal(after.signature, local);
  assert.equal(isRetryableBlockhashExpiry(after), false);
});

test('confirmation keeps the recorded signature and accepts a terminal failure only for that transaction', () => {
  const step = { stage: 'submitted', signature: local } as const;
  const failed = new SubmittedTransactionFailureError(local, 'BlockhashNotFound');
  assert.equal(transactionFailure(step, failed), failed);
  const mismatch = transactionFailure(step, new SubmittedTransactionFailureError(other, 'BlockhashNotFound'));
  assert.ok(mismatch instanceof PotentiallySubmittedTransactionError);
  assert.equal(mismatch.signature, local);
});
