import manifest from './deployments.json' with { type: 'json' };
import type {
  DropFamily,
  DropSalesMode,
  MetadataPathFormat,
  MintSelectionConfig,
  SolanaCluster,
} from './deploymentCore.ts';
import type { SharedMediaMapConfig } from './mediaMap.ts';
import type { DropInventoryManifest } from './dropInventoryManifest.ts';
import type { DropOperationsConfig } from './dropConfigRoles.ts';

export type DeploymentMediaMapConfig = SharedMediaMapConfig;

export type PaymentRoutingMintProceedsRecipient = {
  readonly address: string;
  readonly percentage: number;
};

export type PaymentRoutingMintProceeds =
  | readonly [
      PaymentRoutingMintProceedsRecipient,
      PaymentRoutingMintProceedsRecipient,
    ]
  | readonly [
      PaymentRoutingMintProceedsRecipient,
      PaymentRoutingMintProceedsRecipient,
      PaymentRoutingMintProceedsRecipient,
    ];

export type PaymentRoutingConfig = {
  readonly mintProceeds: PaymentRoutingMintProceeds;
  readonly deliveryPaymentReceiver: string;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const BASE58_ALPHABET =
  '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function decodeBase58PublicKey(value: string): Uint8Array | undefined {
  let numericValue = 0n;
  for (const character of value) {
    const digit = BASE58_ALPHABET.indexOf(character);
    if (digit < 0) return undefined;
    numericValue = numericValue * 58n + BigInt(digit);
  }
  const decoded: number[] = [];
  while (numericValue > 0n) {
    decoded.push(Number(numericValue & 0xffn));
    numericValue >>= 8n;
  }
  decoded.reverse();
  const leadingZeroes = value.length - value.replace(/^1+/, '').length;
  if (leadingZeroes + decoded.length !== 32) return undefined;
  return Uint8Array.from([
    ...Array.from({ length: leadingZeroes }, () => 0),
    ...decoded,
  ]);
}

function normalizePaymentRoutingAddress(value: unknown, label: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  const bytes = trimmed ? decodeBase58PublicKey(trimmed) : undefined;
  if (!bytes) {
    throw new Error(`${label} must be a valid Solana public key`);
  }
  if (bytes.every((byte) => byte === 0)) {
    throw new Error(`${label} must not be the default public key`);
  }
  return trimmed;
}

export function normalizeAndValidatePaymentRouting(
  value: unknown,
  label = 'paymentRouting',
): PaymentRoutingConfig {
  if (!isPlainRecord(value)) {
    throw new Error(`${label} must be an object`);
  }
  const unknownField = Object.keys(value).find(
    (field) =>
      field !== 'mintProceeds' && field !== 'deliveryPaymentReceiver',
  );
  if (unknownField) {
    throw new Error(`${label} has unknown field ${unknownField}`);
  }
  if (!Array.isArray(value.mintProceeds)) {
    throw new Error(`${label}.mintProceeds must be an array`);
  }
  if (value.mintProceeds.length < 2 || value.mintProceeds.length > 3) {
    throw new Error(`${label}.mintProceeds must contain 2 or 3 recipients`);
  }
  const seenAddresses = new Set<string>();
  let percentageTotal = 0;
  const mintProceeds = value.mintProceeds.map((recipient, index) => {
    const recipientLabel = `${label}.mintProceeds[${index}]`;
    if (!isPlainRecord(recipient)) {
      throw new Error(`${recipientLabel} must be an object`);
    }
    const unknownRecipientField = Object.keys(recipient).find(
      (field) => field !== 'address' && field !== 'percentage',
    );
    if (unknownRecipientField) {
      throw new Error(
        `${recipientLabel} has unknown field ${unknownRecipientField}`,
      );
    }
    const address = normalizePaymentRoutingAddress(
      recipient.address,
      `${recipientLabel}.address`,
    );
    if (seenAddresses.has(address)) {
      throw new Error(`${label}.mintProceeds addresses must be distinct`);
    }
    seenAddresses.add(address);
    const percentage = recipient.percentage;
    if (
      typeof percentage !== 'number' ||
      !Number.isInteger(percentage) ||
      percentage <= 0 ||
      percentage > 100
    ) {
      throw new Error(
        `${recipientLabel}.percentage must be a positive whole integer`,
      );
    }
    percentageTotal += percentage;
    return { address, percentage };
  });
  if (percentageTotal !== 100) {
    throw new Error(`${label}.mintProceeds percentages must total 100`);
  }
  const deliveryPaymentReceiver = normalizePaymentRoutingAddress(
    value.deliveryPaymentReceiver,
    `${label}.deliveryPaymentReceiver`,
  );
  const normalizedMintProceeds: PaymentRoutingMintProceeds =
    mintProceeds.length === 2
      ? [mintProceeds[0], mintProceeds[1]]
      : [mintProceeds[0], mintProceeds[1], mintProceeds[2]];
  return {
    mintProceeds: normalizedMintProceeds,
    deliveryPaymentReceiver,
  };
}

export function clonePaymentRoutingConfig(
  value: unknown,
  label = 'paymentRouting',
): PaymentRoutingConfig {
  return normalizeAndValidatePaymentRouting(value, label);
}

type DeploymentRegistryDropBase = {
  solanaCluster: SolanaCluster;
  dropId: string;
  dropFamily: DropFamily;
  collectionName: string;
  displayName?: string;
  salesMode?: DropSalesMode;
  receiptPoolId?: string;

  metadataBase: string;
  metadataBaseAliases?: string[];
  metadataPathFormat: MetadataPathFormat;
  secondaryMarketHref?: string;
  figureMedia?: DeploymentMediaMapConfig;
  boxMedia?: DeploymentMediaMapConfig;
  forceSoldOut?: boolean;
  mintSelection?: MintSelectionConfig;

  priceSol: number;
  discountPriceSol: number;
  stripeCheckoutEnabled?: boolean;
  stripeLiveUnitAmountCents?: number;
  stripeProductTaxCode?: string;
  discountMintsPerWallet: number;
  discountMerkleRoot: string;
  maxSupply: number;
  operationsConfig?: DropOperationsConfig;
  inventoryManifest?: DropInventoryManifest;
  receiptMaxId?: number;
  itemsPerBox: number;
  maxPerTx: number;
  namePrefix: string;
  figureNamePrefix: string;
  symbol: string;

  boxMinterProgramId: string;
  boxMinterConfigPda?: string;
  collectionMint: string;
  receiptsMerkleTree: string;
  receiptsTreeMaxDepth?: number;
  receiptsTreeCanopyDepth?: number;
  deliveryLookupTable: string;
};

export type DeploymentRegistryDrop = DeploymentRegistryDropBase &
  (
    | {
        treasury: string;
        paymentRouting?: never;
      }
    | {
        treasury?: never;
        paymentRouting: PaymentRoutingConfig;
      }
  );

export function deploymentTreasuryAlias(
  drop: DeploymentRegistryDrop,
): string {
  if (drop.paymentRouting) return drop.paymentRouting.deliveryPaymentReceiver;
  return drop.treasury;
}

export function projectDeploymentPaymentRouting(
  drop: DeploymentRegistryDrop,
): { treasury: string; paymentRouting?: PaymentRoutingConfig } {
  if (!drop.paymentRouting) return { treasury: drop.treasury };
  const paymentRouting = clonePaymentRoutingConfig(drop.paymentRouting);
  return {
    treasury: paymentRouting.deliveryPaymentReceiver,
    paymentRouting,
  };
}

export type DeploymentRegistryDropFieldSpecs = {
  readonly [Field in keyof DeploymentRegistryDrop]-?: {
    readonly required: {} extends Pick<DeploymentRegistryDrop, Field>
      ? false
      : true;
  };
};

/**
 * Browser-safe runtime description of the canonical row shape.
 *
 * Node-only tooling derives its accepted and required fields from this object,
 * while the mapped type keeps it exhaustive as DeploymentRegistryDrop evolves.
 */
export const DEPLOYMENT_REGISTRY_DROP_FIELDS = {
  solanaCluster: { required: true },
  dropId: { required: true },
  dropFamily: { required: true },
  collectionName: { required: true },
  displayName: { required: false },
  salesMode: { required: false },
  receiptPoolId: { required: false },
  metadataBase: { required: true },
  metadataBaseAliases: { required: false },
  metadataPathFormat: { required: true },
  secondaryMarketHref: { required: false },
  figureMedia: { required: false },
  boxMedia: { required: false },
  forceSoldOut: { required: false },
  mintSelection: { required: false },
  treasury: { required: false },
  paymentRouting: { required: false },
  priceSol: { required: true },
  discountPriceSol: { required: true },
  stripeCheckoutEnabled: { required: false },
  stripeLiveUnitAmountCents: { required: false },
  stripeProductTaxCode: { required: false },
  discountMintsPerWallet: { required: true },
  discountMerkleRoot: { required: true },
  maxSupply: { required: true },
  operationsConfig: { required: false },
  inventoryManifest: { required: false },
  receiptMaxId: { required: false },
  itemsPerBox: { required: true },
  maxPerTx: { required: true },
  namePrefix: { required: true },
  figureNamePrefix: { required: true },
  symbol: { required: true },
  boxMinterProgramId: { required: true },
  boxMinterConfigPda: { required: false },
  collectionMint: { required: true },
  receiptsMerkleTree: { required: true },
  receiptsTreeMaxDepth: { required: false },
  receiptsTreeCanopyDepth: { required: false },
  deliveryLookupTable: { required: true },
} as const satisfies DeploymentRegistryDropFieldSpecs;

export type ReceiptPoolDeployment = {
  solanaCluster: SolanaCluster;
  receiptPoolId: string;
  collectionMint: string;
  receiptsMerkleTree: string;
  authority: string;
  collectionMetadataUri: string;
  collectionName: string;
  collectionSymbol: string;
  royaltiesBasisPoints: number;
  royaltiesRecipient: string;
  receiptsTreeMaxDepth: number;
  receiptsTreeMaxBufferSize: number;
  receiptsTreeCanopyDepth: number;
};

type ReceiptPoolDeploymentFieldSpecs = {
  readonly [Field in keyof ReceiptPoolDeployment]-?: {
    readonly required: {} extends Pick<ReceiptPoolDeployment, Field>
      ? false
      : true;
  } & (ReceiptPoolDeployment[Field] extends number
    ? { readonly kind: 'integer'; readonly min: number; readonly max: number }
    : { readonly kind: 'string' });
};

export const RECEIPT_POOL_DEPLOYMENT_FIELDS = {
  solanaCluster: { required: true, kind: 'string' },
  receiptPoolId: { required: true, kind: 'string' },
  collectionMint: { required: true, kind: 'string' },
  receiptsMerkleTree: { required: true, kind: 'string' },
  authority: { required: true, kind: 'string' },
  collectionMetadataUri: { required: true, kind: 'string' },
  collectionName: { required: true, kind: 'string' },
  collectionSymbol: { required: true, kind: 'string' },
  royaltiesBasisPoints: { required: true, kind: 'integer', min: 0, max: 10_000 },
  royaltiesRecipient: { required: true, kind: 'string' },
  receiptsTreeMaxDepth: { required: true, kind: 'integer', min: 1, max: 30 },
  receiptsTreeMaxBufferSize: { required: true, kind: 'integer', min: 1, max: 2048 },
  receiptsTreeCanopyDepth: { required: true, kind: 'integer', min: 0, max: 29 },
} as const satisfies ReceiptPoolDeploymentFieldSpecs;

export type ReceiptPoolDeploymentsMap = Record<
  string,
  ReceiptPoolDeployment
>;

export type DeploymentDropsMap = Record<string, DeploymentRegistryDrop>;

type BoxMinterConfigTombstoneBase = {
  readonly solanaCluster: SolanaCluster;
  readonly dropId: string;
  readonly dropSeed: string;
  readonly boxMinterProgramId: string;
  readonly boxMinterConfigPda: string;
  readonly collectionMint: string;
  readonly reason: 'historical-orphan' | 'drop-wiped';
};

export type BoxMinterConfigTombstone = BoxMinterConfigTombstoneBase &
  (
    | {
        readonly accountSize: 376;
        readonly schema: 'legacy';
        readonly treasury: string;
        readonly paymentRouting?: never;
      }
    | {
        readonly accountSize: 488;
        readonly schema: 'split-payments-v1';
        readonly treasury?: never;
        readonly paymentRouting: PaymentRoutingConfig;
      }
  );

export type BoxMinterConfigTombstonesMap = Record<
  string,
  BoxMinterConfigTombstone
>;

export type DeploymentManifest = {
  drops: DeploymentDropsMap;
  tombstones: BoxMinterConfigTombstonesMap;
  receiptPools: ReceiptPoolDeploymentsMap;
};

type JsonShape<T> = T extends string ? string
  : T extends number ? number
  : T extends readonly (infer U)[] ? readonly JsonShape<U>[]
  : { [K in keyof T]: JsonShape<T[K]> };

const data: JsonShape<DeploymentManifest> = manifest;
export const {
  drops: DEPLOYMENT_DROPS,
  tombstones: BOX_MINTER_CONFIG_TOMBSTONES,
  receiptPools: RECEIPT_POOL_DEPLOYMENTS,
} = data as DeploymentManifest;

export function receiptPoolDeploymentKey(
  solanaCluster: SolanaCluster,
  receiptPoolId: string,
): string {
  return `${solanaCluster}:${String(receiptPoolId || '').trim().toLowerCase()}`;
}

function assertRegistryKeysMatchDropIds<T extends { dropId: string }>(
  drops: Record<string, T>,
): void {
  Object.entries(drops).forEach(([registryKey, drop]) => {
    if (registryKey !== drop.dropId) {
      throw new Error(`Deployment registry key ${registryKey} does not match embedded dropId ${drop.dropId}.`);
    }
  });
}

export function assertSharedProgramDropsUseExplicitConfigPdas(drops: DeploymentDropsMap): void {
  const counts = new Map<string, number>();
  Object.values(drops).forEach((drop) => {
    const key = `${drop.solanaCluster}:${drop.boxMinterProgramId}`;
    counts.set(key, (counts.get(key) || 0) + 1);
  });
  Object.values(drops).forEach((drop) => {
    const key = `${drop.solanaCluster}:${drop.boxMinterProgramId}`;
    if ((counts.get(key) || 0) < 2) return;
    if (String(drop.boxMinterConfigPda || '').trim()) return;
    throw new Error(
      `Deployment registry drop ${drop.dropId} shares program ${drop.boxMinterProgramId} on ${drop.solanaCluster} and must set boxMinterConfigPda.`,
    );
  });
}

assertRegistryKeysMatchDropIds(DEPLOYMENT_DROPS);
assertSharedProgramDropsUseExplicitConfigPdas(DEPLOYMENT_DROPS);
assertRegistryKeysMatchDropIds(BOX_MINTER_CONFIG_TOMBSTONES);
Object.keys(BOX_MINTER_CONFIG_TOMBSTONES).forEach((dropId) => {
  if (Object.prototype.hasOwnProperty.call(DEPLOYMENT_DROPS, dropId)) {
    throw new Error(`Deployment registry drop ${dropId} cannot also be tombstoned.`);
  }
});

export function getDeploymentDrop(dropId: string, drops = DEPLOYMENT_DROPS): DeploymentRegistryDrop | undefined {
  const key = String(dropId || '').trim().toLowerCase();
  return Object.hasOwn(drops, key) ? drops[key] : undefined;
}
