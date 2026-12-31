import { useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { ethereumExplorerTransaction } from '../../shared/ethereum/network';
import type { TarotRequest } from '../../shared/ethereum/tarot';
import { createTarotClaimController } from './tarotClaimController';
import { browserTarotClaimRuntime } from './tarotClaimRuntime';
import type { EthereumWallet } from './useEthereumWallet';
import { captureEthereumWalletActionConfig, ethereumWalletActionChanged, useEthereumWalletAction } from './useEthereumWalletAction';

const CLAIMS_UNAVAILABLE = 'Tarot claims are unavailable.';

export function useTarotClaim(request: TarotRequest, wallet: EthereumWallet, suspended = false) {
  const latest = useRef(wallet);
  latest.current = wallet;
  const controller = useMemo(() => createTarotClaimController(request, browserTarotClaimRuntime(request, () => latest.current)),
    [request.code, request.testnet, request.tokenId]);
  const { status, loading, coolingDown, pending, feedback, error, backend } =
    useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const awaitingClaim = Boolean(pending && !pending.settled);
  useLayoutEffect(() => controller.setSuspended(suspended), [controller, suspended]);
  useLayoutEffect(() => controller.attach(), [controller]);
  useEffect(() => controller.providerChanged(), [controller, wallet.provider, wallet.providerAvailability, backend.formVisible, backend.pending]);

  const action = useEthereumWalletAction({
    wallet, config: status?.config, blocked: Boolean(awaitingClaim || status?.claimed || coolingDown || backend.pending), suspended,
    loadError: !status ? error : null,
  }, {
    canStart: () => Boolean(status && !loading && !coolingDown),
    capture: () => {
      controller.beginWallet();
      return { data: controller };
    },
    isCurrent: attempt => attempt === controller,
    validate: (attempt, options) => captureEthereumWalletActionConfig(attempt, options.config,
      'This Tarot drop changed. Please reload and try again.', CLAIMS_UNAVAILABLE) ||
      (ethereumWalletActionChanged(attempt, options.wallet) ? 'Your Ethereum wallet changed. Please try again.' : null),
    ready: () => Boolean(status && !status.claimed),
    submit: controller.submit,
    connectionError: 'Unable to connect your Ethereum wallet. Please try again.',
  });
  useLayoutEffect(() => controller.setConnecting(action.connecting), [controller, action.connecting]);

  const actionError = status?.config.enabled && action.error === CLAIMS_UNAVAILABLE ? null : action.error;
  const claimError = !status?.claimed && feedback ? feedback.error || actionError : null;
  return { status, loading, coolingDown, error: error || actionError || wallet.error, claimError,
    claim: () => controller.claim(action.start), cancel: action.cancel, connecting: action.connecting || backend.discovering,
    pending: !status?.claimed && (awaitingClaim || action.pending || backend.pending || backend.discovering),
    submitted: !status?.claimed && (backend.pending || Boolean(awaitingClaim && (!action.pending || pending?.transactionHash !== null))),
    recipientForm: backend.formVisible, closeRecipient: controller.closeRecipient, recipient: backend.recipient, setRecipient: controller.setRecipient,
    recipientValid: backend.recipientValid, submitRecipient: controller.submitRecipient, recipientError: backend.error,
    submitPasskey: backend.submitPasskey, resumePasskey: backend.resumePasskey, reauthenticationWallet: backend.reauthenticationWallet,
    walletProgress: backend.walletProgress, passkeyAvailable: backend.passkeyAvailable, claimedPasskeyWallet: backend.claimedPasskeyWallet,
    backendPending: backend.pending,
    transactionUrl: backend.transactionHash && status ? ethereumExplorerTransaction(status.config, backend.transactionHash) : null,
    refresh: controller.refresh };
}
