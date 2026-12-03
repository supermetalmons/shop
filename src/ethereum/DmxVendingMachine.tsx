import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { DMX_CARD_ASPECT_RATIO } from '../../shared/fulfillmentProducts';
import { createPortal } from 'react-dom';
import { LuCircleAlert, LuLoaderCircle, LuRotateCw, LuX } from 'react-icons/lu';
import { MintPreview } from '../components/MintPreview';
import { ModalFocusScope } from '../components/ModalFocusScope';
import { useOverlayScrollLock } from '../hooks/useOverlayScrollLock';
import { canRestoreFocus } from '../lib/focusTrap';
import { DmxCardFace, useDmxVendingArt } from './useDmxVendingArt';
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

function CoinRow({ quantity, spent = 0, nextCoin }: {
  quantity: number;
  spent?: number;
  nextCoin?: RefObject<HTMLImageElement | null>;
}) {
  return <div className="dmx-coins" aria-label={`${quantity - spent} ${quantity - spent === 1 ? 'coin' : 'coins'} remaining`} role="img"
    data-dense={quantity > 8 || undefined} style={{ '--dmx-min-columns': Math.min(quantity, quantity > 8 ? 3 : 2) } as CSSProperties}>
    {Array.from({ length: quantity }, (_, i) => <img key={i} ref={i === spent ? nextCoin : undefined}
      className="dmx-coin" data-spent={i < spent || undefined} src={DMX_COIN_IMAGE} alt="" draggable={false}
      style={{ rotate: `${[0, -15, 11, -8, 20][i % 5]}deg` }} />)}
  </div>;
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
      const pileX = beside ? rect.left - Math.min(rect.left * 0.5, pileWidth * 0.9) : rect.left + rect.width / 2;
      const pileY = beside ? top + rect.height * 0.57 : Math.min(vh - 10 - pileWidth / DMX_CARD_ASPECT_RATIO / 2, shelfTop + pileWidth / DMX_CARD_ASPECT_RATIO / 2);
      setStyle({
        '--dmx-left': `${rect.left}px`, '--dmx-top': `${top}px`, '--dmx-width': `${rect.width}px`,
        '--dmx-pile-x': `${pileX}px`, '--dmx-pile-y': `${pileY}px`, '--dmx-pile-width': `${pileWidth}px`,
      } as CSSProperties);
    };
    update();
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    resize?.observe(element);
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, { passive: true });
    return () => {
      resize?.disconnect();
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update);
    };
  }, [anchor, suspended]);
  return style;
}

type Motion =
  | { phase: 'idle' }
  | { phase: 'inserting'; origin: DmxMachinePoint }
  | { phase: 'turning'; spins: number; engagedId?: number }
  | { phase: 'dispensing'; cardId: number; target: DmxMachinePoint };

function CardPile({ cards, faces, target, complete }: {
  cards: readonly number[];
  faces: ReadonlyMap<number, HTMLImageElement>;
  target: RefObject<HTMLDivElement | null>;
  complete: boolean;
}) {
  const [browsing, setBrowsing] = useState<{ cards: readonly number[]; offset: number }>();
  const offset = browsing?.cards === cards ? browsing.offset : 0;
  const topIndex = cards.length ? cards.length - 1 - offset % cards.length : -1;
  const canCycle = complete && cards.length > 1;
  return <div className="dmx-pile" ref={target} data-occupied={cards.length > 0 || undefined}>
    {cards.map((id, i) => {
      const depth = (topIndex - i + cards.length) % cards.length;
      return <div key={id} className="dmx-pile__card" role="img" aria-label={`Card #${id}`} aria-hidden={i !== topIndex || undefined} style={{
        zIndex: cards.length - depth, '--dmx-depth': Math.min(4, depth),
      } as CSSProperties}>
        <DmxCardFace image={faces.get(id)!} />
      </div>;
    })}
    {canCycle && <button className="dmx-pile__cycle" type="button" aria-label="Show next revealed card"
      aria-description={`Card #${cards[topIndex]}, ${topIndex + 1} of ${cards.length}`}
      onClick={() => setBrowsing({ cards, offset: offset + 1 })} />}
  </div>;
}

function VendingSession({ anchor, reveal, suspended, onClose }: {
  anchor: RefObject<HTMLDivElement | null>; reveal: DmxVendingReveal; onClose: () => void;
  suspended: boolean;
}) {
  const [cabinet, setCabinet] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [cabinetAttempt, setCabinetAttempt] = useState(0);
  const cabinetUnavailable = cabinet === 'failed';
  const [cards, setCards] = useState<number[]>([]);
  const [motion, setMotion] = useState<Motion>({ phase: 'idle' });
  const [turn, setTurn] = useState(0);
  const nextCoin = useRef<HTMLImageElement>(null);
  const pile = useRef<HTMLDivElement>(null);
  const active = useRef(false);
  const lastTurn = useRef(-Infinity);
  const [restoreFocus] = useState(() => reveal.opener ?? document.activeElement);
  const [longWait, setLongWait] = useState(false);
  const nextId = reveal.assignmentUncertain ? undefined : reveal.cardIds[cards.length];
  const art = useDmxVendingArt(nextId, reveal.assignmentUncertain);
  const complete = cards.length === reveal.quantity;
  const spinsToRelease = 3 + cards.length % 3;
  const cardEngaged = motion.phase === 'turning' && Boolean(art.face) && motion.engagedId === nextId;
  const terminalError = Boolean(reveal.error && !reveal.retryOrder);
  const machineStopped = complete || terminalError || cabinetUnavailable;
  const failed = Boolean(reveal.error || reveal.retryOrder || art.failed || cabinetUnavailable);
  const waiting = !complete && !failed && (!art.face || cabinet === 'loading');
  const stalled = waiting && longWait;
  const canClose = complete || failed || stalled;
  const retry = complete || terminalError ? undefined
    : reveal.retryOrder ? { label: 'Retry checking card order', run: reveal.retryOrder }
    : cabinetUnavailable ? { label: 'Retry loading vending machine', run: () => {
      setCabinet('loading');
      setCabinetAttempt(previous => previous + 1);
    } }
    : nextId !== undefined && !art.face && (art.failed || stalled) ? { label: 'Retry loading card artwork', run: art.retry }
    : undefined;
  const spent = cards.length + (motion.phase === 'idle' ? 0 : 1);
  const changedCard = reveal.assignmentUncertain ? -1 : cards.findIndex((id, index) => reveal.cardIds[index] !== id);
  if (changedCard !== -1) {
    setCards(cards.slice(0, changedCard));
    setMotion({ phase: 'idle' });
  } else if (motion.phase === 'dispensing' && motion.cardId !== nextId) {
    setMotion({ phase: 'turning', spins: spinsToRelease - 1 });
  }

  useOverlayScrollLock({ active: !suspended });
  const style = useMachineLayout(anchor, suspended);
  useLayoutEffect(() => {
    if (suspended) return;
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

  const coinInserted = useCallback(() => {
    setMotion(previous => previous.phase === 'inserting' ? { phase: 'turning', spins: 0 } : previous);
  }, []);
  if (suspended) return null;

  const cardSettled = () => {
    if (motion.phase !== 'dispensing' || motion.cardId !== nextId || !art.face) return;
    setCards([...cards, motion.cardId]);
    setMotion({ phase: 'idle' });
  };
  const canPlay = () => active.current;
  const interact = () => {
    if (machineStopped) return;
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

  const announcement = reveal.error ?? (reveal.retryOrder ? 'Retry checking this card order.'
    : cabinetUnavailable ? 'The vending machine image could not load. Retry or return to the shop.'
    : art.failed ? 'Card artwork could not load. Retry loading the artwork or return to the shop.'
    : complete ? 'Tap outside to finish'
    : stalled ? 'Still waiting for your card. You can keep using the machine or return to the shop.'
    : motion.phase === 'idle' ? `Tap the machine to insert ${cards.length ? 'another' : 'a'} coin`
    : motion.phase === 'inserting' ? 'Coin going in…'
    : motion.phase === 'dispensing' ? `Card #${motion.cardId}`
    : cardEngaged ? 'One more turn'
    : !art.face && motion.spins > 0 ? 'Waiting for your card…'
    : 'Turn the knob');
  return createPortal(<ModalFocusScope ariaLabel="Divination Machina X vending machine"
    className="reveal-overlay dmx-vending-overlay" style={style}
    focusTarget="scope" focusKey={retry?.label ?? (canClose ? 'close' : 'machine')} onEscape={() => { if (canClose) onClose(); }}
    onClick={event => { if (complete && event.target === event.currentTarget) onClose(); }}>
    <div className="dmx-stage">
      <button type="button" className="dmx-machine-button" aria-label={complete ? 'All cards dispensed' : motion.phase === 'idle' ? 'Insert a coin' : 'Turn the knob'}
        aria-disabled={machineStopped || motion.phase === 'inserting' || motion.phase === 'dispensing'} onClick={interact}
        onKeyDown={event => { if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault(); }}>
        <DmxMachineMechanism onCabinetStatus={setCabinet} cabinetSrc={cabinetAttempt ? `${DMX_CABINET_IMAGE}?retry=${cabinetAttempt}` : DMX_CABINET_IMAGE} turn={turn}
          coinOrigin={motion.phase === 'inserting' ? motion.origin : null}
          cardEngaged={cardEngaged} turnProgress={motion.phase === 'turning' ? motion.spins / spinsToRelease : motion.phase === 'dispensing' ? 1 : 0}
          dispensingFace={motion.phase === 'dispensing' ? art.face : undefined}
          cardTarget={motion.phase === 'dispensing' ? motion.target : null}
          onCoinInserted={coinInserted} onCardSettled={cardSettled} />
      </button>
      <CoinRow quantity={reveal.quantity} spent={spent} nextCoin={nextCoin} />
    </div>
    <span className="dmx-vending-status" role="status">{announcement}</span>
    {canClose && <div className="dmx-vending-tools">
      {!complete && (failed ? <LuCircleAlert className="dmx-vending-indicator" size={16} aria-hidden="true" />
        : <LuLoaderCircle className="dmx-vending-indicator dmx-vending-wait" size={16} aria-hidden="true" />)}
      {retry && <button type="button" className="dmx-vending-close" aria-label={retry.label} onClick={retry.run}>
        <LuRotateCw size={20} aria-hidden="true" />
      </button>}
      <button type="button" className="dmx-vending-close" data-complete={complete || undefined}
        aria-label={complete ? 'Finish reveal' : reveal.error ? 'Close' : 'Return to shop'} onClick={onClose}>
        <LuX size={20} aria-hidden="true" />
      </button>
    </div>}
    <CardPile cards={cards} faces={art.faces} target={pile} complete={complete} />
  </ModalFocusScope>, document.body);
}

export function DmxVendingMachine({ quantity, reveal, suspended = false, onClose }: {
  quantity: number; reveal: DmxVendingReveal | null; suspended?: boolean; onClose: () => void;
}) {
  const anchor = useRef<HTMLDivElement>(null);
  return <>
    <MintPreview quantity={1} quantityLabel="Divination Machina X" boxMedia={{ aspectRatio: 2 / 3 }}
      renderPreviewPrimary={() => <div className="dmx-machine-preview" ref={anchor} style={{ visibility: reveal && !suspended ? 'hidden' : undefined }}>
        <img className="dmx-machine-cover" src={DMX_CABINET_IMAGE} alt="Divination Machina X vending machine" draggable={false} />
        <CoinRow quantity={quantity} />
      </div>} />
    {reveal && <VendingSession key={reveal.key} anchor={anchor} reveal={reveal} suspended={suspended} onClose={onClose} />}
  </>;
}
