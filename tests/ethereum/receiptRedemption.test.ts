import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, realpath, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { encodeAbi, encodeCall, decodeReturn } from '../../shared/ethereum/abi.ts';
import { deliveryDigest, ethereumReceiptIdsHash, ethereumSignerAddress, signDigest } from '../../shared/ethereum/crypto.ts';
import { validateReceiptRedemptionEvents, receiptRedemptionData } from '../../scripts/ethereum-receipts/chain.ts';
import { RECEIPT_COLLECTION, ZERO_ADDRESS } from '../../scripts/ethereum-receipts/model.ts';

test('local Anvil redeems eight artworks atomically while preserving unrelated holdings', { timeout: 180000 }, async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'receipt-anvil-')));
  const contractRoot = fileURLToPath(new URL('../../onchain/ethereum/', import.meta.url));
  let anvil: ReturnType<typeof spawn> | undefined;
  try {
    execFileSync('forge', ['build', 'src/NFT111K.sol', '--offline', '--out', join(directory, 'out'), '--cache-path', join(directory, 'cache')],
      { cwd: contractRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000 });
    const artifact = JSON.parse(await readFile(join(directory, 'out/NFT111K.sol/NFT111K.json'), 'utf8'));
    const server = createServer();
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address(); assert.ok(address && typeof address !== 'string');
    const port = address.port;
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    anvil = spawn('anvil', ['--host', '127.0.0.1', '--port', String(port), '--chain-id', '31337', '--silent'], { stdio: 'ignore' });
    const endpoint = `http://127.0.0.1:${port}`;
    async function rpc(method: string, params: unknown[] = []): Promise<any> {
      const response = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(5000) });
      const result = await response.json();
      if (result.error) throw new Error(result.error.message);
      return result.result;
    }
    let ready = false;
    for (let attempt = 0; attempt < 50; attempt++) {
      try { assert.equal(await rpc('eth_chainId'), '0x7a69'); ready = true; break; } catch { await delay(100); }
    }
    assert.ok(ready, 'Local Anvil did not start');
    assert.match(String(await rpc('web3_clientVersion')), /anvil/i);
    const accounts = await rpc('eth_accounts') as string[];
    const mined = async (hash: string) => {
      for (let attempt = 0; attempt < 50; attempt++) {
        const receipt = await rpc('eth_getTransactionReceipt', [hash]);
        if (receipt) return receipt;
        await delay(100);
      }
      throw new Error('Local Anvil transaction was not mined');
    };
    const owner = accounts[0].toLowerCase(), recipient = accounts[3].toLowerCase();
    const syntheticKey = `0x${'a11ce'.padStart(64, '0')}`, auth = ethereumSignerAddress(syntheticKey);
    const constructor = encodeAbi(['address', 'address', 'address', 'string', 'bytes32', 'address[]', 'uint256[]', '(address,uint16,uint16,uint16)[]', 'uint256'],
      [owner, auth, owner, RECEIPT_COLLECTION.metadataBaseUri, `0x${'00'.repeat(32)}`, [accounts[1], accounts[2]], [5000, 5000], [[owner, 1, 0, 0]], 0]);
    const deploymentHash = await rpc('eth_sendTransaction', [{ from: owner, data: artifact.bytecode.object + constructor.slice(2), gas: '0xe00000' }]);
    const deployment = await mined(deploymentHash);
    assert.equal(deployment.status, '0x1');
    const contract = deployment.contractAddress.toLowerCase();
    const send = async (data: string) => {
      const hash = await rpc('eth_sendTransaction', [{ from: owner, to: contract, data, value: '0x0', gas: '0x500000' }]);
      const receipt = await mined(hash);
      assert.equal(receipt.status, '0x1'); return receipt;
    };
    const call = async (signature: string, types: string[], values: unknown[], outputs: string[]) =>
      decodeReturn(outputs, await rpc('eth_call', [{ to: contract, data: encodeCall(signature, types, values) }, 'latest']));
    await send(encodeCall('setSaleActive(bool)', ['bool'], [true]));
    await send(encodeCall('mintFree(uint8,uint256)', ['uint8', 'uint256'], [2, 1]));
    await send(encodeCall('unboxCrate(uint256)', ['uint256'], [111112]));
    assert.deepEqual(await call('balanceOf(address)', ['address'], [owner], ['uint256']), [20n]);
    const tokenIds = ['1', '3', '5', '7', '9', '11', '13', '15'];
    const receiptIds = tokenIds.map(id => String(1000000 + Number(id)));
    const latest = await rpc('eth_getBlockByNumber', ['latest', false]);
    const quote = { orderId: 2 ** 32 + 20, wallet: owner, fee: '0' as const, deadline: Number(BigInt(latest.timestamp)) + 600,
      receiptIdsHash: ethereumReceiptIdsHash(receiptIds), configId: 1 as const };
    const sign = (override = quote, key = syntheticKey) => signDigest(key, deliveryDigest({ ...override, chainId: 31337, contractAddress: contract, tokenIds }));
    const data = receiptRedemptionData({ tokenIds }, quote, sign());
    await assert.rejects(rpc('eth_call', [{ from: owner, to: contract, value: '0x0', data: receiptRedemptionData({ tokenIds }, quote, sign(quote, `0x${'44'.repeat(32)}`)) }, 'latest']));
    const wrong = { ...quote, receiptIdsHash: ethereumReceiptIdsHash([...receiptIds].reverse()) };
    await assert.rejects(rpc('eth_call', [{ from: owner, to: contract, value: '0x0', data: receiptRedemptionData({ tokenIds }, wrong, sign(wrong)) }, 'latest']));
    const receipt = await send(data);
    validateReceiptRedemptionEvents({ holder: owner, tokenIds, receiptIds, orderId: quote.orderId, configId: 1 }, receipt.logs, contract);
    assert.deepEqual(await call('balanceOf(address)', ['address'], [owner], ['uint256']), [20n]);
    assert.deepEqual(await call('usedDeliveryOrders(uint256)', ['uint256'], [quote.orderId], ['bool']), [true]);
    assert.deepEqual((await call('deliveryConfigs(uint256)', ['uint256'], [1], ['address', 'address', 'uint16', 'uint256', 'uint256', 'uint256'])).slice(3), [0n, 0n, 0n]);
    assert.deepEqual(await call('ownerOf(uint256)', ['uint256'], [2], ['address']), [owner]);
    await assert.rejects(rpc('eth_call', [{ from: owner, to: contract, value: '0x0', data }, 'latest']));
    await send(encodeCall('safeTransferFrom(address,address,uint256)', ['address', 'address', 'uint256'], [owner, recipient, receiptIds[0]]));
    assert.deepEqual(await call('ownerOf(uint256)', ['uint256'], [receiptIds[0]], ['address']), [recipient]);
    assert.deepEqual(await call('getTokenInfo(uint256)', ['uint256'], [tokenIds[0]], ['uint8', 'uint256', 'address']), [0n, 0n, ZERO_ADDRESS]);
    validateReceiptRedemptionEvents({ holder: owner, tokenIds, receiptIds, orderId: quote.orderId, configId: 1 }, receipt.logs, contract);
  } finally {
    if (anvil && anvil.exitCode === null) { anvil.kill('SIGTERM'); await new Promise<void>(resolve => anvil!.once('exit', () => resolve())); }
    await rm(directory, { recursive: true, force: true });
  }
});
