import { keccak256, parseTransaction, recoverTransactionAddress, serializeTransaction, toHex, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import v2 from '../../../../releases/dmx-sale-mainnet-v2/deployment.json' with { type: 'json' };
import { decodeReturn, encodeCall } from '../../../../shared/ethereum/abi.js';
import { DMX_CLAIM_FENCE_IDS, DMX_SEPOLIA_SALE_RELAYER } from '../../../../shared/ethereum/dmxSepoliaClaimFence.js';
import { DMX_MAINNET_CLAIM_FENCE_IDS } from '../../../../shared/ethereum/dmxMainnetClaimFence.js';
import { dmxStripeNetwork, type DmxStripeChainId } from '../../../../shared/ethereum/dmxStripe.js';
import { dmxStripeSettings, type DmxStripeEnvironment } from './dmxStripeEnvironment.js';
import { ethereumHexQuantity } from '../../../../shared/ethereum/protocol.js';
import { activateDmxPaidAllocation } from './dmxPaidClaimActivation.js';
import type { DmxStripeAllocationProof } from './dmxStripeAllocation.js';
import type { DmxAllocationJob, DmxAllocationRecovery, DmxAllocationSignedTransaction } from './dmxStripeAllocationStore.js';
import type { DmxAllocationChain, DmxAllocationInspection } from './dmxStripeAllocator.js';
import { EthereumApiError } from './ethereumError.js';
import { createEthereumProviderAttempt, RpcProviderError, type EthereumProviderEnvironment } from './ethereumProvider.js';
import { ethereumCallBatch, ethereumRpc, rpcInteger, type EthereumReadContext } from './ethereumRuntime.js';

export type DmxAllocationEnvironment = EthereumProviderEnvironment & Pick<Env, 'OPS_DB'> & DmxStripeEnvironment;

const HASH = /^0x[0-9a-f]{64}$/;
const ALLOCATION_TOPIC = keccak256(toHex('PaidOrderAllocated(bytes32,uint256[])'));
const MAX_ALLOCATION_TOTAL_GAS = 8_000_000n;
const SECP256K1_HALF_ORDER = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;
const MIN_TIP = 100_000_000n;
const MAX_TIP = 2_000_000_000n;
const RECOVERY_BLOCK_RANGE = 2_000;
type BlockSnapshot = { blockNumber: number; blockHash: string };

function unavailable(message = 'DMX allocation is temporarily unavailable.'): never {
  throw new EthereumApiError('unavailable', message);
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return unavailable();
  return value as Record<string, unknown>;
}

function quantity(value: unknown): bigint {
  if (typeof value !== 'string' || !/^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(value)) return unavailable();
  return BigInt(value);
}

function decimal(value: string): bigint {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) return unavailable();
  return BigInt(value);
}

function finalizedHeight(value: unknown): number {
  const block = record(value);
  if (typeof block.hash !== 'string' || !HASH.test(block.hash)) return unavailable('Ethereum finality is temporarily unavailable.');
  return rpcInteger(block.number);
}

function account(env: DmxAllocationEnvironment, chainId: DmxStripeChainId) {
  const settings = dmxStripeSettings(env, chainId);
  const secret = settings.allocatorSecret?.trim();
  if (!secret || !/^(?:0x)?[0-9a-f]{64}$/i.test(secret)) return unavailable('The DMX allocation account is not configured.');
  const signer = privateKeyToAccount(`0x${secret.replace(/^0x/, '')}`);
  const relayerSecret = settings.relayerSecret?.trim();
  if (relayerSecret && !/^(?:0x)?[0-9a-f]{64}$/i.test(relayerSecret)) return unavailable('The claim relayer account is not configured correctly.');
  const relayerAddress = relayerSecret ? privateKeyToAccount(`0x${relayerSecret.replace(/^0x/, '')}`).address.toLowerCase() : null;
  if ((chainId === 11155111 && signer.address.toLowerCase() === DMX_SEPOLIA_SALE_RELAYER) || signer.address.toLowerCase() === relayerAddress) {
    return unavailable('The DMX allocator must use a dedicated account.');
  }
  return signer;
}

async function verifySnapshot(read: EthereumReadContext, snapshot: BlockSnapshot): Promise<void> {
  const block = record(await ethereumRpc(read, 'eth_getBlockByNumber', [ethereumHexQuantity(snapshot.blockNumber), false]));
  if (block.hash !== snapshot.blockHash || rpcInteger(block.number) !== snapshot.blockNumber) {
    throw new EthereumApiError('aborted', 'Ethereum changed during allocation verification.');
  }
}

async function finalizedSnapshot(read: EthereumReadContext): Promise<BlockSnapshot> {
  const block = record(await ethereumRpc(read, 'eth_getBlockByNumber', ['finalized', false]));
  const snapshot = { blockNumber: finalizedHeight(block), blockHash: String(block.hash) };
  await verifySnapshot(read, snapshot);
  return snapshot;
}

function allocationCall(job: Pick<DmxAllocationJob, 'orderId' | 'quantity'>): string {
  return encodeCall('allocatePaidOrder(bytes32,uint256)', ['bytes32', 'uint256'], [job.orderId, job.quantity]);
}

function decodeCards(value: string, expectedQuantity: number, chainId: DmxStripeChainId): number[] {
  const reserveIds = chainId === 1 ? DMX_MAINNET_CLAIM_FENCE_IDS : DMX_CLAIM_FENCE_IDS;
  const [decoded] = decodeReturn(['uint256[]'], value);
  if (!Array.isArray(decoded)) return unavailable();
  const ids = decoded.map(Number);
  if (ids.length !== expectedQuantity || new Set(ids).size !== ids.length ||
    ids.some(id => !Number.isInteger(id) || !reserveIds.includes(id))) return unavailable('The DMX allocation proof is invalid.');
  return ids;
}

export async function validateDmxAllocationTransaction(job: DmxAllocationJob & { signed: DmxAllocationSignedTransaction }): Promise<Hex> {
  const signed = job.signed;
  if (!/^0x02(?:[0-9a-f]{2})+$/.test(signed.rawTransaction) || keccak256(signed.rawTransaction as Hex) !== signed.transactionHash) return unavailable();
  const serializedTransaction = signed.rawTransaction as `0x02${string}`;
  const transaction = parseTransaction(serializedTransaction);
  const data = allocationCall(job);
  if (transaction.type !== 'eip1559' || transaction.chainId !== job.chainId || transaction.to?.toLowerCase() !== job.controllerAddress ||
    (transaction.value ?? 0n) !== 0n || transaction.data !== data || transaction.nonce !== Number(decimal(signed.nonce)) ||
    !transaction.gas || transaction.gas > MAX_ALLOCATION_TOTAL_GAS || !transaction.maxFeePerGas ||
    transaction.gas * transaction.maxFeePerGas !== decimal(signed.maximumFeeWei) ||
    (await recoverTransactionAddress({ serializedTransaction })).toLowerCase() !== signed.allocatorAddress) return unavailable('The stored DMX transaction is invalid.');
  return data as Hex;
}

export type DmxCheckoutReadinessInput = { controllerAddress: string; orderId: string; quantity: number };
export type DmxCheckoutReadiness = {ready: true} | {ready: false; reason: 'funding' | 'fees' | 'unavailable'};

export async function validateV3Funding(raw: unknown, allocator: string) {
  try {
    if (typeof raw !== 'string' || raw.length > 512 || !/^0x02(?:[0-9a-f]{2})+$/.test(raw)) throw new Error();
    const serializedTransaction = raw as `0x02${string}`;
    const tx = parseTransaction(serializedTransaction);
    if (tx.type !== 'eip1559' || tx.chainId !== 1 || tx.to?.toLowerCase() !== v2.controllerOwner ||
      tx.gas !== 21_000n || (tx.data ?? '0x') !== '0x' || tx.accessList?.length ||
      !tx.value || tx.value > 15_000_000_000_000_000n || !tx.maxFeePerGas ||
      tx.maxFeePerGas * tx.gas > 100_000_000_000_000n || (tx.maxPriorityFeePerGas ?? 0n) > tx.maxFeePerGas ||
      tx.nonce === undefined || !Number.isSafeInteger(tx.nonce + 1) || !tx.r || !tx.s ||
      BigInt(tx.s) > SECP256K1_HALF_ORDER ||
      serializeTransaction(tx) !== serializedTransaction ||
      (await recoverTransactionAddress({serializedTransaction})).toLowerCase() !== allocator) throw new Error();
    return {hash: keccak256(serializedTransaction), nonce: tx.nonce,
      requiredBalance: tx.value + tx.maxFeePerGas * tx.gas + 20_000_000_000_000_000n};
  } catch {
    throw new EthereumApiError('failed-precondition', 'Invalid signed V3 funding transfer.');
  }
}

export class DmxAllocationAdmissionError extends EthereumApiError {
  constructor(readonly reason: 'funding' | 'fees') {
    super('unavailable', reason === 'fees' ? 'DMX allocation fees are temporarily too high.' : 'The DMX allocation account needs funding.');
  }
}

export function createDmxAllocationChain(env: DmxAllocationEnvironment, dependencies: { fetch?: typeof fetch; chainId?: DmxStripeChainId } = {}): DmxAllocationChain & {
  checkCheckout(input: DmxCheckoutReadinessInput, outstandingFeeWei: string): Promise<void>;
  checkV3Funding(nonce: number, requiredBalance: bigint): Promise<void>;
} {
  const providerFetch = dependencies.fetch ?? fetch;
  const chainId = dependencies.chainId ?? 11155111;
  const settings = dmxStripeSettings(env, chainId);
  const requireChain = (job: DmxAllocationJob) => {
    if (job.chainId !== chainId || job.collectionAddress !== dmxStripeNetwork(chainId).collectionAddress) {
      throw new EthereumApiError('failed-precondition', 'This payment belongs to another DMX network.');
    }
    if (chainId === 1 && job.controllerAddress !== settings.controllerAddress?.toLowerCase() && job.controllerAddress !== v2.controller) {
      throw new EthereumApiError('failed-precondition', 'This payment identifies an unknown DMX sale.');
    }
  };
  const context = (controllerAddress = settings.controllerAddress): EthereumReadContext => ({
    env: { ...env, ETHEREUM_111K_RPC_URL: env.ETHEREUM_111K_RPC_URL ?? '', ALCHEMY_MI_NOTE_API_KEY: env.ALCHEMY_MI_NOTE_API_KEY ?? '' },
    config: { chainId, contractAddress: controllerAddress ?? null, enabled: true },
    signal: AbortSignal.timeout(25_000), fetch: providerFetch, providerLane: 'background',
  });
  const requireActive = (job: DmxAllocationJob) => {
    requireChain(job);
    if (job.collectionAddress !== settings.collectionAddress?.toLowerCase() ||
      job.controllerAddress !== settings.controllerAddress?.toLowerCase()) {
      throw new EthereumApiError('failed-precondition', 'This payment identifies a DMX sale that is no longer active.');
    }
  };
  const verifyAllocation = async (job: DmxAllocationJob, proof: DmxStripeAllocationProof): Promise<void> => {
    requireChain(job);
    if (proof.orderId !== job.orderId || proof.cardIds.length !== job.quantity || !HASH.test(proof.transactionHash) ||
      !HASH.test(proof.blockHash) || !Number.isSafeInteger(proof.blockNumber) || proof.blockNumber < 0) return unavailable();
    const read = context(job.controllerAddress);
    await verifySnapshot(read, proof);
    const finalized = await finalizedSnapshot(read);
    if (finalized.blockNumber < proof.blockNumber || finalized.blockNumber === proof.blockNumber && finalized.blockHash !== proof.blockHash) {
      return unavailable('The DMX allocation is not finalized.');
    }
    const results = await ethereumCallBatch(read, [
      encodeCall('allocatedCards(bytes32)', ['bytes32'], [job.orderId]),
      ...proof.cardIds.map(id => encodeCall('allocationOrderOf(uint256)', ['uint256'], [id])),
    ], proof.blockHash);
    const cards = decodeCards(results[0], job.quantity, chainId);
    if (cards.some((id, index) => id !== proof.cardIds[index]) || results.slice(1).some(result => decodeReturn(['bytes32'], result)[0] !== job.orderId)) {
      return unavailable('The DMX allocation does not match its payment.');
    }
    await verifySnapshot(read, finalized);
    await verifySnapshot(read, proof);
  };
  const proofFromLog = (job: DmxAllocationJob, rawLog: unknown): DmxStripeAllocationProof => {
    const log = record(rawLog);
    if (log.address !== job.controllerAddress || log.removed === true || !Array.isArray(log.topics) || log.topics.length !== 2 ||
      log.topics[0] !== ALLOCATION_TOPIC || log.topics[1] !== job.orderId || typeof log.data !== 'string' ||
      typeof log.transactionHash !== 'string' || !HASH.test(log.transactionHash) ||
      typeof log.blockHash !== 'string' || !HASH.test(log.blockHash)) return unavailable('Invalid DMX allocation event.');
    return { cardIds: decodeCards(log.data, job.quantity, chainId), orderId: job.orderId, transactionHash: log.transactionHash,
      blockNumber: rpcInteger(log.blockNumber), blockHash: log.blockHash };
  };
  const recover = async (job: DmxAllocationJob): Promise<DmxAllocationInspection | null> => {
    requireChain(job);
    const read = context(job.controllerAddress);
    const [value] = await ethereumCallBatch(read, [encodeCall('allocatedCards(bytes32)', ['bytes32'], [job.orderId])]);
    const [cards] = decodeReturn(['uint256[]'], value);
    if (!Array.isArray(cards)) return unavailable();
    if (!cards.length) return null;
    decodeCards(value, job.quantity, chainId);
    const finalized = await finalizedSnapshot(read);
    const [finalizedValue] = await ethereumCallBatch(read, [encodeCall('allocatedCards(bytes32)', ['bytes32'], [job.orderId])], finalized.blockHash);
    const [finalizedCards] = decodeReturn(['uint256[]'], finalizedValue);
    if (!Array.isArray(finalizedCards)) return unavailable();
    if (!finalizedCards.length) return { status: 'pending', included: true };
    decodeCards(finalizedValue, job.quantity, chainId);
    const configuredFrom = chainId === 1 && job.controllerAddress === v2.controller ? String(v2.deploymentBlock) : settings.deploymentBlock;
    if (!configuredFrom || decimal(configuredFrom) === 0n || decimal(configuredFrom) > BigInt(Number.MAX_SAFE_INTEGER)) {
      return unavailable('The DMX allocation deployment block is not configured.');
    }
    const fromBlock = Number(configuredFrom);
    let recovery: DmxAllocationRecovery = job.recovery ?? { fromBlock, toBlock: finalized.blockNumber,
      blockHash: finalized.blockHash, nextToBlock: finalized.blockNumber, blockRange: RECOVERY_BLOCK_RANGE };
    if (recovery.fromBlock !== fromBlock || !Number.isSafeInteger(recovery.toBlock) || recovery.toBlock < fromBlock ||
      recovery.toBlock > finalized.blockNumber || !HASH.test(recovery.blockHash) ||
      !Number.isSafeInteger(recovery.nextToBlock) || recovery.nextToBlock < fromBlock || recovery.nextToBlock > recovery.toBlock ||
      !Number.isSafeInteger(recovery.blockRange) || recovery.blockRange < 1 || recovery.blockRange > RECOVERY_BLOCK_RANGE) return unavailable();
    try {
      await verifySnapshot(read, { blockNumber: recovery.toBlock, blockHash: recovery.blockHash });
    } catch (error) {
      if (!(error instanceof EthereumApiError) || error.code !== 'aborted') throw error;
      recovery = { fromBlock, toBlock: finalized.blockNumber, blockHash: finalized.blockHash,
        nextToBlock: finalized.blockNumber, blockRange: recovery.blockRange };
    }
    const toBlock = recovery.nextToBlock;
    const scanFrom = Math.max(fromBlock, toBlock - recovery.blockRange + 1);
    let logs: unknown;
    try {
      logs = await ethereumRpc(read, 'eth_getLogs', [{ address: job.controllerAddress, fromBlock: ethereumHexQuantity(scanFrom),
        toBlock: ethereumHexQuantity(toBlock), topics: [ALLOCATION_TOPIC, job.orderId] }]);
    } catch (error) {
      if (!(error instanceof RpcProviderError) || error.kind !== 'range' || recovery.blockRange === 1) throw error;
      recovery = { ...recovery, blockRange: Math.max(1, Math.floor(recovery.blockRange / 2)) };
      return { status: 'pending', included: true, recovery };
    }
    if (!Array.isArray(logs) || logs.length > 1) return unavailable('The existing DMX allocation needs reconciliation.');
    await verifySnapshot(read, { blockNumber: recovery.toBlock, blockHash: recovery.blockHash });
    if (!logs.length) return { status: 'pending', included: true,
      recovery: { ...recovery, nextToBlock: scanFrom === fromBlock ? recovery.toBlock : scanFrom - 1 } };
    const proof = proofFromLog(job, logs[0]);
    if (proof.blockNumber < scanFrom || proof.blockNumber > toBlock) return unavailable('Invalid DMX allocation event range.');
    await verifyAllocation(job, proof);
    return { status: 'allocated', proof };
  };
  const inspectMissingReceipt = async (job: DmxAllocationJob & { signed: DmxAllocationSignedTransaction }): Promise<DmxAllocationInspection> => {
    const recovered = await recover(job);
    if (recovered) return recovered;
    const read = context(job.controllerAddress);
    const finalized = await finalizedSnapshot(read);
    const [nonce, [value]] = await Promise.all([
      ethereumRpc(read, 'eth_getTransactionCount', [job.signed.allocatorAddress, { blockHash: finalized.blockHash, requireCanonical: true }]),
      ethereumCallBatch(read, [encodeCall('allocatedCards(bytes32)', ['bytes32'], [job.orderId])], finalized.blockHash),
    ]);
    const [cards] = decodeReturn(['uint256[]'], value);
    if (!Array.isArray(cards)) return unavailable();
    if (cards.length) {
      decodeCards(value, job.quantity, chainId);
      return { status: 'pending', included: true };
    }
    if (quantity(nonce) <= decimal(job.signed.nonce)) return { status: 'pending', included: false };
    const [receipt, [latestValue]] = await Promise.all([
      ethereumRpc(read, 'eth_getTransactionReceipt', [job.signed.transactionHash]),
      ethereumCallBatch(read, [encodeCall('allocatedCards(bytes32)', ['bytes32'], [job.orderId])]),
    ]);
    const [latestCards] = decodeReturn(['uint256[]'], latestValue);
    if (!Array.isArray(latestCards)) return unavailable();
    if (latestCards.length) decodeCards(latestValue, job.quantity, chainId);
    await verifySnapshot(read, finalized);
    if (receipt !== null || latestCards.length) return { status: 'pending', included: true };
    return { status: 'failed', reason: 'Payment received, but the allocation nonce was finalized without this order. This order needs manual review.' };
  };
  async function quoteGas(read: EthereumReadContext, signer: ReturnType<typeof account>, job: DmxCheckoutReadinessInput,
    outstandingFeeWei: string, admission: boolean) {
    const [historyValue, balance] = await Promise.all([
      ethereumRpc(read, 'eth_feeHistory', ['0x5', 'latest', [50]]), ethereumRpc(read, 'eth_getBalance', [signer.address, 'latest']),
    ]);
    if (admission && quantity(balance) <= decimal(outstandingFeeWei)) throw new DmxAllocationAdmissionError('funding');
    const history = record(historyValue);
    if (!Array.isArray(history.baseFeePerGas) || !Array.isArray(history.reward) || !history.reward.length || history.reward.length > 5 ||
      history.baseFeePerGas.length !== history.reward.length + 1) return unavailable();
    const rewards = history.reward.map(row => {
      if (!Array.isArray(row) || row.length !== 1) return unavailable();
      return quantity(row[0]);
    }).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
    const median = rewards[Math.floor(rewards.length / 2)];
    const maxPriorityFeePerGas = median < MIN_TIP ? MIN_TIP : median > MAX_TIP ? MAX_TIP : median;
    const maxFeePerGas = quantity(history.baseFeePerGas.at(-2)) * 2n + maxPriorityFeePerGas;
    const data = allocationCall(job) as Hex;
    const estimate = await ethereumRpc(read, 'eth_estimateGas', [{ from: signer.address, to: job.controllerAddress, value: '0x0', data,
      ...(!admission && { maxFeePerGas: ethereumHexQuantity(maxFeePerGas), maxPriorityFeePerGas: ethereumHexQuantity(maxPriorityFeePerGas) }) }]);
    const gas = (quantity(estimate) * 120n + 99n) / 100n;
    const maximumFeeWei = gas * maxFeePerGas;
    const limit = decimal(settings.maximumFeeWei ?? (chainId === 1 ? '0' : '5000000000000000'));
    if (gas <= 0n || gas > MAX_ALLOCATION_TOTAL_GAS || limit <= 0n || maximumFeeWei > limit) throw new DmxAllocationAdmissionError('fees');
    if (quantity(balance) < decimal(outstandingFeeWei) + maximumFeeWei) throw new DmxAllocationAdmissionError('funding');
    return {gas, maxFeePerGas, maxPriorityFeePerGas, data, maximumFeeWei};
  }
  return {
    address: () => account(env, chainId).address.toLowerCase(),
    async checkV3Funding(nonce, requiredBalance) {
      if (chainId !== 1) return unavailable();
      const read = context();
      const address = account(env, chainId).address;
      const [balance, ...nonces] = await Promise.all([
        ethereumRpc(read, 'eth_getBalance', [address, 'latest']),
        ...['latest', 'pending', 'finalized'].map(tag => ethereumRpc(read, 'eth_getTransactionCount', [address, tag])),
      ]);
      if (nonces.some(value => quantity(value) !== BigInt(nonce))) return unavailable('The allocator nonce is not settled.');
      if (quantity(balance) < requiredBalance) return unavailable('Insufficient allocator balance for V3 funding.');
    },
    async nonce() {
      const read = context();
      const sender = account(env, chainId).address;
      const [latest, pending] = await Promise.all(['latest', 'pending'].map(tag => ethereumRpc(read, 'eth_getTransactionCount', [sender, tag])));
      return { latest: quantity(latest).toString(), pending: quantity(pending).toString() };
    },
    async checkCheckout(input, outstandingFeeWei) {
      if (chainId !== 1 || input.controllerAddress !== settings.controllerAddress?.toLowerCase() || !HASH.test(input.orderId) ||
        /^0x0{64}$/.test(input.orderId) || !Number.isInteger(input.quantity) || input.quantity < 1 || input.quantity > 15) return unavailable();
      const read = context(input.controllerAddress);
      const signer = account(env, chainId);
      const results = await ethereumCallBatch(read, [
        ...['collection()', 'allocationOperator()', 'remaining()', 'saleOpen()'].map(name => encodeCall(name, [], [])),
        encodeCall('allocatedCards(bytes32)', ['bytes32'], [input.orderId]),
      ]);
      const [cards] = decodeReturn(['uint256[]'], results[4]);
      if (decodeReturn(['address'], results[0])[0] !== dmxStripeNetwork(1).collectionAddress ||
        decodeReturn(['address'], results[1])[0] !== signer.address.toLowerCase() ||
        decodeReturn(['bool'], results[3])[0] !== true || BigInt(input.quantity) > (decodeReturn(['uint256'], results[2])[0] as bigint) ||
        !Array.isArray(cards) || cards.length !== 0) return unavailable();
      await quoteGas(read, signer, input, outstandingFeeWei, true);
    },
    recover,
    async prepare(job, nonce, outstandingFeeWei) {
      requireActive(job);
      const read = context(job.controllerAddress);
      const signer = account(env, chainId);
      const values = await ethereumCallBatch(read, ['collection()', 'allocationOperator()', 'remaining()', 'saleOpen()'].map(name => encodeCall(name, [], [])));
      if (decodeReturn(['address'], values[0])[0] !== job.collectionAddress ||
        decodeReturn(['address'], values[1])[0] !== signer.address.toLowerCase()) return unavailable('The DMX allocator is not authorized.');
      if (decodeReturn(['bool'], values[3])[0] !== true) return unavailable('DMX allocation is paused.');
      if (BigInt(job.quantity) > (decodeReturn(['uint256'], values[2])[0] as bigint)) {
        const finalized = await finalizedSnapshot(read);
        const [remaining, allocation] = await ethereumCallBatch(read, [encodeCall('remaining()', [], []),
          encodeCall('allocatedCards(bytes32)', ['bytes32'], [job.orderId])], finalized.blockHash);
        await verifySnapshot(read, finalized);
        const [cards] = decodeReturn(['uint256[]'], allocation);
        if (!Array.isArray(cards)) return unavailable();
        if (cards.length) {
          decodeCards(allocation, job.quantity, chainId);
          return unavailable('The existing DMX allocation is awaiting reconciliation.');
        }
        if (BigInt(job.quantity) <= (decodeReturn(['uint256'], remaining)[0] as bigint)) return unavailable('DMX inventory is awaiting finality.');
        throw new EthereumApiError('failed-precondition', 'Payment received, but there are not enough cards remaining. This order needs manual review.');
      }
      const {gas, maxFeePerGas, maxPriorityFeePerGas, data, maximumFeeWei} =
        await quoteGas(read, signer, job, outstandingFeeWei, false);
      const nonceValue = decimal(nonce);
      if (nonceValue > BigInt(Number.MAX_SAFE_INTEGER)) return unavailable();
      read.signal.throwIfAborted();
      const rawTransaction = await signer.signTransaction({ type: 'eip1559', chainId: job.chainId, nonce: Number(nonceValue),
        to: job.controllerAddress as Hex, data, value: 0n, gas, maxFeePerGas, maxPriorityFeePerGas });
      return { rawTransaction, transactionHash: keccak256(rawTransaction), nonce, allocatorAddress: signer.address.toLowerCase(),
        maximumFeeWei: maximumFeeWei.toString() };
    },
    async inspect(job) {
      requireChain(job);
      await validateDmxAllocationTransaction(job);
      const read = context(job.controllerAddress);
      const value = await ethereumRpc(read, 'eth_getTransactionReceipt', [job.signed.transactionHash]);
      if (value === null) return inspectMissingReceipt(job);
      const receipt = record(value);
      if (receipt.transactionHash !== job.signed.transactionHash || receipt.from !== job.signed.allocatorAddress || receipt.to !== job.controllerAddress ||
        typeof receipt.blockHash !== 'string' || !HASH.test(receipt.blockHash) || !Array.isArray(receipt.logs)) return unavailable();
      const height = rpcInteger(receipt.blockNumber);
      const [blockValue, finalized] = await Promise.all([
        ethereumRpc(read, 'eth_getBlockByNumber', [ethereumHexQuantity(height), false]), finalizedSnapshot(read),
      ]);
      if (blockValue === null || record(blockValue).hash !== receipt.blockHash || rpcInteger(record(blockValue).number) !== height) {
        return { status: 'pending', included: false };
      }
      if (finalized.blockNumber < height) return { status: 'pending', included: true };
      if (finalized.blockNumber === height && finalized.blockHash !== receipt.blockHash) return { status: 'pending', included: false };
      if (quantity(receipt.status) === 0n) {
        const [currentReceipt, currentBlock] = await Promise.all([
          ethereumRpc(read, 'eth_getTransactionReceipt', [job.signed.transactionHash]),
          ethereumRpc(read, 'eth_getBlockByNumber', [ethereumHexQuantity(height), false]),
        ]);
        if (currentReceipt === null || currentBlock === null) return { status: 'pending', included: false };
        const confirmed = record(currentReceipt);
        if (confirmed.transactionHash !== receipt.transactionHash || confirmed.from !== receipt.from || confirmed.to !== receipt.to ||
          confirmed.blockHash !== receipt.blockHash || rpcInteger(confirmed.blockNumber) !== height || quantity(confirmed.status) !== 0n ||
          record(currentBlock).hash !== receipt.blockHash || rpcInteger(record(currentBlock).number) !== height) {
          return { status: 'pending', included: false };
        }
        await verifySnapshot(read, finalized);
        return { status: 'failed', reason: 'Payment received, but its allocation transaction failed. This order needs manual review.' };
      }
      if (quantity(receipt.status) !== 1n) return unavailable();
      const logs = receipt.logs.filter(value => {
        const log = record(value);
        return log.address === job.controllerAddress && Array.isArray(log.topics) && log.topics[0] === ALLOCATION_TOPIC && log.topics[1] === job.orderId;
      });
      if (!logs.length) return await recover(job) ?? unavailable('The DMX transaction has no allocation proof.');
      if (logs.length !== 1) return unavailable();
      const proof = proofFromLog(job, logs[0]);
      if (proof.transactionHash !== job.signed.transactionHash || proof.blockNumber !== height || proof.blockHash !== receipt.blockHash) return unavailable();
      await verifyAllocation(job, proof);
      return { status: 'allocated', proof };
    },
    async broadcast(job) {
      requireActive(job);
      await validateDmxAllocationTransaction(job);
      if (account(env, chainId).address.toLowerCase() !== job.signed.allocatorAddress) return unavailable('The DMX allocation signer has changed.');
      const signal = AbortSignal.timeout(25_000);
      const attempt = createEthereumProviderAttempt(env, job.chainId, 'alchemy', signal,
        { fetch: providerFetch, lane: 'background', allowTransactionSubmission: true });
      try {
        const response = record(await attempt.request({ jsonrpc: '2.0', id: 1, method: 'eth_sendRawTransaction', params: [job.signed.rawTransaction] }));
        if ('error' in response) {
          const error = record(response.error);
          if (typeof error.message === 'string' && /\balready known\b|\bknown transaction\b/i.test(error.message)) return;
          return unavailable('The allocation transaction broadcast needs reconciliation.');
        }
        if (response.result !== job.signed.transactionHash) return unavailable('The allocation transaction broadcast is unconfirmed.');
      } finally {
        attempt.cancel();
        await attempt.drain();
      }
    },
    async activate(job) {
      await verifyAllocation(job, job.proof);
      await activateDmxPaidAllocation(env.OPS_DB, { chainId: job.chainId, collectionAddress: job.collectionAddress,
        controllerAddress: job.controllerAddress, orderId: job.orderId, stripeSessionId: job.sessionId, quantity: job.quantity,
        cardIds: job.proof.cardIds, transactionHash: job.proof.transactionHash, blockNumber: job.proof.blockNumber,
        blockHash: job.proof.blockHash, finalized: true });
    },
  };
}
