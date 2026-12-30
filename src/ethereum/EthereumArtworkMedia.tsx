import { Component, lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { EthereumInventoryItem } from '../../shared/ethereum/protocol';
import { requireRevealHtmlFrame } from '../../shared/ethereum/revealMediaPreflight';
import { abortScope } from '../lib/abortScope';
import { playMutedAutoplayVideo } from '../lib/autoplayVideo';
import { useNearViewport } from '../hooks/useNearViewport';
import { useReducedMotion } from '../hooks/useReducedMotion';
import { ethereumInventoryView } from './state';
import { ethereumHtmlArtworkUrl, isEthereumGifUrl } from './artworkMedia';

const createModelViewer = () => lazy(() => import('./EthereumModelViewer'));

class ModelErrorBoundary extends Component<{ children: ReactNode; onError: () => void }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch() { this.props.onError(); }
  render() { return this.state.failed ? null : this.props.children; }
}

function HtmlArtwork({ src, name, onUnavailable }: { src: string; name: string; onUnavailable?: () => void }) {
  const [stage, setStage] = useState<'checking' | 'loading' | 'visible'>('checking');
  useEffect(() => {
    const controller = new AbortController();
    const { signal, dispose } = abortScope([controller.signal], 10_000);
    async function checkPage() {
      try {
        const response = await fetch(src, { method: 'HEAD', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
          cache: 'no-store', signal });
        const type = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
        if (response.status !== 200 || type !== 'text/html') throw new Error('Artwork unavailable');
        requireRevealHtmlFrame(response.headers, src, window.location.origin);
        if (!controller.signal.aborted) setStage('loading');
      } catch {
        if (!controller.signal.aborted) onUnavailable?.();
      } finally {
        dispose();
      }
    }
    void checkPage();
    return () => controller.abort();
  }, [src, onUnavailable]);
  if (stage === 'checking') return null;
  return <iframe title={`${name} interactive artwork`} sandbox="allow-scripts" referrerPolicy="no-referrer"
    tabIndex={stage === 'visible' ? 0 : -1} src={src} style={{ visibility: stage === 'visible' ? 'visible' : 'hidden' }}
    onLoad={() => setStage('visible')} />;
}

export function EthereumArtworkMedia({ item, viewer = false, fullscreen = false, chrome = true, htmlEnabled, onHtmlUnavailable }: {
  item: EthereumInventoryItem;
  viewer?: boolean;
  fullscreen?: boolean;
  chrome?: boolean;
  htmlEnabled?: boolean;
  onHtmlUnavailable?: () => void;
}) {
  const preview = ethereumInventoryView(item);
  const dimensions = preview.imageDimensions;
  const ratio = dimensions ? dimensions.width / dimensions.height : undefined;
  const maximumWidth = item.aspectRatio ? '' : dimensions ? `${dimensions.width}px, ` : '';
  const root = useRef<HTMLSpanElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const active = useNearViewport(root, { alwaysActive: viewer });
  const reducedMotion = useReducedMotion();
  const [failedVideo, setFailedVideo] = useState<string | null>(null);
  const [readyVideo, setReadyVideo] = useState<string | null>(null);
  const [failedImage, setFailedImage] = useState<string | null>(null);
  const [failedGif, setFailedGif] = useState<string | null>(null);
  const [ModelViewer, setModelViewer] = useState(createModelViewer);
  const [modelAttempt, setModelAttempt] = useState(0);
  const [readyModel, setReadyModel] = useState<object | null>(null);
  const [failedModel, setFailedModel] = useState<object | null>(null);
  const movingMedia = item.category === 'video' || item.category === 'animated' ? item.animation_url : undefined;
  const gif = isEthereumGifUrl(movingMedia) ? movingMedia : undefined;
  const animation = gif ? undefined : movingMedia;
  const image = gif && active && !reducedMotion && failedGif !== gif ? gif : preview.image;
  const model = item.category === '3d' && viewer ? item.animation_url : undefined;
  const html = viewer && (htmlEnabled ?? !reducedMotion) ? ethereumHtmlArtworkUrl(item) : undefined;
  const modelKey = `${model}:${item.name}:${modelAttempt}`;
  const modelSession = useMemo(() => ({}), [modelKey]);
  const showModel = Boolean(model && failedModel !== modelSession);
  const modelReady = showModel && readyModel === modelSession;
  useEffect(() => {
    const media = video.current;
    if (!media) return;
    if (active && !reducedMotion) playMutedAutoplayVideo(media);
    else media.pause();
    return () => media.pause();
  }, [active, animation, reducedMotion]);
  const showVideo = Boolean(animation && active && failedVideo !== animation && (viewer || !reducedMotion));
  const toggleVideo = () => {
    const media = video.current;
    if (!media) return;
    if (media.paused) playMutedAutoplayVideo(media);
    else media.pause();
  };
  return <span ref={root} className={`ethereum111k__artwork-media${viewer ? ' ethereum111k__artwork-media--viewer' : ''}${fullscreen ? ' ethereum111k__artwork-media--fullscreen' : ''}`}
    style={{ aspectRatio: ratio, ...(viewer && ratio && !fullscreen ? { width: `min(100%, ${maximumWidth}calc(60svh * ${ratio}))` } : {}) }}>
    <img className={viewer ? 'ethereum111k__view-image' : undefined} src={image}
      width={dimensions?.width} height={dimensions?.height} alt={item.name} loading="lazy" decoding="async"
      hidden={modelReady || failedImage === image} onError={() => {
        if (image === gif) setFailedGif(gif ?? null);
        else setFailedImage(image ?? null);
      }} />
    {html ? <HtmlArtwork key={html} src={html} name={item.name} onUnavailable={onHtmlUnavailable} /> : null}
    {showVideo ? <video key={animation} ref={video} src={animation} poster={preview.image}
      width={dimensions?.width} height={dimensions?.height} aria-label={item.name}
      autoPlay={!reducedMotion} loop muted playsInline controls={viewer && chrome} preload="metadata"
      tabIndex={viewer && !chrome ? 0 : undefined} role={viewer && !chrome ? 'button' : undefined}
      onClick={viewer && !chrome ? toggleVideo : undefined}
      onKeyDown={viewer && !chrome ? event => {
        if (event.key !== ' ' && event.key !== 'Enter') return;
        event.preventDefault();
        toggleVideo();
      } : undefined}
      style={{ opacity: viewer || readyVideo === animation ? 1 : 0 }}
      onLoadedData={event => {
        setReadyVideo(animation!);
        if (!reducedMotion) playMutedAutoplayVideo(event.currentTarget);
      }} onError={() => setFailedVideo(animation!)} /> : null}
    {showModel ? <span className="ethereum111k__model" style={{ opacity: modelReady ? 1 : 0 }}>
      <ModelErrorBoundary key={modelKey} onError={() => setFailedModel(modelSession)}>
        <Suspense fallback={null}>
          <ModelViewer src={model!} label={item.name} onReady={() => setReadyModel(modelSession)} onError={() => setFailedModel(modelSession)} />
        </Suspense>
      </ModelErrorBoundary>
    </span> : null}
    {failedImage === image && !html && !modelReady && (!showVideo || readyVideo !== animation) ? <span className="placeholder" role="status">Artwork unavailable</span> : null}
    {model && chrome ? <span className="ethereum111k__model-status" role="status">
      {failedModel === modelSession ? <>3D model unavailable. <button type="button" onClick={() => {
        setModelAttempt(value => value + 1);
        setModelViewer(createModelViewer);
      }}>Retry</button></> : modelReady ? 'Drag to rotate · Scroll or pinch to zoom' : 'Loading 3D model…'}
    </span> : null}
  </span>;
}
