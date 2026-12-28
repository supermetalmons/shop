import bs58 from 'bs58';
import type { DecodedBoxMinterConfigData } from '../../shared/boxMinterConfigCodec.ts';
import type { CommittedDropConfig } from '../../shared/committedDropConfig.ts';

export function decodedBoxMinterConfig(expected: CommittedDropConfig, role: 'mint' | 'operations' = 'mint'): DecodedBoxMinterConfigData {
  const treasury = bs58.decode(expected.treasury);
  const operations = expected.operationsConfig;
  return {
    admin: new Uint8Array(32), treasury, coreCollection: bs58.decode(expected.collectionMint),
    priceLamports: 0n, discountPriceLamports: 0n, discountMerkleRoot: new Uint8Array(32),
    discountMintsPerWallet: expected.discountMintsPerWallet,
    maxSupply: operations && role === 'operations' ? operations.maxSupply : expected.maxSupply,
    maxPerTx: 1, itemsPerBox: operations && role === 'mint' ? 0 : expected.itemsPerBox,
    started: role === 'mint', minted: 0,
    namePrefix: '', figureNamePrefix: '', symbol: '', uriBase: expected.metadataBase,
    bump: 0, mintVariantKind: 0, mintVariantStartIds: [0, 0, 0],
    mintVariantEndIds: [0, 0, 0], mintVariantNextIds: [0, 0, 0],
    paymentRouting: expected.paymentRouting ? {
      schema: 'split-payments-v1', version: 1,
      deliveryPaymentReceiver: bs58.decode(expected.paymentRouting.deliveryPaymentReceiver),
      mintProceeds: expected.paymentRouting.mintProceeds.map((recipient) => ({
        address: bs58.decode(recipient.address), percentage: recipient.percentage,
      })),
    } : { schema: 'legacy', deliveryPaymentReceiver: treasury, mintProceeds: [{ address: treasury, percentage: 100 }] },
  };
}
