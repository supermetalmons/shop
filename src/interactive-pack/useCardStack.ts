import { useEffect, useMemo, useRef, useState, type AnimationEvent } from 'react';
import { drifCardIdentityKey, type DrifCardConfig } from '../drifCards';
import { PONCHO_DRIFELLA_REVEAL_ROW_SLOT_COUNT } from '../lib/revealOverlayLayout';
import { CYCLE_FALLBACK_MS, CYCLE_OUT_MS, CYCLE_SETTLE_MS, SPREAD_FALLBACK_MS } from './motion';

type Motion = 'idle' | 'out' | 'in' | 'settling' | 'spreading' | 'row';
type Stack = { index: number; motion: Motion };
const initial: Stack = { index: 0, motion: 'idle' };

export function useCardStack(
  cards: readonly DrifCardConfig[],
  { active, resetKey, onPlayCardSwipe, onPlayCardSpread }: {
    active: boolean;
    resetKey: string | number;
    onPlayCardSwipe?: () => void;
    onPlayCardSpread?: () => void;
  },
) {
  const stack = useMemo(() => cards.slice(0, PONCHO_DRIFELLA_REVEAL_ROW_SLOT_COUNT), [cards]);
  const keys = useMemo(() => stack.map((card, index) => `${index}:${drifCardIdentityKey(card)}`), [stack]);
  const stackKey = keys.join('|');
  const [state, setState] = useState(initial);
  const index = state.index < stack.length ? state.index : 0;
  const multiple = stack.length > 1;
  const motion = multiple ? state.motion : 'idle';
  const cycling = motion === 'out' || motion === 'in';
  const row = motion === 'spreading' || motion === 'row';
  const locked = useRef(false);
  const timers = useRef<{ turn?: number; finish?: number; settle?: number }>({});

  function cancelMotion() {
    const { turn, finish, settle } = timers.current;
    window.clearTimeout(turn);
    window.clearTimeout(finish);
    window.clearTimeout(settle);
    timers.current = {};
    locked.current = false;
  }

  useEffect(() => {
    setState(initial);
    return cancelMotion;
  }, [active, resetKey, stackKey]);

  function turn() {
    window.clearTimeout(timers.current.turn);
    setState({ index, motion: 'in' });
  }

  function finishCycle() {
    cancelMotion();
    const next = index + 1;
    setState({ index: next, motion: 'settling' });
    timers.current.settle = window.setTimeout(() => setState({ index: next, motion: 'idle' }), CYCLE_SETTLE_MS);
  }

  function finishSpread() {
    cancelMotion();
    setState({ index, motion: 'row' });
  }

  function advance() {
    if (!multiple || cycling || row || locked.current) return;
    cancelMotion();
    locked.current = true;
    if (index === stack.length - 1) {
      onPlayCardSpread?.();
      setState({ index, motion: 'spreading' });
      timers.current.finish = window.setTimeout(finishSpread, SPREAD_FALLBACK_MS);
    } else {
      onPlayCardSwipe?.();
      setState({ index, motion: 'out' });
      timers.current.turn = window.setTimeout(turn, CYCLE_OUT_MS);
      timers.current.finish = window.setTimeout(finishCycle, CYCLE_FALLBACK_MS);
    }
  }

  function onAnimationEnd(event: AnimationEvent<HTMLElement>, cardIndex: number) {
    if (motion === 'spreading' && event.animationName === 'wip-card-row-spread' && cardIndex === stack.length - 1) {
      finishSpread();
    }
    if (!cycling || cardIndex !== index) return;
    if (event.animationName === 'wip-card-stack-cycle-out') turn();
    if (event.animationName === 'wip-card-stack-cycle-in') finishCycle();
  }

  return {
    cards: stack, keys, stackKey, index, multiple, motion, cycling, row, advance, onAnimationEnd,
    activeCard: stack[index], activeKey: keys[index] ?? '',
    transitioning: cycling || motion === 'spreading',
  };
}

export type CardStackState = ReturnType<typeof useCardStack>;
