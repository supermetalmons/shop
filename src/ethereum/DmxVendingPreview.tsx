import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { MintPreview } from '../components/MintPreview';
import { DMX_CABINET_IMAGE, DMX_COIN_IMAGE, dmxAssetLoadTimeout, dmxAssetRetryDelay, scheduleDmxRevealRetry } from './dmxVendingMedia';

export type DmxVendingReveal = {
  key: string;
  lookupId?: number;
  quantity: number;
  cardIds: readonly number[];
  assignmentUncertain?: boolean;
  error?: string;
  retryOrder?: () => void;
  opener?: HTMLElement | null;
};

type ImageStatus = 'loading' | 'ready' | 'failed';
type ImageLoad = { src: string; attempt: number; preview: ImageStatus; overlay: ImageStatus };
type ImageResult = Exclude<ImageStatus, 'loading'>;

export type DmxVendingSessionProps = {
  anchor: RefObject<HTMLDivElement | null>;
  reveal: DmxVendingReveal;
  onClose: () => void;
  onDismissStart?: () => void;
  cabinet: ImageLoad;
  onCabinetStatus: (result: ImageStatus) => void;
  coinSrc: string;
  onCoinStatus: (result: ImageStatus) => void;
  suspended: boolean;
};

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

export function CoinRow({ quantity, spent = 0, nextCoin, src, onStatus }: {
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

export function DmxVendingPreview({ quantity, reveal, suspended = false, onDismissStart, onClose, onPreviewClick, renderReveal }: {
  quantity: number;
  reveal: DmxVendingReveal | null;
  suspended?: boolean;
  onDismissStart?: () => void;
  onClose: () => void;
  onPreviewClick?: () => void;
  renderReveal?: (props: DmxVendingSessionProps) => ReactNode;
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
    {reveal && renderReveal?.({ anchor, reveal, cabinet, onCabinetStatus: status => cabinet.onStatus('overlay', status),
      coinSrc: coin.src, onCoinStatus: status => coin.onStatus('overlay', status), suspended, onDismissStart, onClose })}
  </>;
}
