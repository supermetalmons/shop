import { useCallback, useEffect, useRef, useState } from 'react';
import type { InventoryItem } from '../../types';

function useDialogIntent() {
  const generation = useRef(0);
  const replace = useCallback(() => { generation.current += 1; }, []);
  function capture() {
    const current = generation.current;
    return () => current === generation.current;
  }
  return { capture, replace };
}

export function useCommerceModals({
  claimDeepLinkCode,
  navigate,
}: {
  claimDeepLinkCode: string | null;
  navigate: (path: string, options?: { replace?: boolean }) => void;
}) {
  const { capture: captureDeliveryIntent, replace: replaceDeliveryIntent } = useDialogIntent();
  const { capture: captureClaimIntent, replace: replaceClaimIntent } = useDialogIntent();
  const [deliveryOpen, setDeliveryOpen] = useState(false);
  const [adminIrlRedeeming, setAdminIrlRedeeming] = useState(false);
  const [deliveryCountryCode, setDeliveryCountryCode] = useState('US');
  const [claimOpen, setClaimOpen] = useState(false);
  const [claimSubmitting, setClaimSubmitting] = useState(false);
  const [claimInitialCode, setClaimInitialCode] = useState('');
  const [claimOpenedFromDeepLink, setClaimOpenedFromDeepLink] = useState(false);
  const [receiptTransferTarget, setReceiptTransferTarget] = useState<InventoryItem | null>(null);
  const [receiptTransferInFlight, setReceiptTransferInFlight] = useState(false);
  const receiptTransferReturnFocusRef = useRef<HTMLElement | null>(null);
  const receiptTransferInFlightRef = useRef(false);

  useEffect(() => {
    if (claimDeepLinkCode === null) return;
    replaceClaimIntent();
    setClaimInitialCode(claimDeepLinkCode);
    setClaimOpenedFromDeepLink(true);
    setClaimOpen(true);
  }, [claimDeepLinkCode, replaceClaimIntent]);

  useEffect(() => {
    if (claimDeepLinkCode !== null || !claimOpenedFromDeepLink) return;
    replaceClaimIntent();
    setClaimOpenedFromDeepLink(false);
    setClaimInitialCode('');
    setClaimOpen(false);
  }, [claimDeepLinkCode, claimOpenedFromDeepLink, replaceClaimIntent]);
  const closeClaimModal = useCallback(() => {
    replaceClaimIntent();
    setClaimOpen(false);
    setClaimSubmitting(false);
    setClaimInitialCode('');
    setClaimOpenedFromDeepLink(false);
    if (claimOpenedFromDeepLink || claimDeepLinkCode !== null) {
      navigate('/', { replace: true });
    }
  }, [claimDeepLinkCode, claimOpenedFromDeepLink, navigate, replaceClaimIntent]);
  const resetReceiptTransfer = () => {
    receiptTransferReturnFocusRef.current = null;
    setReceiptTransferTarget(null);
  };
  const closeReceiptTransferModal = () => {
    if (receiptTransferInFlightRef.current) return;
    setReceiptTransferTarget(null);
  };

  const openDelivery = () => {
    replaceDeliveryIntent();
    setDeliveryOpen(true);
  };
  const closeDelivery = () => {
    replaceDeliveryIntent();
    setDeliveryOpen(false);
  };
  const openClaim = () => {
    replaceClaimIntent();
    setClaimInitialCode('');
    setClaimOpenedFromDeepLink(false);
    setClaimOpen(true);
  };
  const openReceiptTransfer = (target: InventoryItem, opener: HTMLElement) => {
    receiptTransferReturnFocusRef.current = opener;
    setReceiptTransferTarget(target);
  };

  return {
    deliveryOpen,
    deliveryCountryCode,
    adminIrlRedeeming,
    claimOpen,
    claimSubmitting,
    claimInitialCode,
    receiptTransferTarget,
    receiptTransferInFlight,
    receiptTransferReturnFocusRef,
    receiptTransferInFlightRef,
    captureDeliveryIntent,
    captureClaimIntent,
    resetReceiptTransfer,
    setDeliveryOpen,
    setDeliveryCountryCode,
    setAdminIrlRedeeming,
    setClaimSubmitting,
    setReceiptTransferTarget,
    setReceiptTransferInFlight,
    openDelivery,
    closeDelivery,
    openClaim,
    closeClaimModal,
    openReceiptTransfer,
    closeReceiptTransferModal,
  };
}
