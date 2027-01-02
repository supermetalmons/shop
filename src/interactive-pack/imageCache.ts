const INITIAL_TIMEOUT_MS = 12_000;
const MAX_TIMEOUT_MS = 60_000;

export type ImagePreload = {
  mode?: 'warm' | 'resident';
  priority?: 'high' | 'low';
};

type PendingImage = {
  image: HTMLImageElement;
  keepResident: boolean;
  cancel: () => void;
};

function setPriority(image: HTMLImageElement, priority: 'high' | 'low') {
  if (priority === 'high' || !image.fetchPriority) image.fetchPriority = priority;
}

async function decode(image: HTMLImageElement) {
  if (typeof image.decode !== 'function') return;
  try {
    await image.decode();
  } catch {
    if (!image.complete || image.naturalWidth <= 0) throw new Error('Failed to decode image');
  }
}

export function createPonchoDrifellaImageCache() {
  const fetched = new Set<string>();
  const resident = new Map<string, HTMLImageElement>();
  const pending = new Map<string, Promise<void>>();
  const loading = new Map<string, PendingImage>();
  const failures = new Map<string, number>();
  const listeners = new Set<() => void>();
  let generation = 0;

  function remove(src: string, entry: PendingImage) {
    if (loading.get(src) !== entry) return;
    loading.delete(src);
    pending.delete(src);
  }

  async function load(source: string, { mode = 'warm', priority = 'low' }: ImagePreload = {}) {
    const src = source.trim();
    if (!src) throw new Error('Missing Poncho Drifella image source');
    const cached = resident.get(src);
    if (cached) {
      setPriority(cached, priority);
      if (mode === 'resident') await decode(cached);
      return;
    }

    const existing = loading.get(src);
    if (existing) {
      setPriority(existing.image, priority);
      if (mode === 'resident') {
        existing.keepResident = true;
        await pending.get(src);
      }
      return;
    }
    if (mode === 'warm' && fetched.has(src)) return;

    const image = new Image();
    image.decoding = 'async';
    setPriority(image, priority);
    const attempts = failures.get(src) ?? 0;
    const timeout = Math.min(INITIAL_TIMEOUT_MS * 2 ** attempts, MAX_TIMEOUT_MS);
    const promise = new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = globalThis.setTimeout(() => fail(`Timed out preloading image: ${src}`), timeout);
      const entry: PendingImage = {
        image,
        keepResident: mode === 'resident',
        cancel() {
          if (settled) image.src = '';
          else fail('Card image preload cancelled.');
        },
      };
      loading.set(src, entry);

      function detach() {
        settled = true;
        globalThis.clearTimeout(timer);
        image.onload = null;
        image.onerror = null;
      }

      function fail(reason: string) {
        if (settled) return;
        detach();
        image.src = '';
        if (loading.get(src) === entry) {
          remove(src, entry);
          fetched.delete(src);
          failures.set(src, attempts + 1);
        }
        reject(new Error(reason));
      }

      image.onerror = () => fail(`Failed to preload image: ${src}`);
      image.onload = async () => {
        if (settled) return;
        detach();
        try {
          if (entry.keepResident) await decode(image);
          if (loading.get(src) === entry) {
            fetched.add(src);
            if (entry.keepResident) resident.set(src, image);
            failures.delete(src);
          }
          resolve();
        } catch (error) {
          if (loading.get(src) === entry) fetched.delete(src);
          reject(error);
        } finally {
          remove(src, entry);
        }
      };
    });

    pending.set(src, promise);
    image.src = src;
    return promise;
  }

  function release(sources: readonly string[]) {
    for (const source of sources) {
      const src = source.trim();
      const entry = loading.get(src);
      if (entry) entry.keepResident = false;
      resident.delete(src);
    }
  }

  function clear() {
    generation++;
    for (const entry of loading.values()) entry.cancel();
    for (const image of resident.values()) image.src = '';
    loading.clear();
    pending.clear();
    resident.clear();
    fetched.clear();
    failures.clear();
    listeners.forEach(listener => listener());
  }

  function ready(src: string) {
    return fetched.has(src) && !pending.has(src) && resident.has(src);
  }

  return {
    fetched, pending, resident, load, release, clear, ready,
    getGeneration: () => generation,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export type PonchoDrifellaImageCache = ReturnType<typeof createPonchoDrifellaImageCache>;
