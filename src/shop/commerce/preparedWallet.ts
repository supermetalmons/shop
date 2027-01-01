import type { Adapter, SignerWalletAdapterProps, StandardWalletAdapter } from '@solana/wallet-adapter-base';
import type { WalletContextState } from '@solana/wallet-adapter-react';
import { canSignReceiptTransferTransaction } from '../../lib/receiptTransfer';

const sign = 'solana:signTransaction';
const send = 'solana:signAndSendTransaction';

export const SEPARATE_SIGNING_REQUIRED = 'Use a wallet that can sign Solana v0 transactions separately.';
export const V0_UNSUPPORTED = 'This wallet cannot approve Solana v0 transactions.';

export function isStandardAdapter(adapter: Adapter): adapter is StandardWalletAdapter {
  return 'standard' in adapter && adapter.standard === true;
}

function hasSigner(adapter: Adapter): adapter is Adapter & Pick<SignerWalletAdapterProps, 'signTransaction'> {
  return 'signTransaction' in adapter && typeof adapter.signTransaction === 'function';
}

export function preparedWallet(wallet: WalletContextState) {
  const adapter = wallet.wallet?.adapter ?? null;
  const signer = adapter && hasSigner(adapter) ? adapter : null;

  if (adapter && isStandardAdapter(adapter)) {
    const { accounts, features } = adapter.wallet;
    const account = accounts[0];
    if (!account || account.address !== adapter.publicKey?.toBase58()) return { adapter, method: 'unavailable' } as const;

    // Wallet Standard reports versions per feature. The adapter's aggregate prefers sign-and-send.
    if (signer && account.features.includes(sign) && sign in features) {
      const feature = features[sign];
      if (typeof feature?.signTransaction === 'function' && feature.supportedTransactionVersions?.includes(0)) {
        return { adapter, method: 'sign', signTransaction: wallet.signTransaction ?? signer.signTransaction.bind(signer) } as const;
      }
    }
    if (account.features.includes(send) && send in features) {
      const feature = features[send];
      if (typeof feature?.signAndSendTransaction === 'function' && feature.supportedTransactionVersions?.includes(0)) {
        return { adapter, method: 'send', signTransaction: undefined } as const;
      }
    }
    return { adapter, method: 'unavailable' } as const;
  }

  const versions = adapter?.supportedTransactionVersions;
  if (wallet.signTransaction) {
    if (!adapter || (signer && canSignReceiptTransferTransaction(wallet.signTransaction, versions))) {
      return { adapter, method: 'sign', signTransaction: wallet.signTransaction } as const;
    }
    return { adapter, method: 'unavailable' } as const;
  }
  if (adapter && versions?.has(0) !== true) return { adapter, method: 'unavailable' } as const;
  return { adapter, method: 'send', signTransaction: undefined } as const;
}
