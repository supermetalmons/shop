import {
  CommerceRepositoryError,
  isCommerceArrayUnion,
  isCommerceDeleteField,
  isCommerceIncrement,
  isCommerceServerTimestamp,
  isCommerceTimestamp,
  type CommerceDocumentWriteData,
  type CommerceDocumentData,
  type CommerceJsonValue,
  type CommerceUpdateValue,
  type CommerceTimestamp,
} from '../commerceRepositoryTypes.js';
import {
  STRIPE_CHECKOUT_STATE_FIELDS, stripeCheckoutStateFromDocument, type StripeCheckoutState,
} from '../../../../../shared/stripeCheckoutState.js';
import { materializeUpdate } from '../commerceDocumentCodec.js';

type StateField = typeof STRIPE_CHECKOUT_STATE_FIELDS[number];
const stateFields = new Set<string>(STRIPE_CHECKOUT_STATE_FIELDS);
export type StripeCheckoutWrite = {
  metadata: CommerceDocumentWriteData;
  state: Partial<Record<StateField, CommerceUpdateValue>>;
};

function invalidState(): never {
  throw new CommerceRepositoryError('invalid-argument', 'Invalid Stripe checkout state.');
}

function isStateField(field: string): field is StateField {
  return stateFields.has(field);
}

export function assertStripeCheckoutMetadataRoot(field: string): void {
  if (isStateField(field)) invalidState();
}

function partitionUpdates(updates: Iterable<readonly [string, CommerceUpdateValue]>): StripeCheckoutWrite {
  const state: StripeCheckoutWrite['state'] = {};
  const metadata: CommerceDocumentWriteData = {};
  for (const [field, value] of updates) {
    if (isStateField(field)) state[field] = value;
    else metadata[field] = value;
  }
  return { metadata, state };
}

export function splitStripeCheckoutWrite(fields: CommerceDocumentWriteData): StripeCheckoutWrite {
  return partitionUpdates(Object.entries(fields));
}

export function prepareStripeCheckoutWrite(fields: Record<string, unknown>): StripeCheckoutWrite {
  return partitionUpdates(normalizedEntries(fields));
}

export function materializeStripeCheckoutState(
  path: string,
  version: number,
  current: StripeCheckoutState | null,
  patch: StripeCheckoutWrite['state'],
  now: CommerceTimestamp,
  replace: boolean,
): StripeCheckoutState {
  const values: Partial<Record<StateField, CommerceJsonValue | undefined>> = { ...current };
  for (const [field, update] of Object.entries(patch)) {
    if (!isStateField(field)) invalidState();
    const value = materializeUpdate(current?.[field] ?? undefined, update, now);
    if (value === undefined && replace) throw new CommerceRepositoryError('invalid-argument', 'Invalid commerce document value.');
    values[field] = value;
  }
  try {
    return stripeCheckoutStateFromDocument(path, values, version);
  } catch {
    return invalidState();
  }
}

function jsonValue(value: unknown): CommerceJsonValue {
  if (value === null) return null;
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map(jsonValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, entry]) => entry !== undefined)
        .map(([key, entry]) => [key, jsonValue(entry)]),
    );
  }
  throw new CommerceRepositoryError('invalid-argument', 'Invalid Stripe checkout document value.');
}

export function stripeCheckoutJsonObject(data: Record<string, unknown>): CommerceDocumentData {
  return Object.fromEntries(
    Object.entries(data)
      .filter(([, value]) => value !== undefined)
      .map(([field, value]) => [field, jsonValue(value)]),
  );
}

function updateValue(value: unknown): CommerceUpdateValue {
  if (isCommerceTimestamp(value)) {
    const { seconds, nanos } = value.value;
    const milliseconds = seconds * 1000 + nanos / 1_000_000;
    if (
      !Number.isSafeInteger(seconds) || seconds < 0 ||
      !Number.isInteger(nanos) || nanos < 0 || nanos > 999_999_999 ||
      !Number.isSafeInteger(milliseconds) || milliseconds < 0
    ) throw new CommerceRepositoryError('invalid-argument', 'Invalid Stripe checkout timestamp.');
    return value;
  }
  if (
    isCommerceServerTimestamp(value) || isCommerceDeleteField(value) ||
    isCommerceIncrement(value) || isCommerceArrayUnion(value)
  ) return value;
  return jsonValue(value);
}

function* normalizedEntries(data: Record<string, unknown>) {
  for (const [field, value] of Object.entries(data)) {
    if (value !== undefined) yield [field, updateValue(value)] as const;
  }
}

export function stripeCheckoutWriteData(data: Record<string, unknown>): CommerceDocumentWriteData {
  return Object.fromEntries(normalizedEntries(data));
}
