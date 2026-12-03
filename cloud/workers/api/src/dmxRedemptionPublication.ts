import type { ProfileAddress } from '../../../../shared/contracts.js';
import { DMX_REDEMPTION_DELIVERY_ORDER_SOURCE } from '../../../../shared/fulfillmentSources.js';
import { matchesDmxRedemptionAddress } from '../../../../shared/ethereum/dmxRedemptionAddress.js';
import { parseDmxRedemptionProof, type DmxRedemptionProof } from '../../../../shared/ethereum/dmxRedemption.js';
import { dmxStripeNetwork, DMX_STRIPE_FULFILLMENT_MODE } from '../../../../shared/ethereum/dmxStripe.js';
import { ethereumAssetId, normalizeEthereumAddress } from '../../../../shared/ethereum/protocol.js';
import { D1CommerceRepository, commerceFieldValue, commerceKeys } from './commerceRepository.js';
import { createDeliveryOrder } from './deliveryOrderStore.js';
import type { DmxRedemptionDeliveryOrderCreate } from './deliveryOrderCreate.js';
import { EthereumApiError } from './ethereumError.js';
import { createReadyToShipNotificationIntent } from './readyToShipNotifications.js';
import { dmxRedemptionTokenIds, findDmxRedemption } from './dmxRedemptionStore.js';

export async function publishDmxRedemption(args: {
  db: D1Database;
  nowMs: number;
  proof: DmxRedemptionProof;
  wallet: string;
  addressId: string;
  addressSnapshot: ProfileAddress;
  requestId: string;
  createdAtMs: number;
  updatedAtMs: number;
}): Promise<{ deliveryId: number; created: boolean }> {
  const proof = parseDmxRedemptionProof(args.proof);
  const wallet = normalizeEthereumAddress(args.wallet);
  if (!proof || !wallet || /^0x0{40}$/.test(wallet) || args.addressSnapshot.id !== args.addressId) {
    throw new EthereumApiError('failed-precondition', 'The redemption delivery details are invalid.');
  }
  const { dropId } = dmxStripeNetwork(proof.chainId);
  const repository = new D1CommerceRepository(args.db);
  const key = commerceKeys.deliveryOrder(dropId, String(proof.orderId));
  return repository.run(args.nowMs, async unit => {
    const existing = await unit.get(key);
    const row = await findDmxRedemption(args.db, proof.chainId, proof.collectionAddress, proof.orderId);
    if (!row || row.wallet !== wallet || row.request_id !== args.requestId || row.address_id !== args.addressId ||
      row.address_json !== JSON.stringify(args.addressSnapshot) || row.created_at_ms !== args.createdAtMs ||
      JSON.stringify(dmxRedemptionTokenIds(row)) !== JSON.stringify(proof.cardIds.map(String))) {
      throw new EthereumApiError('failed-precondition', 'The redemption delivery does not match its saved request.');
    }
    unit.expectEthereumState({ kind: 'dmx_redemption', chainId: proof.chainId,
      contractAddress: proof.collectionAddress, id: String(proof.orderId), status: 'confirmed',
      transactionHash: proof.transactionHash, blockNumber: proof.blockNumber, blockHash: proof.blockHash,
      updatedAtMs: args.updatedAtMs });
    if (existing) {
      const stored = parseDmxRedemptionProof(existing.data.dmxRedemption);
      if (existing.data.source !== DMX_REDEMPTION_DELIVERY_ORDER_SOURCE || existing.data.owner !== wallet ||
        existing.data.requestId !== args.requestId || existing.data.addressId !== args.addressId ||
        !stored || JSON.stringify(stored) !== JSON.stringify(proof) ||
        !matchesDmxRedemptionAddress({ originalAddress: JSON.parse(row.address_json), order: existing.data,
          createdAtMs: row.created_at_ms, documentUpdatedAtMs: Date.parse(existing.updateTime) })) {
        throw new EthereumApiError('failed-precondition', 'Delivery order identity conflict.');
      }
      return { deliveryId: proof.orderId, created: false };
    }
    const items = proof.cardIds.map(cardId => ({ kind: 'dude' as const, refId: cardId, tokenId: String(cardId),
      assetId: ethereumAssetId(proof.chainId, proof.collectionAddress, String(cardId)) }));
    const fields = {
      dropId, source: DMX_REDEMPTION_DELIVERY_ORDER_SOURCE, fulfillmentMode: DMX_STRIPE_FULFILLMENT_MODE,
      dmxRedemption: proof, deliveryId: proof.orderId, owner: wallet, status: 'ready_to_ship' as const,
      testnet: proof.chainId !== 1, chainId: proof.chainId, contractAddress: proof.collectionAddress,
      requestId: args.requestId, addressId: args.addressId, addressSnapshot: args.addressSnapshot,
      itemIds: items.map(item => item.assetId), items, quantity: items.length, deliveryFeeWei: '0' as const,
      deliverySignature: proof.transactionHash, receiptsMinted: proof.receiptTokenIds.length,
      receiptTxs: [proof.transactionHash], receiptTokenIds: proof.receiptTokenIds,
    } satisfies Omit<DmxRedemptionDeliveryOrderCreate, 'createdAt' | 'processedAt'>;
    const notifications = createReadyToShipNotificationIntent({ before: {}, after: fields,
      parentPath: key.path, deliveryId: proof.orderId, dropId, nowMs: args.nowMs });
    await createDeliveryOrder(unit, key, { ...fields,
      createdAt: commerceFieldValue.timestamp(Math.floor(args.createdAtMs / 1000), (args.createdAtMs % 1000) * 1_000_000),
      processedAt: commerceFieldValue.serverTimestamp() });
    if (notifications) await unit.enqueueNotificationOutbox(notifications);
    return { deliveryId: proof.orderId, created: true };
  });
}
