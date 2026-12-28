import { PublicKey } from '@solana/web3.js';
import {
  BoxMinterConfigCodecError,
  decodeBoxMinterConfigData,
  type DecodedBoxMinterConfigData,
} from '../../../../shared/boxMinterConfigCodec.js';
import { normalizeBoxMinterMetadataBaseForComparison } from '../../../../shared/deploymentCore.js';
import { MPL_CORE_PROGRAM_ADDRESS } from '../../../../shared/solanaProgramAddresses.js';
import { matchesCommittedDropConfig, type CommittedDropConfig } from '../../../../shared/committedDropConfig.js';
import { isRecord } from './dataAccess.js';

const MPL_CORE_PROGRAM_ID = new PublicKey(MPL_CORE_PROGRAM_ADDRESS);
const MPL_CORE_COLLECTION_V1_MIN_BYTES = 49;
const MPL_CORE_COLLECTION_V1_DISCRIMINATOR = 5;

export function isMplCoreCollectionAccount(
  account: { data: Uint8Array; owner: PublicKey } | null,
): boolean {
  return !!account?.data &&
    account.owner.equals(MPL_CORE_PROGRAM_ID) &&
    account.data.length >= MPL_CORE_COLLECTION_V1_MIN_BYTES &&
    account.data[0] === MPL_CORE_COLLECTION_V1_DISCRIMINATOR;
}

type ConfigError = new (code: 'failed-precondition' | 'unavailable', message: string, details?: unknown) => Error;

export type BoxMinterAccounts = {
  dropId: string;
  collectionMint: PublicKey;
  boxMinterConfigPda: PublicKey;
  boxMinterProgramId: PublicKey;
};

export type BoxMinterReadPolicy = {
  collection: 'owner-only' | 'collection-v1';
  diagnostics: 'opening' | 'delivery' | 'admin-redeem' | 'receipt-transfer';
};

export async function readBoxMinterConfig(options: {
  rpc: (method: string, params: unknown) => Promise<unknown>;
  runtime: BoxMinterAccounts;
  parseAccount: (value: unknown, label: string) => { owner: PublicKey; data: Uint8Array };
  policy: BoxMinterReadPolicy;
  providerName: string;
  error: ConfigError;
}): Promise<DecodedBoxMinterConfigData> {
  const { error: Failure, policy: { diagnostics } } = options;
  const { dropId, collectionMint, boxMinterConfigPda, boxMinterProgramId } = options.runtime;
  const collection = collectionMint.toBase58();
  const configPda = boxMinterConfigPda.toBase58();
  const result = await options.rpc('getMultipleAccounts', [
    [collection, configPda],
    { commitment: 'confirmed', encoding: 'base64' },
  ]);
  if (!isRecord(result) || !Array.isArray(result.value) || result.value.length !== 2) {
    throw new Failure('unavailable', `${options.providerName} returned an invalid account response.`);
  }
  const [rawCollection, rawConfig] = result.value;
  if (diagnostics === 'opening' && (!rawCollection || !rawConfig)) {
    throw new Failure('failed-precondition', 'On-chain mint configuration is missing.', { dropId });
  }
  const collectionLabel = diagnostics === 'receipt-transfer' ? 'Configured receipt collection' : 'Configured collection';
  if (!rawCollection) {
    throw new Failure('failed-precondition', `${collectionLabel} was not found on-chain.`, { collection, dropId });
  }
  if (!rawConfig) {
    throw new Failure('failed-precondition', 'Box minter config PDA not found.', { configPda, dropId });
  }
  const mint = options.parseAccount(rawCollection, 'COLLECTION_MINT');
  const config = options.parseAccount(rawConfig, 'BOX_MINTER_CONFIG_PDA');
  const validCollection = options.policy.collection === 'collection-v1'
    ? isMplCoreCollectionAccount(mint)
    : mint.owner.equals(MPL_CORE_PROGRAM_ID);
  if (!validCollection) {
    if (diagnostics === 'opening') throw new Failure('failed-precondition', 'COLLECTION_MINT is not an MPL Core collection account.');
    const details = diagnostics === 'receipt-transfer'
      ? { collection, expectedOwner: MPL_CORE_PROGRAM_ADDRESS, actualOwner: mint.owner.toBase58(), dropId }
      : undefined;
    throw new Failure('failed-precondition', `${collectionLabel} is not an MPL Core collection.`, details);
  }
  if (!config.owner.equals(boxMinterProgramId)) {
    if (diagnostics === 'opening') throw new Failure('failed-precondition', 'BOX_MINTER_CONFIG_PDA has an unexpected owner.');
    const details = diagnostics === 'delivery' ? undefined
      : { configPda, expectedOwner: boxMinterProgramId.toBase58(), actualOwner: config.owner.toBase58(), dropId };
    throw new Failure('failed-precondition', 'Box minter config PDA has an unexpected owner.', details);
  }
  try {
    return decodeBoxMinterConfigData(config.data, {
      validateDiscriminator: true,
      validateItemsPerBox: true,
      normalizeDiscountMintsPerWallet: true,
      decodeExtensions: true,
    });
  } catch (error) {
    if (error instanceof BoxMinterConfigCodecError) throw new Failure('failed-precondition', error.message, error.details);
    throw error;
  }
}

export function validateOpeningConfig(
  runtime: BoxMinterAccounts & { config: CommittedDropConfig; itemsPerBox: number },
  decoded: DecodedBoxMinterConfigData,
  Failure: ConfigError,
): PublicKey {
  const expected = { ...runtime.config, collectionMint: runtime.collectionMint.toBase58(), itemsPerBox: runtime.itemsPerBox };
  if (!matchesCommittedDropConfig(decoded, expected, 'operations')) {
    throw new Failure('failed-precondition', 'Committed drop configuration does not match the on-chain config.', {
      dropId: runtime.dropId,
      configuredMetadataBase: expected.metadataBase,
      onchainMetadataBase: normalizeBoxMinterMetadataBaseForComparison(decoded.uriBase),
    });
  }
  return new PublicKey(decoded.coreCollection);
}

export function validateReceiptConfig(
  runtime: BoxMinterAccounts & { config: CommittedDropConfig },
  decoded: DecodedBoxMinterConfigData,
  Failure: ConfigError,
): PublicKey {
  const coreCollection = new PublicKey(decoded.coreCollection);
  if (runtime.config.operationsConfig && !matchesCommittedDropConfig(decoded, runtime.config, 'operations')) {
    throw new Failure('failed-precondition', 'Committed operations configuration does not match the on-chain config.');
  }
  if (!coreCollection.equals(runtime.collectionMint)) {
    throw new Failure('failed-precondition', 'COLLECTION_MINT does not match on-chain config', {
      configured: runtime.collectionMint.toBase58(),
      onchain: coreCollection.toBase58(),
      dropId: runtime.dropId,
    });
  }
  return coreCollection;
}
