import { useCallback, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import type { WalletContextState } from '@solana/wallet-adapter-react';
import { isStandardAdapter, preparedWallet, V0_UNSUPPORTED } from './preparedWallet';
import { RECEIPT_TRANSFER_WALLET_CHANGED_MESSAGE, RECEIPT_TRANSFER_WALLET_UNSUPPORTED_MESSAGE } from './transactionSupport';
import { useCommerceModals } from './useCommerceModals';
import { usePreparedTransactionState } from './usePreparedTransactionState';
import { useReceiptOperationState } from './useReceiptOperationState';

function useSignerSnapshot(wallet: WalletContextState) {
  const adapter = wallet.wallet?.adapter ?? null;
  const address = adapter?.publicKey?.toBase58() ?? null;
  const method = adapter ? preparedWallet(wallet).method : 'unavailable';
  const revision = useRef(0);
  const subscribe = useCallback((notify: () => void) => {
    if (!adapter) return () => {};
    let lastAddress = address;
    let lastMethod = method;
    const changed = () => {
      const nextAddress = adapter.publicKey?.toBase58() ?? null;
      const nextMethod = preparedWallet(wallet).method;
      if (lastAddress === nextAddress && lastMethod === nextMethod) return;
      lastAddress = nextAddress;
      lastMethod = nextMethod;
      revision.current++;
      notify();
    };
    const unsubscribe = isStandardAdapter(adapter) ? adapter.wallet.features['standard:events'].on('change', changed) : null;
    adapter.on?.('connect', changed);
    adapter.on?.('disconnect', changed);
    changed();
    return () => {
      unsubscribe?.();
      adapter.off?.('connect', changed);
      adapter.off?.('disconnect', changed);
    };
  }, [adapter, address, method, wallet]);
  const read = () => revision.current;
  const value = useSyncExternalStore(subscribe, read, read);
  return { adapter, method, revision: value, isCurrent: () => value === revision.current };
}

function useCommerceSigner(
  wallet: WalletContextState,
  connectedWallet: string | undefined,
  onChange: (previous: string | null) => void,
) {
  const address = connectedWallet ?? null;
  const { adapter, method, revision, isCurrent: revisionCurrent } = useSignerSnapshot(wallet);
  const receiptSigningSupported = method === 'sign';
  const connectedWalletRef = useRef(address);
  const identityRef = useRef({ adapter, method, revision });

  useLayoutEffect(() => {
    const previous = connectedWalletRef.current;
    const identity = identityRef.current;
    if (previous === address && identity.adapter === adapter) {
      if (identity.method === method && identity.revision === revision) return;
      // The adapter event can render before the provider commits the new address.
      if ((adapter?.publicKey?.toBase58() ?? null) !== address) return;
    }
    connectedWalletRef.current = address;
    identityRef.current = { adapter, method, revision };
    onChange(previous);
  });

  function captureSignerIdentity() {
    const identity = identityRef.current;
    return () => identity === identityRef.current && revisionCurrent();
  }

  function signingSupportCurrent() {
    const live = preparedWallet(wallet);
    return revisionCurrent() && identityRef.current.adapter === adapter && identityRef.current.method === method &&
      live.adapter === adapter && live.method === method;
  }

  function canSignReceipts() {
    return receiptSigningSupported && signingSupportCurrent();
  }

  function matchesAccount(expectedWallet: string) {
    return connectedWalletRef.current === expectedWallet && identityRef.current.adapter === adapter &&
      adapter?.publicKey?.toBase58() === expectedWallet;
  }

  function matchesWallet(expectedWallet: string) {
    return matchesAccount(expectedWallet) && canSignReceipts();
  }

  function captureSigner(expectedWallet: string, kind: 'receipt' | 'admin-pack') {
    const isCurrent = captureSignerIdentity();
    const isWalletCurrent = () => isCurrent() && matchesAccount(expectedWallet);
    function assertWalletCurrent() {
      if (!isWalletCurrent() || !signingSupportCurrent()) {
        throw new Error(kind === 'receipt'
          ? RECEIPT_TRANSFER_WALLET_CHANGED_MESSAGE
          : 'The connected wallet changed. Start Admin IRL Redeem again.');
      }
      if (kind === 'receipt' && !receiptSigningSupported) throw new Error(RECEIPT_TRANSFER_WALLET_UNSUPPORTED_MESSAGE);
      if (method === 'unavailable') throw new Error(V0_UNSUPPORTED);
    }
    return { isWalletCurrent, assertWalletCurrent };
  }

  return { connectedWalletRef, captureSignerIdentity, signer: { matchesWallet, captureSigner, receiptSigningSupported, canSignReceipts } };
}

type CommerceSessionOptions = Parameters<typeof useCommerceModals>[0] & {
  wallet: WalletContextState;
  connectedWallet: string | undefined;
};

export function useCommerceSession({ wallet, connectedWallet, claimDeepLinkCode, navigate }: CommerceSessionOptions) {
  const receiptState = useReceiptOperationState(connectedWallet);
  const modals = useCommerceModals({ claimDeepLinkCode, navigate });
  const { connectedWalletRef, captureSignerIdentity, signer } = useCommerceSigner(wallet, connectedWallet, previous => {
    modals.resetReceiptTransfer();
    if (previous) receiptState.rebaseReceiptOperations(previous);
  });
  const prepared = usePreparedTransactionState(connectedWallet, connectedWalletRef);
  const deliveryAttempt = useRef(0);

  function captureClaimPresentation() {
    const sameDialog = modals.captureClaimIntent();
    const sameSigner = captureSignerIdentity();
    return () => sameDialog() && sameSigner();
  }

  function beginDeliveryAction() {
    const attempt = ++deliveryAttempt.current;
    const sameDialog = modals.captureDeliveryIntent();
    const sameSigner = captureSignerIdentity();
    return () => attempt === deliveryAttempt.current && sameDialog() && sameSigner();
  }

  return { connectedWalletRef, signer, modals, prepared, receiptState, captureClaimPresentation, beginDeliveryAction };
}

export type CommerceSession = ReturnType<typeof useCommerceSession>;
