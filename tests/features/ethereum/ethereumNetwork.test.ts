import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { resolveEthereum111kConfig } from '../../../shared/ethereum/config.ts';
import type { DmxSaleConfig } from '../../../shared/ethereum/dmxSale.ts';
import { ethereumExplorerTransaction, ethereumNetwork } from '../../../shared/ethereum/network.ts';
import { resolvePre111kDeployment } from '../../../shared/ethereum/pre111k.ts';
import { resolveTarotConfig } from '../../../shared/ethereum/tarot.ts';
import { withDmxWallet } from '../../../src/ethereum/dmxPurchaseJournal.ts';
import { dmxControllerScope } from '../../../src/ethereum/dmxSale.ts';
import type { EIP1193Provider } from '../../../src/wallet/injectedEthereumProviders.ts';
import { installBrowserLocks } from '../../helpers/browserLocks.ts';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';

const { dom } = setupFrontendDom();
after(() => dom.window.close());

for (const network of [
  { chainId: 1, chainName: 'Ethereum', walletRpcUrl: 'https://ethereum-rpc.publicnode.com', explorerUrl: 'https://etherscan.io' },
  { chainId: 11155111, chainName: 'Sepolia', walletRpcUrl: 'https://ethereum-sepolia-rpc.publicnode.com', explorerUrl: 'https://sepolia.etherscan.io' },
] as const) {
  const { chainId, chainName, walletRpcUrl, explorerUrl } = network;
  test(`Tarot and pre111k use the same ${chainName} wallet settings`, () => {
    assert.deepEqual(ethereumNetwork(chainId), network);
    assert.partialDeepStrictEqual(resolveTarotConfig({ testnet: chainId !== 1 }), network);
    assert.partialDeepStrictEqual(resolvePre111kDeployment(chainId === 1 ? 'mainnet' : 'devnet', {}), network);
  });

  for (const code of [4902, '4902']) test(`DMX adds and switches to ${chainName} when the wallet lacks the chain (${JSON.stringify(code)})`, async t => {
    installBrowserLocks(t);
    const address = '0x' + '11'.repeat(20);
    const config: DmxSaleConfig = { chainId, collectionAddress: '0x' + '22'.repeat(20), controllerAddress: '0x' + '33'.repeat(20),
      priceWei: '1', maxQuantity: 15, remaining: 499, saleOpen: true };
    const chain = '0x' + chainId.toString(16);
    let current = '0x7a69';
    let added = false;
    const provider: EIP1193Provider = { request: async ({ method, params }) => {
      if (method === 'eth_accounts') return [address];
      if (method === 'eth_chainId') return current;
      if (method === 'wallet_switchEthereumChain') {
        assert.deepEqual(params, [{ chainId: chain }]);
        if (!added) throw { code };
        current = chain;
        return null;
      }
      assert.equal(method, 'wallet_addEthereumChain');
      assert.deepEqual(params, [{ chainId: chain, chainName, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
        rpcUrls: [walletRpcUrl], blockExplorerUrls: [explorerUrl] }]);
      added = true;
      return null;
    } };
    const scope = `${dmxControllerScope(config)}:${address}`;
    const selected = await withDmxWallet({ scope, config, wallet: () => ({ address, provider }), check() {} }, async () => current);
    assert.equal(selected, chain);
  });
}

test('111k preserves local RPC overrides without changing its default network', () => {
  const local = { chainId: 31337, chainName: 'Local Ethereum', explorerUrl: '', walletRpcUrl: 'http://127.0.0.1:8545' };
  const walletRpcUrl = 'http://localhost:9545';
  assert.partialDeepStrictEqual(resolveEthereum111kConfig({ chainId: 31337, walletRpcUrl }), { ...local, walletRpcUrl });
  assert.partialDeepStrictEqual(resolveEthereum111kConfig({ chainId: 31337 }), local);
  assert.partialDeepStrictEqual(resolveEthereum111kConfig(), ethereumNetwork(11155111));
});

test('unsupported networks and 111k mainnet are rejected', () => {
  assert.throws(() => resolveEthereum111kConfig({ chainId: 1 }));
  assert.throws(() => ethereumNetwork(10));
});

test('transaction links use the selected explorer and omit local or invalid transactions', () => {
  const hash = '0x' + 'ab'.repeat(32);
  assert.equal(ethereumExplorerTransaction(1, hash), `https://etherscan.io/tx/${hash}`);
  assert.equal(ethereumExplorerTransaction(11155111, hash), `https://sepolia.etherscan.io/tx/${hash}`);
  assert.equal(ethereumExplorerTransaction({ explorerUrl: 'https://explorer.example' }, hash), `https://explorer.example/tx/${hash}`);
  assert.equal(ethereumExplorerTransaction(31337, hash), null);
  assert.equal(ethereumExplorerTransaction(1, '0xab'), null);
});

test('transaction links normalize only the hex prefix', () => {
  const digits = 'aB'.repeat(32);
  assert.equal(ethereumExplorerTransaction(1, '0X' + digits), 'https://etherscan.io/tx/0x' + digits);
  assert.equal(ethereumExplorerTransaction(1, '0X' + digits.slice(1)), null);
  assert.equal(ethereumExplorerTransaction(1, '0X' + digits.slice(1) + 'g'), null);
});
