import { useEffectEvent, useLayoutEffect, useRef, type CSSProperties } from 'react';
import { DMX_CARD_ASPECT_RATIO } from '../../shared/fulfillmentProducts';
import { DmxCardFace } from './useDmxVendingArt';

export type DmxMachinePoint = { x: number; y: number; width: number; angle?: number };

export const DMX_CABINET_IMAGE = '/dmx/vending.webp';
export const DMX_COIN_IMAGE = 'https://cdn.lil.org/nft/dmx/coin_b.webp';

type Props = {
  cabinetSrc?: string;
  onCabinetStatus: (status: 'ready' | 'failed') => void;
  coinSrc?: string;
  onCoinStatus?: (status: 'ready' | 'failed') => void;
  turn?: number;
  turnProgress?: number;
  coinOrigin?: DmxMachinePoint | null;
  cardFace?: HTMLImageElement;
  cardTarget?: DmxMachinePoint | null;
  onCoinInserted?: () => void;
  onCardEmerged?: () => void;
  onCardSettled?: () => void;
};

const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
const easeOut = 'cubic-bezier(.18,.78,.29,1)';

function playFlight(element: HTMLElement, frames: Keyframe[], duration: number, done: () => void,
  milestone?: { offset: number; run: () => void }) {
  if (typeof element.animate !== 'function') {
    const timeout = window.setTimeout(() => { milestone?.run(); done(); }, 0);
    return () => window.clearTimeout(timeout);
  }
  const animation = element.animate(frames, { duration, fill: 'both' });
  let frame = 0;
  let reached = false;
  const reachMilestone = () => {
    if (reached) return;
    reached = true;
    milestone?.run();
  };
  const checkMilestone = () => {
    if (Number(animation.currentTime) >= duration * milestone!.offset) reachMilestone();
    else frame = window.requestAnimationFrame(checkMilestone);
  };
  if (milestone) frame = window.requestAnimationFrame(checkMilestone);
  animation.onfinish = () => {
    window.cancelAnimationFrame(frame);
    reachMilestone();
    done();
  };
  const finish = () => animation.finish();
  window.addEventListener('resize', finish, { once: true });
  return () => {
    window.cancelAnimationFrame(frame);
    window.removeEventListener('resize', finish);
    animation.onfinish = null;
    animation.cancel();
  };
}

function insertCoin(coin: HTMLElement, machine: DOMRect, origin: DmxMachinePoint, done: () => void) {
  const endX = machine.left + machine.width * 757 / 1024;
  const endY = machine.top + machine.height * 538 / 1536;
  const dx = origin.x - endX;
  const dy = origin.y - endY;
  const size = Math.max(1, origin.width);
  const slotScale = Math.min(1.28, machine.height * .05 / size);
  const pose = (x: number, y: number, tilt: number, spin: number, scale: number) =>
    `translate(${x}px, ${y}px) rotate(${tilt}deg) rotateY(${spin}deg) scale(${scale})`;
  coin.style.width = `${size}px`;
  coin.style.margin = `${-size / 2}px`;
  if (reducedMotion()) return playFlight(coin, [{ opacity: .8 }, { opacity: 0 }], 140, done);
  return playFlight(coin, [
    { offset: 0, transform: pose(dx, dy, origin.angle ?? 0, 0, 1), easing: easeOut },
    { offset: .32, transform: pose(dx * .66, dy * .43, -22, -50, 1.18) },
    { offset: .56, transform: pose(dx * .15, -size * .44, 6, -157, slotScale * 1.04), easing: easeOut },
    { offset: .69, transform: pose(0, 0, 0, -233, slotScale), opacity: 1 },
    { offset: .83, transform: pose(0, 0, 0, -260, slotScale), opacity: 1, easing: 'ease-in' },
    { offset: .93, transform: pose(0, 1, 0, -269, slotScale * .77), opacity: 0 },
    { offset: 1, transform: pose(0, 1, 0, -270, 0), opacity: 0 },
  ], 650, done);
}

function dispenseCard(card: HTMLElement, slot: DOMRect, machine: DOMRect, target: DmxMachinePoint, emerged: () => void, done: () => void) {
  const x = slot.left + slot.width / 2;
  const y = slot.top;
  const heroWidth = Math.max(1, Math.min(machine.width * .95, window.innerWidth * .53, window.innerHeight * .27));
  const heroHeight = heroWidth / DMX_CARD_ASPECT_RATIO;
  const leftLimit = heroWidth / 2 + 10;
  const heroX = Math.min(window.innerWidth - leftLimit, Math.max(leftLimit, x)) - x;
  const heroY = Math.max(10, Math.min(window.innerHeight - heroHeight - 10, machine.top + machine.height * .48 - heroHeight / 2)) - y;
  card.style.width = `${heroWidth}px`;
  const emerging = (hidden: string) => ({
    transform: `scale(${slot.width / heroWidth}) translateY(calc(-1 * ${hidden}))`,
    clipPath: `inset(${hidden} 0 0)`,
  });
  const pose = (dx: number, dy: number, degrees: number, scale = 1) =>
    `translate(${dx}px, ${dy}px) rotate(${degrees}deg) scale(${scale})`;
  const inspected = pose(heroX, heroY, -2);
  const landed = pose(target.x - x, target.y - target.width / DMX_CARD_ASPECT_RATIO / 2 - y, 0, target.width / heroWidth);
  if (reducedMotion()) {
    emerged();
    return playFlight(card, [{ transform: landed, opacity: 0 }, { transform: landed, opacity: 1 }], 160, done);
  }
  const emergedOffset = .28;
  return playFlight(card, [
    { offset: 0, ...emerging('var(--dmx-card-hidden)'), easing: easeOut },
    { offset: .19, ...emerging('66.67%') },
    { offset: emergedOffset, ...emerging('0%'), easing: easeOut },
    { offset: .45, transform: pose(heroX, heroY - 4, -4, 1.025), clipPath: 'inset(-40%)', easing: easeOut },
    { offset: .52, transform: inspected, clipPath: 'inset(-40%)' },
    { offset: .77, transform: inspected, clipPath: 'inset(-40%)', easing: 'cubic-bezier(.52,.03,.23,1)' },
    { offset: 1, transform: landed, clipPath: 'inset(-40%)' },
  ], 1720, done, { offset: emergedOffset, run: emerged });
}

export function DmxMachineMechanism({ onCabinetStatus, cabinetSrc = DMX_CABINET_IMAGE, coinSrc = DMX_COIN_IMAGE, onCoinStatus, turn = 0, turnProgress = 0, coinOrigin = null, cardFace,
  cardTarget = null, onCoinInserted, onCardEmerged, onCardSettled }: Props) {
  const frame = useRef<HTMLSpanElement>(null);
  const cabinet = useRef<HTMLSpanElement>(null);
  const coin = useRef<HTMLImageElement>(null);
  const slot = useRef<HTMLSpanElement>(null);
  const card = useRef<HTMLSpanElement>(null);
  const lastTurn = useRef(turn);
  const inserted = useEffectEvent(() => onCoinInserted?.());
  const emerged = useEffectEvent(() => onCardEmerged?.());
  const settled = useEffectEvent(() => onCardSettled?.());
  const tooth = [0, .16, -.09, .08][(turn + 3) % 4];
  const tension = Math.min(1, Math.max(0, turnProgress));
  const release = Boolean(cardTarget);
  const cardEngaged = Boolean(cardFace && !release);
  const load = cardEngaged ? 1.25 : release ? 1.05 : .44 + tension * .53 + tooth;
  const strokeMs = cardEngaged ? 310 : release ? 270 : Math.round(235 + load * 42);
  const turnStyle = {
    '--machine-art': `url("${cabinetSrc}")`,
    '--dmx-stroke': `${14 + load * 15}%`,
    '--dmx-stroke-time': `${strokeMs}ms`,
    '--dmx-rim-height': `${57.4 + tooth * 6}%`,
    '--dmx-glint-size': `${2 + load * 1.6}%`,
  } as CSSProperties;
  const rockCabinet = useEffectEvent(() => {
    if (!cabinet.current?.animate || reducedMotion()) return;
    const direction = turn % 2 ? 1 : -1;
    const tilt = (amount: number, lift: number, scale = 1) =>
      `translateY(${cardFace ? 0 : lift * load}px) rotate(${direction * amount * load}deg) scaleY(${scale})`;
    const kick = cabinet.current.animate([
      { transform: tilt(.76, 1, 1 - load * .004), easing: 'ease-out' },
      { offset: .28, transform: tilt(.26, .32) },
      { offset: .34, transform: tilt(.84, 1.35, 1 - load * .005), easing: easeOut },
      { offset: .53, transform: tilt(-.36, -.75), easing: 'ease-in-out' },
      { offset: .77, transform: tilt(.12, .24), easing: 'ease-out' },
      { transform: 'none' },
    ], { duration: strokeMs });
    return () => kick.cancel();
  });
  useLayoutEffect(() => {
    if (!coinOrigin || !frame.current || !coin.current) return;
    return insertCoin(coin.current, frame.current.getBoundingClientRect(), coinOrigin, inserted);
  }, [coinOrigin]);
  useLayoutEffect(() => {
    if (!cardFace || !cardTarget || !slot.current || !frame.current || !card.current) return;
    return dispenseCard(card.current, slot.current.getBoundingClientRect(), frame.current.getBoundingClientRect(), cardTarget, emerged, settled);
  }, [cardFace, cardTarget]);
  useLayoutEffect(() => {
    const tapped = turn !== lastTurn.current;
    lastTurn.current = turn;
    if (tapped && !coinOrigin) return rockCabinet();
  }, [turn, coinOrigin]);
  const slotCard = cardFace && <span className="dmx-mechanism__slot" ref={slot}>
    <span className={release ? 'dmx-mechanism__paper' : 'dmx-mechanism__lip'} ref={card}>
      <DmxCardFace image={cardFace} />
    </span>
  </span>;
  return <span className="dmx-mechanism" aria-hidden="true" ref={frame}>
    <span ref={cabinet} className="dmx-mechanism__cabinet" data-vending={cardFace ? true : undefined}>
      <img className="dmx-mechanism__machine" src={cabinetSrc} alt="" draggable={false}
        onLoad={() => onCabinetStatus('ready')} onError={() => onCabinetStatus('failed')} />
      {turn > 0 && <span key={turn} className="dmx-mechanism__turn" style={turnStyle}>
        <span className="dmx-mechanism__barrel" />
        <span className="dmx-mechanism__glint" />
      </span>}
      {cardEngaged && slotCard}
    </span>
    {coinOrigin && <img ref={coin} className="dmx-mechanism__coin" src={coinSrc} alt="" draggable={false}
      onLoad={() => onCoinStatus?.('ready')} onError={() => onCoinStatus?.('failed')} />}
    {release && slotCard}
  </span>;
}
