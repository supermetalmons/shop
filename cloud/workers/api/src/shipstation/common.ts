import { parseDeliveryShipmentItemCounts } from '../deliveryOrderReadModel.js';
import { z } from 'zod';
import nacl from 'tweetnacl';
import { normalizeDropId } from '../../../../../shared/deploymentCore.js';
import {
  FULFILLMENT_ADMIN_WALLET_ADDRESSES,
  SHIPPER_FULFILLMENT_ACCESS,
  walletHasFulfillmentDropAccess,
} from '../../../../../shared/fulfillmentAccess.js';
import { fulfillmentProductForDrop } from '../../../../../shared/fulfillmentProducts.js';
import {
  ADDRESS_CIPHER_SECRET_KEY_LENGTH,
  addressCipherHint,
  decryptAddressCipherText,
  encryptAddressCipherText,
  parseAddressCipherPayload,
  serializeAddressCipherPayload,
} from '../../../../../shared/addressCipher.js';
import {
  ShipStationLabelProviderError,
} from '../../../../../shared/shipstationLabels.js';
import {
  buildShipStationCustomsDeclaration,
  type ShipStationCustomsDeclaration,
} from '../../../../../shared/shipstationCustoms.js';
import {
  ShipStationAddressCorrectionProviderError,
  ShipStationRatesProviderError,
} from '../../../../../shared/shipstationRates.js';
import { normalizeShipStationPackage, SHIPSTATION_PACKAGE_RANGE_MESSAGE, type ShipStationPackageInput } from '../../../../../shared/shipstationPackage.js';
import type { FulfillmentShipStationAddressCorrectionDetails, ShipStationPurchaseAction } from '../../../../../shared/contracts.js';
import type { ShipStationErrorDiagnostics } from '../../../../../shared/shipstationErrors.js';
import { isSignalCancellationError } from '../boundedRequest.js';
import {
  ProfileReadError,
} from '../dataAccess.js';
import type { ProfileWriteEnv, ProfileWriteOperationContext } from '../profileWriteOperation.js';

const ADMIN_WALLETS = new Set(FULFILLMENT_ADMIN_WALLET_ADDRESSES);
const SHIPPER_DROP_IDS_BY_WALLET = new Map(
  SHIPPER_FULFILLMENT_ACCESS.map(({ wallet, dropIds }) => [wallet, new Set(dropIds)]),
);

const shipFromCalendar = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
});

export function shipStationOriginDay(nowMs: number): string {
  const parts = Object.fromEntries(shipFromCalendar.formatToParts(nowMs).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function isCurrentShipDate(today: string, shipDate: string | undefined): boolean {
  return !shipDate || shipDate.slice(0, 10) >= today;
}

export class ShipStationPurchaseConflict extends ProfileReadError {
  constructor(readonly reason: 'invalid-rate' | 'invalid-status', message: string) {
    super('failed-precondition', 409, message);
  }
}

export function requireCurrentShipDate(today: string, shipDate: string | undefined): void {
  if (!isCurrentShipDate(today, shipDate)) {
    throw new ShipStationPurchaseConflict('invalid-rate', 'The ShipStation ship date has passed. Refresh rates before purchasing.');
  }
}

export const shipStationOrderSchema = z.strictObject({
  dropId: z.string().min(1).max(64),
  deliveryId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});

export const shipStationRatesSchema = shipStationOrderSchema.extend({
  package: z.object({
    length: z.number(),
    width: z.number(),
    height: z.number(),
    weight: z.number(),
  }).strict().optional(),
}).strict();

export class ShipStationProfileError extends ProfileReadError {
  constructor(
    code: ConstructorParameters<typeof ProfileReadError>[0],
    status: number,
    message: string,
    readonly details?: unknown,
    readonly diagnostics?: ShipStationErrorDiagnostics,
    readonly purchase?: { action: ShipStationPurchaseAction; invalidRate: boolean },
  ) {
    super(code, status, message);
  }

  get invalidRate(): boolean {
    return this.purchase?.invalidRate === true || this.diagnostics?.invalidRate === true;
  }

  withPurchaseAction(action: ShipStationPurchaseAction, message = this.message): ShipStationProfileError {
    return new ShipStationProfileError(this.code, this.status, message, this.details, this.diagnostics, { action, invalidRate: this.invalidRate });
  }
}

export function clientCancellationReason(
  error: unknown,
  common: ProfileWriteOperationContext,
): unknown | undefined {
  return isSignalCancellationError(common.requestSignal, error)
    ? common.requestSignal.reason
    : undefined;
}

function requireFulfillmentProduct(value: string) {
  const dropId = normalizeDropId(value);
  const product = fulfillmentProductForDrop(dropId);
  if (!product) {
    throw new ProfileReadError('invalid-argument', 400, `Unsupported dropId: ${dropId}`);
  }
  return product;
}

export function supportedDropId(value: string): string {
  return requireFulfillmentProduct(value).dropId;
}

export function requireShipStationDrop(value: string, wallet: string): string {
  const { dropId, shipStation } = requireFulfillmentProduct(value);
  requireFulfillmentAccess(wallet, dropId);
  if (!shipStation) {
    throw new ProfileReadError('failed-precondition', 409, 'ShipStation is disabled for Ethereum test orders.');
  }
  return dropId;
}

export function shipStationApiKey(env: ProfileWriteEnv) {
  return typeof env.SHIPSTATION_API_KEY === 'string' ? env.SHIPSTATION_API_KEY.trim() : '';
}

export function shipStationPackageOverride(input?: ShipStationPackageInput) {
  if (!input) return null;
  const parcel = normalizeShipStationPackage(input);
  if (!parcel) throw new ProfileReadError('invalid-argument', 400, SHIPSTATION_PACKAGE_RANGE_MESSAGE);
  return parcel;
}

function decodeBase64(value: string): Uint8Array | null {
  try {
    return Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
  } catch {
    return null;
  }
}

function encodeBase64(value: Uint8Array): string {
  let binary = '';
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function encryptFulfillmentAddress(full: string, secretValue: string): { encrypted: string; hint: string } {
  const secret = decodeBase64(secretValue.trim());
  if (!secret || secret.length !== ADDRESS_CIPHER_SECRET_KEY_LENGTH) {
    throw new ProfileReadError(
      'unavailable',
      503,
      'ADDRESS_DECRYPTION_SECRET is not configured for Stripe fulfillment',
    );
  }
  try {
    const recipientPublicKey = nacl.box.keyPair.fromSecretKey(secret).publicKey;
    const encrypted = serializeAddressCipherPayload(
      encryptAddressCipherText(full, recipientPublicKey),
      encodeBase64,
    );
    return { encrypted, hint: addressCipherHint(full) };
  } catch {
    throw new ProfileReadError('unavailable', 503, 'Stripe checkout shipping address could not be encrypted');
  }
}

export function decryptFulfillmentAddress(payload: string, secretValue: string): string | null {
  const secret = decodeBase64(secretValue.trim());
  if (!secret || secret.length !== ADDRESS_CIPHER_SECRET_KEY_LENGTH) {
    throw new ProfileReadError('unavailable', 503, 'Fulfillment address decryption is temporarily unavailable.');
  }
  const parts = parseAddressCipherPayload(payload, decodeBase64);
  return parts ? decryptAddressCipherText(parts, secret) : null;
}

export function requireFulfillmentAccess(wallet: string, dropId: string): void {
  if (!walletHasFulfillmentDropAccess(wallet, dropId, ADMIN_WALLETS, SHIPPER_DROP_IDS_BY_WALLET)) {
    throw new ProfileReadError('permission-denied', 403, 'Fulfillment access denied.');
  }
}

export function fulfillmentShipmentUnitCount(order: Record<string, unknown>): number {
  const counts = parseDeliveryShipmentItemCounts(order);
  return counts.boxCount + counts.looseItemCount;
}

export function requireShipStationCustomsDeclaration(
  dropId: string,
  order: Record<string, unknown>,
): ShipStationCustomsDeclaration {
  const counts = parseDeliveryShipmentItemCounts(order);
  const declaration = buildShipStationCustomsDeclaration(dropId, counts.boxCount, counts.looseItemCount);
  if (!declaration) {
    throw new ProfileReadError(
      'failed-precondition',
      409,
      'International customs data is unavailable for this product.',
    );
  }
  return declaration;
}

export function requireShipStationPackageWeight(
  parcel: ShipStationPackageInput,
  requiredWeightOunces: number,
): void {
  if (!Number.isFinite(requiredWeightOunces) || parcel.weight + 0.005 >= requiredWeightOunces) return;
  throw new ProfileReadError(
    'failed-precondition',
    409,
    `Package weight must be at least ${requiredWeightOunces} oz for the customs items in this shipment.`,
  );
}

export function profileErrorForShipStation(
  error: ShipStationLabelProviderError | ShipStationRatesProviderError,
): ShipStationProfileError {
  const details: FulfillmentShipStationAddressCorrectionDetails | undefined =
    error instanceof ShipStationAddressCorrectionProviderError
      ? { kind: 'shipstation-address-correction', fields: error.fields }
      : undefined;
  const status = error.code === 'deadline-exceeded' ? 504
    : error.code === 'resource-exhausted' ? 429
      : error.code === 'failed-precondition' ? 409 : 502;
  return new ShipStationProfileError(
    error.code === 'internal' ? 'unavailable' : error.code,
    status,
    error.message,
    details,
    error.diagnostics,
  );
}
