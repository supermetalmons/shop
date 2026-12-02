import { ethereumHexQuantity } from '../../../../shared/ethereum/protocol.js';
import { pendingOccupancyDigest, type DmxClaimFenceReadiness } from '../../../../shared/ethereum/dmxSepoliaClaimFence.js';
import type { TarotClaimChain, TarotClaimScope } from './tarotClaimRelayer.js';

export type TarotNonceJournal = {
  next: string | null; finalized: string | null;
  active: Array<{nonce: string; hash: string; block: number | null; blockHash: string | null}>;
};
type Nonces = {latest: string; pending: string};
type Status = DmxClaimFenceReadiness['nonceStatus'];
type Block = {number: string | null; hash: string | null; parentHash: string; transactions: string[]};
const decimal = /^(0|[1-9][0-9]*)$/;
const maxInclusionBlocks = 16;

async function pendingContains(hashes: Iterable<string>, head: Block, read: (tag: string) => Promise<Block>): Promise<boolean> {
  const candidate = await read('pending');
  if (head.number === null || candidate.parentHash !== head.hash ||
    candidate.number !== null && BigInt(candidate.number) !== BigInt(head.number) + 1n) return false;
  const included = new Set(candidate.transactions);
  return [...hashes].every(hash => included.has(hash));
}

async function checkOccupants(journal: TarotNonceJournal, network: Nonces, head: Block, block: (tag: string) => Promise<Block>): Promise<Status> {
  if (head.number === null || !head.hash) return 'retry';
  const headNumber = BigInt(head.number);
  const latest = BigInt(network.latest), pending = BigInt(network.pending);
  if (pending < latest || journal.finalized !== null && BigInt(journal.finalized) >= latest) return 'retry';
  if (journal.next === null) return !journal.active.length && pending === latest ? 'ready' : 'untracked';
  const next = BigInt(journal.next);
  if (pending > next || latest > next) return 'untracked';
  const sequences = journal.active.map(entry => BigInt(entry.nonce));
  if (new Set(sequences).size !== sequences.length || sequences.some(n => n >= next) ||
    !sequences.length && journal.finalized === null) return 'untracked';
  const tail = journal.finalized === null ? sequences.reduce((min, n) => n < min ? n : min, next) : BigInt(journal.finalized) + 1n;
  if (BigInt(sequences.filter(n => n >= tail).length) !== next - tail) return 'untracked';
  const pendingHashes = new Map<bigint, string>();
  const inclusions = new Map<number, {hash: string; transactions: string[]}>();
  for (const entry of journal.active) {
    const nonce = BigInt(entry.nonce);
    if (nonce >= latest) {
      pendingHashes.set(nonce, entry.hash);
    } else {
      if (entry.block === null || !entry.blockHash || BigInt(entry.block) > headNumber) return 'retry';
      const group = inclusions.get(entry.block);
      if (group && group.hash !== entry.blockHash) return 'retry';
      if (group) group.transactions.push(entry.hash);
      else inclusions.set(entry.block, {hash: entry.blockHash, transactions: [entry.hash]});
    }
  }
  if (BigInt(pendingHashes.size) !== next - latest) return 'untracked';
  if (pending < next || inclusions.size > maxInclusionBlocks) return 'retry';
  const covered = await Promise.all([...inclusions].map(async ([height, inclusion]) => {
    const actual = await block(ethereumHexQuantity(height));
    const hashes = new Set(actual.transactions);
    return actual.number !== null && BigInt(actual.number) === BigInt(height) && actual.hash === inclusion.hash && inclusion.transactions.every(hash => hashes.has(hash));
  }));
  if (!covered.every(Boolean)) return 'retry';
  if (pendingHashes.size && !await pendingContains(pendingHashes.values(), head, block)) return 'retry';
  return 'ready';
}

export async function tarotRelayerNonceReadiness(scope: TarotClaimScope, chain: TarotClaimChain, journal: TarotNonceJournal, relayerAddress: string) {
  if (!chain.nonceBlock) throw new Error('Sepolia relayer nonce verification is unavailable.');
  const block = (tag: string) => chain.nonceBlock!(scope, tag);
  const head = await block('latest');
  if (!head.hash) throw new Error('Sepolia relayer nonce verification has no canonical head.');
  const network = await chain.nonce(scope, relayerAddress);
  if (!decimal.test(network.latest) || !decimal.test(network.pending)) throw new Error('Invalid Sepolia relayer nonce response.');
  const status = await checkOccupants(journal, network, head, block).catch((): Status => 'retry');
  const pending = status === 'ready' && network.pending !== network.latest
    ? journal.active.filter(entry => BigInt(entry.nonce) >= BigInt(network.latest)) : [];
  const [end, after, stillPending] = await Promise.all([block('latest'), chain.nonce(scope, relayerAddress),
    pending.length ? pendingContains(pending.map(entry => entry.hash), head, block).catch(() => false) : true]);
  const stable = end.hash === head.hash && after.latest === network.latest && after.pending === network.pending && stillPending;
  const digest = stable && status === 'ready' ? pendingOccupancyDigest(network.latest, network.pending, pending, head.hash) : null;
  return {latestNonce: network.latest, pendingNonce: network.pending, journalNextNonce: journal.next, pendingOccupancySha256: digest,
    nonceStatus: stable && (status !== 'ready' || digest !== null) ? status : 'retry' as const};
}
