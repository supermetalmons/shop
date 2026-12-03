import { FULFILLMENT_ADDRESS_ADMIN_WALLET_ADDRESSES } from '../fulfillmentAccess.ts';

const ADDRESS_ADMIN_WALLETS = new Set(FULFILLMENT_ADDRESS_ADMIN_WALLET_ADDRESSES);
const MAX_CORRECTED_CIPHERTEXT_LENGTH = 32 + 44 + 2 + 4 * Math.ceil((2048 * 3 + 16) / 3);

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function equal(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left)) {
    return Array.isArray(right) && left.length === right.length && left.every((value, index) => equal(value, right[index]));
  }
  if (!record(left) || !record(right)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every(key => Object.hasOwn(right, key) && equal(left[key], right[key]));
}

export function matchesDmxRedemptionAddress(args: {
  originalAddress: unknown;
  order: Record<string, unknown>;
  createdAtMs: number;
  documentUpdatedAtMs: number;
}): boolean {
  const { originalAddress, order, createdAtMs, documentUpdatedAtMs } = args;
  const snapshot = order.addressSnapshot;
  if (!record(originalAddress) || !record(snapshot)) return false;
  const keys = Object.keys(originalAddress);
  if (keys.length !== Object.keys(snapshot).length || keys.some(key => !Object.hasOwn(snapshot, key) ||
    key !== 'encrypted' && key !== 'hint' && !equal(originalAddress[key], snapshot[key]))) return false;
  if (!Object.hasOwn(order, 'fulfillmentAddressUpdatedBy') && !Object.hasOwn(order, 'fulfillmentAddressUpdatedAt')) {
    return equal(originalAddress, snapshot);
  }
  const editor = order.fulfillmentAddressUpdatedBy;
  const correctedAt = order.fulfillmentAddressUpdatedAt;
  return typeof editor === 'string' && ADDRESS_ADMIN_WALLETS.has(editor) &&
    typeof correctedAt === 'number' && Number.isSafeInteger(correctedAt) &&
    Number.isSafeInteger(createdAtMs) && createdAtMs >= 0 && Number.isSafeInteger(documentUpdatedAtMs) &&
    correctedAt >= createdAtMs && correctedAt <= documentUpdatedAtMs &&
    typeof snapshot.encrypted === 'string' && snapshot.encrypted.length > 0 &&
    snapshot.encrypted.length <= MAX_CORRECTED_CIPHERTEXT_LENGTH &&
    typeof snapshot.hint === 'string' && snapshot.hint.length >= 5 && snapshot.hint.length <= 6;
}
