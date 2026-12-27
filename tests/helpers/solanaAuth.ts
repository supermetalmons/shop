import type { GetProfileStateResponse, ReconcileProfileStateResponse, DeliveryOrderSummary } from '../../src/types.ts';
import type { SolanaAuthRuntime, SolanaAuthWalletState } from '../../src/lib/solanaAuthController.ts';
import type { StaffWalletSession } from '../../src/lib/staffWalletSession.ts';

export const WALLET_A = '11111111111111111111111111111111';
export const WALLET_B = 'So11111111111111111111111111111111111111112';

export function deferred<T>() {
  return Promise.withResolvers<T>();
}

export function shipment(deliveryId: number, status = 'processing'): DeliveryOrderSummary {
  return { dropId: 'drop', deliveryId, status, items: [] };
}

export function readyState(
  wallet: string,
  shipments: DeliveryOrderSummary[] = [],
  email = 'owner@example.com',
): GetProfileStateResponse {
  return {
    responseMode: 'profile-state',
    sessionWallet: wallet,
    profile: { status: 'ready', value: { wallet, email } },
    shipments: { status: 'ready', value: shipments },
    nextCursor: null,
  };
}

export function emptyState(): GetProfileStateResponse {
  return {
    responseMode: 'profile-state',
    sessionWallet: null,
    profile: null,
    shipments: null,
    nextCursor: null,
  };
}

export class RuntimeHarness {
  uid: string | null = 'auth-a';
  staffSession: StaffWalletSession | null = null;
  anonymousUidCounter = 0;
  nowMs = 1_000;
  visible = true;
  signOutCalls = 0;
  loadCalls = 0;
  reconcileCalls = 0;
  authenticateCalls = 0;
  nextState: GetProfileStateResponse = readyState(WALLET_A, [shipment(1)]);
  loadImpl: () => Promise<GetProfileStateResponse> = async () => this.nextState;
  reconcileImpl: () => Promise<ReconcileProfileStateResponse> = async () => ({ mergedStripeDeliveryOrders: 0 });
  signOutImpl: () => Promise<void> = async () => {
    this.nextState = emptyState();
    this.emitAuthSubject(null);
  };
  authenticateImpl: (wallet: string) => Promise<{ wallet: string }> = async (wallet) => {
    this.nextState = readyState(wallet);
    return { wallet };
  };
  authSubjectListeners = new Set<(uid: string | null, reason?: 'credential-expired' | 'session-renewed') => void>();
  refreshListeners = new Set<() => void>();
  nextTimerId = 1;
  timers = new Map<number, { at: number; callback: () => void; delay: number }>();

  runtime: SolanaAuthRuntime = {
    currentAuthSubject: () => this.uid,
    subscribeAuthSubject: (listener) => {
      this.authSubjectListeners.add(listener);
      return () => this.authSubjectListeners.delete(listener);
    },
    ensureAuthenticated: async () => {
      if (!this.uid) {
        this.anonymousUidCounter += 1;
        this.emitAuthSubject(`auth-anonymous-${this.anonymousUidCounter}`);
      }
      return this.uid!;
    },
    loadProfileState: async () => {
      this.loadCalls += 1;
      return this.loadImpl();
    },
    reconcileProfileState: async () => {
      this.reconcileCalls += 1;
      return this.reconcileImpl();
    },
    authenticateWallet: async (wallet) => {
      this.authenticateCalls += 1;
      return this.authenticateImpl(wallet);
    },
    signOut: async () => {
      this.signOutCalls += 1;
      await this.signOutImpl();
    },
    subscribeRefreshEvents: (listener) => {
      this.refreshListeners.add(listener);
      return () => this.refreshListeners.delete(listener);
    },
    isPageVisible: () => this.visible,
    now: () => this.nowMs,
    setTimer: (callback, delay) => {
      const id = this.nextTimerId++;
      this.timers.set(id, { at: this.nowMs + delay, callback, delay });
      return id;
    },
    clearTimer: (timer) => {
      if (typeof timer === 'number') this.timers.delete(timer);
    },
    currentStaffSession: () => this.staffSession,
    installStaffSession: async (session, expectedToken, isCurrent) => {
      if (isCurrent && !isCurrent()) return null;
      if ((this.staffSession?.token || null) !== expectedToken) return this.staffSession;
      this.staffSession = session;
      this.emitAuthSubject(session.wallet);
      return session;
    },
  };

  emitAuthSubject(uid: string | null, reason?: 'credential-expired' | 'session-renewed') {
    this.uid = uid;
    this.authSubjectListeners.forEach((listener) => listener(uid, reason));
  }

  emitRefresh() {
    this.refreshListeners.forEach((listener) => listener());
  }

  advance(ms: number) {
    const target = this.nowMs + ms;
    while (true) {
      const due = [...this.timers.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort((left, right) => left[1].at - right[1].at)[0];
      if (!due) break;
      const [id, timer] = due;
      this.timers.delete(id);
      this.nowMs = timer.at;
      timer.callback();
    }
    this.nowMs = target;
  }

  timerDelays() {
    return [...this.timers.values()].map((timer) => timer.delay);
  }
}

export function walletState(wallet: string | null): SolanaAuthWalletState {
  return {
    connected: Boolean(wallet),
    publicKey: wallet ? { toBase58: () => wallet } : null,
    signMessage: async () => new Uint8Array(64),
  };
}
