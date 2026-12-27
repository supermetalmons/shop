import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import { WalletSendTransactionError, WalletSignTransactionError } from '@solana/wallet-adapter-base';
import type { WalletContextState } from '@solana/wallet-adapter-react';
import {
  PublicKey,
  SendTransactionError,
  TransactionExpiredBlockheightExceededError,
  TransactionExpiredNonceInvalidError,
  TransactionExpiredTimeoutError,
  TransactionMessage,
  VersionedTransaction,
  type Connection,
} from '@solana/web3.js';
import bs58 from 'bs58';
import { classifySignedTransactionSendError, PotentiallySubmittedTransactionError, SubmittedTransactionFailureError } from '../../../src/lib/solana.ts';
import { unresolvedSubmission } from '../../../src/lib/solanaTransaction.ts';
import { isRetryableBlockhashExpiry, isUserRejectedError, openingFailureMessage, recoverConnectionSendError } from '../../../src/shop/commerce/transactionSupport.ts';
import { useWalletTransactions } from '../../../src/shop/commerce/useWalletTransactions.ts';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';

setupFrontendDom();
const { cleanup, renderHook } = await import('@testing-library/react');
afterEach(cleanup);

const signature = bs58.encode(new Uint8Array(64).fill(7));
const otherSignature = bs58.encode(new Uint8Array(64).fill(8));

function buildTransaction() {
  return new VersionedTransaction(new TransactionMessage({
    payerKey: PublicKey.default,
    recentBlockhash: PublicKey.default.toBase58(),
    instructions: [],
  }).compileToV0Message());
}

function sendWithRetry(error: Error) {
  const toasts: string[] = [];
  let attempts = 0;
  const wallet = {
    async sendTransaction() {
      if (++attempts === 1) throw error;
      return signature;
    },
  } as unknown as WalletContextState;
  const { result } = renderHook(() => useWalletTransactions(wallet, message => toasts.push(message)));
  const send = () => result.current.signAndSendViaConnection(buildTransaction(), {} as Connection);
  const pending = result.current.retryAfterBlockhashExpiry(send, 'Please approve again', () => true);
  return { pending, toasts, attempts: () => attempts };
}

test('conflicting transaction references stay neutral through wallet handling and display', async () => {
  const message = `Transaction expired. Check signature ${otherSignature}`;
  for (const inner of [{ signature }, new TransactionExpiredTimeoutError(signature, 30)]) {
    const error = new WalletSendTransactionError(message, inner);
    const { pending, attempts, toasts } = sendWithRetry(error);
    await assert.rejects(pending, failure => {
      assert.ok(failure instanceof Error);
      assert.match(failure.message, /conflict/i);
      assert.equal(openingFailureMessage(failure, 'Failed'), failure.message);
      assert.ok(!failure.message.includes(signature) && !failure.message.includes(otherSignature));
      return true;
    });
    assert.equal(attempts(), 1);
    assert.deepEqual(toasts, []);
  }
});

test('an inconclusive already-processed account check cannot start a second wallet request', async t => {
  const duplicate = new WalletSendTransactionError('Blockhash expired', new Error('This transaction has already been processed'));
  const sendTransaction = t.mock.fn(async () => { throw duplicate; });
  const checkAccounts = t.mock.fn(async () => false);
  const toasts: string[] = [];
  const { result } = renderHook(() => useWalletTransactions({ sendTransaction } as unknown as WalletContextState, text => toasts.push(text)));
  const send = () => result.current.signAndSendViaConnection(buildTransaction(), {} as Connection, {
    onAlreadyProcessedWithoutSignature: checkAccounts,
  });
  await assert.rejects(result.current.retryAfterBlockhashExpiry(send, 'Approve again', () => true), /already.*processed/i);
  assert.equal(sendTransaction.mock.callCount(), 1);
  assert.equal(checkAccounts.mock.callCount(), 1);
  assert.deepEqual(toasts, []);
});

for (const inner of [
  new PotentiallySubmittedTransactionError(signature, new Error('Blockhash expired')),
  new SubmittedTransactionFailureError(signature, 'BlockhashNotFound'),
]) {
  test(`a wallet adapter preserves ${inner.name} even with generic rejection text`, async () => {
    for (const message of [inner.message, 'Transaction was rejected']) {
      const adapterError = new WalletSendTransactionError(message, inner);
      assert.equal(isUserRejectedError(adapterError), false);
      const { pending, toasts, attempts } = sendWithRetry(adapterError);
      await assert.rejects(pending, error => error === inner);
      assert.equal(isRetryableBlockhashExpiry(adapterError), false);
      assert.equal(attempts(), 1);
      assert.deepEqual(toasts, []);
    }
  });
}

test('a provider failure wrapping a simulation expiry cannot prompt again or supply a signature', async () => {
  for (const message of ['Provider timeout', 'Provider unavailable', 'Failed to fetch', 'Network error']) {
    for (const simulated of ['', signature]) {
      const preflight = new SendTransactionError({ action: 'simulate', signature: simulated, transactionMessage: 'BlockhashNotFound' });
      for (const detail of [preflight, structuredClone(preflight), preflight.message]) {
        const { pending, attempts, toasts } = sendWithRetry(new WalletSendTransactionError(message, detail));
        await assert.rejects(pending, error => {
          const submission = unresolvedSubmission(error);
          assert.equal(submission?.signature, null);
          assert.match(submission.message, /check your wallet activity/i);
          assert.equal(isRetryableBlockhashExpiry(error), false);
          return true;
        });
        assert.equal(attempts(), 1);
        assert.deepEqual(toasts, []);
      }
    }
  }
});

for (const copied of [true, false]) {
  test(`a wallet that ${copied ? 'copies' : 'replaces'} a confirmation expiry preserves the signature without another approval`, async () => {
    const expired = new TransactionExpiredBlockheightExceededError(signature);
    const error = new WalletSendTransactionError(copied ? expired.message : 'Wallet failed', expired);
    const { pending, attempts, toasts } = sendWithRetry(error);
    await assert.rejects(pending, failure => {
      assert.ok(failure instanceof PotentiallySubmittedTransactionError);
      assert.equal(failure.signature, signature);
      assert.equal(failure.cause, expired);
      const warning = openingFailureMessage(failure, 'Failed to open')!;
      assert.ok(warning.includes(expired.message));
      assert.equal(warning.split(signature).length, 2);
      return true;
    });
    assert.equal(attempts(), 1);
    assert.deepEqual(toasts, []);
  });

  test(`a wallet that ${copied ? 'copies' : 'replaces'} the timeout message keeps the original warning once`, async () => {
    const timeout = new PotentiallySubmittedTransactionError(signature, new Error('Transaction confirmation timed out'));
    const { pending, attempts } = sendWithRetry(new WalletSendTransactionError(copied ? timeout.message : 'Wallet failed', timeout));
    await assert.rejects(pending, error => {
      assert.equal(openingFailureMessage(error, 'Failed to open'), timeout.message);
      return error === timeout;
    });
    assert.equal(attempts(), 1);
  });
}

test('a confirmation expiry crossing a wallet message channel prevents another approval without trusting the text as a signature', async () => {
  const { port1, port2 } = new MessageChannel();
  const received = new Promise<Error>(resolve => { port2.onmessage = event => resolve(event.data); });
  port1.postMessage(new TransactionExpiredBlockheightExceededError(signature));
  const expired = await received;
  port1.close();
  port2.close();
  assert.equal('signature' in expired, false);
  for (const error of [
    new WalletSendTransactionError(expired.message, expired),
    new Error('Wallet failed', { cause: expired }),
    new WalletSendTransactionError('Blockhash expired', expired.message),
  ]) {
    const { pending, toasts, attempts } = sendWithRetry(error);
    await assert.rejects(pending, failure => {
      assert.ok(failure instanceof Error);
      assert.equal(failure.message, expired.message);
      assert.equal(failure.cause ?? failure, error);
      assert.equal(openingFailureMessage(failure, 'Failed to open'), expired.message);
      return true;
    });
    assert.equal(attempts(), 1);
    assert.deepEqual(toasts, []);
  }
});

for (const expired of [
  new TransactionExpiredTimeoutError(signature, 30),
  new TransactionExpiredNonceInvalidError(signature),
]) {
  test(`a cloned ${expired.name} takes precedence over a wallet's retry message`, async () => {
    const error = new WalletSendTransactionError('Blockhash expired', structuredClone(expired));
    const { pending, attempts, toasts } = sendWithRetry(error);
    await assert.rejects(pending, failure => {
      assert.ok(failure instanceof Error);
      assert.equal(failure.message, expired.message);
      assert.equal(failure.cause ?? failure, error);
      assert.equal(openingFailureMessage(failure, 'Failed to open'), expired.message);
      return true;
    });
    assert.equal(attempts(), 1);
    assert.deepEqual(toasts, []);
  });
}

test('a signing failure never shows another transaction’s confirmation details when opening a pack', async () => {
  const expired = new TransactionExpiredTimeoutError(signature, 30);
  for (const message of ['Wallet failed', 'User rejected the transaction']) {
    const failure = new WalletSignTransactionError(message, expired);
    const wallet = { signTransaction: async () => { throw failure; } } as unknown as WalletContextState;
    const { result } = renderHook(() => useWalletTransactions(wallet, () => {}));
    await assert.rejects(result.current.sendAndConfirmViaConnection(buildTransaction(), {} as Connection), error => {
      assert.equal(openingFailureMessage(error, 'Failed to open'), message === 'Wallet failed' ? message : null);
      return true;
    });
  }
});

test('a refusal anywhere in the wallet error prevents another approval', async () => {
  const expired = new Error('Blockhash expired');
  for (const failure of [
    Object.assign(new Error('Wallet failed', { cause: expired }), { code: 4001 }),
    new WalletSendTransactionError(expired.message, { code: 4001 }),
    new WalletSendTransactionError(expired.message, { cause: { code: 'ACTION_REJECTED' } }),
    new Error('User rejected the transaction', { cause: expired }),
  ]) {
    const { pending, attempts, toasts } = sendWithRetry(failure);
    await assert.rejects(pending, error => {
      assert.equal(isUserRejectedError(error), true);
      assert.equal(openingFailureMessage(error, 'Failed to open'), null);
      return true;
    });
    assert.equal(attempts(), 1);
    assert.deepEqual(toasts, []);
  }
});

test('a conflicting RPC or simulation failure vetoes an expiry retry even without a second message', async () => {
  for (const detail of [
    { code: 4100 },
    { code: -32097 },
    { data: { err: 'AlreadyProcessed' } },
    { data: { DuplicateInstruction: 0 } },
    { data: { InstructionError: [0, { Custom: 42 }] } },
    { data: { InsufficientFundsForRent: { account_index: 0 } } },
    { data: { ProgramExecutionTemporarilyRestricted: { account_index: 0 } } },
    { transactionError: { InstructionError: [0, { Custom: 42 }] } },
    { transactionMessage: 'Insufficient funds' },
    { simulationError: 'AlreadyProcessed' },
    { simulationError: { InstructionError: [0, { Custom: 42 }] } },
    { simulationError: { code: 4001, message: 'User rejected the transaction' } },
    { simulationError: new Error('Transaction simulation failed: insufficient funds') },
  ]) {
    const { pending, attempts, toasts } = sendWithRetry(new WalletSendTransactionError('Blockhash expired', detail));
    await assert.rejects(pending, error => !isRetryableBlockhashExpiry(error) && !unresolvedSubmission(error)?.signature);
    assert.equal(attempts(), 1);
    assert.deepEqual(toasts, []);
  }
});

test('signing failure wins over an unrelated expiry regardless of adapter field order', async () => {
  const signing = new WalletSignTransactionError('Signing failed');
  const expiry = new TransactionExpiredTimeoutError(signature, 30);
  for (const [error, cause] of [[expiry, signing], [signing, expiry]]) {
    const failure = Object.assign(new WalletSendTransactionError('Wallet failed', error), { cause });
    const { pending, attempts } = sendWithRetry(failure);
    await assert.rejects(pending, classified => {
      assert.equal(openingFailureMessage(classified, 'Failed to open'), signing.message);
      return true;
    });
    assert.equal(attempts(), 1);
  }
});

test('a normalized signing failure preserves the outer signature as a reason to stop only', () => {
  const signing = new WalletSignTransactionError('Blockhash expired');
  const failure = Object.assign(new WalletSendTransactionError('Wallet failed', signing), { data: { signature } });
  const classified = classifySignedTransactionSendError(buildTransaction(), failure);
  assert.equal(isRetryableBlockhashExpiry(failure), false);
  assert.equal(isRetryableBlockhashExpiry(classified), false);
  assert.equal(openingFailureMessage(classified, 'Failed to open'), signing.message);
});

test('a recorded submission outranks a refusal in its bookkeeping error', () => {
  const refusal = new WalletSignTransactionError('User rejected the request');
  const submitted = new PotentiallySubmittedTransactionError(signature, refusal);
  assert.equal(isUserRejectedError(submitted), false);
  assert.equal(openingFailureMessage(submitted, 'Failed to open'), submitted.message);
  assert.equal(classifySignedTransactionSendError(buildTransaction(), submitted), submitted);
});

test('a conflicting wallet timeout never directs the holder to a different transaction', () => {
  const tx = buildTransaction();
  tx.signatures[0] = bs58.decode(signature);
  const other = bs58.encode(new Uint8Array(64).fill(8));
  const timeout = new TransactionExpiredTimeoutError(other, 30);
  for (const inner of [timeout, structuredClone(timeout)]) {
    const failure = new WalletSendTransactionError('Wallet failed', inner);
    const classified = classifySignedTransactionSendError(tx, failure);
    assert.ok(classified instanceof PotentiallySubmittedTransactionError);
    assert.equal(classified.cause, failure);
    assert.equal(classified.signature, signature);
    const warning = openingFailureMessage(classified, 'Failed to open');
    assert.equal(warning, classified.message);
    assert.equal(warning.split(signature).length, 2);
    assert.ok(!warning.includes(other));
  }
});

test('a send-only wallet must agree on one signature before recovery or showing a transaction reference', async () => {
  const other = bs58.encode(new Uint8Array(64).fill(8));
  const timeout = new TransactionExpiredTimeoutError(other, 30);
  for (const nested of [timeout, structuredClone(timeout), new SubmittedTransactionFailureError(other, 'BlockhashNotFound')]) {
    const failure = Object.assign(new WalletSendTransactionError('Blockhash expired', nested), {
      data: { signature: bs58.decode(signature) },
    });
    const { pending, attempts, toasts } = sendWithRetry(failure);
    await assert.rejects(pending, error => {
      assert.ok(error instanceof Error);
      assert.equal(error.cause, failure);
      assert.equal(isRetryableBlockhashExpiry(error), false);
      assert.match(error.message, /conflicting/i);
      assert.equal(openingFailureMessage(error, 'Failed'), error.message);
      assert.ok(!error.message.includes(signature) && !error.message.includes(other));
      return true;
    });
    assert.equal(attempts(), 1);
    assert.deepEqual(toasts, []);
  }
});

test('conflicting signatures cannot fall through to already-processed account recovery', async () => {
  const other = bs58.encode(new Uint8Array(64).fill(8));
  const failure = Object.assign(new WalletSendTransactionError('Already been processed', { signature }), {
    data: { signature: other },
  });
  let lookups = 0;
  const connection = {
    async getSignatureStatus() {
      lookups++;
      return { context: { slot: 1 }, value: { slot: 1, confirmations: 1, err: null, confirmationStatus: 'confirmed' } };
    },
  } as unknown as Connection;
  await assert.rejects(recoverConnectionSendError(buildTransaction(), connection, failure, {
    onAlreadyProcessedWithoutSignature: async () => { lookups++; return true; },
  }), /conflicting/i);
  assert.equal(lookups, 0);
});

test('a wallet warning that names another transaction cannot endorse either signature', () => {
  const other = bs58.encode(new Uint8Array(64).fill(8));
  const failure = Object.assign(new WalletSendTransactionError(`Wallet failed, see signature ${other}`, new Error('Invalid params')), {
    data: { signature },
  });
  const warning = openingFailureMessage(classifySignedTransactionSendError(buildTransaction(), failure), 'Failed to open')!;
  assert.match(warning, /conflicting/i);
  assert.ok(!warning.includes(signature) && !warning.includes(other));
});

test('a structured duplicate checks expected accounts only for a send failure', async t => {
  const rpc = { code: -32002, data: { err: 'AlreadyProcessed' } };
  const check = t.mock.fn(async () => true);
  const recover = (error: unknown) => recoverConnectionSendError(buildTransaction(), {} as Connection, error, {
    onAlreadyProcessedWithoutSignature: check,
  }, 'wallet-send');
  assert.equal(await recover(new WalletSendTransactionError('Wallet failed', rpc)), null);
  assert.equal(check.mock.callCount(), 1);
  await assert.rejects(recover(new WalletSendTransactionError('Wallet failed', { simulationError: rpc })));
  assert.equal(check.mock.callCount(), 1);
});

test('simulation-only duplicate details cannot trigger account or signature recovery', async () => {
  const simulationError = new SendTransactionError({
    action: 'simulate', signature: '', transactionMessage: 'This transaction has already been processed',
  });
  const failure = Object.assign(new WalletSendTransactionError('Wallet failed', simulationError), {
    simulationError, data: { signature },
  });
  let polls = 0;
  const connection = {
    async getSignatureStatus() {
      polls++;
      return { context: { slot: 1 }, value: { slot: 1, confirmations: 1, err: null, confirmationStatus: 'confirmed' } };
    },
  } as unknown as Connection;
  await assert.rejects(recoverConnectionSendError(buildTransaction(), connection, failure), error => error === failure);
  assert.equal(polls, 0);
});

test('a confirmed preflight rejection stays deterministic when the adapter copies or replaces it', () => {
  const preflight = new SendTransactionError({
    action: 'simulate', signature: '', transactionMessage: 'BlockhashNotFound',
  });
  for (const message of [preflight.message, 'Wallet failed']) {
    const failure = Object.assign(new WalletSendTransactionError(message, preflight), { data: { signature } });
    assert.equal(classifySignedTransactionSendError(buildTransaction(), failure), failure);
    assert.equal(isRetryableBlockhashExpiry(failure), false);
  }
});

test('matching wallet signatures deduplicate across encodings, and the local payer wins a conflict', () => {
  const tx = buildTransaction();
  const timeout = new TransactionExpiredTimeoutError(signature, 30);
  const failure = Object.assign(new WalletSendTransactionError('Wallet failed', timeout), {
    data: { signature: bs58.decode(signature) },
  });
  const matching = classifySignedTransactionSendError(tx, failure);
  assert.ok(matching instanceof PotentiallySubmittedTransactionError);
  assert.equal(matching.signature, signature);

  const other = bs58.encode(new Uint8Array(64).fill(8));
  failure.data.signature = bs58.decode(other);
  tx.signatures[0] = new Uint8Array(64).fill(9);
  const local = bs58.encode(tx.signatures[0]);
  const classified = classifySignedTransactionSendError(tx, failure);
  assert.ok(classified instanceof PotentiallySubmittedTransactionError);
  assert.equal(classified.signature, local);
  assert.ok(classified.message.includes(local));
  assert.ok(!classified.message.includes(other) && !classified.message.includes(signature));
});

test('submission detection follows mixed causes and wallet errors without looping on cycles', async () => {
  const wrapper = new WalletSendTransactionError('Blockhash expired');
  wrapper.error = wrapper;
  wrapper.cause = wrapper;
  assert.equal(isRetryableBlockhashExpiry(classifySignedTransactionSendError(buildTransaction(), wrapper)), true);
  assert.equal(openingFailureMessage(wrapper, 'Failed to open'), wrapper.message);
  const inner = new PotentiallySubmittedTransactionError(signature, new Error('Blockhash expired'));
  wrapper.error = new Error('Wallet failed', { cause: new WalletSendTransactionError('Send failed', inner) });
  const classified = classifySignedTransactionSendError(buildTransaction(), wrapper);
  assert.equal(isRetryableBlockhashExpiry(classified), false);
  assert.equal(openingFailureMessage(classified, 'Failed to open'), inner.message);
  const { pending, attempts } = sendWithRetry(wrapper);
  await assert.rejects(pending, error => error === inner);
  assert.equal(attempts(), 1);
});

test('a signature preserved in wallet error data blocks a retry even if the error lost its class', async () => {
  for (const value of [signature, bs58.decode(signature)]) {
    const error = Object.assign(new Error('Blockhash expired'), { data: { signature: value } });
    const classified = classifySignedTransactionSendError(buildTransaction(), error);
    assert.equal(isRetryableBlockhashExpiry(classified), false);
    const warning = openingFailureMessage(classified, 'Failed to open')!;
    assert.match(warning, /Blockhash expired/);
    assert.equal(warning.split(signature).length, 2);
    const { pending, attempts } = sendWithRetry(error);
    await assert.rejects(pending, failure =>
      failure instanceof PotentiallySubmittedTransactionError && failure.signature === signature);
    assert.equal(attempts(), 1);
  }
});

test('simulation details can block another approval without supplying a transaction to track', async () => {
  const simulation = new WalletSendTransactionError('Simulation failed', {
    data: { cause: new TransactionExpiredTimeoutError(signature, 30) },
  });
  const timeout = new TransactionExpiredTimeoutError(signature, 30);
  for (const details of [
    { simulationError: simulation },
    { simulationError: timeout, cause: timeout },
    { simulationError: { data: timeout }, cause: timeout },
  ]) {
    const error = Object.assign(new Error('Blockhash expired'), details);
    const { pending, attempts, toasts } = sendWithRetry(error);
    await assert.rejects(pending, failure => failure === error);
    assert.equal(attempts(), 1);
    assert.deepEqual(toasts, []);
    assert.equal(openingFailureMessage(error, 'Failed to open'), error.message);
  }
});

test('a simulation signature cannot replace a separate wallet submission', async () => {
  const submitted = new PotentiallySubmittedTransactionError(signature, new Error('Confirmation timed out'));
  const other = new TransactionExpiredTimeoutError(bs58.encode(new Uint8Array(64).fill(4)), 30);
  const error = Object.assign(new Error('Blockhash expired'), { simulationError: other, data: { error: submitted } });
  const { pending, attempts } = sendWithRetry(error);
  await assert.rejects(pending, failure => failure === submitted);
  assert.equal(attempts(), 1);
  assert.equal(openingFailureMessage(classifySignedTransactionSendError(buildTransaction(), error), 'Failed to open'), submitted.message);
});

test('SDK confirmation errors keep diagnostics in the cause and show wallet guidance after cloning', async () => {
  const status = new SendTransactionError({
    action: 'simulate', signature, transactionMessage: 'Status: ({"err":"BlockhashNotFound"})',
  });
  for (const [outer, inner] of [
    ['Blockhash expired', status],
    ['Simulation failed', status],
    ['Blockhash expired', structuredClone(status)],
    ['Simulation failed', structuredClone(status)],
  ] as const) {
    const error = new WalletSendTransactionError(outer, inner);
    const { pending, attempts, toasts } = sendWithRetry(error);
    await assert.rejects(pending, failure => {
      if (inner === status) {
        assert.ok(failure instanceof PotentiallySubmittedTransactionError);
        assert.equal(failure.signature, signature);
      } else {
        assert.ok(failure instanceof Error);
        assert.equal(failure.cause, error);
        assert.equal('signature' in failure, false);
        assert.match(failure.message, /check your wallet activity/i);
      }
      const warning = unresolvedSubmission(failure);
      assert.ok(warning);
      assert.equal(warning.signature, inner === status ? signature : null);
      assert.doesNotMatch(warning.message, /simulation failed|Status:|getLogs|SendTransactionError/i);
      assert.equal(openingFailureMessage(failure, 'Failed to open'), warning.message);
      return true;
    });
    assert.equal(attempts(), 1);
    assert.deepEqual(toasts, []);
  }
});

test('a locally signed transaction can retry a definitive RPC preflight expiry', async () => {
  const expired = new SendTransactionError({
    action: 'simulate', signature: '', transactionMessage: 'BlockhashNotFound', logs: [],
  });
  let sends = 0;
  const connection = {
    async sendRawTransaction() {
      if (++sends === 1) throw expired;
      return signature;
    },
  } as unknown as Connection;
  const wallet = {
    async signTransaction(tx: VersionedTransaction) {
      tx.signatures[0] = bs58.decode(signature);
      return tx;
    },
  } as unknown as WalletContextState;
  const { result } = renderHook(() => useWalletTransactions(wallet, () => {}));
  const send = () => result.current.signAndSendViaConnection(buildTransaction(), connection);
  assert.equal(await result.current.retryAfterBlockhashExpiry(send, 'Please approve again', () => true), signature);
  assert.equal(sends, 2);
});

test('untimed signed sends confirm the signature that was broadcast even if the RPC replies with another one', async () => {
  const wallet = {
    async signTransaction(tx: VersionedTransaction) {
      tx.signatures[0] = bs58.decode(signature);
      return tx;
    },
  } as unknown as WalletContextState;
  const polled: string[] = [];
  const connection = {
    async sendRawTransaction(bytes: Uint8Array) {
      assert.equal(bs58.encode(VersionedTransaction.deserialize(bytes).signatures[0]), signature);
      return otherSignature;
    },
    async getSignatureStatus(key: string) {
      polled.push(key);
      return { context: { slot: 1 }, value: { slot: 1, confirmations: 1, err: null, confirmationStatus: 'confirmed' } };
    },
  } as unknown as Connection;
  const { result } = renderHook(() => useWalletTransactions(wallet, () => {}));
  assert.equal(await result.current.sendAndConfirmViaConnection(buildTransaction(), connection), signature);
  assert.equal(await result.current.sendAndConfirmMintViaConnection(buildTransaction(), connection), false);
  assert.deepEqual(polled, [signature, signature]);
});

test('a send-only wallet cannot contradict an in-place signature on return or in an error', async t => {
  for (const response of [
    otherSignature,
    new WalletSendTransactionError('Already processed', { signature: otherSignature }),
    new WalletSendTransactionError('Blockhash expired', structuredClone(new TransactionExpiredTimeoutError(otherSignature, 30))),
  ]) {
    const sendTransaction = t.mock.fn(async (tx: VersionedTransaction) => {
      tx.signatures[0] = bs58.decode(signature);
      if (typeof response === 'string') return response;
      throw response;
    });
    const getSignatureStatus = t.mock.fn(async () => ({
      context: { slot: 1 }, value: { slot: 1, confirmations: 1, err: null, confirmationStatus: 'confirmed' },
    }));
    const checkAccounts = t.mock.fn(async () => true);
    const wallet = { sendTransaction } as unknown as WalletContextState;
    const { result } = renderHook(() => useWalletTransactions(wallet, assert.fail));
    const send = () => result.current.sendAndConfirmViaConnection(buildTransaction(), { getSignatureStatus } as unknown as Connection, {
      onAlreadyProcessedWithoutSignature: checkAccounts,
    });
    await assert.rejects(result.current.retryAfterBlockhashExpiry(send, 'Approve again', () => true), error => {
      const warning = unresolvedSubmission(error);
      assert.equal(warning?.signature, null);
      assert.match(warning.message, /conflicting/i);
      assert.ok(!warning.message.includes(signature) && !warning.message.includes(otherSignature));
      return true;
    });
    assert.equal(sendTransaction.mock.callCount(), 1);
    assert.equal(getSignatureStatus.mock.callCount(), 0);
    assert.equal(checkAccounts.mock.callCount(), 0);
  }
});

test('a send-only wallet can supply the same signature in place and in its response', async () => {
  const wallet = {
    async sendTransaction(tx: VersionedTransaction) {
      tx.signatures[0] = bs58.decode(signature);
      return signature;
    },
  } as unknown as WalletContextState;
  const { result } = renderHook(() => useWalletTransactions(wallet, assert.fail));
  assert.equal(await result.current.signAndSendViaConnection(buildTransaction(), {} as Connection), signature);
});

test('an empty wallet response never counts as account recovery', async () => {
  const wallet = { sendTransaction: async () => '' } as unknown as WalletContextState;
  const { result } = renderHook(() => useWalletTransactions(wallet, () => {}));
  await assert.rejects(result.current.sendAndConfirmMintViaConnection(buildTransaction(), {} as Connection), /valid signature/);
  await assert.rejects(result.current.sendAndConfirmViaConnection(buildTransaction(), {} as Connection), /valid signature/);
});

test('an error chain too deep to inspect cannot trigger a retry', async () => {
  let wrapped: Error = new PotentiallySubmittedTransactionError(signature, new Error('Blockhash expired'));
  for (let i = 0; i < 100; i++) wrapped = new WalletSendTransactionError(wrapped.message, wrapped);
  const { pending, toasts, attempts } = sendWithRetry(wrapped);
  await assert.rejects(pending, error => error instanceof Error && error.cause === wrapped && /uncertain/.test(error.message));
  assert.equal(isRetryableBlockhashExpiry(wrapped), false);
  assert.equal(attempts(), 1);
  assert.deepEqual(toasts, []);
});

test('an expiry cannot start recovery while a sibling signing failure is too deep to inspect', async () => {
  let cause: Error = new WalletSignTransactionError('User rejected the request');
  for (let depth = 0; depth < 40; depth++) cause = new Error('Wallet failed', { cause });
  const timeout = new TransactionExpiredTimeoutError(signature, 30);
  const failure = Object.assign(new WalletSendTransactionError('Blockhash expired', timeout), { cause });
  const { pending, attempts, toasts } = sendWithRetry(failure);
  await assert.rejects(pending, error => error instanceof Error && error.cause === failure && /uncertain/.test(error.message));
  assert.equal(attempts(), 1);
  assert.deepEqual(toasts, []);
});

test('a wallet reporting an expired blockhash before submission prompts once more', async () => {
  const preflight = new SendTransactionError({
    action: 'simulate', signature: '', transactionMessage: 'BlockhashNotFound', logs: [],
  });
  const simulation = Object.assign(new Error('Blockhash expired'), { simulationError: 'BlockhashNotFound' });
  const rpc = Object.assign(new Error('Blockhash expired'), { code: -32002, data: { err: 'BlockhashNotFound' } });
  for (const expired of [new Error('Blockhash expired'), preflight, structuredClone(preflight), simulation, rpc]) {
    const { pending, toasts, attempts } = sendWithRetry(new WalletSendTransactionError(expired.message, expired));
    assert.equal(await pending, signature);
    assert.equal(attempts(), 2);
    assert.deepEqual(toasts, ['Please approve again']);
  }
});
