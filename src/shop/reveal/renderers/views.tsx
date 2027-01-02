import { useCallback, useMemo, type ComponentType, type CSSProperties } from 'react';
import ClearCardRevealOverlay from '../../../components/ClearCardRevealOverlay';
import MiNotePackRevealOverlay from '../../../components/MiNotePackRevealOverlay';
import {
  InteractiveCardPackRevealOverlay, PonchoCardViewerOverlay, type PonchoRevealDismissReadySource,
} from '../../../components/PonchoRevealOverlay';
import { getInteractiveCardPackRevealSequenceForDropId } from '../../../lib/interactiveCardPackReveal';
import { DefaultRevealOverlay } from '../DefaultRevealOverlay';
import { ReceiptImageViewerOverlay } from '../ReceiptImageViewerOverlay';
import { PONCHO_OUTSIDE_TAP_DISMISS_LOCK_MS } from '../sounds';
import type { ReceiptImageViewerOverlayProps, RevealOverlayState } from '../types';
import type { ShopRevealController } from '../useShopReveal';
import type { RevealPlan, RevealRenderer } from './types';

export type RendererProps = {
  overlay: RevealOverlayState;
  plan: RevealPlan;
  reveal: Pick<ShopRevealController,
    'canAdvance' | 'playback' | 'revealOverlay' | 'revealOverlayClosing' | 'revealLoading' | 'resources' | 'play' |
    'boxLabelForDropId' | 'figureLabelForDropId' | 'requireKnownDropConfig' | 'figureMetadataByKey' |
    'figureReferenceForDropId' | 'handleRevealOverlayClick' | 'requestReveal' | 'ensureRevealOverlayAdvanceAllowed' |
    'updateRevealComplete' | 'updateDismissReady'>;
  shared: {
    overlayStyle?: CSSProperties;
    active: boolean;
    closing: boolean;
    suspended: boolean;
    onDismiss: () => void;
    onTransitionEnd: ShopRevealController['handleRevealOverlayTransitionEnd'];
  };
  receiptControls?: Pick<ReceiptImageViewerOverlayProps, 'explorerHref' | 'transfer' | 'adminIrlRedeem'>;
};

function usePackSounds(play: RendererProps['reveal']['play']) {
  return useMemo(() => ({
    onPlayClick: () => play('click'),
    onPlayReveal: () => play('reveal'),
    onPlayCardSwipe: () => play('cardSwipe'),
    onPlayCardSpread: () => play('cardSpread'),
  }), [play]);
}

function packControls({ overlay, reveal }: RendererProps) {
  if (overlay.viewerMode) return;
  return {
    onRequestReveal: reveal.requestReveal,
    onRevealCompleteChange: reveal.updateRevealComplete,
    onDismissReadyChange: reveal.updateDismissReady,
  };
}

function MiNotePack(props: RendererProps) {
  const { overlay, reveal, shared } = props;
  return <MiNotePackRevealOverlay {...shared} {...packControls(props)}
    viewerOnly={Boolean(overlay.viewerMode)} phase={overlay.phase}
    packMediaId={overlay.packMediaId} revealedIds={overlay.revealedIds}
    loadingImageSrc={overlay.image} boxName={overlay.name}
    onBeforeAdvance={overlay.viewerMode ? undefined : reveal.ensureRevealOverlayAdvanceAllowed}
  />;
}

function ClearCard(props: RendererProps) {
  const { overlay, reveal, shared } = props;
  const sounds = usePackSounds(reveal.play);
  const mode = overlay.viewerMode === 'clear-card' ? 'card' : overlay.viewerMode === 'clear-pack' ? 'pack' : undefined;
  return <ClearCardRevealOverlay {...shared} {...packControls(props)}
    viewerMode={mode} phase={overlay.phase} cardId={overlay.revealedIds?.[0]}
    loadingImageSrc={overlay.image} resetKey={overlay.id} boxName={overlay.name}
    onPlayHit={mode ? undefined : sounds.onPlayClick}
    onPlayBreak={mode ? undefined : sounds.onPlayReveal}
  />;
}

function InteractivePack(props: RendererProps) {
  const { overlay, reveal, shared } = props;
  const { updateDismissReady } = reveal;
  const sounds = usePackSounds(reveal.play);
  const onDismissReadyChange = useCallback((ready: boolean, source?: PonchoRevealDismissReadySource) => {
    updateDismissReady(ready, source === 'row' ? 0 : PONCHO_OUTSIDE_TAP_DISMISS_LOCK_MS);
  }, [updateDismissReady]);
  return <InteractiveCardPackRevealOverlay {...shared}
    mode="inventory-unbox" phase={overlay.phase} cards={overlay.cards} loading={reveal.revealLoading === overlay.id}
    boxName={overlay.name} boxLabel={reveal.boxLabelForDropId(overlay.dropId)}
    imageCache={reveal.resources.interactive.cache}
    packSequence={getInteractiveCardPackRevealSequenceForDropId(overlay.dropId, overlay.packMediaId)}
    cardLabel={`Revealed ${reveal.figureLabelForDropId(overlay.dropId, 1)}`} resetKey={overlay.id}
    onRequestReveal={reveal.requestReveal} onBeforeAdvance={reveal.ensureRevealOverlayAdvanceAllowed}
    {...sounds}
    onRevealCompleteChange={reveal.updateRevealComplete} onDismissReadyChange={onDismissReadyChange}
  />;
}

export const rendererViews = {
  frames: DefaultRevealOverlay,
  miNotePack: MiNotePack,
  clearCard: ClearCard,
  interactivePack: InteractivePack,
  card: ({ overlay, shared }) => <PonchoCardViewerOverlay {...shared}
    ariaLabel={`${overlay.name} viewer`} card={overlay.cards?.[0]} loadingImageSrc={overlay.image}
  />,
  image: ({ overlay, shared, receiptControls }) => <ReceiptImageViewerOverlay {...shared} {...receiptControls}
    dropId={overlay.dropId} images={overlay.receiptImages} imageSrc={overlay.image}
    alt={overlay.name} viewerSize={overlay.imageViewerSize}
  />,
} satisfies Record<RevealRenderer['view'], ComponentType<RendererProps>>;
