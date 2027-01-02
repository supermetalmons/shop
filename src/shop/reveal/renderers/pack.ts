import type { FrontendDropConfig } from '../../../config/deployment';
import { resolveBoxMediaIdForDrop } from '../../../lib/dropContent';
import type { RevealRenderer } from './types';

export const waitForAnimation: RevealRenderer['dismissal'] = ({ complete, overlay, ready, locked }) =>
  complete && (!overlay.revealedIds?.length || (ready && !locked)) ? 'close' : 'wait';

export function packMediaId(drop: FrontendDropConfig | string, boxId?: string | number) {
  return resolveBoxMediaIdForDrop(drop, boxId) ?? undefined;
}
