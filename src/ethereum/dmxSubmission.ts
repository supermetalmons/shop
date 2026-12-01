import type { DmxSaleConfig } from '../../shared/ethereum/dmxSale';
import { DMX_SALE_MAX_QUANTITY } from '../../shared/ethereum/dmxSale';
import { encodeCall } from '../../shared/ethereum/abi';
import { ethereumHexQuantity } from '../../shared/ethereum/protocol';
import type { EIP1193Provider } from '../wallet/injectedEthereumProviders';
import { definiteEthereumSubmissionRejection } from './dropOperations';
import { dmxBuy, dmxNetwork, dmxPurchaseGas, dmxPurchaseReceipt, dmxPurchases, type DmxPurchase } from './dmxSale';
import { readTransaction, ethereumTransactionMatchesIntent } from './recovery';
import { readEthereumStorage, runEthereumOperation, subscribeEthereumStorage, writeEthereumStorage } from './state';
import { ethereumOperation, type EthereumTransaction, type EthereumWalletSnapshot } from './wallet';

type WalletIntent = {
  id: string; submittedAt: number; quantity: number; firstBlock: number; nonceFloor: string; transaction: EthereumTransaction;
};
const intentKey = (scope: string) => `${scope}:purchase:wallet-intent`;
export function subscribeDmxIntent(scope: string | null, listener: () => void) {
  return scope ? subscribeEthereumStorage(intentKey(scope), listener) : () => {};
}
export const hasDmxIntent = (scope: string | null) => Boolean(scope && readEthereumStorage(intentKey(scope)));
const txHash = (value: unknown): value is string => typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value);
const quantityHex = (value: unknown): value is string => typeof value === 'string' && /^0x[0-9a-f]+$/i.test(value);
const ambiguous = 'Your wallet did not confirm whether it submitted this purchase. Check your wallet activity before minting again.';

function readDmxIntent(scope: string): WalletIntent | null {
  const value = readEthereumStorage<WalletIntent>(intentKey(scope));
  if (!value) return null;
  if (typeof value.id !== 'string' || !Number.isSafeInteger(value.firstBlock) || value.firstBlock < 0 ||
    !Number.isSafeInteger(value.submittedAt) || !quantityHex(value.nonceFloor) || !Number.isInteger(value.quantity) ||
    value.quantity < 1 || value.quantity > DMX_SALE_MAX_QUANTITY) throw new Error('Your saved DMX wallet request is unreadable. Check wallet activity before trying again.');
  return value;
}

function clearIntent(scope: string, id: string) {
  if (readDmxIntent(scope)?.id === id) writeEthereumStorage(intentKey(scope), null, true);
}

function bindIntent(scope: string, intent: WalletIntent, hash: string) {
  if (readDmxIntent(scope)?.id !== intent.id) return;
  const existing = dmxPurchases(scope).find(purchase => purchase.hash === hash);
  if (existing && existing.requestId !== intent.id) throw new Error('That transaction already belongs to another purchase.');
  const purchase: DmxPurchase = existing ?? { hash, quantity: intent.quantity, submittedAt: intent.submittedAt, cardIds: [], settled: false,
    requestId: intent.id, submissionBlock: intent.firstBlock };
  writeEthereumStorage(`${scope}:purchase:${hash}`, purchase, true);
  clearIntent(scope, intent.id);
}

async function matchesSavedPurchase(provider: EIP1193Provider, config: DmxSaleConfig, buyer: string, intent: WalletIntent, hash: string): Promise<boolean> {
  const expected = { to: config.controllerAddress!, data: encodeCall('buy(uint256)', ['uint256'], [intent.quantity]),
    value: ethereumHexQuantity(BigInt(config.priceWei) * BigInt(intent.quantity)) };
  if (intent.transaction.chainId !== config.chainId || intent.transaction.to !== expected.to ||
    intent.transaction.data !== expected.data || intent.transaction.value !== expected.value) throw new Error('The saved DMX purchase terms have changed.');
  const tx = await readTransaction(provider, hash, config.chainId);
  if (!tx) throw new Error('The transaction is not visible yet. Check the hash and try again.');
  if (tx.from === buyer && (!ethereumTransactionMatchesIntent(tx, expected) || BigInt(tx.nonce) < BigInt(intent.nonceFloor))) return false;
  const receipt = await provider.request({ method: 'eth_getTransactionReceipt', params: [hash] });
  if (!receipt) return tx.from === buyer;
  if (typeof receipt !== 'object' || !('blockNumber' in receipt) || !quantityHex(receipt.blockNumber) ||
    BigInt(receipt.blockNumber) <= BigInt(intent.firstBlock)) return false;
  const result = await dmxPurchaseReceipt(provider, config, buyer, { hash, quantity: intent.quantity,
    submittedAt: intent.submittedAt, settled: false, cardIds: [] });
  return Boolean(result?.blockHash && (result.cardIds.length === intent.quantity || result.failed && tx.from === buyer));
}

export async function submitDmxPurchase({ scope, config, quantity, wallet, check, recover, recoverOnly = false }: {
  scope: string; config: DmxSaleConfig; quantity: number; wallet: () => EthereumWalletSnapshot; check: () => void;
  recover: () => string | null; recoverOnly?: boolean;
}): Promise<boolean> {
  return runEthereumOperation(scope, 'DMX purchase', async () => {
    check();
    const operation = ethereumOperation(wallet, dmxNetwork);
    try {
      await operation.ensureNetwork();
      const previous = readDmxIntent(scope);
      if (previous) {
        if (dmxPurchases(scope).some(purchase => purchase.requestId === previous.id)) {
          clearIntent(scope, previous.id);
          return false;
        }
        const answer = recover()?.trim();
        if (answer === 'NOT SENT') {
          clearIntent(scope, previous.id);
          throw new Error('Previous request cleared. Choose Mint again to start a new purchase.');
        }
        if (!answer) throw new Error(ambiguous);
        const hash = answer.toLowerCase();
        if (!txHash(hash) || !await matchesSavedPurchase(operation.provider, config, operation.address, previous, hash)) {
          throw new Error('That transaction does not match the saved purchase. Check your wallet activity.');
        }
        operation.assertCurrent();
        check();
        bindIntent(scope, previous, hash);
        return false;
      }
      if (recoverOnly) throw new Error('The previous wallet request has already been resolved.');
      const tx = dmxBuy(config, quantity);
      const [head, floor] = await Promise.all([
        operation.provider.request({ method: 'eth_blockNumber' }),
        operation.provider.request({ method: 'eth_getTransactionCount', params: [operation.address, 'latest'] }),
      ]);
      if (!quantityHex(head) || !Number.isSafeInteger(Number(BigInt(head))) || !quantityHex(floor)) {
        throw new Error('Could not record the Sepolia wallet state. Please try again.');
      }
      const intent: WalletIntent = { id: crypto.randomUUID(), quantity, submittedAt: Date.now(), firstBlock: Number(BigInt(head)),
        nonceFloor: floor, transaction: tx };
      let saved = false;
      let hash: string;
      try {
        hash = await operation.send(tx, () => {
          check();
          writeEthereumStorage(intentKey(scope), intent, true);
          saved = true;
        }, dmxPurchaseGas);
      } catch (error) {
        if (saved) {
          if (definiteEthereumSubmissionRejection(error)) clearIntent(scope, intent.id);
          else throw new Error(ambiguous, { cause: error });
        }
        throw error;
      }
      bindIntent(scope, intent, hash);
      return true;
    } finally { operation.dispose(); }
  });
}
