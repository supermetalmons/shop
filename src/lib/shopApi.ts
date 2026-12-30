import {
  isExactShopApiErrorResponse,
  isExactShopInventoryResponse,
  isExactShopPackStatusResponse,
  isExactShopPendingOpenBoxesResponse,
  MAX_INVENTORY_RESPONSE_BODY_BYTES,
  type ShopExpectedAssetIds,
  type ShopInventoryRequest,
  type ShopInventoryItem,
  type ShopPendingOpenBoxesRequest,
} from '../../shared/shopApi.ts';
import { readBoundedResponseJson } from '../../shared/boundedResponse.ts';
import type { PackStatusBreakdown } from '../../shared/contracts.ts';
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
};

async function requestShopApi<T>(pathname: string, { body, signal, parseJson }: ShopApiRequest<T>): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
  const timeout = setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), CLIENT_TIMEOUT_MS);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  try {
    const response = await fetch(`${monsApiOrigin()}${pathname}`, {
      method: body ? 'POST' : 'GET',
      ...(body && {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      cache: 'no-store',
      signal: controller.signal,
    });
    let payload: unknown;
    try {
      payload = pathname === '/inventory' ? await readBoundedResponseJson(response, {
        maxBytes: MAX_INVENTORY_RESPONSE_BODY_BYTES,
        signal: controller.signal,
        contentType: 'ignore',
        createError: reason => new Error(reason),
      }) : await response.json();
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
  const image = item.kind === 'dude'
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
  };
}

export async function fetchInventory(owner: string, options: InventoryFetchOptions = {}): Promise<InventoryItem[]> {
  const expectedAssetIds = options.expectedAssetIds;
  const hasExpectedAssetIds = Boolean(
    expectedAssetIds?.['mainnet-beta']?.length || expectedAssetIds?.devnet?.length,
  );
  const payload = await requestShopApi('/inventory', {
    body: {
      owner,
      ...(options.includeDevnet === true ? { includeDevnet: true } : {}),
      ...(hasExpectedAssetIds ? { expectedAssetIds } : {}),
    },
    signal: options.signal,
    parseJson(value) {
      if (!isExactShopInventoryResponse(value)) throw new Error('Shop API returned an invalid inventory response');
      return value;
    },
  });
  options.signal?.throwIfAborted();
  return payload.items.map(normalizeInventoryItem);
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
