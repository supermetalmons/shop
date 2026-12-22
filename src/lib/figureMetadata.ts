import { raceWithSignal } from '../../shared/raceWithSignal';
import { getFrontendDrop, normalizeDropId, resolveDropAssetUrl } from '../config/deployment';
import { dropPolicy } from '../config/dropsExtraContent';
import { isMiNoteCardId } from './miNoteCards';
import { normalizeFigureDisplayImage } from './dropContent';

type FigureMetadataAttributes = { trait_type: string; value: string };

export type FigureMetadataRecord = {
  id: number;
  dropId: string;
  name?: string;
  image?: string;
  attributes?: FigureMetadataAttributes[];
};

export type FigureMetadataTarget = {
  dropId: string;
  figureId: number;
};

type FigureMetadataResponse = {
  name?: string;
  image?: string;
  attributes?: FigureMetadataAttributes[];
  properties?: {
    files?: Array<{ uri?: string; cdn_uri?: string }>;
  };
};

const FIGURE_METADATA_RETRY_MS = 3000;
const FIGURE_METADATA_CONCURRENCY = 6;
const FIGURE_METADATA_TIMEOUT_MS = 10_000;
let metadataByKey: Record<string, FigureMetadataRecord> = {};
let pendingMetadataUpdates: Record<string, FigureMetadataRecord> | null = null;
const pendingMetadataByKey = new Map<string, Promise<FigureMetadataRecord | null>>();
const queuedMetadata = new Map<string, { retainedOnly: boolean; start: () => void; cancel: () => void }>();
let activeMetadataRequests = 0;
const metadataListeners = new Set<() => void>();
const retainedMetadataTargets = new Map<string, { target: FigureMetadataTarget; count: number; retryAt: number | null }>();
let metadataRetryTimer: ReturnType<typeof setTimeout> | undefined;
let metadataRetryScheduled = false;

function normalizePositiveInteger(value: unknown): number | null {
  const normalized = Math.floor(Number(value));
  if (!Number.isFinite(normalized) || normalized <= 0) return null;
  return normalized;
}

export function figureMetadataCacheKey(dropId: string, figureId: number): string {
  const normalizedDropId = normalizeDropId(dropId);
  const normalizedFigureId = normalizePositiveInteger(figureId);
  return normalizedFigureId ? `${normalizedDropId}:${normalizedFigureId}` : normalizedDropId;
}

export function parseFigureMetadataCacheKey(key: string): FigureMetadataTarget | null {
  const raw = String(key || '');
  const sepIdx = raw.lastIndexOf(':');
  if (sepIdx <= 0 || sepIdx >= raw.length - 1) return null;
  const dropId = normalizeDropId(raw.slice(0, sepIdx));
  const figureId = normalizePositiveInteger(raw.slice(sepIdx + 1));
  if (!dropId || !figureId) return null;
  return { dropId, figureId };
}

export function getCachedFigureMetadata(dropId: string, figureId: number): FigureMetadataRecord | undefined {
  const key = figureMetadataCacheKey(dropId, figureId);
  return pendingMetadataUpdates?.[key] ?? metadataByKey[key];
}

export function getFigureMetadataSnapshot(): Record<string, FigureMetadataRecord> {
  return metadataByKey;
}

export function subscribeFigureMetadata(listener: () => void): () => void {
  metadataListeners.add(listener);
  return () => { metadataListeners.delete(listener); };
}

function publishFigureMetadata(cacheKey: string, record: FigureMetadataRecord) {
  const existing = pendingMetadataUpdates?.[cacheKey] ?? metadataByKey[cacheKey];
  if (existing?.image === record.image && existing?.name === record.name && existing?.attributes === record.attributes) return;
  if (!pendingMetadataUpdates) {
    pendingMetadataUpdates = {};
    queueMicrotask(() => {
      metadataByKey = { ...metadataByKey, ...pendingMetadataUpdates };
      pendingMetadataUpdates = null;
      metadataListeners.forEach((listener) => listener());
    });
  }
  pendingMetadataUpdates[cacheKey] = record;
  const retained = retainedMetadataTargets.get(cacheKey);
  if (retained) retained.retryAt = null;
}

function loadRetainedFigureMetadata(cacheKey: string, target: FigureMetadataTarget) {
  if (figureMetadataHasImage(getCachedFigureMetadata(target.dropId, target.figureId)) || pendingMetadataByKey.has(cacheKey)) return;
  void requestFigureMetadata(target.dropId, target.figureId, true).catch((error) => {
    console.warn('[mons] failed to load figure metadata', { ...target, error });
  });
}

function scheduleMetadataRetry() {
  if (retainedMetadataTargets.size === 0) {
    if (metadataRetryTimer !== undefined) clearTimeout(metadataRetryTimer);
    metadataRetryTimer = undefined;
    return;
  }
  if (metadataRetryScheduled) return;
  metadataRetryScheduled = true;
  queueMicrotask(() => {
    metadataRetryScheduled = false;
    updateMetadataRetryTimer();
  });
}

function updateMetadataRetryTimer() {
  if (metadataRetryTimer !== undefined) clearTimeout(metadataRetryTimer);
  metadataRetryTimer = undefined;
  let nextRetryAt: number | undefined;
  for (const [key, entry] of retainedMetadataTargets) {
    if (entry.retryAt === null || pendingMetadataByKey.has(key) || figureMetadataHasImage(metadataByKey[key])) continue;
    nextRetryAt = Math.min(nextRetryAt ?? entry.retryAt, entry.retryAt);
  }
  if (nextRetryAt === undefined) return;
  metadataRetryTimer = setTimeout(() => {
    metadataRetryTimer = undefined;
    const now = Date.now();
    for (const [key, entry] of retainedMetadataTargets) {
      if (entry.retryAt !== null && entry.retryAt <= now) loadRetainedFigureMetadata(key, entry.target);
    }
    scheduleMetadataRetry();
  }, Math.max(0, nextRetryAt - Date.now()));
}

export function retainFigureMetadataTargets(targets: readonly FigureMetadataTarget[]): () => void {
  const keys = new Set<string>();
  for (const target of targets) {
    const dropId = normalizeDropId(target.dropId);
    const figureId = normalizePositiveInteger(target.figureId);
    if (!dropId || !figureId || !getFrontendDrop(dropId)) continue;
    const key = figureMetadataCacheKey(dropId, figureId);
    if (keys.has(key)) continue;
    keys.add(key);
    const existing = retainedMetadataTargets.get(key);
    if (existing) existing.count += 1;
    else retainedMetadataTargets.set(key, { target: { dropId, figureId }, count: 1, retryAt: null });
  }
  for (const key of keys) {
    const entry = retainedMetadataTargets.get(key)!;
    if (entry.retryAt === null || entry.retryAt <= Date.now()) loadRetainedFigureMetadata(key, entry.target);
  }
  scheduleMetadataRetry();
  return () => {
    for (const key of keys) {
      const entry = retainedMetadataTargets.get(key);
      if (!entry || --entry.count > 0) continue;
      retainedMetadataTargets.delete(key);
      const queued = queuedMetadata.get(key);
      if (queued?.retainedOnly) {
        queuedMetadata.delete(key);
        pendingMetadataByKey.delete(key);
        queued.cancel();
      }
    }
    keys.clear();
    scheduleMetadataRetry();
  };
}

export function figureMetadataHasImage(
  record: FigureMetadataRecord | null | undefined,
): record is FigureMetadataRecord & { image: string } {
  return Boolean(record?.image && String(record.image).trim());
}

function canResolveFigureMetadataImageDirectly(
  drop: NonNullable<ReturnType<typeof getFrontendDrop>>,
  figureId: number,
): boolean {
  const source = dropPolicy(drop).figures?.directImage;
  if (source === 'card_nft_2') return true;
  if (source === 'mi_note') return isMiNoteCardId(figureId);
  if (source !== 'supply') return false;

  const maxFigureId = Math.floor(Number(drop.maxSupply)) * Math.floor(Number(drop.itemsPerBox));
  return Number.isFinite(maxFigureId) && maxFigureId > 0 && figureId <= maxFigureId;
}

function startQueuedMetadata() {
  for (const [key, request] of queuedMetadata) {
    if (activeMetadataRequests >= FIGURE_METADATA_CONCURRENCY) break;
    queuedMetadata.delete(key);
    activeMetadataRequests++;
    request.start();
  }
}

function enqueueMetadata(cacheKey: string, retainedOnly: boolean, load: () => Promise<FigureMetadataRecord>) {
  const run = async () => {
    try {
      return await load();
    } catch (error) {
      const retained = retainedMetadataTargets.get(cacheKey);
      if (retained) retained.retryAt = Date.now() + FIGURE_METADATA_RETRY_MS;
      throw error;
    } finally {
      pendingMetadataByKey.delete(cacheKey);
      activeMetadataRequests--;
      startQueuedMetadata();
      scheduleMetadataRetry();
    }
  };
  const pending = new Promise<FigureMetadataRecord | null>((resolve) => {
    queuedMetadata.set(cacheKey, { retainedOnly, start: () => resolve(run()), cancel: () => resolve(null) });
  });
  pendingMetadataByKey.set(cacheKey, pending);
  startQueuedMetadata();
  return pending;
}

async function fetchFigureMetadata(url: string): Promise<FigureMetadataResponse | null> {
  const controller = new AbortController();
  const { signal } = controller;
  const timer = setTimeout(() => controller.abort(), FIGURE_METADATA_TIMEOUT_MS);
  try {
    const response = await raceWithSignal(fetch(url, { signal }), signal);
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return null;
    }
    return await raceWithSignal(response.json(), signal);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function loadFigureMetadata(dropId: string, figureId: number): Promise<FigureMetadataRecord | null> {
  return requestFigureMetadata(dropId, figureId, false);
}

async function requestFigureMetadata(dropId: string, figureId: number, retainedOnly: boolean): Promise<FigureMetadataRecord | null> {
  const normalizedDropId = normalizeDropId(dropId);
  const normalizedFigureId = normalizePositiveInteger(figureId);
  if (!normalizedDropId || !normalizedFigureId) return null;

  const cacheKey = figureMetadataCacheKey(normalizedDropId, normalizedFigureId);
  const cached = getCachedFigureMetadata(normalizedDropId, normalizedFigureId);
  if (figureMetadataHasImage(cached)) return cached;

  const pending = pendingMetadataByKey.get(cacheKey);
  if (pending) {
    const queued = queuedMetadata.get(cacheKey);
    if (queued && !retainedOnly) queued.retainedOnly = false;
    return pending;
  }

  const drop = getFrontendDrop(normalizedDropId);
  if (!drop) return null;

  if (canResolveFigureMetadataImageDirectly(drop, normalizedFigureId)) {
    const image = normalizeFigureDisplayImage(normalizedDropId, undefined, normalizedFigureId);
    if (image) {
      const record: FigureMetadataRecord = {
        id: normalizedFigureId,
        dropId: normalizedDropId,
        image,
      };
      publishFigureMetadata(cacheKey, record);
      return record;
    }
  }

  return enqueueMetadata(cacheKey, retainedOnly, async () => {
    const metadataUrl = resolveDropAssetUrl(`${drop.paths.figuresJsonBase}${normalizedFigureId}.json`);
    if (!metadataUrl) {
      throw new Error(`metadata url missing for ${normalizedDropId}:${normalizedFigureId}`);
    }

    const data = await fetchFigureMetadata(metadataUrl);
    if (!data) {
      throw new Error(`metadata fetch failed for ${normalizedDropId}:${normalizedFigureId}`);
    }
    const rawImage =
      (typeof data.image === 'string' ? data.image : undefined) ||
      (typeof data.properties?.files?.[0]?.uri === 'string' ? data.properties?.files?.[0]?.uri : undefined) ||
      (typeof data.properties?.files?.[0]?.cdn_uri === 'string' ? data.properties?.files?.[0]?.cdn_uri : undefined);
    const image = normalizeFigureDisplayImage(normalizedDropId, rawImage, normalizedFigureId);
    if (!image) {
      throw new Error(`metadata missing image for ${normalizedDropId}:${normalizedFigureId}`);
    }
    const record: FigureMetadataRecord = {
      id: normalizedFigureId,
      dropId: normalizedDropId,
      image,
      ...(typeof data.name === 'string' ? { name: data.name } : {}),
      ...(Array.isArray(data.attributes) ? { attributes: data.attributes } : {}),
    };
    publishFigureMetadata(cacheKey, record);
    return record;
  });
}

export async function loadFigureMetadataBatch(targets: readonly FigureMetadataTarget[]): Promise<FigureMetadataRecord[]> {
  const uniqueTargets = Array.from(
    new Map(
      targets
        .map((target) => {
          const normalizedDropId = normalizeDropId(target.dropId);
          const normalizedFigureId = normalizePositiveInteger(target.figureId);
          if (!normalizedDropId || !normalizedFigureId) return null;
          return [figureMetadataCacheKey(normalizedDropId, normalizedFigureId), { dropId: normalizedDropId, figureId: normalizedFigureId }] as const;
        })
        .filter((entry): entry is readonly [string, FigureMetadataTarget] => Boolean(entry)),
    ).values(),
  );

  const settled = await Promise.allSettled(uniqueTargets.map((target) => loadFigureMetadata(target.dropId, target.figureId)));
  const records: FigureMetadataRecord[] = [];
  const failedKeys: string[] = [];
  settled.forEach((result, index) => {
    if (result.status === 'fulfilled') {
      if (result.value) records.push(result.value);
      return;
    }
    failedKeys.push(figureMetadataCacheKey(uniqueTargets[index].dropId, uniqueTargets[index].figureId));
  });
  if (failedKeys.length) {
    console.warn('[mons] failed to load some figure metadata records', { failedKeys });
  }
  return records;
}
