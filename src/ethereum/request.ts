import { ETHEREUM_SESSION_HEADER, type EthereumSession } from '../../shared/ethereum/api';
import type { EthereumRoute } from '../../shared/api/ethereumRoute';
import { isRecord as record } from '../../shared/api/validation';
import { abortScope } from '../lib/abortScope';
import { monsApiOrigin } from '../lib/monsApiOrigin';
import { ethereumRetryAfterMs } from './retryAfter';

export type EthereumRequestOptions = {
  body?: unknown; session?: EthereumSession | null; signal?: AbortSignal; preserveTraitNumbers?: boolean; timeoutMs?: number;
};

export class EthereumNetworkError extends Error {
  constructor(cause: TypeError) { super(cause.message, { cause }); this.name = 'EthereumNetworkError'; }
}

export class EthereumApiError extends Error {
  readonly retryAtMs: number | null;
  constructor(readonly status: number, message: string, readonly code: string | null = null, readonly rejectedSessionToken: string | null = null,
    readonly retryAfterMs: number | null = null) {
    super(message);
    this.retryAtMs = retryAfterMs === null ? null : Date.now() + retryAfterMs;
  }
}

function parseItemJson(text: string): unknown {
  // A "value" key may itself contain a Unicode escape.
  if (!/"value"\s*:\s*-?\d|\\u/.test(text)) return JSON.parse(text);
  let depth = 0;
  let attributesDepth = -1;
  let key = '';
  let copiedUntil = 0;
  const slices: string[] = [];
  const tokens = /"(?:[^"\\]|\\.)*"(\s*:)?|[{}\[\]]|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
  for (let match; (match = tokens.exec(text)) !== null;) {
    const [token, colon] = match;
    if (colon) {
      const name = token.slice(0, -colon.length);
      key = name.includes('\\') ? JSON.parse(name) : name.slice(1, -1);
      continue;
    }
    const property = key;
    key = '';
    if (token === '{' || token === '[') {
      depth++;
      if (token === '[' && property === 'attributes' && attributesDepth === -1) attributesDepth = depth;
    } else if (token === '}' || token === ']') {
      if (depth === attributesDepth) attributesDepth = -1;
      depth--;
    } else if (property === 'value' && attributesDepth >= 0 && depth === attributesDepth + 1 &&
      token[0] !== '"' && String(Number(token)) !== token) {
      slices.push(text.slice(copiedUntil, match.index), `"${token}"`);
      copiedUntil = tokens.lastIndex;
    }
  }
  if (!slices.length) return JSON.parse(text);
  slices.push(text.slice(copiedUntil));
  return JSON.parse(slices.join(''));
}

export async function requestEthereumJson(path: string, options: EthereumRequestOptions): Promise<{ response: Response; value: unknown }> {
  const { signal, dispose } = abortScope(options.signal ? [options.signal] : [], options.timeoutMs ?? 30_000);
  let response: Response | undefined;
  try {
    signal.throwIfAborted();
    response = await fetch(`${monsApiOrigin()}${path}`, {
      method: options.body === undefined ? 'GET' : 'POST',
      headers: {
        Accept: 'application/json',
        ...(options.body !== undefined ? { 'Content-Type': 'application/json', 'X-Mons-CSRF': '1' } : {}),
        ...(options.session ? { [ETHEREUM_SESSION_HEADER]: options.session.token } : {}),
      },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      cache: 'no-store', signal,
    });
    const value: unknown = options.preserveTraitNumbers && response.ok ? parseItemJson(await response.text()) : await response.json();
    return { response, value };
  } catch (error) {
    signal.throwIfAborted();
    if (response && !response.ok) return { response, value: null };
    throw error instanceof TypeError ? new EthereumNetworkError(error) : error;
  } finally { dispose(); }
}

export function decodeEthereumResponse<Request, Result extends object>(
  route: EthereumRoute<Request, Result>,
  value: unknown,
  request: NoInfer<Request>,
  message = 'The Ethereum service returned an invalid response.',
): Result {
  const result = route.decode(value, request);
  if (result === null) throw new Error(message);
  return result;
}

type RequestFailure = (response: Response, detail: Record<string, unknown>, session?: EthereumSession | null) => Error;

export async function requestEthereumRoute<Request, Result extends object>(
  route: EthereumRoute<Request, Result>,
  request: NoInfer<Request>,
  { query, invalidResponse, failure, ...options }: Omit<EthereumRequestOptions, 'timeoutMs'> & {
    query?: URLSearchParams; invalidResponse?: string; failure?: RequestFailure;
  } = {},
): Promise<Result> {
  if ((route.method === 'POST') !== (options.body !== undefined)) throw new Error(`Invalid request method for ${route.path}`);
  const search = query?.toString();
  const path = search ? `${route.path}?${search}` : route.path;
  const value = await requestEthereumApi(path, { ...options, timeoutMs: route.timeoutMs }, undefined, failure);
  return decodeEthereumResponse(route, value, request, invalidResponse);
}

export async function requestEthereumApi(
  path: string, options: EthereumRequestOptions = {}, fallbackMessage?: string, failure?: RequestFailure,
): Promise<unknown> {
  const { response, value } = await requestEthereumJson(path, options);
  if (response.ok) return value;
  const detail = record(value) ? record(value.error) ? value.error : value : {};
  if (failure) throw failure(response, detail, options.session);
  const details = record(detail.details) ? detail.details : null;
  const message = typeof detail.message === 'string' ? detail.message : fallbackMessage ?? (
    response.status === 401 ? 'Your Ethereum session expired. Sign in again.' :
    response.status === 503 ? 'This Ethereum drop is not available yet.' : 'The Ethereum request failed. Please try again.');
  const code = details?.kind === 'transaction-reverted' ? 'transaction-reverted' :
    typeof detail.code === 'string' ? detail.code : null;
  throw new EthereumApiError(response.status, message, code, response.status === 401 ? options.session?.token ?? null : null,
    ethereumRetryAfterMs(response.headers.get('Retry-After'), details?.retryAfterMs));
}
