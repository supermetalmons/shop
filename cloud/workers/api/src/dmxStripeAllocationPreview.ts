import * as sale from '../../../../shared/ethereum/dmxSale.generated.js';
import { DMX_CLAIM_FENCE_IDS } from '../../../../shared/ethereum/dmxSepoliaClaimFence.js';
import { DMX_MAINNET_CLAIM_FENCE_IDS } from '../../../../shared/ethereum/dmxMainnetClaimFence.js';
import { dmxAllocationOrderId, type DmxStripeAllocationInput } from './dmxStripeAllocation.js';
import { EthereumApiError } from './ethereumError.js';
import type { EthereumProviderEnvironment } from './ethereumProvider.js';
import { ethereumBlockSnapshot, ethereumCallBatch, verifyEthereumBlockSnapshot, withEthereumReadProvider } from './ethereumRuntime.js';

export async function readDmxStripeAllocationPreview(env: EthereumProviderEnvironment, input: DmxStripeAllocationInput,
  signal: AbortSignal, providerFetch: typeof fetch = fetch): Promise<number[] | null> {
  const orderId = dmxAllocationOrderId(input);
  return withEthereumReadProvider({ env: { ...env, ALCHEMY_MI_NOTE_API_KEY: env.ALCHEMY_MI_NOTE_API_KEY ?? '',
    ETHEREUM_111K_RPC_URL: env.ETHEREUM_111K_RPC_URL ?? '' }, signal, fetch: providerFetch,
  config: { chainId: input.chainId, contractAddress: input.controllerAddress, enabled: true } }, async context => {
    const snapshot = await ethereumBlockSnapshot(context);
    const [collection, allocated] = await ethereumCallBatch(context, [sale.collection.encode(),
      sale.allocatedCards.encode(orderId)], snapshot.blockHash);
    if (sale.collection.decodeResult(collection)[0] !== input.collectionAddress) {
      throw new EthereumApiError('unavailable', 'Card assignment is temporarily unavailable.');
    }
    const [decoded] = sale.allocatedCards.decodeResult(allocated);
    const ids = decoded.map(Number);
    if (ids.length && (ids.length !== input.quantity || new Set(ids).size !== ids.length ||
      ids.some(id => !Number.isInteger(id) || !(input.chainId === 1 ? DMX_MAINNET_CLAIM_FENCE_IDS : DMX_CLAIM_FENCE_IDS).includes(id)))) {
      throw new EthereumApiError('unavailable', 'Card assignment is temporarily unavailable.');
    }
    const mappings = await ethereumCallBatch(context,
      ids.map(id => sale.allocationOrderOf.encode(id)), snapshot.blockHash);
    if (mappings.some(value => sale.allocationOrderOf.decodeResult(value)[0] !== orderId)) {
      throw new EthereumApiError('unavailable', 'Card assignment is temporarily unavailable.');
    }
    await verifyEthereumBlockSnapshot(context, snapshot);
    signal.throwIfAborted();
    return ids.length ? ids : null;
  });
}
