import { ethereumHexQuantity, normalizeEthereumAddress } from '../../shared/ethereum/protocol';
import type { EIP1193Provider } from '../wallet/injectedEthereumProviders';

export type DmxSubmissionAnchor = { firstBlock: number; firstBlockHash?: string; nonceFloor?: string };

type PurchaseObservation = { blockNumber: number; blockHash: string; settled: boolean; sender: string; buyer: string; nonce: string };

export const validHash = (value: unknown): value is string => typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value);
export const validDmxNonce = (value: unknown, expected?: string): value is string =>
  typeof value === 'string' && /^0x[0-9a-f]{1,16}$/i.test(value) && (expected === undefined || BigInt(value) === BigInt(expected));
const height = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const zeroAddress = '0x' + '0'.repeat(40);

export function unpadLegacyDmxNonceFloor(value: unknown): string | undefined {
  if (validDmxNonce(value) || typeof value !== 'string') return;
  const unpadded = value.replace(/^0x0+(?=[0-9a-f])/i, '0x');
  if (validDmxNonce(unpadded)) return ethereumHexQuantity(unpadded);
}

export function validDmxSubmissionAnchor({firstBlock, firstBlockHash, nonceFloor}: DmxSubmissionAnchor) {
  return height(firstBlock) && (firstBlockHash === undefined || validHash(firstBlockHash)) &&
    (nonceFloor === undefined || validDmxNonce(nonceFloor));
}

export async function readBlock(provider: EIP1193Provider, tag: string) {
  const value = await provider.request({ method: 'eth_getBlockByNumber', params: [tag, false] });
  if (!value || typeof value !== 'object' || !('number' in value) || !('hash' in value) ||
    typeof value.number !== 'string' || !/^0x[0-9a-f]{1,16}$/i.test(value.number) || !validHash(value.hash)) return;
  const number = Number(BigInt(value.number));
  if (height(number)) return { number, hash: value.hash.toLowerCase(),
    parentHash: 'parentHash' in value && validHash(value.parentHash) ? value.parentHash.toLowerCase() : undefined };
}

export async function captureDmxSubmissionAnchor(provider: EIP1193Provider, buyer: string): Promise<Required<DmxSubmissionAnchor>> {
  const wallet = normalizeEthereumAddress(buyer);
  if (!wallet || wallet === zeroAddress) throw new Error('Invalid Ethereum wallet address.');
  const head = await readBlock(provider, 'latest');
  if (!head) throw new Error('Could not record the Ethereum wallet state. Please try again.');
  const tag = ethereumHexQuantity(head.number);
  const count = await provider.request({ method: 'eth_getTransactionCount', params: [wallet, tag] });
  const confirmed = await readBlock(provider, tag);
  if (!validDmxNonce(count) || confirmed?.number !== head.number || confirmed.hash !== head.hash) {
    throw new Error('Could not record a consistent Ethereum wallet state. Please try again.');
  }
  return { firstBlock: head.number, firstBlockHash: head.hash, nonceFloor: ethereumHexQuantity(count) };
}

export async function afterDmxSubmission(provider: EIP1193Provider, anchor: DmxSubmissionAnchor, observation: PurchaseObservation): Promise<boolean> {
  const buyer = normalizeEthereumAddress(observation.buyer);
  const sender = normalizeEthereumAddress(observation.sender);
  if (!buyer || !sender || buyer === zeroAddress || sender === zeroAddress ||
    !validDmxSubmissionAnchor(anchor) || !height(observation.blockNumber) || !validHash(observation.blockHash) ||
    typeof observation.settled !== 'boolean' || !validDmxNonce(observation.nonce)) return false;
  if (observation.blockNumber < anchor.firstBlock) return false;
  const sameHeight = observation.blockNumber === anchor.firstBlock;
  const belowSavedFloor = buyer === sender && anchor.nonceFloor !== undefined && BigInt(observation.nonce) < BigInt(anchor.nonceFloor);
  if (!sameHeight && !belowSavedFloor) return true;
  if (!anchor.firstBlockHash || !observation.settled || buyer === sender && anchor.nonceFloor === undefined ||
    sameHeight && anchor.firstBlockHash.toLowerCase() === observation.blockHash.toLowerCase()) return false;
  const tag = ethereumHexQuantity(anchor.firstBlock);
  const canonical = await readBlock(provider, tag);
  if (!canonical || canonical.number !== anchor.firstBlock || canonical.hash === anchor.firstBlockHash.toLowerCase() ||
    sameHeight && canonical.hash !== observation.blockHash.toLowerCase()) return false;
  if (!belowSavedFloor) return true;
  const floorHeight = sameHeight ? canonical.number - 1 : canonical.number;
  const expectedHash = sameHeight ? canonical.parentHash : canonical.hash;
  if (floorHeight < 0 || !expectedHash) return false;
  const floorTag = ethereumHexQuantity(floorHeight);
  const predecessor = await readBlock(provider, floorTag);
  if (predecessor?.number !== floorHeight || predecessor.hash !== expectedHash) return false;
  const floor = await provider.request({ method: 'eth_getTransactionCount', params: [buyer, floorTag] });
  if (!validDmxNonce(floor) || BigInt(observation.nonce) < BigInt(floor)) return false;
  const checked = await readBlock(provider, tag);
  return checked?.number === canonical.number && checked.hash === canonical.hash;
}
