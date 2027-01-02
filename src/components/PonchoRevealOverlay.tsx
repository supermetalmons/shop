import type { CSSProperties, RefObject, SyntheticEvent, TransitionEvent } from 'react';
import { drifCardIdentityKey, type DrifCardConfig } from '../drifCards';
import { useViewerDismissInput } from '../hooks/useViewerDismissInput';
import { CardStack } from '../interactive-pack/CardStack';
import { packMotionStyle } from '../interactive-pack/motion';
import { useCardStack } from '../interactive-pack/useCardStack';
import { usePackInput } from '../interactive-pack/usePackInput';
import { usePackPlayer, type PackPlaybackProps, type DismissReadySource } from '../interactive-pack/usePackPlayer';
import { PONCHO_DRIFELLA_PACK_REVEAL_SEQUENCE } from '../lib/interactiveCardPackReveal';
import { ModalFocusScope } from './ModalFocusScope';
import WipInteractiveCard from './WipInteractiveCard';

export type PonchoRevealDismissReadySource = DismissReadySource;

type PonchoRevealSharedProps = Omit<PackPlaybackProps, 'cardReady'> & {
  overlayStyle?: CSSProperties;
  suspended?: boolean;
  modal?: boolean;
  boxName: string;
  cardLabel?: string;
  onPlayCardSwipe?: () => void;
  onPlayCardSpread?: () => void;
  onBeforeAdvance?: () => boolean;
  onDismiss?: () => void;
  onTransitionEnd?: (evt: TransitionEvent<HTMLDivElement>) => void;
};

type PonchoRevealRuntimeProps = PonchoRevealSharedProps & {
  cards: readonly DrifCardConfig[];
  cardReady: boolean;
  loading?: boolean;
  boxButtonRef?: RefObject<HTMLButtonElement | null>;
};

export type InteractiveCardPackRevealOverlayProps = PonchoRevealSharedProps & {
  mode: 'inventory-unbox';
  cards?: readonly DrifCardConfig[];
  cardReady?: boolean;
  loading: boolean;
};

export type PonchoCardViewerOverlayProps = {
  overlayStyle?: CSSProperties;
  active: boolean;
  closing: boolean;
  suspended?: boolean;
  ariaLabel?: string;
  card?: DrifCardConfig;
  loadingImageSrc?: string;
  onDismiss?: () => void;
  onTransitionEnd?: (evt: TransitionEvent<HTMLDivElement>) => void;
};

const EMPTY_CARD_STACK: readonly DrifCardConfig[] = [];

export function PonchoRevealOverlay(props: PonchoRevealRuntimeProps) {
  const {
    overlayStyle, active, closing, suspended = false, modal = true, boxName, cards = EMPTY_CARD_STACK,
    packSequence: sequence = PONCHO_DRIFELLA_PACK_REVEAL_SEQUENCE, cardLabel = 'Revealed card',
    loading = false, boxButtonRef, onBeforeAdvance, onDismiss, onTransitionEnd,
  } = props;
  const stack = useCardStack(cards, props);
  const player = usePackPlayer({ ...props, packSequence: sequence }, stack);
  const { view } = player;
  const boxDisabled = closing || suspended || view.phase !== 'ready' || view.revealComplete || view.advanceLocked;
  const input = usePackInput({
    boxDisabled,
    advance() {
      if (closing || suspended || (onBeforeAdvance && !onBeforeAdvance())) return;
      player.advance();
    },
    activateCard() {
      if (!closing && !suspended && player.cardInteractive) stack.advance();
    },
    dismiss() {
      if (!suspended && (!stack.multiple || player.dismissReady)) onDismiss?.();
    },
  });

  const cardProps = { stack, label: cardLabel, onClick: input.onCardClick, onImageReadyChange: player.onImageReadyChange };
  const cardLocked = view.packDiscarded && view.cardVisible && !view.cardInteractive;
  const fixedMounted = stack.multiple && Boolean(stack.activeCard) && view.cardVisible;
  const fixedReady = fixedMounted && player.discardComplete;
  const fixedVisible = fixedReady && !closing;
  const fixedInteractive = fixedVisible && view.cardInteractive;
  const fixedLocked = fixedVisible && cardLocked;
  const fixedClassName = [
    'wip-reveal__stack-layer',
    fixedVisible && 'wip-reveal__stack-layer--visible',
    stack.row && 'wip-reveal__stack-layer--row',
    fixedInteractive && 'wip-reveal__stack-layer--interactive',
    fixedLocked && 'wip-reveal__stack-layer--locked',
  ].filter(Boolean).join(' ');

  return (
    <ModalFocusScope
      ariaLabel={`${boxName} unboxing`}
      enabled={modal}
      suspended={closing || suspended}
      focusKey={`${view.phase}:${String(boxDisabled)}`}
      className={`reveal-overlay wip-overlay reveal-overlay--${view.phase}${active ? ' reveal-overlay--active' : ''}${stack.transitioning ? ' wip-overlay--card-motion' : ''}${closing ? ' reveal-overlay--closing' : ''}${suspended ? ' reveal-overlay--suspended' : ''}`}
      style={packMotionStyle(overlayStyle)}
      onClick={input.onOverlayClick}
      onContextMenu={(evt) => evt.preventDefault()}
      onDragStart={(evt) => evt.preventDefault()}
    >
      <div className="reveal-overlay__backdrop" />
      <div className="reveal-overlay__frame" onTransitionEnd={onTransitionEnd}>
        <div className={`reveal-overlay__shine${view.cardVisible ? ' reveal-overlay__shine--visible' : ''}`} aria-hidden="true" />
        <button
          ref={boxButtonRef}
          type="button"
          className={`reveal-overlay__box${view.packDiscarded ? ' wip-reveal__pack-layer--discarded' : ''}`}
          aria-label={`Reveal ${boxName}`}
          aria-busy={loading}
          aria-disabled={boxDisabled}
          disabled={boxDisabled}
          onClick={input.onBoxClick}
          onAnimationEnd={player.onDiscardEnd}
        >
          {!player.hasFrame ? (
            <img
              src={sequence.initialFrameUrl}
              alt=""
              className="reveal-overlay__image"
              loading="eager"
              decoding="async"
              draggable={false}
              aria-hidden="true"
            />
          ) : null}
          <canvas ref={player.boxCanvas} className="reveal-overlay__image" aria-hidden="true" />
        </button>
        <div className={`wip-reveal__stage${view.stageVisible ? ' wip-reveal__stage--visible' : ''}`} aria-hidden={!view.stageVisible}>
          {stack.activeCard && !stack.row && !fixedReady ? (
            <div
              className={`reveal-overlay__media wip-reveal__media${view.cardVisible ? ' wip-reveal__media--visible' : ''}${view.cardInteractive ? ' wip-reveal__media--interactive' : ''}${cardLocked ? ' wip-reveal__media--locked' : ''}`}
              aria-hidden={!view.cardVisible || !view.cardInteractive}
            >
              <CardStack {...cardProps} interactive={view.cardInteractive} locked={cardLocked} trackImageReady />
            </div>
          ) : null}
          <div
            className={`wip-reveal__foreground${view.packDiscarded ? ' wip-reveal__pack-layer--discarded' : ''}`}
            aria-hidden="true"
            onAnimationEnd={player.onDiscardEnd}
          >
            <canvas
              ref={player.foregroundCanvas}
              className="reveal-overlay__image wip-reveal__foreground-image"
              aria-hidden="true"
            />
          </div>
        </div>
      </div>
      {fixedMounted ? (
        <div
          className={fixedClassName}
          aria-hidden={!fixedInteractive}
        >
          <CardStack
            {...cardProps}
            interactive={fixedInteractive}
            locked={fixedLocked}
            trackImageReady={fixedReady && !player.visibleImageReady}
          />
        </div>
      ) : null}
    </ModalFocusScope>
  );
}

export function InteractiveCardPackRevealOverlay(props: InteractiveCardPackRevealOverlayProps) {
  const { cards = EMPTY_CARD_STACK, cardReady } = props;
  return <PonchoRevealOverlay {...props} cards={cards} cardReady={cardReady ?? cards.length > 0} />;
}

export function PonchoCardViewerOverlay({
  overlayStyle,
  active,
  closing,
  suspended = false,
  ariaLabel = 'Card viewer',
  card,
  loadingImageSrc,
  onDismiss,
  onTransitionEnd,
}: PonchoCardViewerOverlayProps) {
  const interactionSuspended = closing || suspended;
  const dismissInput = useViewerDismissInput({
    enabled: !interactionSuspended,
    onDismiss,
    resetKey: card ? drifCardIdentityKey(card) : undefined,
    ignoreSelector: '.wip-reveal__card-item',
  });

  const stopOverlayDismiss = (evt: SyntheticEvent) => {
    evt.stopPropagation();
  };

  return (
    <ModalFocusScope
      {...dismissInput}
      ariaLabel={ariaLabel}
      suspended={interactionSuspended}
      className={`reveal-overlay reveal-overlay--viewer wip-overlay poncho-card-viewer-overlay reveal-overlay--revealed${
        active ? ' reveal-overlay--active' : ''
      }${closing ? ' reveal-overlay--closing' : ''}${
        suspended ? ' reveal-overlay--suspended' : ''
      }`}
      style={overlayStyle}
      onContextMenu={(evt) => evt.preventDefault()}
      onDragStart={(evt) => evt.preventDefault()}
    >
      <div className="reveal-overlay__backdrop" />
      <div className="reveal-overlay__frame" onTransitionEnd={onTransitionEnd}>
        <div className="wip-reveal__stage wip-reveal__stage--visible">
          {card ? (
            <div className="reveal-overlay__media wip-reveal__media wip-reveal__media--visible wip-reveal__media--interactive">
              <div
                className="reveal-overlay__media-item wip-reveal__card-item wip-reveal__card-item--interactive"
                onClick={stopOverlayDismiss}
              >
                <div className="reveal-overlay__media-float">
                  <WipInteractiveCard
                    card={card}
                    interactive={!suspended}
                    interactionMode={closing ? 'settling' : 'normal'}
                    loadingImageSrc={loadingImageSrc}
                    onActivate={interactionSuspended ? undefined : onDismiss}
                    ariaLabel="Close card viewer"
                    showEffectAtRest
                  />
                </div>
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </ModalFocusScope>
  );
}
