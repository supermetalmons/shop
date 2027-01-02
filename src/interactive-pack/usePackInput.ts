import { useEffect, useEffectEvent, type SyntheticEvent } from 'react';
import {
  createMobileTapCandidate,
  findTouchByIdentifier,
  isMobileBrowser,
  prepareMobileTouchActivation,
  shouldCompleteMobileTapCandidate,
  updateMobileTapCandidateForMove,
  type MobileTapCandidate,
} from '../lib/mobileInteractionGuards';

type Actions = {
  boxDisabled: boolean;
  advance: () => void;
  activateCard: () => void;
  dismiss: () => void;
};

const interactiveCard = '.wip-reveal__card-item--interactive';

export function usePackInput({ boxDisabled, advance, activateCard, dismiss }: Actions) {
  const tapPack = useEffectEvent(() => { if (!boxDisabled) advance(); });
  const tapCard = useEffectEvent(activateCard);
  const tapOutside = useEffectEvent(dismiss);

  useEffect(() => {
    if (!isMobileBrowser()) return;
    let candidate: (MobileTapCandidate & { card: Element }) | null = null;

    function start(event: TouchEvent) {
      candidate = null;
      if (!(event.target instanceof Element)) return;
      const overlay = event.target.closest('.reveal-overlay.wip-overlay');
      if (!overlay || !prepareMobileTouchActivation(event)) return;

      const box = event.target.closest('.reveal-overlay__box');
      if (box && overlay.contains(box)) return tapPack();
      const card = event.target.closest(interactiveCard);
      if (!card || !overlay.contains(card)) return tapOutside();
      const touch = event.changedTouches.item(0);
      if (touch && event.touches.length === 1) candidate = { ...createMobileTapCandidate(touch), card };
    }

    function move(event: TouchEvent) {
      if (!candidate) return;
      const touch = findTouchByIdentifier(event.changedTouches, candidate.identifier);
      candidate = updateMobileTapCandidateForMove(candidate, touch);
    }

    function end(event: TouchEvent) {
      if (!candidate) return;
      const tap = candidate;
      candidate = null;
      const touch = findTouchByIdentifier(event.changedTouches, tap.identifier);
      if (tap.card.isConnected && tap.card.matches(interactiveCard) && shouldCompleteMobileTapCandidate(tap, touch)) tapCard();
    }

    function cancel(event: TouchEvent) {
      if (candidate && findTouchByIdentifier(event.changedTouches, candidate.identifier)) candidate = null;
    }

    document.addEventListener('touchstart', start, { passive: false });
    document.addEventListener('touchmove', move, { passive: true });
    document.addEventListener('touchend', end, { passive: true });
    document.addEventListener('touchcancel', cancel, { passive: true });
    return () => {
      document.removeEventListener('touchstart', start);
      document.removeEventListener('touchmove', move);
      document.removeEventListener('touchend', end);
      document.removeEventListener('touchcancel', cancel);
    };
  }, []);

  return {
    onBoxClick(event: SyntheticEvent) {
      event.stopPropagation();
      advance();
    },
    onCardClick(event: SyntheticEvent) {
      event.stopPropagation();
      activateCard();
    },
    onOverlayClick: dismiss,
  };
}
