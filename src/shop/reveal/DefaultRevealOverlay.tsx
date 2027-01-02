import { useEffect, useMemo, useRef, useSyncExternalStore, type CSSProperties } from 'react';
import { useFigureMetadataTargets } from '../../hooks/useFigureMetadata';
import { figureMetadataCacheKey } from '../../lib/figureMetadata';
import { getMediaIdForFigureId } from '../../lib/figureMediaMap';
import type { RendererProps } from './renderers/views';
import { MediaWithFallback } from '../../components/MediaWithFallback';
import type { DropRevealFrameSourceSequence } from '../../config/dropsExtraContent';
import { joinDropAssetUrl } from '../../lib/dropContent';
import { resolveRevealFrameSrc } from '../../lib/revealFrameSequence';
import type { ShopRevealController } from './useShopReveal';
import { RevealBoxImage, RevealOverlayShell } from './RevealOverlayShell';

export function RevealFrame({ reveal, sequence, fallback }: {
  reveal: Pick<ShopRevealController, 'playback' | 'revealOverlay' | 'revealOverlayClosing'>;
  sequence?: DropRevealFrameSourceSequence;
  fallback?: string;
}) {
  const { playback, revealOverlay, revealOverlayClosing } = reveal;
  const frame = useSyncExternalStore(playback.subscribe, playback.getSnapshot, playback.getSnapshot);
  const playing = revealOverlay?.autoOpening && !revealOverlayClosing;
  useEffect(() => {
    if (!playing) return;
    const timeout = window.setTimeout(playback.tick, 30);
    return () => window.clearTimeout(timeout);
  }, [playback, playing, frame]);

  if (!revealOverlay) return null;
  const image = frame ? resolveRevealFrameSrc(sequence, frame) || revealOverlay.image || fallback : undefined;
  return <RevealBoxImage name={revealOverlay.name} src={image} />;
}

function mediaStyle(revealOverlay: RendererProps['overlay'], count: number) {
  const width = revealOverlay.targetRect.width;
  const height = revealOverlay.targetRect.height;
  const base = Math.min(width, height);
  const baseSize = Math.floor(Math.min(base * 0.7, 220));
  const widthCap = width < 240 ? 0.42 : width < 320 ? 0.48 : width < 420 ? 0.52 : 0.6;
  const maxByWidth = Math.floor(width * widthCap);
  const maxByHeight = Math.floor(height * 0.9);
  const maxSize = Math.floor(Math.min(baseSize * 1.4, maxByWidth, maxByHeight));
  const densityScale = count <= 3 ? 0.8 : count <= 5 ? 0.68 : count <= 8 ? 0.56 : 0.48;
  const size = Math.max(48, Math.floor(maxSize * densityScale));
  const shiftY = Math.floor(size * 0.1);
  return {
    '--reveal-media-size': `${size}px`,
    '--reveal-media-shift-y': `${shiftY}px`,
  } as CSSProperties;
}

export function DefaultRevealOverlay({ reveal, overlay: revealOverlay, plan, shared }: RendererProps) {
  const { content } = plan;
  const { dropId, revealedIds, frame, phase } = revealOverlay;
  const { figureMetadataByKey, requireKnownDropConfig, figureReferenceForDropId, play } = reveal;
  const animated = content.reveal.mode === 'animated';
  const { mediaStart = 1 } = content.reveal.frameTiming ?? {};
  const showRevealOutcome = Boolean(revealedIds?.length && (!animated || frame >= mediaStart));
  const stage = phase === 'preparing' ? 'preparing' : showRevealOutcome ? 'revealed' : 'ready';
  const revealMediaBase = content.figures.revealVideoBaseUrl;
  const videos = content.figures.revealPresentation === 'videos';
  const revealMediaItems = useMemo(() => {
    if (!revealedIds?.length) return [];
    const drop = requireKnownDropConfig(dropId, 'reveal overlay');
    return revealedIds.map((figureId, index) => {
      const meta = figureMetadataByKey[figureMetadataCacheKey(dropId, figureId)];
      return {
        figureId, index, image: meta?.image, name: meta?.name || figureReferenceForDropId(dropId, figureId),
        mediaId: videos ? getMediaIdForFigureId(figureId, drop.figureMedia) : undefined,
      };
    });
  }, [dropId, revealedIds, requireKnownDropConfig, figureMetadataByKey, figureReferenceForDropId, videos]);
  useFigureMetadataTargets(revealMediaItems.map(({ figureId }) => ({ dropId, figureId })));
  const played = useRef(false);
  useEffect(() => {
    if (showRevealOutcome && !played.current) {
      played.current = true;
      play('reveal');
    }
  }, [play, showRevealOutcome]);

  return (
    <RevealOverlayShell
      name={revealOverlay.name}
      image={<RevealFrame
        reveal={reveal}
        sequence={animated ? content.reveal.frameSequence : undefined}
        fallback={content.box.previewImageUrl}
      />}
      stage={stage}
      active={shared.active}
      closing={shared.closing}
      suspended={shared.suspended}
      style={shared.overlayStyle}
      busy={reveal.revealLoading === revealOverlay.id}
      disabled={!reveal.canAdvance}
      showOutcome={showRevealOutcome}
      onDismiss={shared.onDismiss}
      onReveal={reveal.handleRevealOverlayClick}
      onTransitionEnd={shared.onTransitionEnd}
    >
        {revealMediaItems.length ? (
          <div
            className={`reveal-overlay__media${showRevealOutcome ? ' reveal-overlay__media--visible' : ''}`}
            style={mediaStyle(revealOverlay, revealMediaItems.length)}
            aria-hidden="true"
          >
            {revealMediaItems.map(({ figureId, mediaId, image, index, name }) => {
              const count = revealMediaItems.length;
              const angle = -Math.PI / 2 + (index * (Math.PI * 2)) / Math.max(count, 1);
              const ring = count <= 1 ? 0 : count <= 3 ? 28 : count <= 5 ? 32 : count <= 8 ? 36 : 40;
              const left = 50 + Math.cos(angle) * ring;
              const top = 50 + Math.sin(angle) * ring;
              return (
                <div
                  key={`${revealOverlay.id}-${figureId}-${index}`}
                  className="reveal-overlay__media-item"
                  style={{
                    left: showRevealOutcome ? `${left}%` : '50%',
                    top: showRevealOutcome ? `${top}%` : '50%',
                    ['--reveal-media-delay' as never]: `${index * 70}ms`,
                  }}
                >
                  <div className="reveal-overlay__media-float">
                    {videos && revealMediaBase && mediaId ? (
                      <video
                        className="reveal-overlay__video"
                        autoPlay
                        muted
                        loop
                        playsInline
                        preload="metadata"
                        poster={image}
                        draggable={false}
                      >
                        <source
                          src={joinDropAssetUrl(revealMediaBase, `${mediaId}.mov`)}
                          type='video/quicktime; codecs="hvc1"'
                        />
                        <source src={joinDropAssetUrl(revealMediaBase, `${mediaId}.webm`)} type="video/webm" />
                      </video>
                    ) : (
                      <MediaWithFallback
                        dropId={revealOverlay.dropId}
                        imageSources={image ? [image] : []}
                        imageProps={{ alt: name, className: 'reveal-overlay__still', draggable: false }}
                        renderPlaceholder={(hidden) => (
                          <div className="reveal-overlay__still reveal-overlay__still--placeholder" hidden={hidden} />
                        )}
                      />
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        ) : null}
    </RevealOverlayShell>
  );
}
