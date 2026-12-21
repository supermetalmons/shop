import {
  isExactShopApiErrorResponse,
  isExactShopInventoryResponse,
  isExactShopPackStatusResponse,
  isExactShopPendingOpenBoxesResponse,
  MAX_INVENTORY_RESPONSE_BODY_BYTES,
  SHOP_INVENTORY_STREAM_TYPE,
  type ShopExpectedAssetIds,
  type ShopInventoryRequest,
  type ShopInventoryItem,
  type ShopInventoryResponse,
  type ShopPendingOpenBoxesRequest,
  type ShopPreorderAssetResolution,
} from '../../shared/shopApi.ts';
import { getPreorderConfig } from '../../shared/preorders.ts';
import type { PackStatusBreakdown } from '../../shared/contracts.ts';
import { getFrontendDrop } from '../config/deployment.ts';
import type { InventoryItem, PendingOpenBox } from '../types';
import {
  normalizeBoxDisplayImage,
  normalizeCertificateDisplayImage,
  normalizeFigureDisplayImage,
} from './dropContent';
import { monsApiOrigin } from './monsApiOrigin';

const CLIENT_TIMEOUT_MS = 70_000;

export type DropFetchOptions = {
  includeDevnet?: boolean;
  signal?: AbortSignal;
};

export type InventoryFetchOptions = DropFetchOptions & {
  expectedAssetIds?: ShopExpectedAssetIds;
  onMainnetInventory?: (items: InventoryItem[], proofs: readonly ShopPreorderAssetResolution[]) => Promise<void> | void;
  onIncompleteInventory?: () => void;
  onResolvedPreorderAssetIds?: (assetIds: readonly string[]) => void;
  onPreorderAssetResolutions?: (proofs: readonly ShopPreorderAssetResolution[]) => void;
  preorderMinContextSlots?: Record<string, number>;
};

class ShopApiResponseError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(`Shop API request failed: ${code}`);
  }
}

type ShopApiRequest<T> = {
  body?: ShopInventoryRequest | ShopPendingOpenBoxesRequest;
  signal?: AbortSignal;
  parseJson: (payload: unknown) => T;
  readInventory?: (response: Response, signal: AbortSignal) => Promise<T>;
};

async function requestShopApi<T>(pathname: string, { body, signal, parseJson, readInventory }: ShopApiRequest<T>): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
  const timeout = setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), CLIENT_TIMEOUT_MS);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  try {
    const response = await fetch(`${monsApiOrigin()}${pathname}`, {
      method: body ? 'POST' : 'GET',
      ...(body && {
        headers: { 'Content-Type': 'application/json', ...(readInventory ? { Accept: SHOP_INVENTORY_STREAM_TYPE } : {}) },
        body: JSON.stringify(body),
      }),
      cache: 'no-store',
      signal: controller.signal,
    });
    if (response.ok && readInventory && response.headers.get('Content-Type')?.split(';')[0] === SHOP_INVENTORY_STREAM_TYPE) {
      return await readInventory(response, controller.signal);
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      if (controller.signal.aborted) throw controller.signal.reason;
      throw new Error('Shop API returned malformed JSON', { cause: error });
    }
    if (!response.ok) {
      const code = isExactShopApiErrorResponse(payload) ? payload.error : `http-${response.status}`;
      throw new ShopApiResponseError(response.status, code);
    }
    return parseJson(payload);
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', abort);
  }
}

function normalizeInventoryItem(item: ShopInventoryItem): InventoryItem {
  const image = item.kind === 'preorder' ? item.rawImage : item.kind === 'dude'
    ? normalizeFigureDisplayImage(item.dropId, item.rawImage, item.dudeId)
    : item.kind === 'certificate'
      ? normalizeCertificateDisplayImage({
        dropId: item.dropId,
        imageRaw: item.rawImage,
        figureId: item.dudeId,
        boxId: item.boxId,
      })
      : normalizeBoxDisplayImage({ dropId: item.dropId, imageRaw: item.rawImage, boxId: item.boxId });
  return {
    id: item.id,
    dropId: item.dropId,
    name: item.name,
    kind: item.kind,
    image,
    ...(item.boxId ? { boxId: item.boxId } : {}),
    ...(item.dudeId != null ? { dudeId: item.dudeId } : {}),
    ...(item.preorderId != null ? { preorderId: item.preorderId } : {}),
  };
}

async function readInventoryStream(
  response: Response,
  signal: AbortSignal,
  request: ShopInventoryRequest,
  onMainnet: (page: ShopInventoryResponse) => Promise<void> | void,
  onIncomplete?: () => void,
): Promise<ShopInventoryResponse> {
  if (!response.body) throw new Error('Missing inventory stream');
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const primaryIds = new Set<string>();
  let mainnet: ShopInventoryResponse | undefined;
  let size = 0;
  let line = '';
  signal.addEventListener('abort', cancel, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) throw new Error('Incomplete inventory stream');
      let offset = 0;
      while (offset < value.length) {
        const newline = value.indexOf(10, offset);
        const end = newline < 0 ? value.length : newline + 1;
        size += end - offset;
        if (size > MAX_INVENTORY_RESPONSE_BODY_BYTES) throw new Error('Inventory stream too large');
        line += decoder.decode(value.subarray(offset, end), { stream: newline < 0 });
        if (newline < 0) break;
        offset = end;
        const frame: unknown = JSON.parse(line);
        line = '';
        const partial = mainnet && frame !== null && typeof frame === 'object' &&
          'partial' in frame && Object.keys(frame).length === 1;
        const page = partial ? frame.partial : frame;
        if (!isExactShopInventoryResponse(page, request)) throw new Error('Invalid inventory stream');
        if (!mainnet) {
          for (const item of page.items) {
            const cluster = item.kind === 'preorder'
              ? getPreorderConfig(item.dropId)?.cluster
              : getFrontendDrop(item.dropId)?.solanaCluster;
            if (cluster === 'devnet') throw new Error('Invalid mainnet inventory');
            primaryIds.add(item.id);
          }
          for (const id of page.resolvedPreorderAssetIds ?? []) {
            if (request.expectedAssetIds?.devnet?.includes(id)) throw new Error('Invalid mainnet inventory');
            primaryIds.add(id);
          }
          if (page.preorderAssetResolutions?.some(proof => proof.owned && proof.visible === false)) {
            throw new Error('Invalid mainnet inventory');
          }
          await onMainnet(page);
          mainnet = page;
          continue;
        }
        if (page.items.some(item => item.kind !== 'preorder' || getPreorderConfig(item.dropId)?.cluster !== 'devnet' ||
          primaryIds.has(item.id)) ||
          page.resolvedPreorderAssetIds?.some(id => primaryIds.has(id) || request.expectedAssetIds?.['mainnet-beta']?.includes(id))) {
          throw new Error('Invalid devnet inventory');
        }
        const combined = {
          ...mainnet,
          items: [...mainnet.items, ...page.items],
          resolvedPreorderAssetIds: [...(mainnet.resolvedPreorderAssetIds ?? []), ...(page.resolvedPreorderAssetIds ?? [])],
          ...(request.includePreorderResolutionSlots && {
            preorderAssetResolutions: [...(mainnet.preorderAssetResolutions ?? []), ...(page.preorderAssetResolutions ?? [])],
          }),
        };
        if (!isExactShopInventoryResponse(combined, request)) throw new Error('Invalid combined inventory');
        if (partial) onIncomplete?.();
        return combined;
      }
    }
  } catch (error) {
    if (!mainnet) throw error;
    onIncomplete?.();
    return mainnet;
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

export async function fetchInventory(owner: string, options: InventoryFetchOptions = {}): Promise<InventoryItem[]> {
  const expectedAssetIds = options.expectedAssetIds;
  const hasExpectedAssetIds = Boolean(
    expectedAssetIds?.['mainnet-beta']?.length || expectedAssetIds?.devnet?.length,
  );
  const requestBody: ShopInventoryRequest = {
    owner,
    ...(options.includeDevnet === true ? { includeDevnet: true } : {}),
    ...(hasExpectedAssetIds ? { expectedAssetIds } : {}),
    ...(options.onResolvedPreorderAssetIds || options.onPreorderAssetResolutions ? { includePreorderResolutions: true } : {}),
    ...(options.onPreorderAssetResolutions ? { includePreorderResolutionSlots: true, supportsConvertedPreorders: true,
      ...(options.preorderMinContextSlots && Object.keys(options.preorderMinContextSlots).length ? { preorderMinContextSlots: options.preorderMinContextSlots } : {}),
    } : {}),
  };
  const onMainnetInventory = !options.includeDevnet && options.onMainnetInventory;
  let mainnet: InventoryItem[] = [];
  const payload = await requestShopApi('/inventory', {
    body: requestBody,
    signal: options.signal,
    parseJson(value) {
      if (!isExactShopInventoryResponse(value, requestBody)) throw new Error('Shop API returned an invalid inventory response');
      return value;
    },
    readInventory: onMainnetInventory ? (response, signal) => readInventoryStream(response, signal, requestBody, page => {
      mainnet = page.items.map(normalizeInventoryItem);
      return onMainnetInventory(mainnet, page.preorderAssetResolutions ?? []);
    }, options.onIncompleteInventory) : undefined,
  });
  options.signal?.throwIfAborted();
  if (payload.resolvedPreorderAssetIds) options.onResolvedPreorderAssetIds?.(payload.resolvedPreorderAssetIds);
  if (payload.preorderAssetResolutions) options.onPreorderAssetResolutions?.(payload.preorderAssetResolutions);
  return mainnet.length ? mainnet.concat(payload.items.slice(mainnet.length).map(normalizeInventoryItem))
    : payload.items.map(normalizeInventoryItem);
}

export async function fetchPendingOpenBoxes(owner: string, options: DropFetchOptions = {}): Promise<PendingOpenBox[]> {
  const requestBody: ShopPendingOpenBoxesRequest = {
    owner,
    ...(options.includeDevnet === true ? { includeDevnet: true } : {}),
  };
  const request = (body: ShopPendingOpenBoxesRequest) => requestShopApi('/pending-open-boxes', {
    body,
    signal: options.signal,
    parseJson(payload) {
      if (!isExactShopPendingOpenBoxesResponse(payload)) throw new Error('Shop API returned an invalid pending-open response');
      return payload;
    },
  });
  const payload = await request({ ...requestBody, includeBoxMetadata: true }).catch(error => {
    if (!(error instanceof ShopApiResponseError) || error.status !== 400 || error.code !== 'invalid-request') throw error;
    return request(requestBody);
  });
  return payload.items.map(({ rawImage, ...item }) => ({
    ...item,
    ...(item.boxId || rawImage ? {
      image: normalizeBoxDisplayImage({ dropId: item.dropId, boxId: item.boxId, imageRaw: rawImage }),
    } : {}),
  }));
}

export async function fetchPackStatus(dropId: string, signal?: AbortSignal): Promise<PackStatusBreakdown | null> {
  return requestShopApi(`/pack-status/${encodeURIComponent(dropId)}`, {
    signal,
    parseJson(payload) {
      if (!isExactShopPackStatusResponse(payload) || (payload.packStatus !== null && payload.packStatus.dropId !== dropId)) {
        throw new Error('Shop API returned an invalid pack-status response');
      }
      return payload.packStatus;
    },
  });
}
