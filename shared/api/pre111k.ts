import {
  encodePre111kReservation, isPre111kPriceWei, PRE111K_API_PATHS as paths, PRE111K_CHAIN_IDS, PRE111K_CONFIRMATION_BLOCKS,
  PRE111K_MAX_RELICS, PRE111K_TREASURY, resolvePre111kConfig, type Pre111kAccessResponse, type Pre111kConfig, type Pre111kConfirmResponse,
  type Pre111kNetwork, type Pre111kPrepareResponse, type Pre111kStatus,
} from '../ethereum/pre111k.ts';
import { normalizeEthereumAddress } from '../ethereum/protocol.ts';
import { ethereumCount, matchesEthereumAddress, validEthereumNetwork } from '../ethereum/validation.ts';
import { ethereumRoute } from './ethereumRoute.ts';
import { isRecord } from './validation.ts';

type StatusRequest = { network: Pre111kNetwork; wallet: string | null };
type PrepareRequest = { network: Pre111kNetwork; wallet: string; nowMs?: number; nonce?: number; config?: Pre111kConfig };
type ConfirmRequest = { network: Pre111kNetwork; wallet: string; transactionHash: string };
const hash = /^0x[0-9a-fA-F]{64}$/;

function config(value: unknown, network: Pre111kNetwork): Pre111kConfig | null {
  if (!isRecord(value) || value.network !== network || typeof value.enabled !== 'boolean' ||
    !isPre111kPriceWei(value.priceWei) || !ethereumCount(value.deploymentBlock)) return null;
  if (!validEthereumNetwork(value)) return null;
  const contractAddress = normalizeEthereumAddress(value.contractAddress);
  if (value.contractAddress === null ? value.enabled : !contractAddress || /^0x0{40}$/.test(contractAddress)) return null;
  const expected = resolvePre111kConfig(network, {
    contractAddress, enabled: value.enabled, deploymentBlock: value.deploymentBlock, priceWei: value.priceWei,
  });
  if (value.chainId !== expected.chainId || value.explorerUrl !== expected.explorerUrl ||
    !matchesEthereumAddress(value.treasury, PRE111K_TREASURY) || value.maxRelics !== expected.maxRelics ||
    value.confirmationBlocks !== expected.confirmationBlocks) return null;
  return { ...expected, chainName: value.chainName, walletRpcUrl: value.walletRpcUrl, treasury: value.treasury };
}

function status(value: unknown, { network, wallet }: StatusRequest): Pre111kStatus | null {
  if (!isRecord(value) || (wallet === null ? value.wallet !== null : !matchesEthereumAddress(value.wallet, wallet))) return null;
  const parsed = config(value.config, network);
  if (!parsed) return null;
  const { totalReserved, reservedRelics, remainingRelics, observedBlock, blockHash } = value;
  if (parsed.contractAddress === null) {
    if (totalReserved !== null || reservedRelics !== null || remainingRelics !== null || observedBlock !== null || blockHash !== null) return null;
  } else if (!ethereumCount(totalReserved, parsed.maxRelics) || remainingRelics !== parsed.maxRelics - totalReserved ||
    (wallet === null) !== (reservedRelics === null) || reservedRelics !== null && !ethereumCount(reservedRelics, totalReserved) ||
    !ethereumCount(observedBlock) || typeof blockHash !== 'string' || !hash.test(blockHash)) return null;
  return { config: parsed, wallet, totalReserved, reservedRelics, remainingRelics, observedBlock, blockHash };
}

function prepare(value: unknown, request: PrepareRequest): Pre111kPrepareResponse | null {
  if (!isRecord(value) || value.network !== request.network || !matchesEthereumAddress(value.wallet, request.wallet)) return null;
  const { nonce, deadline, expiresAtMs, signature, transaction } = value;
  const now = request.nowMs ?? Date.now();
  if (!ethereumCount(nonce, PRE111K_MAX_RELICS - 1) || request.nonce !== undefined && nonce !== request.nonce ||
    !ethereumCount(deadline) || deadline * 1000 <= now ||
    !ethereumCount(expiresAtMs) || expiresAtMs <= now || expiresAtMs > deadline * 1000 ||
    typeof signature !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(signature) || !isRecord(transaction)) return null;
  const { data, value: amount } = transaction;
  const chainId = PRE111K_CHAIN_IDS[request.network];
  const to = normalizeEthereumAddress(transaction.to);
  if (transaction.chainId !== chainId || !to || /^0x0{40}$/.test(to) ||
    request.config && (chainId !== request.config.chainId || to !== request.config.contractAddress) ||
    typeof amount !== 'string' || !/^0x[0-9a-fA-F]+$/.test(amount) ||
    typeof data !== 'string' || data.toLowerCase() !== encodePre111kReservation(nonce, deadline, signature).toLowerCase()) {
    throw new Error('The reservation does not match your wallet or payment. Please try again.');
  }
  return { network: request.network, wallet: value.wallet, nonce, deadline, expiresAtMs, signature,
    transaction: { chainId, to, data, value: amount } };
}

function confirm(value: unknown, request: ConfirmRequest): Pre111kConfirmResponse | null {
  if (!isRecord(value)) return null;
  const { status, transactionHash, confirmations, reservationNonce } = value;
  if ((status !== 'pending' && status !== 'confirmed' && status !== 'failed') ||
    typeof transactionHash !== 'string' || !hash.test(transactionHash) ||
    transactionHash.toLowerCase() !== request.transactionHash.toLowerCase() ||
    !ethereumCount(confirmations) || reservationNonce !== null && !ethereumCount(reservationNonce, PRE111K_MAX_RELICS - 1)) return null;
  if (status === 'pending' ? confirmations >= PRE111K_CONFIRMATION_BLOCKS
    : confirmations < PRE111K_CONFIRMATION_BLOCKS || reservationNonce === null) return null;
  return { status, transactionHash: transactionHash.toLowerCase(), confirmations, reservationNonce };
}

export const pre111kRoutes = {
  access: ethereumRoute('POST', paths.access, (value, _request: undefined): Pre111kAccessResponse | null =>
    isRecord(value) && value.ok === true ? { ok: true } : null),
  status: ethereumRoute('GET', paths.status, status),
  prepare: ethereumRoute('POST', paths.prepare, prepare),
  confirm: ethereumRoute('POST', paths.confirm, confirm),
};
