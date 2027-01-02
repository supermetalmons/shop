import type { CSSProperties, TransitionEvent } from 'react';
import type { DrifCardConfig } from '../../drifCards';
import type { InventoryItem } from '../../types';
import type { RevealOverlayPhase } from '../reveal';

export type ReceiptViewerSource = Pick<InventoryItem, 'id' | 'dropId' | 'name' | 'image'>;

export type ReceiptViewerImage = {
  key: string;
  name: string;
  image?: string;
};

export type ReceiptViewerImageShellStyle = CSSProperties & { '--receipt-viewer-count'?: string; };

export type OverlayRect = { left: number; top: number; width: number; height: number; };

export type ImageViewerSize = 'receipt' | 'shipment' | 'shipment-figure';

export type RevealOverlayCloseMode = 'return' | 'fade';

export type RevealOverlayState = {
  id: string;
  dropId: string;
  name: string;
  image?: string;
  originRect: OverlayRect;
  originViewport?: OverlayRect;
  originSourceRect?: OverlayRect;
  sourceElement?: HTMLElement | null;
  targetRect: OverlayRect;
  phase: RevealOverlayPhase;
  frame: number;
  revealedIds?: number[];
  packMediaId?: number;
  cards?: DrifCardConfig[];
  viewerMode?: 'poncho-card' | 'clear-card' | 'clear-pack' | 'mi-note-pack' | 'receipt-image';
  imageViewerSize?: ImageViewerSize;
  receiptImages?: ReceiptViewerImage[];
  adminIrlRedeemReceipt?: InventoryItem;
  hasRevealAttempted?: boolean;
  autoOpening?: boolean;
};

export type ViewerOverlayInput = Pick<RevealOverlayState,
  'id' | 'dropId' | 'name' | 'image' | 'originRect' | 'targetRect' | 'sourceElement' |
  'revealedIds' | 'packMediaId' | 'cards' | 'imageViewerSize' | 'receiptImages' | 'adminIrlRedeemReceipt'
> & {
  viewerMode: NonNullable<RevealOverlayState['viewerMode']>;
};

export type ReceiptImageViewerOverlayProps = {
  dropId: string;
  overlayStyle?: CSSProperties;
  active: boolean;
  closing: boolean;
  suspended?: boolean;
  images?: readonly ReceiptViewerImage[];
  imageSrc?: string;
  alt: string;
  viewerSize?: ImageViewerSize;
  explorerHref?: string;
  onDismiss?: () => void;
  transfer?: {
    unavailable?: boolean;
    disabled?: boolean;
    busy?: boolean;
    label?: string;
    onClick: (opener: HTMLButtonElement) => void;
  };
  adminIrlRedeem?: {
    loading: boolean;
    onClick: () => void;
  };
  onTransitionEnd?: (evt: TransitionEvent<HTMLDivElement>) => void;
};
