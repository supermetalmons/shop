import { normalizeBoxDisplayImage } from '../../../lib/dropContent';
import { fetchMiNotePackId } from '../../../lib/miNotePackIdentity';
import { getMiNotePackPreviewOriginRect, getMiNotePackPreviewRect } from '../../../lib/miNotePackPreviewLayout';
import packRenderSetups from '../../../lib/miNotePackRenderSetups.json';
import { offsetRevealOverlayRectForViewport, revealOverlayStyleVars, sameRevealOverlayRect } from '../../../lib/revealOverlayLayout';
import { cardViewer } from './interactivePack';
import { packMediaId, waitForAnimation } from './pack';
import type { RevealRenderer } from './types';

const setups = Object.values(packRenderSetups.setups);

export const miNotePackRenderer: RevealRenderer = {
  view: 'miNotePack',
  freezePage: true,
  allowEarlyInteraction: true,
  target: viewport => offsetRevealOverlayRectForViewport(
    { left: 0, top: 0, width: viewport.width, height: viewport.height }, viewport,
  ),
  style({ originRect, targetRect, packMediaId }) {
    if (sameRevealOverlayRect(originRect, targetRect)) return revealOverlayStyleVars({ originRect, targetRect });
    const setup = setups.find(entry => entry.packId === packMediaId) ?? setups[0];
    const preview = getMiNotePackPreviewRect(setup, targetRect.width, targetRect.height);
    return revealOverlayStyleVars({ originRect: getMiNotePackPreviewOriginRect(originRect, targetRect, preview), targetRect });
  },
  dismissal: waitForAnimation,
  packMediaId,
  preload({ resources, stage }) {
    if (stage === 'opening') void resources.miNote.preloadSounds();
  },
  itemViewer(item, source) {
    if (item.kind !== 'box' || source !== 'inventory') return cardViewer(item);
    const { dropId, boxId, image } = item;
    return {
      mode: 'mi-note-pack', packMediaId: packMediaId(dropId, boxId),
      image: normalizeBoxDisplayImage({ dropId, boxId, imageRaw: image }),
    };
  },
  watchPack({ id, dropId, boxId: knownBoxId, name, getDropConnection, requireKnownDropConfig, resolve }) {
    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const boxId = packMediaId(dropId, knownBoxId)
          ? knownBoxId
          : await fetchMiNotePackId(getDropConnection(dropId), requireKnownDropConfig(dropId, 'pack identity'), id);
        if (cancelled) return;
        const mediaId = packMediaId(dropId, boxId);
        if (mediaId) {
          resolve({ id, dropId, packMediaId: mediaId, name, image: normalizeBoxDisplayImage({ dropId, boxId }) });
          return;
        }
      } catch {}
      if (!cancelled) retry = setTimeout(load, 3000);
    };
    void load();
    return () => { cancelled = true; clearTimeout(retry); };
  },
};
