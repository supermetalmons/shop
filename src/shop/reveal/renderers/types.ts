import type { TransitionEvent } from 'react';
import type { FrontendDropConfig } from '../../../config/deployment';
import type { ResolvedDropContent } from '../../../lib/dropContent';
import type { InteractiveCardPackRevealSoundUrls } from '../../../lib/interactiveCardPackRevealSounds';
import type { RevealOverlayStyleVars, RevealOverlayViewport } from '../../../lib/revealOverlayLayout';
import type { InventoryItem } from '../../../types';
import type { ShopRevealOptions } from '../contracts';
import type { OverlayRect, RevealOverlayState, ViewerOverlayInput } from '../types';
import type { RevealResources } from '../useRevealAssets';

export type RevealPlan = {
  content: ResolvedDropContent;
  renderer: RevealRenderer;
};

type Dismissal = {
  overlay: RevealOverlayState;
  content: ResolvedDropContent;
  escape: boolean;
  pending: boolean;
  complete: boolean;
  ready: boolean;
  locked: boolean;
};

export type ItemViewer = {
  mode: ViewerOverlayInput['viewerMode'];
  preload?: () => void;
  image?: string;
} & Pick<ViewerOverlayInput, 'cards' | 'revealedIds' | 'packMediaId'>;

export type PackIdentity = {
  id: string; dropId: string; packMediaId: number; name?: string; image?: string;
};

type PackWatch = Pick<ShopRevealOptions, 'getDropConnection' | 'requireKnownDropConfig'> & {
  id: string;
  dropId: string;
  boxId?: string;
  name?: string;
  resolve: (identity: PackIdentity) => void;
};

export type PreparedReveal = Pick<RevealOverlayState, 'cards'> & { fallback?: RevealPlan };

export type RevealRenderer = {
  view: 'frames' | 'interactivePack' | 'clearCard' | 'miNotePack' | 'card' | 'image';
  playback?: {
    canAdvance: (overlay: RevealOverlayState, content: ResolvedDropContent) => boolean;
    step: (action: 'advance' | 'tick' | 'fast-forward', overlay: RevealOverlayState, content: ResolvedDropContent) =>
      Partial<Pick<RevealOverlayState, 'frame' | 'autoOpening' | 'phase' | 'hasRevealAttempted'>> | undefined;
  };
  freezePage?: boolean;
  allowEarlyInteraction?: boolean;
  target: (viewport: RevealOverlayViewport, aspectRatio: number, size?: RevealOverlayState['imageViewerSize']) => OverlayRect;
  origin?: (origin: OverlayRect, target: OverlayRect, aspectRatio: number) => OverlayRect;
  style?: (overlay: RevealOverlayState) => RevealOverlayStyleVars;
  dismissal: (state: Dismissal) => 'close' | 'wait' | 'fast-forward';
  returnComplete?: (overlay: RevealOverlayState, event: TransitionEvent<HTMLDivElement>) => boolean;
  itemViewer?: (item: InventoryItem, source: 'selection' | 'shipment' | 'inventory') => ItemViewer | null;
  packMediaId?: (drop: FrontendDropConfig | string, boxId?: string | number) => number | undefined;
  watchPack?: (watch: PackWatch) => () => void;
  release?: (resources: RevealResources) => void;
  sounds?: (dropId: string) => InteractiveCardPackRevealSoundUrls;
  preload?: (context: {
    resources: RevealResources; content: ResolvedDropContent;
    dropId: string; packMediaId?: number; stage: 'initial' | 'opening' | 'visible';
  }) => void | (() => void);
  prepareResult?: (context: {
    resources: RevealResources; plan: RevealPlan;
    drop: FrontendDropConfig; revealedIds: readonly number[];
  }) => { retryMessage: string } | PreparedReveal | void;
};
