import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useEffectEvent, useRef } from 'react';
import { getPreorderConfig, type PreorderOrder } from '../../../shared/preorders';
import { inventoryQueryKeyPrefix } from '../../hooks/useInventory';
import { usePreorderRecovery } from '../../hooks/usePreorderRecovery';
import { usePreorderRecoveryRecords } from '../../hooks/usePreorderRecoveryRecords';
import { revokePreorderInventoryAssets } from '../../lib/inventoryQuery';
import { invalidateWalletQuery } from '../../lib/walletInventoryPolling';
import { acknowledgePreorderFailure, listPreorderRecoveries, type PreorderRecoveryRecord } from '../../lib/preorderRecovery';
import { subscribeBrowserRefreshEvents } from '../../lib/browserRefreshEvents';
import type { RecoveryToast } from '../ui/useShopFeedback';

const MI_NOTE_DEVNET_PREORDER = getPreorderConfig('mi_note_cards_devnet')!;
const MI_NOTE_MAINNET_PREORDER = getPreorderConfig('mi_note_cards')!;

type ShopPreorderRecoveryOptions = {
  connectedWallet: string | undefined;
  authenticatedWallet: string | undefined;
  isSignedInWallet: boolean;
  isViewerMode: boolean;
  statusUiSuspended: boolean;
  showRecoveryToast: RecoveryToast;
};

export function useShopPreorderRecovery({
  connectedWallet, authenticatedWallet, isSignedInWallet, isViewerMode,
  statusUiSuspended, showRecoveryToast,
}: ShopPreorderRecoveryOptions) {
  const inventoryQueryClient = useQueryClient();
  const recoveryOptions = {
    buyer: connectedWallet,
    signedIn: isSignedInWallet,
    authenticatedBuyer: authenticatedWallet,
    onSettled: (order: PreorderOrder) => {
      if (order.confirmedSlot != null && (order.status === 'failed' || order.status === 'expired')) return;
      void invalidateWalletQuery(inventoryQueryClient, inventoryQueryKeyPrefix(order.buyer));
    },
  };
  usePreorderRecovery({ ...recoveryOptions, config: MI_NOTE_MAINNET_PREORDER });
  usePreorderRecovery({ ...recoveryOptions, config: MI_NOTE_DEVNET_PREORDER });
  const preorderRecoveries = usePreorderRecoveryRecords(connectedWallet ?? authenticatedWallet);
  const revokedPreorders = useRef(new Set<string>());
  const notifiedPreorderFailures = useRef(new Set<string>());

  useEffect(() => {
    const revokedByBuyer = new Map<string, string[]>();
    for (const { order } of preorderRecoveries) {
      if (order.status !== 'failed' && order.status !== 'expired') continue;
      const key = `${order.buyer}:${order.preorderId}:${order.orderId}`;
      if (revokedPreorders.current.has(key)) continue;
      revokedPreorders.current.add(key);
      const assetIds = revokedByBuyer.get(order.buyer) ?? [];
      for (const asset of order.assets) assetIds.push(asset.address);
      revokedByBuyer.set(order.buyer, assetIds);
    }
    for (const [buyer, assetIds] of revokedByBuyer) {
      void revokePreorderInventoryAssets(inventoryQueryClient, buyer, assetIds);
    }
  }, [inventoryQueryClient, preorderRecoveries]);

  const eligibleBuyer = isSignedInWallet && !statusUiSuspended && !isViewerMode ? connectedWallet : undefined;
  const acknowledge = useEffectEvent((failures: PreorderRecoveryRecord[]) => {
    if (document.visibilityState === 'hidden') return;
    for (const { order } of failures) {
      if (order.buyer !== eligibleBuyer) continue;
      notifiedPreorderFailures.current.add(`${order.buyer}:${order.preorderId}:${order.orderId}`);
      void acknowledgePreorderFailure(order.buyer, order.preorderId, order.orderId).catch(() => {});
    }
  });

  useEffect(() => {
    if (!eligibleBuyer || !showRecoveryToast) return;
    const notify = () => {
      if (document.visibilityState === 'hidden') return;
      const failures = listPreorderRecoveries(eligibleBuyer).filter(record => !record.failureNotified && (record.order.status === 'failed' || record.order.status === 'expired'));
      if (!failures.length) return;
      const unseen = failures.some(({ order }) => !notifiedPreorderFailures.current.has(`${order.buyer}:${order.preorderId}:${order.orderId}`));
      if (unseen) showRecoveryToast('A preorder transaction did not finalize.', () => acknowledge(failures));
      else acknowledge(failures);
    };
    notify();
    return subscribeBrowserRefreshEvents(notify);
  }, [eligibleBuyer, preorderRecoveries, showRecoveryToast]);
}
