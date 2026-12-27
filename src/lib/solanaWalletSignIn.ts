import { isRetryableApiError, retryWithBackoff } from './apiErrors';
import type { StaffWalletChallenge, StaffWalletSession } from './staffWalletSession';

export type SolanaSignInRuntime = {
  currentAuthSubject: () => string | null;
  signInDomain?: () => string;
  now: () => number;
  authenticateWallet: (wallet: string, message: string, signature: Uint8Array) => Promise<{ wallet: string }>;
  isStaffWallet?: (wallet: string) => boolean;
  createStaffChallenge?: (wallet: string) => Promise<StaffWalletChallenge>;
  authenticateStaffWallet?: (challengeId: string, signature: Uint8Array) => Promise<StaffWalletSession>;
  currentStaffSession?: () => StaffWalletSession | null;
  installStaffSession?: (
    session: StaffWalletSession,
    expectedToken: string | null,
    isCurrent?: () => boolean,
  ) => Promise<StaffWalletSession | null>;
};

type SignMessage = (message: Uint8Array) => Promise<Uint8Array>;
type SignedMessage = { wallet: string; subject: string; createdAt: number; message: string; signature: Uint8Array };
type Attempt = { wallet: string; subject: string | null; isCurrent: () => boolean };

const exchanges = new Map<string, Promise<void>>();
const REUSE_WINDOW_MS = 120_000;

function inSubjectOrder<T>(subject: string, operation: () => Promise<T>): Promise<T> {
  const previous = exchanges.get(subject) ?? Promise.resolve();
  const result = previous.then(operation);
  const tail = result.then(() => undefined, () => undefined);
  exchanges.set(subject, tail);
  void tail.then(() => {
    if (exchanges.get(subject) === tail) exchanges.delete(subject);
  });
  return result;
}

export function walletChangedError() {
  return Object.assign(new Error('Wallet changed during sign-in. Please try again.'), { code: 'wallet-changed' });
}

function identityChangedError() {
  return Object.assign(new Error('Authentication changed during sign-in. Please try again.'), { code: 'auth-user-changed' });
}

function requireWallet(actual: string, expected: string) {
  if (actual !== expected) throw new Error('Wallet session response did not match the connected wallet');
}

export function createSolanaWalletSignIn(runtime: SolanaSignInRuntime) {
  let cached: SignedMessage | null = null;

  function check(attempt: Attempt, requireSubject = true) {
    if (requireSubject && (!attempt.subject || runtime.currentAuthSubject() !== attempt.subject)) throw identityChangedError();
    if (!attempt.isCurrent()) throw walletChangedError();
  }

  async function signInStaff(attempt: Attempt, signMessage: SignMessage) {
    if (!runtime.createStaffChallenge || !runtime.authenticateStaffWallet ||
      !runtime.currentStaffSession || !runtime.installStaffSession) {
      throw new Error('Staff wallet authentication is unavailable.');
    }
    const { wallet } = attempt;
    const startingToken = runtime.currentStaffSession()?.token || null;
    attempt.subject = wallet;
    check(attempt, false);
    const challenge = await runtime.createStaffChallenge(wallet);
    check(attempt, false);
    const signature = await signMessage(new TextEncoder().encode(challenge.message));
    check(attempt, false);
    const exchanged = await runtime.authenticateStaffWallet(challenge.challengeId, signature);
    check(attempt, false);
    requireWallet(exchanged.wallet, wallet);
    const installed = await runtime.installStaffSession(exchanged, startingToken, attempt.isCurrent);
    check(attempt, false);
    if (!installed || installed.wallet !== wallet) throw identityChangedError();
    check(attempt);
    return wallet;
  }

  async function authenticate(attempt: Attempt, signMessage: SignMessage, ensureSubject: () => Promise<string>) {
    const { wallet } = attempt;
    if (runtime.isStaffWallet?.(wallet)) return signInStaff(attempt, signMessage);

    const subject = await ensureSubject();
    attempt.subject = subject;
    check(attempt);
    const now = runtime.now();
    if (!cached || cached.wallet !== wallet || cached.subject !== subject || now - cached.createdAt > REUSE_WINDOW_MS) {
      const domain = runtime.signInDomain?.() || 'mons.shop';
      const message = `Sign in to mons.shop as ${wallet}\nDomain: ${domain}\nTimestamp: ${new Date(now).toISOString()}\nSession: ${subject}`;
      const signature = await signMessage(new TextEncoder().encode(message));
      check(attempt);
      cached = { wallet, subject, createdAt: now, message, signature };
    }
    const { message, signature } = cached;
    const session = await retryWithBackoff(
      () => inSubjectOrder(subject, async () => {
        check(attempt);
        const response = await runtime.authenticateWallet(wallet, message, signature);
        check(attempt);
        return response;
      }),
      {
        maxAttempts: 4, baseDelayMs: 400, maxDelayMs: 4_000, jitterRatio: 0.2,
        shouldRetry(error) {
          check(attempt);
          return isRetryableApiError(error);
        },
      },
    );
    check(attempt);
    requireWallet(session.wallet, wallet);
    return subject;
  }

  return { authenticate, check, clear: () => { cached = null; } };
}
