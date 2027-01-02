import { useCallback, type SyntheticEvent } from 'react';
import WipInteractiveCard from '../components/WipInteractiveCard';
import type { CardStackState } from './useCardStack';

type Props = {
  stack: CardStackState;
  label: string;
  interactive: boolean;
  locked: boolean;
  trackImageReady: boolean;
  onClick: (event: SyntheticEvent) => void;
  onImageReadyChange: (key: string, ready: boolean) => void;
};

function StackCard({
  stack, label, interactive, locked, trackImageReady, onClick, onImageReadyChange, index, depth,
}: Props & { index: number; depth: number }) {
  const { keys, cards, motion, row, cycling } = stack;
  const key = keys[index];
  const reportImage = useCallback((ready: boolean) => onImageReadyChange(key, ready), [key, onImageReadyChange]);
  const moving = cycling && index === stack.index;
  const active = !row && !cycling && index === stack.index;
  const next = !row && !active && !moving;
  const className = [
    'reveal-overlay__media-item',
    'wip-reveal__card-item',
    `wip-reveal__card-item--stack-depth-${depth}`,
    next && 'wip-reveal__card-item--next',
    moving && 'wip-reveal__card-item--cycling',
    moving && `wip-reveal__card-item--cycling-${motion}`,
    next && motion === 'settling' && index === stack.index - 1 && 'wip-reveal__card-item--cycle-settled',
    row && `wip-reveal__card-item--row wip-reveal__card-item--row-slot-${index}`,
    motion === 'spreading' && 'wip-reveal__card-item--row-spreading',
    (active || row) && interactive && 'wip-reveal__card-item--interactive',
    active && locked && 'wip-reveal__card-item--locked',
  ].filter(Boolean).join(' ');

  return (
    <div
      className={className}
      aria-hidden={!active && !row}
      onClick={next ? undefined : onClick}
      onAnimationEnd={event => stack.onAnimationEnd(event, index)}
    >
      <div className="reveal-overlay__media-float">
        <WipInteractiveCard
          card={cards[index]}
          interactive={!next && interactive}
          onImageReadyChange={active && trackImageReady ? reportImage : undefined}
          wakeOnInteractiveUnlock={false}
          interactionMode={moving ? 'settling' : 'normal'}
          ariaLabel={label}
          imageAlt={label}
        />
      </div>
    </div>
  );
}

export function CardStack(props: Props) {
  const { keys, index, cycling, row } = props.stack;
  const front = cycling ? index + 1 : index;
  const order = keys.map((_, slot) => slot);
  const visible = row ? order : [...order.slice(front), ...order.slice(0, front)].reverse();
  return visible.map(cardIndex => (
    <StackCard
      key={keys[cardIndex]}
      {...props}
      index={cardIndex}
      depth={(cardIndex - front + keys.length) % keys.length}
    />
  ));
}
