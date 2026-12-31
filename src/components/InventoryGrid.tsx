import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from 'react';
import type { InventoryItem, InventoryPreviewVideo } from '../types';
import { isDmxStripeDropId } from '../../shared/ethereum/dmxStripe';
import { getFrontendDrop } from '../config/deployment';
import { dropPolicy } from '../config/dropsExtraContent';
import { dropAssetCount, dropMintSelectionLabel } from '../../shared/dropLabels.ts';
import { getInventoryRevealRect } from '../lib/inventoryMediaRect';
import { playMutedAutoplayVideo } from '../lib/autoplayVideo';
import { useNearViewport } from '../hooks/useNearViewport';
import { useReducedMotion } from '../hooks/useReducedMotion';
import { ColorSchemeImage, colorSchemeBackgroundImageStyle } from './ColorSchemeImage';
import { INVENTORY_WINDOW_THRESHOLD, InventoryScrollAnchor, renderInventoryRows, useInventoryWindow } from './inventoryWindow';
import { MediaWithFallback } from './MediaWithFallback';
import {
  createMobileTapCandidate,
  findTouchByIdentifier,
  isMobileBrowser,
  prepareMobileTouchActivation,
  shouldCompleteMobileTapCandidate,
  updateMobileTapCandidateForMove,
  type MobileTapCandidate,
} from '../lib/mobileInteractionGuards';

type InventoryGridSharedProps = {
  items: InventoryItem[];
  scrollScope?: string;
  header?: { title: string; actions?: ReactNode; notice?: ReactNode };
  itemClassName?: string;
  className?: string;
  pendingRevealIds?: Set<string>;
  busyItemIds?: ReadonlySet<string>;
  displayOnlyIds?: ReadonlySet<string>;
  onReveal?: (id: string, rect: DOMRect) => void;
  onViewItem?: (item: InventoryItem, rect: DOMRect) => void;
  canRevealItem?: (item: InventoryItem) => boolean;
  revealSourceId?: string;
  revealLoadingId?: string | null;
  revealDisabled?: boolean;
  emptyStateVisibility?: 'visible' | 'hidden' | 'none';
  emptyStateContent?: string;
  figureMediaMode?: 'background' | 'image';
};

type InventoryGridDefaultProps = InventoryGridSharedProps & {
  interactionMode?: 'default';
  selected: Set<string>;
  onToggle: (id: string) => void;
};

type InventoryGridViewOnlyProps = InventoryGridSharedProps & {
  interactionMode: 'view-only';
  selected?: Set<string>;
  onToggle?: (id: string) => void;
  onViewItem: (item: InventoryItem, rect: DOMRect) => void;
};

type InventoryGridProps = InventoryGridDefaultProps | InventoryGridViewOnlyProps;

type InventoryTapCandidate = MobileTapCandidate & {
  itemId: string;
  target: HTMLElement;
};

type SuppressedMobileClick = {
  itemId: string;
  expiresAt: number;
};

type InventoryInteractionMode = 'select' | 'reveal' | 'view' | null;

type InventoryState = Pick<InventoryGridProps,
  'interactionMode' | 'pendingRevealIds' | 'busyItemIds' | 'displayOnlyIds' | 'onReveal' |
  'onViewItem' | 'canRevealItem' | 'revealLoadingId' | 'revealDisabled'> & {
  selected: Set<string>;
  onToggle: (id: string) => void;
  itemAt: (id: string) => InventoryItem | undefined;
};

const EMPTY_INVENTORY_SELECTION = new Set<string>();
const noopInventoryToggle = () => undefined;

function inventoryInteraction(item: InventoryItem, state: InventoryState): InventoryInteractionMode {
  if (state.busyItemIds?.has(item.id) || state.displayOnlyIds?.has(item.id)) return null;
  if (state.interactionMode !== 'view-only') {
    const pending = state.pendingRevealIds?.has(item.id);
    if (item.kind !== 'certificate' && !pending && item.status !== 'pending') return 'select';
    if (pending && state.onReveal && !state.selected.size && !state.revealDisabled &&
      state.revealLoadingId !== item.id && (!state.canRevealItem || state.canRevealItem(item))) return 'reveal';
  }
  return state.onViewItem ? 'view' : null;
}

function activateInventoryItem(item: InventoryItem, target: HTMLElement, state: InventoryState): boolean {
  switch (inventoryInteraction(item, state)) {
    case 'select':
      state.onToggle(item.id);
      return true;
    case 'reveal':
      state.onReveal?.(item.id, getInventoryRevealRect(target));
      return true;
    case 'view':
      state.onViewItem?.(item, getInventoryRevealRect(target));
      return true;
    case null:
      return false;
  }
}

type InventoryVideoMediaProps = {
  item: InventoryItem;
  sources: InventoryPreviewVideo['sources'];
  posterSrc?: string;
};

function InventoryVideoMedia({ item, sources, posterSrc }: InventoryVideoMediaProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const videoActive = useNearViewport(rootRef);
  const [videoFailed, setVideoFailed] = useState(false);
  const reducedMotion = useReducedMotion();
  const sourceKey = sources.map((source) => `${source.src}:${source.type || ''}`).join('|');
  const videoKey = `${posterSrc || ''}|${sourceKey}`;
  const showVideo = videoActive && !videoFailed && !reducedMotion;
  const showPoster = Boolean(posterSrc);
  const showPlaceholder = !showVideo && !showPoster;

  useEffect(() => {
    setVideoFailed(false);
  }, [posterSrc, sourceKey]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (!showVideo) {
      video.pause();
      return;
    }
    playMutedAutoplayVideo(video);
    return () => {
      video.pause();
    };
  }, [showVideo, sourceKey]);

  return (
    <div ref={rootRef} className="inventory__video-stack" role="img" aria-label={item.name}
      style={item.imageDimensions ? { aspectRatio: item.imageDimensions.width / item.imageDimensions.height } : undefined}>
      {posterSrc ? (
        <ColorSchemeImage
          dropId={item.dropId}
          className="inventory__video-poster"
          src={posterSrc}
          width={item.imageDimensions?.width}
          height={item.imageDimensions?.height}
          alt=""
          aria-hidden="true"
          loading="lazy"
          draggable={false}
          onDragStart={(evt) => evt.preventDefault()}
        />
      ) : null}
      {showVideo ? (
        <video
          key={videoKey}
          ref={videoRef}
          className="inventory__video"
          autoPlay
          loop
          muted
          playsInline
          preload="metadata"
          poster={posterSrc}
          width={item.imageDimensions?.width}
          height={item.imageDimensions?.height}
          aria-hidden="true"
          draggable={false}
          onDragStart={(evt) => evt.preventDefault()}
          onLoadStart={() => {
            setVideoFailed(false);
          }}
          onLoadedData={(evt) => {
            setVideoFailed(false);
            playMutedAutoplayVideo(evt.currentTarget);
          }}
          onCanPlay={(evt) => {
            setVideoFailed(false);
            playMutedAutoplayVideo(evt.currentTarget);
          }}
          onError={() => {
            setVideoFailed(true);
          }}
        >
          {sources.map((source) => (
            <source key={`${source.src}:${source.type || ''}`} src={source.src} type={source.type} />
          ))}
        </video>
      ) : null}
      <div className="placeholder" aria-hidden hidden={!showPlaceholder}>
        <span> </span>
      </div>
    </div>
  );
}

type InventoryImageWithFallbackProps = {
  dropId: string;
  src: string;
  alt: string;
  imageDimensions?: InventoryItem['imageDimensions'];
  ariaHidden?: boolean;
  decoding?: 'async' | 'auto' | 'sync';
  className?: string;
};

function InventoryImageWithFallback({
  dropId,
  src,
  alt,
  imageDimensions,
  ariaHidden = false,
  decoding,
  className = 'inventory__image',
}: InventoryImageWithFallbackProps) {
  return (
    <MediaWithFallback
      dropId={dropId}
      imageSources={[src]}
      imageProps={{
        className,
        alt: ariaHidden ? '' : alt,
        width: imageDimensions?.width,
        height: imageDimensions?.height,
        'aria-hidden': ariaHidden ? true : undefined,
        loading: 'lazy',
        decoding,
        draggable: false,
        onDragStart: (evt) => evt.preventDefault(),
      }}
      renderPlaceholder={(hidden) => (
        <div className="placeholder" aria-hidden hidden={hidden}>
          <span> </span>
        </div>
      )}
    />
  );
}

function InventoryFigureBackgroundMedia({ item }: { item: InventoryItem }) {
  const [figureImageFailed, setFigureImageFailed] = useState(false);
  const image = item.image;

  useEffect(() => {
    setFigureImageFailed(false);
  }, [image]);

  if (!image) {
    return (
      <div className="placeholder" aria-hidden>
        <span> </span>
      </div>
    );
  }

  return (
    <>
      <ColorSchemeImage
        dropId={item.dropId}
        src={image}
        alt=""
        aria-hidden="true"
        hidden
        loading="lazy"
        draggable={false}
        onDragStart={(evt) => evt.preventDefault()}
        onLoad={() => setFigureImageFailed(false)}
        onError={() => setFigureImageFailed(true)}
      />
      {figureImageFailed ? (
        <div className="placeholder" aria-hidden>
          <span> </span>
        </div>
      ) : (
        <div
          className="inventory__image color-scheme-background-image"
          style={colorSchemeBackgroundImageStyle(item.dropId, image)}
          role="img"
          aria-label={item.name}
        />
      )}
    </>
  );
}

function InventoryMedia({
  item,
  figureMediaMode = 'background',
}: {
  item: InventoryItem;
  figureMediaMode?: InventoryGridSharedProps['figureMediaMode'];
}) {
  const isFigure = item.kind === 'dude';
  const previewVideo = item.previewVideo;

  if (previewVideo) {
    const previewVideoSources = previewVideo.sources.filter((source) => source.src);
    if (previewVideoSources.length) {
      return <InventoryVideoMedia item={item} sources={previewVideoSources} posterSrc={previewVideo.posterSrc} />;
    }
  }

  if (!item.image) {
    return (
      <div className="placeholder" aria-hidden>
        <span> </span>
      </div>
    );
  }

  if (isFigure) {
    const isDmxCard = isDmxStripeDropId(item.dropId);
    if (isDmxCard || figureMediaMode === 'image') {
      return (
        <InventoryImageWithFallback
          dropId={item.dropId}
          src={item.image}
          alt={item.name}
          imageDimensions={item.imageDimensions}
          ariaHidden={!isDmxCard}
          className={isDmxCard ? 'inventory__image dmx-card--listed' : undefined}
          decoding="async"
        />
      );
    }

    return <InventoryFigureBackgroundMedia item={item} />;
  }

  return <InventoryImageWithFallback dropId={item.dropId} src={item.image} alt={item.name} imageDimensions={item.imageDimensions} />;
}

type InventoryTileProps = {
  item: InventoryItem;
  mode: InventoryInteractionMode;
  isSelected: boolean;
  isPendingReveal: boolean;
  isBusy: boolean;
  itemClassName?: string;
  figureMediaMode: InventoryGridSharedProps['figureMediaMode'];
  onActivate: (item: InventoryItem, target: HTMLElement, click?: MouseEvent<HTMLElement>) => void;
};

const InventoryTile = memo(function InventoryTile({
  item, mode, isSelected, isPendingReveal, isBusy, itemClassName, figureMediaMode, onActivate,
}: InventoryTileProps) {
  const isReceipt = item.kind === 'certificate';
  const canSelect = mode === 'select';
  const revealEnabled = mode === 'reveal';
  const viewEnabled = mode === 'view';
  const canInteract = mode !== null;
  const hasFooter = Boolean(item.assignedDudes?.length);
  const receipt = isReceipt ? dropPolicy(item.dropId).certificates : undefined;
  const media = item.kind === 'dude' ? dropPolicy(item.dropId).figures : receipt;
  const sizeLabel = isSelected
    ? dropMintSelectionLabel(getFrontendDrop(item.dropId), item.boxId ?? item.dudeId)
    : '';
  const contents = !isPendingReveal && item.assignedDudes?.length
    ? `Contains ${dropAssetCount(getFrontendDrop(item.dropId), 'figure', item.assignedDudes.length)}`
    : '';
  return (
    <article
      data-inventory-id={item.id}
      style={receipt?.inventoryAspectRatio ? { '--receipt-aspect': receipt.inventoryAspectRatio } as CSSProperties : undefined}
      className={[
        'inventory__item',
        item.kind === 'box' ? 'inventory__item--box' : '',
        canSelect ? 'inventory__item--selectable' : '',
        revealEnabled ? 'inventory__item--revealable' : '',
        viewEnabled ? 'inventory__item--viewable' : '',
        isSelected ? 'inventory__item--selected' : '',
        hasFooter ? 'inventory__item--hasFooter' : '',
        isPendingReveal ? 'inventory__item--pending' : '',
        isBusy ? 'inventory__item--busy' : '',
        isReceipt ? 'inventory__item--receipt' : '',
        media?.inventoryClass,
        itemClassName || '',
      ]
        .filter(Boolean)
        .join(' ')}
      onClick={canInteract ? event => onActivate(item, event.currentTarget, event) : undefined}
      role={canInteract ? 'button' : undefined}
      tabIndex={canInteract ? 0 : undefined}
      draggable={false}
      onDragStart={(evt) => evt.preventDefault()}
      aria-pressed={canSelect ? isSelected : undefined}
      aria-busy={isBusy || undefined}
      aria-disabled={isBusy || undefined}
      aria-label={viewEnabled ? `View ${item.name}` : item.name}
      aria-description={[sizeLabel && `Size ${sizeLabel}`, contents].filter(Boolean).join(', ') || undefined}
      onKeyDown={
        canInteract
          ? (e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onActivate(item, e.currentTarget);
              }
            }
          : undefined
      }
    >
      <div className="inventory__media">
        <InventoryMedia item={item} figureMediaMode={figureMediaMode} />
      </div>
      {isBusy ? <div className="inventory__activity" aria-hidden="true"><span /></div> : null}
      {sizeLabel && isSelected ? (
        <span className="inventory__size-badge" aria-label={`Size ${sizeLabel}`}>
          {sizeLabel}
        </span>
      ) : null}
      {hasFooter ? (
        <div className="inventory__body">
          {contents && <p className="muted">{contents}</p>}
        </div>
      ) : null}
    </article>
  );
});

export function InventoryGrid({
  items,
  scrollScope,
  header,
  selected = EMPTY_INVENTORY_SELECTION,
  onToggle = noopInventoryToggle,
  interactionMode = 'default',
  itemClassName,
  className,
  pendingRevealIds,
  busyItemIds,
  displayOnlyIds,
  onReveal,
  onViewItem,
  canRevealItem,
  revealSourceId,
  revealLoadingId,
  revealDisabled,
  emptyStateVisibility = 'visible',
  emptyStateContent = 'No items yet.',
  figureMediaMode = 'background',
}: InventoryGridProps) {
  const gridId = useId();
  const gridRef = useRef<HTMLDivElement | null>(null);
  const tapCandidateRef = useRef<InventoryTapCandidate | null>(null);
  const suppressedMobileClickRef = useRef<SuppressedMobileClick | null>(null);
  const indexes = useMemo(() => new Map(items.map((item, index) => [item.id, index])), [items]);
  const [focusedId, setFocusedId] = useState<string>();
  const [showAll, setShowAll] = useState(false);
  const hasItems = items.length > 0;
  if (!hasItems && showAll) setShowAll(false);
  const range = useInventoryWindow(gridRef, items, showAll, indexes);
  const state: InventoryState = {
    itemAt: id => items[indexes.get(id) ?? -1],
    selected, interactionMode, onToggle, pendingRevealIds, busyItemIds, displayOnlyIds,
    onReveal, onViewItem, canRevealItem, revealLoadingId, revealDisabled,
  };
  const stateRef = useRef(state);
  useLayoutEffect(() => { stateRef.current = state; });

  const onActivate = useCallback((item: InventoryItem, target: HTMLElement, click?: MouseEvent<HTMLElement>) => {
    const suppressed = suppressedMobileClickRef.current;
    if (click && suppressed) {
      if (suppressed.expiresAt <= Date.now()) {
        suppressedMobileClickRef.current = null;
      } else if (suppressed.itemId === item.id) {
        click.preventDefault();
        click.stopPropagation();
        suppressedMobileClickRef.current = null;
        return;
      }
    }
    activateInventoryItem(item, target, stateRef.current);
  }, []);

  useEffect(() => {
    if (!hasItems || !isMobileBrowser()) return undefined;

    const handleDocumentTouchStart = (event: globalThis.TouchEvent) => {
      tapCandidateRef.current = null;
      const gridElement = gridRef.current;
      if (!gridElement || !(event.target instanceof Element)) return;
      const itemElement = event.target.closest<HTMLElement>('[data-inventory-id]');
      if (!itemElement || !gridElement.contains(itemElement)) return;

      const itemId = itemElement.dataset.inventoryId;
      const touchState = stateRef.current;
      const item = itemId ? touchState.itemAt(itemId) : undefined;
      if (!item || !inventoryInteraction(item, touchState)) return;
      const touch = event.changedTouches.item(0);
      if (!touch || event.touches.length !== 1) return;
      tapCandidateRef.current = {
        ...createMobileTapCandidate(touch),
        itemId: item.id,
        target: itemElement,
      };
    };

    const handleDocumentTouchMove = (event: globalThis.TouchEvent) => {
      const candidate = tapCandidateRef.current;
      if (!candidate) return;
      const touch = findTouchByIdentifier(event.changedTouches, candidate.identifier);
      tapCandidateRef.current = updateMobileTapCandidateForMove(candidate, touch);
    };

    const handleDocumentTouchEnd = (event: globalThis.TouchEvent) => {
      const candidate = tapCandidateRef.current;
      if (!candidate) return;
      const touch = findTouchByIdentifier(event.changedTouches, candidate.identifier);
      tapCandidateRef.current = null;
      if (!shouldCompleteMobileTapCandidate(candidate, touch)) return;
      if (!prepareMobileTouchActivation(event)) return;

      const gridElement = gridRef.current;
      if (!gridElement || !gridElement.contains(candidate.target)) return;
      const touchState = stateRef.current;
      const item = touchState.itemAt(candidate.itemId);
      if (!item) return;
      if (activateInventoryItem(item, candidate.target, touchState)) {
        suppressedMobileClickRef.current = {
          itemId: candidate.itemId,
          expiresAt: Date.now() + 700,
        };
      }
    };

    const handleDocumentTouchCancel = (event: globalThis.TouchEvent) => {
      const candidate = tapCandidateRef.current;
      if (!candidate) return;
      if (!findTouchByIdentifier(event.changedTouches, candidate.identifier)) return;
      tapCandidateRef.current = null;
    };

    document.addEventListener('touchstart', handleDocumentTouchStart, { passive: false });
    document.addEventListener('touchmove', handleDocumentTouchMove, { passive: true });
    document.addEventListener('touchend', handleDocumentTouchEnd, { passive: false });
    document.addEventListener('touchcancel', handleDocumentTouchCancel, { passive: true });
    return () => {
      document.removeEventListener('touchstart', handleDocumentTouchStart);
      document.removeEventListener('touchmove', handleDocumentTouchMove);
      document.removeEventListener('touchend', handleDocumentTouchEnd);
      document.removeEventListener('touchcancel', handleDocumentTouchCancel);
    };
  }, [hasItems]);

  const toggle = items.length > INVENTORY_WINDOW_THRESHOLD && (
    <button type="button" className="link small inventory-list-toggle" aria-controls={gridId}
      aria-label={showAll ? 'Show fewer items' : `Show all ${items.length} items`}
      aria-expanded={showAll} onClick={() => setShowAll(current => !current)}>
      {showAll ? 'Show fewer' : 'Show all'}
    </button>
  );
  const heading = header ? (
    <div className="app-section__head inventory-heading">
      <div className="app-section__title">{header.title}</div>
      <div className="app-section__actions">{header.actions}{toggle}</div>
    </div>
  ) : toggle;

  const renderTile = (index: number) => {
    const item = items[index];
    const mode = inventoryInteraction(item, state);
    return (
      <InventoryTile key={item.id} item={item} mode={mode} isSelected={mode === 'select' && selected.has(item.id)}
        isPendingReveal={pendingRevealIds?.has(item.id) ?? false} isBusy={busyItemIds?.has(item.id) ?? false}
        itemClassName={itemClassName} figureMediaMode={figureMediaMode} onActivate={onActivate} />
    );
  };
  const selectedId = selected.size === 1 ? selected.values().next().value : undefined;
  const indexOf = (id?: string) => id === undefined ? undefined : indexes.get(id);
  const renderItems = () => {
    if (!range) return items.map((_, index) => renderTile(index));
    if ('retainedIds' in range) {
      return range.retainedIds.map(id => {
        const index = indexes.get(id);
        return index === undefined ? null : renderTile(index);
      });
    }
    return renderInventoryRows(
      range, items.length, indexOf(focusedId), [indexOf(selectedId), indexOf(revealSourceId)],
      index => inventoryInteraction(items[index], state) !== null, renderTile,
    );
  };
  const gridClassName = ['inventory', className].filter(Boolean).join(' ');
  const isHidden = emptyStateVisibility === 'hidden';
  return (
    <>
      {heading}
      {header?.notice}
      {hasItems ? (
        <InventoryScrollAnchor gridRef={gridRef} indexes={indexes} range={range} scope={scrollScope}>
          <div id={gridId} ref={gridRef} className={gridClassName} onFocus={event => setFocusedId(event.target.dataset.inventoryId)}>
            {renderItems()}
          </div>
        </InventoryScrollAnchor>
      ) : emptyStateVisibility !== 'none' && (
        <div className={`muted small${isHidden ? ' empty-state--hidden' : ''}`} aria-hidden={isHidden}>
          {emptyStateContent}
        </div>
      )}
    </>
  );
}
