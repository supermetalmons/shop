import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { DMX_CARD_ASPECT_RATIO } from '../../shared/fulfillmentProducts';
import { createPortal } from 'react-dom';
import { MintPreview } from '../components/MintPreview';
import { ModalFocusScope } from '../components/ModalFocusScope';
import { useOverlayScrollLock } from '../hooks/useOverlayScrollLock';
import { canRestoreFocus } from '../lib/focusTrap';
import { getRevealOverlayViewport, INTERACTIVE_CARD_CLOSEUP_MAX_HEIGHT_RATIO, INTERACTIVE_CARD_CLOSEUP_MAX_WIDTH_RATIO } from '../lib/revealOverlayLayout';
import { DmxCardFace, dmxAssetLoadTimeout, dmxAssetRetryDelay, dmxRevealRetryDelays, scheduleDmxRevealRetry, useDmxVendingArt } from './useDmxVendingArt';
import { DMX_CABINET_IMAGE, DMX_COIN_IMAGE, DmxMachineMechanism, type DmxMachinePoint } from './DmxMachineMechanism';
import { playDmxMachineSound, preloadDmxMachineSounds } from './dmxMachineSounds';

export type DmxVendingReveal = {
  key: string;
  quantity: number;
  cardIds: readonly number[];
  assignmentUncertain?: boolean;
  error?: string;
  retryOrder?: () => void;
  opener?: HTMLElement | null;
};

const waitBeforeRecovery = 10_000;
const dismissDuration = 250;
const maxStackDepth = 4;
type ImageStatus = 'loading' | 'ready' | 'failed';
type ImageLoad = { src: string; attempt: number; preview: ImageStatus; overlay: ImageStatus };
type ImageResult = Exclude<ImageStatus, 'loading'>;

function useMachineImage(baseSrc: string, surface: 'preview' | 'overlay') {
  const [image, setImage] = useState<ImageLoad>({ src: baseSrc, attempt: 0, preview: 'loading', overlay: 'loading' });
  const { attempt, src } = image;
  const status = image[surface];
  useEffect(() => {
    if (status === 'ready') return;
    return scheduleDmxRevealRetry(() => {
      setImage(current => current.src === src && current[surface] !== 'ready'
        ? { src: `${baseSrc}?retry=${Date.now()}-${attempt + 1}`, attempt: attempt + 1, preview: 'loading', overlay: 'loading' } : current);
    }, status === 'failed' ? dmxAssetRetryDelay(attempt) : dmxAssetLoadTimeout);
  }, [attempt, src, status, surface, baseSrc]);
  const onStatus = (surface: 'preview' | 'overlay', status: ImageStatus) => {
    setImage(current => current.src !== src || current[surface] === status || current[surface] === 'failed' && status === 'ready'
      ? current : { ...current, [surface]: status });
  };
  return { ...image, onStatus };
}

function CoinRow({ quantity, spent = 0, nextCoin, src, onStatus }: {
  quantity: number;
  spent?: number;
  nextCoin?: RefObject<HTMLImageElement | null>;
  src: string;
  onStatus: (result: ImageResult) => void;
}) {
  const remaining = quantity - spent;
  return <span className="dmx-coins" aria-label={`${remaining} ${remaining === 1 ? 'coin' : 'coins'} remaining`} role="img">
    {Array.from({ length: quantity }, (_, i) => <img key={i} ref={i === remaining - 1 ? nextCoin : undefined}
      className="dmx-coin" data-spent={i >= remaining || undefined} src={src} alt="" draggable={false}
      onLoad={() => onStatus('ready')} onError={() => onStatus('failed')}
      style={{ rotate: `${[0, -15, 11, -8, 20][i % 5]}deg` }} />)}
  </span>;
}

function centerOf(element: HTMLElement): DmxMachinePoint {
  const { left, top, width, height } = element.getBoundingClientRect();
  return { x: left + width / 2, y: top + height / 2, width: element.offsetWidth || width,
    angle: parseFloat(getComputedStyle(element).rotate) || 0 };
}

function useMachineLayout(anchor: RefObject<HTMLDivElement | null>, suspended: boolean) {
  const [style, setStyle] = useState<CSSProperties>();
  useLayoutEffect(() => {
    const element = anchor.current;
    if (!element || suspended) return;
    const update = () => {
      const rect = element.getBoundingClientRect();
      const vh = window.innerHeight;
      const top = Math.max(0, Math.min(rect.top, vh - rect.height));
      const beside = rect.left > 115;
      const shelfTop = top + rect.height + 16;
      const pileWidth = beside
        ? Math.min(170, rect.left * 0.65, vh * 0.34)
        : Math.max(34, Math.min(135, (vh - shelfTop - 14) * DMX_CARD_ASPECT_RATIO));
      const edgeGap = 10;
      const fanAngle = 5.6 * Math.PI / 180;
      const fanSine = Math.sin(fanAngle);
      const halfPileHeight = pileWidth / DMX_CARD_ASPECT_RATIO / 2;
      const pileYInset = edgeGap + halfPileHeight + pileWidth * fanSine / 2;
      const pileX = beside ? rect.left - Math.min(rect.left * 0.5, pileWidth * 0.9) : rect.left + rect.width / 2;
      const pileY = Math.max(pileYInset, Math.min(vh - pileYInset, beside ? top + rect.height * 0.57 : shelfTop + halfPileHeight));
      const viewport = getRevealOverlayViewport();
      const closeupWidth = Math.min(viewport.width * INTERACTIVE_CARD_CLOSEUP_MAX_WIDTH_RATIO, viewport.height * INTERACTIVE_CARD_CLOSEUP_MAX_HEIGHT_RATIO * DMX_CARD_ASPECT_RATIO);
      const closeupX = viewport.left + viewport.width / 2;
      const closeupY = viewport.top + viewport.height / 2;
      const sideRoom = (viewport.width - closeupWidth) / 2;
      const bottomRoom = (viewport.height - closeupWidth / DMX_CARD_ASPECT_RATIO) / 2;
      const stackGap = 12;
      const sideWidth = sideRoom - 2 * stackGap;
      const bottomWidth = (bottomRoom - 2 * stackGap) * DMX_CARD_ASPECT_RATIO;
      const stackBeside = (beside && sideWidth >= 44) || (bottomWidth < 44 && sideWidth > bottomWidth);
      const stackWidth = Math.max(1, Math.min(pileWidth, stackBeside ? sideWidth : bottomWidth));
      const halfStackHeight = stackWidth / DMX_CARD_ASPECT_RATIO / 2;
      const viewportBottom = viewport.top + viewport.height;
      const stackTopEdge = stackBeside ? viewport.top : viewportBottom - bottomRoom;
      const closeupGap = 4;
      const freeSpace = stackBeside ? sideRoom - stackWidth : bottomRoom - 2 * halfStackHeight;
      const crossSize = stackBeside ? 2 * halfStackHeight : stackWidth;
      const stackFanSine = Math.min(fanSine, Math.max(0, freeSpace - edgeGap - closeupGap) / crossSize);
      const fanReach = halfStackHeight * stackFanSine;
      const fanShift = stackWidth * .0035 * maxStackDepth;
      const stackLeftGap = Math.max(stackGap, edgeGap + fanReach + fanShift);
      const stackRightGap = Math.max(stackGap, closeupGap + fanReach - fanShift);
      const stackVerticalGap = Math.max(stackGap, edgeGap + stackWidth * stackFanSine / 2);
      const stackX = Math.max(viewport.left + stackLeftGap + stackWidth / 2, stackBeside
        ? Math.min(pileX, viewport.left + sideRoom - stackRightGap - stackWidth / 2) : closeupX - stackWidth / 2);
      const stackY = Math.min(viewportBottom - stackVerticalGap - halfStackHeight,
        Math.max(stackTopEdge + (stackBeside ? stackVerticalGap : stackGap) + halfStackHeight, pileY));
      const dx = closeupX - stackX;
      const dy = closeupY - stackY;
      const edgeFraction = 1 / Math.max(1, Math.abs(dx) / (stackWidth + stackGap), Math.abs(dy) / (2 * halfStackHeight + stackGap));
      setStyle({
        '--dmx-left': `${rect.left}px`, '--dmx-top': `${top}px`, '--dmx-width': `${rect.width}px`,
        '--dmx-pile-x': `${pileX}px`, '--dmx-pile-y': `${pileY}px`, '--dmx-pile-width': `${pileWidth}px`,
        '--dmx-fan-step': `${-fanAngle / maxStackDepth}rad`, '--dmx-stack-fan-step': `${-Math.asin(stackFanSine) / maxStackDepth}rad`,
        '--dmx-closeup-x': `${closeupX - pileX}px`, '--dmx-closeup-y': `${closeupY - pileY}px`,
        '--dmx-closeup-scale': closeupWidth / pileWidth, '--dmx-dismiss-duration': `${dismissDuration}ms`,
        '--dmx-stack-x': `${stackX - pileX}px`, '--dmx-stack-y': `${stackY - pileY}px`, '--dmx-stack-scale': stackWidth / pileWidth,
        '--dmx-stack-edge-x': `${stackX + dx * edgeFraction - pileX}px`, '--dmx-stack-edge-y': `${stackY + dy * edgeFraction - pileY}px`,
      } as CSSProperties);
    };
    update();
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    resize?.observe(element);
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, { passive: true });
    window.visualViewport?.addEventListener('resize', update);
    window.visualViewport?.addEventListener('scroll', update);
    return () => {
      resize?.disconnect();
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update);
      window.visualViewport?.removeEventListener('resize', update);
      window.visualViewport?.removeEventListener('scroll', update);
    };
  }, [anchor, suspended]);
  return style;
}

type Motion =
  | { phase: 'idle' }
  | { phase: 'inserting'; origin: DmxMachinePoint }
  | { phase: 'turning'; spins: number; engagedId?: number }
  | { phase: 'dispensing'; cardId: number; target: DmxMachinePoint };

type CardMotion = 'opening' | 'returning' | 'drawing' | null;

function CardPile({ cards, order, faces, target, inspectedCard, cardMotion, stackTop, closing, onStackClick, onCloseupClick }: {
  cards: readonly number[];
  order: readonly number[];
  faces: ReadonlyMap<number, HTMLImageElement>;
  target: RefObject<HTMLDivElement | null>;
  inspectedCard: number | null;
  cardMotion: CardMotion;
  stackTop: number | undefined;
  closing: boolean;
  onStackClick: () => void;
  onCloseupClick: () => void;
}) {
  const inspecting = inspectedCard !== null;
  const inspectedIndex = inspecting ? order.indexOf(inspectedCard) : -1;
  return <div className="dmx-pile" ref={target} data-inspecting={inspecting || undefined}>
    {cards.map(id => {
      const index = order.indexOf(id);
      const inCloseup = id === inspectedCard;
      const tucking = cardMotion === 'returning' && id === order.at(-1);
      const interactive = inCloseup || id === stackTop;
      const depth = inCloseup ? 0 : Math.min(maxStackDepth, inspecting && index > inspectedIndex ? index - 1 : index);
      const label = inCloseup ? `Return card #${id} to the stack` : `View card #${id} close-up`;
      return <div key={id} className="dmx-pile__card" data-opening={inCloseup && cardMotion === 'opening' || undefined} data-inspecting={inCloseup || undefined}
        data-tucking={tucking && !closing || undefined}
        style={{ zIndex: inCloseup ? order.length + 1 : order.length - index, '--dmx-depth': depth } as CSSProperties}
        onClick={closing || (tucking && !interactive) ? undefined : inCloseup ? onCloseupClick : onStackClick}>
        <span className="dmx-pile__face" role="img" aria-label={`Card #${id}`} aria-hidden={!interactive || undefined}>
          <DmxCardFace image={faces.get(id)!} />
        </span>
        {(inCloseup || !inspecting && interactive) && <button className="dmx-pile__inspect" type="button" disabled={closing} aria-label={label} />}
      </div>;
    })}
    {inspecting && !closing && stackTop !== undefined && <button className="dmx-pile__inspect dmx-pile__stack-control" type="button"
      style={{ zIndex: order.length + 2 }} aria-label={`Swap to card #${stackTop} close-up`} onClick={onStackClick} />}
  </div>;
}

function VendingSession({ anchor, reveal, cabinet, onCabinetStatus, coinSrc, onCoinStatus, suspended, onDismissStart, onClose }: {
  anchor: RefObject<HTMLDivElement | null>; reveal: DmxVendingReveal; onClose: () => void;
  onDismissStart?: () => void;
  cabinet: ImageLoad; onCabinetStatus: (result: ImageStatus) => void;
  coinSrc: string; onCoinStatus: (result: ImageStatus) => void;
  suspended: boolean;
}) {
  const cabinetUnavailable = cabinet.overlay !== 'ready' && (cabinet.overlay === 'failed' || cabinet.attempt > 0);
  const [cards, setCards] = useState<number[]>([]);
  const [pileOrder, setPileOrder] = useState<number[]>([]);
  const [inspectedCard, setInspectedCard] = useState<number | null>(null);
  const [cardMotion, setCardMotion] = useState<CardMotion>(null);
  const pendingCardAction = useRef<'swap' | 'return' | null>(null);
  const [closing, setClosing] = useState(false);
  const [motion, setMotion] = useState<Motion>({ phase: 'idle' });
  const [turn, setTurn] = useState(0);
  const nextCoin = useRef<HTMLImageElement>(null);
  const pile = useRef<HTMLDivElement>(null);
  const active = useRef(false);
  const dismissed = useRef(false);
  const lastTurn = useRef(-Infinity);
  const [restoreFocus] = useState(() => reveal.opener ?? document.activeElement);
  const [longWait, setLongWait] = useState(false);
  const [orderRetryAttempt, setOrderRetryAttempt] = useState(0);
  const nextId = reveal.assignmentUncertain ? undefined : reveal.cardIds[cards.length];
  const art = useDmxVendingArt(nextId, reveal.assignmentUncertain);
  const complete = cards.length === reveal.quantity;
  const inspecting = inspectedCard !== null;
  const stackTop = pileOrder.find(id => id !== inspectedCard);
  const spinsToRelease = 3 + cards.length % 3;
  const cardEngaged = motion.phase === 'turning' && Boolean(art.face) && motion.engagedId === nextId;
  const terminalError = Boolean(reveal.error && !reveal.retryOrder);
  const machineStopped = complete || terminalError || cabinetUnavailable || closing;
  const failed = Boolean(reveal.error || reveal.retryOrder || art.failed || cabinetUnavailable);
  const waiting = !complete && !failed && (!art.face || cabinet.overlay === 'loading');
  const stalled = waiting && longWait;
  const canClose = complete || failed || stalled;
  const spent = cards.length + (motion.phase === 'idle' ? 0 : 1);
  const changedCard = reveal.assignmentUncertain ? -1 : cards.findIndex((id, index) => reveal.cardIds[index] !== id);
  if (changedCard !== -1) {
    const kept = cards.slice(0, changedCard);
    setCards(kept);
    setPileOrder(pileOrder.filter(id => kept.includes(id)));
    if (inspecting && !kept.includes(inspectedCard)) setInspectedCard(null);
    setCardMotion(null);
    pendingCardAction.current = null;
    setMotion({ phase: 'idle' });
  } else if (motion.phase === 'dispensing' && motion.cardId !== nextId) {
    setMotion({ phase: 'turning', spins: spinsToRelease - 1 });
  }

  useOverlayScrollLock({ active: !suspended });
  const style = useMachineLayout(anchor, suspended);
  const resetImageStatus = useEffectEvent(() => {
    onCabinetStatus('loading');
    onCoinStatus('loading');
  });
  useLayoutEffect(() => {
    if (suspended) return;
    resetImageStatus();
    active.current = true;
    const surface = Array.from(document.body.children).find(node => node.contains(anchor.current));
    const wasInert = surface?.hasAttribute('inert');
    surface?.setAttribute('inert', '');
    return () => {
      active.current = false;
      if (!wasInert) surface?.removeAttribute('inert');
      queueMicrotask(() => {
        if (!active.current && document.activeElement === document.body && restoreFocus instanceof HTMLElement && canRestoreFocus(restoreFocus)) {
          restoreFocus.focus({ preventScroll: true });
        }
      });
    };
  }, [anchor, restoreFocus, suspended]);
  useEffect(() => { void preloadDmxMachineSounds(); }, []);
  useEffect(() => {
    setLongWait(false);
    if (!waiting) return;
    const timer = window.setTimeout(() => setLongWait(true), waitBeforeRecovery);
    return () => window.clearTimeout(timer);
  }, [waiting, cards.length]);
  const retryOrder = useEffectEvent(() => reveal.retryOrder?.());
  const needsOrderRetry = Boolean(reveal.retryOrder) && !complete && !suspended && !closing;
  useEffect(() => {
    const delay = dmxRevealRetryDelays[orderRetryAttempt];
    if (!needsOrderRetry || delay === undefined) return;
    return scheduleDmxRevealRetry(() => {
      setOrderRetryAttempt(attempt => attempt + 1);
      retryOrder();
    }, delay);
  }, [needsOrderRetry, orderRetryAttempt]);
  const completeDismissal = () => {
    if (dismissed.current) return;
    dismissed.current = true;
    onClose();
  };
  const finishDismissal = useEffectEvent(completeDismissal);
  useLayoutEffect(() => {
    if (!closing) return;
    window.addEventListener('resize', finishDismissal);
    const timer = window.setTimeout(finishDismissal, dismissDuration + 80);
    return () => {
      window.removeEventListener('resize', finishDismissal);
      window.clearTimeout(timer);
    };
  }, [closing]);

  const coinInserted = useCallback(() => {
    setMotion(previous => previous.phase === 'inserting' ? { phase: 'turning', spins: 0 } : previous);
  }, []);
  const canPlay = () => active.current;
  const returnCard = () => {
    pendingCardAction.current = null;
    setCardMotion(null);
    void playDmxMachineSound('cardReturn', canPlay);
    setInspectedCard(null);
  };
  const drawCard = () => {
    if (stackTop === undefined) return;
    void playDmxMachineSound(inspecting ? 'cardSwap' : 'cardOpen', canPlay);
    if (inspectedCard !== null) {
      const outgoing = pile.current?.querySelector<HTMLElement>('.dmx-pile__card[data-inspecting]');
      if (outgoing) outgoing.style.setProperty('--dmx-return-start', getComputedStyle(outgoing).transform);
      setPileOrder(order => [...order.filter(id => id !== inspectedCard), inspectedCard]);
    }
    setCardMotion(inspecting ? 'returning' : 'opening');
    setInspectedCard(stackTop);
  };
  const finishCardMotion = useEffectEvent(() => {
    if (pendingCardAction.current === 'return') {
      returnCard();
    } else if (cardMotion === 'returning') {
      setCardMotion('drawing');
    } else if (pendingCardAction.current === 'swap') {
      pendingCardAction.current = null;
      drawCard();
    } else setCardMotion(null);
  });
  useLayoutEffect(() => {
    if (suspended) {
      pendingCardAction.current = null;
      setCardMotion(null);
      return;
    }
    if (closing) return;
    if (!cardMotion) {
      if (pendingCardAction.current) finishCardMotion();
      return;
    }
    const card = pile.current?.querySelector(cardMotion === 'returning' ? '[data-tucking]' : '[data-inspecting]');
    let current = true;
    const waitForCard = () => {
      if (!current) return;
      const movement = card?.getAnimations?.().find(animation => animation.playState === 'running');
      if (movement) void movement.finished.then(waitForCard, waitForCard);
      else finishCardMotion();
    };
    waitForCard();
    return () => { current = false; };
  }, [cardMotion, inspectedCard, suspended, closing]);
  if (suspended) return null;

  const returnToStack = () => {
    if (cardMotion === 'returning') pendingCardAction.current = 'return';
    else returnCard();
  };
  const dismiss = () => {
    if (closing) return;
    if (inspecting && pendingCardAction.current !== 'return') {
      returnToStack();
      return;
    }
    if (!canClose) return;
    onDismissStart?.();
    const stack = pile.current;
    if (!stack?.childElementCount || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      onClose();
      return;
    }
    const cards = stack.querySelectorAll<HTMLElement>('.dmx-pile__card');
    for (const card of cards) {
      const transform = getComputedStyle(card).transform;
      card.style.transition = 'none';
      card.style.transform = transform;
    }
    const top = Math.min(...Array.from(cards, card => card.getBoundingClientRect().top));
    stack.style.setProperty('--dmx-drop-distance', `${Math.max(0, window.innerHeight - top) + 16}px`);
    setClosing(true);
  };
  const cardSettled = () => {
    if (motion.phase !== 'dispensing' || motion.cardId !== nextId || !art.face) return;
    setCards([...cards, motion.cardId]);
    setPileOrder(order => [motion.cardId, ...order]);
    setMotion({ phase: 'idle' });
  };
  const inspectStack = () => {
    if (!cardMotion) drawCard();
    else pendingCardAction.current ??= 'swap';
  };
  const interact = () => {
    if (inspecting || machineStopped) return;
    if (motion.phase === 'idle' && nextCoin.current) {
      setMotion({ phase: 'inserting', origin: centerOf(nextCoin.current) });
      void playDmxMachineSound('coin', canPlay);
    } else if (motion.phase === 'turning') {
      const now = performance.now();
      if (now - lastTurn.current < 210) return;
      lastTurn.current = now;
      setTurn(n => n + 1);
      if (cardEngaged && nextId !== undefined && pile.current) {
        setMotion({ phase: 'dispensing', cardId: nextId, target: centerOf(pile.current) });
        void playDmxMachineSound('dispense', canPlay);
      } else {
        const spins = Math.min(spinsToRelease - 1, motion.spins + 1);
        const engagedId = spins === spinsToRelease - 1 && art.face ? nextId : undefined;
        setMotion({ phase: 'turning', spins, engagedId });
        void playDmxMachineSound(engagedId === undefined ? 'turn' : 'catch', canPlay);
      }
    }
  };

  const announcement = inspecting ? (stackTop === undefined ? 'Tap the card or outside to return it to the stack'
    : 'Tap the stack to see the next card, or tap the enlarged card or outside to return it to the stack')
    : reveal.error ?? (reveal.retryOrder ? 'Checking your card order. Tap outside to return to the shop.'
    : cabinetUnavailable ? 'Loading the vending machine again. Tap outside to return to the shop.'
    : art.failed ? 'Loading card artwork again. Tap outside to return to the shop.'
    : complete ? 'Tap outside to finish'
    : stalled ? 'Still waiting for your card. You can keep using the machine or return to the shop.'
    : motion.phase === 'idle' ? `Tap the machine to insert ${cards.length ? 'another' : 'a'} coin`
    : motion.phase === 'inserting' ? 'Coin going in…'
    : motion.phase === 'dispensing' ? `Card #${motion.cardId}`
    : cardEngaged ? 'One more turn'
    : !art.face && motion.spins > 0 ? 'Waiting for your card…'
    : 'Turn the knob');
  return createPortal(<ModalFocusScope ariaLabel="Divination Machina X vending machine"
    className="reveal-overlay dmx-vending-overlay" style={style} data-closing={closing || undefined}
    focusTarget="scope" focusKey={inspectedCard ?? (closing ? 'closing' : 'machine')} onEscape={dismiss}
    onAnimationEnd={event => { if (closing && event.animationName === 'dmx-pile-drop') completeDismissal(); }}
    onKeyDown={event => { if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault(); }}
    onClick={event => { if (event.target === event.currentTarget) dismiss(); }}>
    <div className="dmx-stage" inert={inspecting || closing} onClick={interact}>
      <button type="button" className="dmx-machine-button" aria-label={complete ? 'All cards dispensed' : motion.phase === 'idle' ? 'Insert a coin' : 'Turn the knob'}
        aria-disabled={machineStopped || motion.phase === 'inserting' || motion.phase === 'dispensing'}>
        <DmxMachineMechanism onCabinetStatus={onCabinetStatus} cabinetSrc={cabinet.src} turn={turn}
          coinSrc={coinSrc} onCoinStatus={onCoinStatus}
          coinOrigin={motion.phase === 'inserting' ? motion.origin : null}
          cardEngaged={cardEngaged} turnProgress={motion.phase === 'turning' ? motion.spins / spinsToRelease : motion.phase === 'dispensing' ? 1 : 0}
          dispensingFace={motion.phase === 'dispensing' ? art.face : undefined}
          cardTarget={motion.phase === 'dispensing' ? motion.target : null}
          onCoinInserted={coinInserted} onCardSettled={cardSettled} />
      </button>
      <CoinRow quantity={reveal.quantity} spent={spent} nextCoin={nextCoin} src={coinSrc} onStatus={onCoinStatus} />
    </div>
    <span className="dmx-vending-status" role="status">{announcement}</span>
    <div className="dmx-closeup-backdrop" data-visible={inspecting && !closing || undefined} aria-hidden="true" />
    <CardPile cards={cards} order={pileOrder} faces={art.faces} target={pile} inspectedCard={inspectedCard} cardMotion={cardMotion} stackTop={stackTop}
      closing={closing} onStackClick={inspectStack} onCloseupClick={returnToStack} />
  </ModalFocusScope>, document.body);
}

export function DmxVendingMachine({ quantity, reveal, suspended = false, onDismissStart, onClose, onPreviewClick }: {
  quantity: number; reveal: DmxVendingReveal | null; suspended?: boolean; onDismissStart?: () => void; onClose: () => void; onPreviewClick?: () => void;
}) {
  const anchor = useRef<HTMLDivElement>(null);
  const surface = reveal && !suspended ? 'overlay' : 'preview';
  const cabinet = useMachineImage(DMX_CABINET_IMAGE, surface);
  const coin = useMachineImage(DMX_COIN_IMAGE, surface);
  return <>
    <MintPreview quantity={1} quantityLabel="Divination Machina X" boxMedia={{ aspectRatio: 2 / 3 }}
      renderPreviewPrimary={({ onReady }) => <div className="dmx-machine-preview" ref={anchor} data-reveal={reveal ? surface : undefined}>
        <button type="button" className="dmx-preview-button" aria-label="Highlight mint and checkout options"
          disabled={Boolean(reveal) || suspended || !onPreviewClick} onClick={onPreviewClick}>
          <img className="dmx-machine-cover" src={cabinet.src} alt="Divination Machina X vending machine" draggable={false}
            onLoad={() => { onReady(); cabinet.onStatus('preview', 'ready'); }} onError={() => cabinet.onStatus('preview', 'failed')} />
          <CoinRow quantity={quantity} src={coin.src} onStatus={status => coin.onStatus('preview', status)} />
        </button>
      </div>} />
    {reveal && <VendingSession key={reveal.key} anchor={anchor} reveal={reveal} cabinet={cabinet} onCabinetStatus={status => cabinet.onStatus('overlay', status)}
      coinSrc={coin.src} onCoinStatus={status => coin.onStatus('overlay', status)}
      suspended={suspended} onDismissStart={onDismissStart} onClose={onClose} />}
  </>;
}
