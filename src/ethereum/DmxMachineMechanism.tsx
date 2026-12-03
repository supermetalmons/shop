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
  cardEngaged?: boolean;
  coinOrigin?: DmxMachinePoint | null;
  dispensingFace?: HTMLImageElement;
  cardTarget?: DmxMachinePoint | null;
  onCoinInserted?: () => void;
  onCardSettled?: () => void;
};

const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
const easeOut = 'cubic-bezier(.18,.78,.29,1)';

function playFlight(element: HTMLElement, frames: Keyframe[], duration: number, done: () => void) {
  if (typeof element.animate !== 'function') {
    const timeout = window.setTimeout(done, 0);
    return () => window.clearTimeout(timeout);
  }
  const animation = element.animate(frames, { duration, fill: 'both' });
  animation.onfinish = done;
  const finish = () => animation.finish();
  window.addEventListener('resize', finish, { once: true });
  return () => {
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

function dispenseCard(card: HTMLElement, machine: DOMRect, target: DmxMachinePoint | null, done: () => void) {
  const x = machine.left + machine.width * 510 / 1024;
  const y = machine.top + machine.height * 997 / 1536;
  const width = Math.max(1, machine.width * 218 / 1024);
  const height = width / DMX_CARD_ASPECT_RATIO;
  const heroWidth = Math.max(1, Math.min(machine.width * .95, window.innerWidth * .53, window.innerHeight * .27));
  const heroHeight = heroWidth / DMX_CARD_ASPECT_RATIO;
  const leftLimit = heroWidth / 2 + 10;
  const heroX = Math.min(window.innerWidth - leftLimit, Math.max(leftLimit, x)) - x;
  const heroY = Math.max(10, Math.min(window.innerHeight - heroHeight - 10, machine.top + machine.height * .48 - heroHeight / 2)) - y;
  const heroScale = heroWidth / width;
  const lipHeight = machine.height * .012;
  const engagedTop = -height * .42 + lipHeight;
  const engagedClip = `inset(${100 * (1 - lipHeight / (height * .42))}% 0 0)`;
  card.style.width = `${heroWidth}px`;
  card.style.marginLeft = `${-heroWidth / 2}px`;
  const pose = (dx: number, dy: number, degrees: number, sx: number, sy = sx) =>
    `translate(${dx}px, ${dy}px) rotate(${degrees}deg) scale(${sx / heroScale}, ${sy / heroScale})`;
  const inspected = pose(heroX, heroY, -2, heroScale);
  const landed = target ? pose(target.x - x, target.y - target.width / DMX_CARD_ASPECT_RATIO / 2 - y, 0, target.width / width) : inspected;
  if (reducedMotion()) {
    return playFlight(card, [{ transform: landed, opacity: 0 }, { transform: landed, opacity: 1 }], 160, done);
  }
  return playFlight(card, [
    { offset: 0, transform: pose(0, engagedTop, 0, 1, .42), clipPath: engagedClip },
    { offset: .06, transform: pose(0, engagedTop, 0, 1, .42), clipPath: engagedClip, easing: easeOut },
    { offset: .19, transform: pose(0, -height * .28, 0, 1, .42), clipPath: 'inset(66.67% 0 0)' },
    { offset: .28, transform: pose(0, 0, 0, 1, .60), clipPath: 'inset(0% 0 0)', easing: easeOut },
    { offset: .45, transform: pose(heroX, heroY - 4, -4, heroScale * 1.025), clipPath: 'inset(-40%)', easing: easeOut },
    { offset: .52, transform: inspected, clipPath: 'inset(-40%)' },
    { offset: .77, transform: inspected, clipPath: 'inset(-40%)', easing: 'cubic-bezier(.52,.03,.23,1)' },
    { offset: 1, transform: landed, clipPath: 'inset(-40%)' },
  ], 1720, done);
}

export function DmxMachineMechanism({ onCabinetStatus, cabinetSrc = DMX_CABINET_IMAGE, coinSrc = DMX_COIN_IMAGE, onCoinStatus, turn = 0, turnProgress = 0, cardEngaged = false, coinOrigin = null, dispensingFace,
  cardTarget = null, onCoinInserted, onCardSettled }: Props) {
  const frame = useRef<HTMLSpanElement>(null);
  const cabinet = useRef<HTMLSpanElement>(null);
  const coin = useRef<HTMLImageElement>(null);
  const card = useRef<HTMLSpanElement>(null);
  const inserted = useEffectEvent(() => onCoinInserted?.());
  const settled = useEffectEvent(() => onCardSettled?.());
  const tooth = [0, .16, -.09, .08][(turn + 3) % 4];
  const tension = Math.min(1, Math.max(0, turnProgress));
  const release = Boolean(dispensingFace);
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
    const tilt = (amount: number, lift: number, scale = 1) =>
      `translateY(${lift * load}px) rotate(${amount * load}deg) scaleY(${scale})`;
    const kick = cabinet.current.animate([
      { transform: 'none' },
      { offset: .12, transform: tilt(.22, .24), easing: 'ease-out' },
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
    if (!dispensingFace || !frame.current || !card.current) return;
    return dispenseCard(card.current, frame.current.getBoundingClientRect(), cardTarget, settled);
  }, [dispensingFace, cardTarget]);
  useLayoutEffect(() => {
    if (turn) return rockCabinet();
  }, [turn]);
  return <span className="dmx-mechanism" aria-hidden="true" ref={frame}>
    <span ref={cabinet} className="dmx-mechanism__cabinet">
      <img className="dmx-mechanism__machine" src={cabinetSrc} alt="" draggable={false}
        onLoad={() => onCabinetStatus('ready')} onError={() => onCabinetStatus('failed')} />
      {turn > 0 && <span key={turn} className="dmx-mechanism__turn" style={turnStyle}>
        <span className="dmx-mechanism__barrel" />
        <span className="dmx-mechanism__glint" />
      </span>}
      {cardEngaged && <span className="dmx-mechanism__lip" />}
    </span>
    {coinOrigin && <img ref={coin} className="dmx-mechanism__coin" src={coinSrc} alt="" draggable={false}
      onLoad={() => onCoinStatus?.('ready')} onError={() => onCoinStatus?.('failed')} />}
    {dispensingFace && <span className="dmx-mechanism__paper" ref={card}>
      <DmxCardFace image={dispensingFace} />
    </span>}
  </span>;
}
