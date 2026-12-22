import {
  normalizeAndValidateMetadataBaseInput,
  normalizeAndValidateDropId,
  normalizeAndValidatePaymentRouting,
  type DropFamily,
  type MintSelectionConfigSerialized,
  type PaymentRoutingConfig,
} from './deploymentRegistry.ts';
import {
  normalizeDropSalesMode,
  type DropSalesMode,
} from '../../shared/deploymentCore.ts';
import { resolveDropMaxFigureId } from '../../shared/dropFigureIds.ts';
import { resolveDropInventoryManifest, type DropInventoryManifest } from '../../shared/dropInventoryManifest.ts';

export type SolanaCluster = 'devnet' | 'testnet' | 'mainnet-beta';

type NewDropDeployConfig = {
  solanaCluster: SolanaCluster;
  solanaRpcUrl?: string;
  coreCollectionPubkey?: string;
  grantCollectionUpdateDelegate?: boolean;
  preserveCollectionMetadata?: boolean;
  reuseProgramId: boolean;
  reuseProgramIdFromDropId?: string;
};

type NewDropOnchainConfigBase = {
  dropId: string;
  dropFamily: DropFamily;
  displayName?: string;
  salesMode?: DropSalesMode;
  receiptPoolId?: string;
  // Accept either `https://...`, `ipfs://...`, or a raw IPFS CID like `bafy...`.
  metadataBase: string;
  collectionMetadataUri?: string;
  mintSelection?: MintSelectionConfigSerialized;
  collectionMetadata?: {
    name: string;
    symbol: string;
    sellerFeeBasisPoints: number;
    description?: string;
    externalUrl?: string;
    image?: string;
    creators?: readonly {
      address: string;
      share: number;
    }[];
  };
  discountWhitelistCsvRelativePath?: string;
  receiptsTree?: {
    maxDepth: number;
    maxBufferSize: number;
    canopyDepth: number;
  };
  coreCollectionRoyaltiesBps?: number;
  priceSol: number;
  discountPriceSol: number;
  stripeCheckoutEnabled?: boolean;
  stripeLiveUnitAmountCents?: number;
  stripeProductTaxCode?: string;
  discountMintsPerWallet: number;
  maxSupply: number;
  operationsConfig?: { configId: string; maxSupply: number };
  inventoryManifest?: DropInventoryManifest;
  itemsPerBox: number;
  maxPerTx: number;
  namePrefix: string;
  figureNamePrefix: string;
  symbol?: string;
};

export type NewDropOnchainConfig = NewDropOnchainConfigBase &
  (
    | {
        treasury?: string;
        paymentRouting?: never;
      }
    | {
        treasury?: never;
        paymentRouting: PaymentRoutingConfig;
      }
  );

type NewDropSharedConfig = {
  isMainnet: boolean;
  dropSymbol?: string;
  sellerFeeBasisPoints?: number;
};

type DistributiveOmit<T, Keys extends PropertyKey> = T extends unknown
  ? Omit<T, Keys & keyof T>
  : never;

export type NewDropConfig = {
  shared: NewDropSharedConfig;
  deploy: NewDropDeployConfig;
  onchain: NewDropOnchainConfig;
};

type NewDropConfigInputBase = {
  shared: NewDropSharedConfig;
  deploy: Omit<NewDropDeployConfig, 'solanaCluster'>;
  onchain: DistributiveOmit<
    NewDropOnchainConfig,
    | 'collectionMetadata'
    | 'coreCollectionRoyaltiesBps'
    | 'receiptsTree'
    | 'symbol'
  >;
};

type DedicatedNewDropConfigInput = NewDropConfigInputBase & {
  shared: NewDropSharedConfig & {
    dropSymbol: string;
    sellerFeeBasisPoints: number;
  };
  onchain: NewDropConfigInputBase['onchain'] & {
    receiptPoolId?: undefined;
    collectionMetadata: Omit<
      NonNullable<NewDropOnchainConfig['collectionMetadata']>,
      'symbol' | 'sellerFeeBasisPoints'
    >;
    receiptsTree: NonNullable<NewDropOnchainConfig['receiptsTree']>;
  };
};

type PooledNewDropConfigInput = NewDropConfigInputBase & {
  shared: Omit<
    NewDropSharedConfig,
    'dropSymbol' | 'sellerFeeBasisPoints'
  > & {
    dropSymbol?: never;
    sellerFeeBasisPoints?: never;
  };
  onchain: NewDropConfigInputBase['onchain'] & {
    receiptPoolId: string;
    displayName: string;
    collectionMetadata?: never;
    receiptsTree?: never;
  };
};

export type NewDropConfigInput =
  | DedicatedNewDropConfigInput
  | PooledNewDropConfigInput;

export const defineNewDropConfig = (config: NewDropConfigInput): NewDropConfig => {
  const { shared, deploy, onchain } = config;
  resolveDropMaxFigureId(onchain);
  resolveDropInventoryManifest(onchain);
  if ((deploy.grantCollectionUpdateDelegate || deploy.preserveCollectionMetadata) && !deploy.coreCollectionPubkey) {
    throw new Error('Collection preservation and delegate grants require an existing coreCollectionPubkey.');
  }
  if (onchain.operationsConfig) {
    const operations = onchain.operationsConfig;
    if (!deploy.reuseProgramId || !deploy.coreCollectionPubkey || onchain.itemsPerBox < 1 ||
      onchain.receiptPoolId || onchain.mintSelection ||
      normalizeAndValidateDropId(operations.configId, 'operations configId') !== operations.configId ||
      operations.configId === onchain.dropId || !Number.isSafeInteger(operations.maxSupply) ||
      operations.maxSupply < onchain.maxSupply) {
      throw new Error('Separate operations require an existing program and collection, distinct config identity, and sufficient openable supply.');
    }
  }
  const hasTreasury = Object.prototype.hasOwnProperty.call(
    onchain,
    'treasury',
  );
  const hasPaymentRouting = Object.prototype.hasOwnProperty.call(
    onchain,
    'paymentRouting',
  );
  if (hasTreasury && hasPaymentRouting) {
    throw new Error('treasury and paymentRouting are mutually exclusive');
  }
  const paymentRouting = hasPaymentRouting
    ? normalizeAndValidatePaymentRouting(onchain.paymentRouting)
    : undefined;
  const solanaCluster: SolanaCluster = shared.isMainnet ? 'mainnet-beta' : 'devnet';
  const receiptPoolId = String(onchain.receiptPoolId || '')
    .trim()
    .toLowerCase();
  const displayName = onchain.displayName?.trim();
  if (receiptPoolId && !displayName) throw new Error('Pooled drops require a non-empty displayName.');
  for (const field of ['namePrefix', 'figureNamePrefix'] as const) {
    const value = onchain[field];
    if (typeof value !== 'string' || !value || value !== value.trim()) {
      throw new Error(`${field} must be a non-empty trimmed string.`);
    }
  }
  let dedicatedResources: Pick<
    NewDropOnchainConfig,
    'collectionMetadata' | 'coreCollectionRoyaltiesBps' | 'receiptsTree'
  > = {};
  if (receiptPoolId) {
    if (
      shared.dropSymbol != null ||
      shared.sellerFeeBasisPoints != null
    ) {
      throw new Error(
        'Pooled drops derive symbol and royalties from the receipt pool spec',
      );
    }
  } else {
    const dropSymbol = String(shared.dropSymbol || '').trim();
    if (!dropSymbol) {
      throw new Error(
        'dropSymbol is required for a dedicated receipt collection',
      );
    }
    const sellerFeeBasisPoints = Number(shared.sellerFeeBasisPoints);
    if (
      !Number.isInteger(sellerFeeBasisPoints) ||
      sellerFeeBasisPoints < 0 ||
      sellerFeeBasisPoints > 10_000
    ) {
      throw new Error(
        'sellerFeeBasisPoints is required for a dedicated receipt collection',
      );
    }
    const dedicated = onchain as DedicatedNewDropConfigInput['onchain'];
    dedicatedResources = {
      collectionMetadata: {
        ...dedicated.collectionMetadata,
        symbol: dropSymbol,
        sellerFeeBasisPoints,
      },
      coreCollectionRoyaltiesBps: sellerFeeBasisPoints,
      receiptsTree: dedicated.receiptsTree,
    };
  }

  return {
    shared,
    deploy: {
      ...deploy,
      solanaCluster,
    },
    onchain: {
      ...onchain,
      ...(displayName ? { displayName } : {}),
      ...(normalizeDropSalesMode(onchain.salesMode) !== 'standard'
        ? { salesMode: normalizeDropSalesMode(onchain.salesMode) }
        : {}),
      ...(String(onchain.receiptPoolId || '').trim()
        ? {
            receiptPoolId,
          }
        : {}),
      metadataBase: normalizeAndValidateMetadataBaseInput(onchain.metadataBase),
      ...(paymentRouting ? { paymentRouting } : {}),
      ...dedicatedResources,
      ...(String(shared.dropSymbol || '').trim()
        ? { symbol: String(shared.dropSymbol).trim() }
        : {}),
    } as NewDropOnchainConfig,
  };
};
