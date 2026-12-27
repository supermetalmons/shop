import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseProceedsConfig } from '../../../onchain/ethereum/scripts/proceeds-config.mjs';
import { ethereumMetadataBaseUri } from '../../../shared/ethereum/config.ts';
import { encodeAbi, encodeCall } from '../../../shared/ethereum/abi.ts';

test('the local deployment launcher validates canonical collection namespaces before any RPC', () => {
  const preload = `data:text/javascript,${encodeURIComponent('globalThis.fetch = async () => { throw new Error("LOCAL_RPC_REACHED"); };')}`;
  const start = (metadataBaseURI: string) => spawnSync(process.execPath, ['--import', preload, 'onchain/ethereum/scripts/deploy-local.mjs'], {
    encoding: 'utf8', timeout: 5000,
    env: { ...process.env, ETHEREUM_111K_LOCAL_METADATA_BASE_URI: metadataBaseURI,
      ETHEREUM_111K_LOCAL_RPC_URL: 'http://127.0.0.1:8545' },
  });
  for (const root of ['111k', '111k-sepolia']) {
    const base = `https://cdn.mons.shop/${root}/`;
    for (const suffix of ['', 'a/', 'test-2/', `${'a'.repeat(64)}/`]) {
      const uri = base + suffix;
      assert.equal(ethereumMetadataBaseUri(uri, 31337), uri);
      const result = start(uri);
      assert.ifError(result.error);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /LOCAL_RPC_REACHED/, uri);
    }
    for (const uri of [
      ...['../other/', 'a/../', '%61/', 'UPPER/', '-test/', 'a/b/', 'a//', 'test', `${'a'.repeat(65)}/`, '?q=1', '#hash'].map(suffix => base + suffix),
      base.replace('https:', 'http:'), base.replace('cdn.mons.shop', 'example.com'),
      base.replace('cdn.mons.shop', 'cdn.mons.shop.evil.example'), base.replace('cdn.mons.shop', 'user@cdn.mons.shop'),
      base.replace('cdn.mons.shop', 'cdn.mons.shop:443'),
    ]) {
      assert.throws(() => ethereumMetadataBaseUri(uri, 31337), uri);
      const result = start(uri);
      assert.ifError(result.error);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Local metadata must use a canonical/, uri);
      assert.doesNotMatch(result.stderr, /LOCAL_RPC_REACHED/, uri);
    }
  }
});

test('the local API rejects old deployment manifests before connecting to Anvil', () => {
  const directory = mkdtempSync(join(tmpdir(), '111k-deployment-test-'));
  const deploymentFile = join(directory, 'deployment.json');
  const start = (manifest: object) => {
    writeFileSync(deploymentFile, JSON.stringify(manifest));
    return spawnSync(process.execPath, ['--import', 'tsx', 'scripts/ethereum111k-dev-api.ts'], {
      encoding: 'utf8', timeout: 20_000,
      env: { ...process.env, ETHEREUM_111K_LOCAL_DEPLOYMENT: deploymentFile },
    });
  };
  try {
    for (const protocolVersion of [undefined, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]) {
      const result = start({ protocolVersion });
      assert.ifError(result.error);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /The local deployment does not support relic claim availability\./);
      assert.match(result.stderr, /Restart Anvil and run npm --prefix onchain\/ethereum run deploy:local again\./);
    }
    const current = start({ protocolVersion: 15, chainId: 1, rpcUrl: 'http://127.0.0.1:8545' });
    assert.ifError(current.error);
    assert.equal(current.status, 1);
    assert.match(current.stderr, /The local API accepts only an Anvil deployment on an HTTP loopback URL, chain ID 31337\./);
    for (const metadataBaseURI of ['http://127.0.0.1:8789/111k-sepolia/', 'http://localhost:8789/111k/',
      'http://[::1]:8789/111k-sepolia/', 'https://example.com/111k-sepolia/']) {
      const local = start({ protocolVersion: 15, chainId: 31337, rpcUrl: 'http://127.0.0.1:8545', metadataBaseURI });
      assert.ifError(local.error);
      assert.equal(local.status, 1);
      assert.match(local.stderr, /Local metadata must use the collection CDN\./);
      assert.match(local.stderr, /Restart Anvil and run npm --prefix onchain\/ethereum run deploy:local again\./);
    }
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test('the local API probes relic constants and the extended stats before initializing its runtime', () => {
  const directory = mkdtempSync(join(tmpdir(), '111k-relic-probe-'));
  const deploymentFile = join(directory, 'deployment.json');
  const fixture = JSON.parse(readFileSync('onchain/ethereum/fixtures/eip712.json', 'utf8'));
  const proceeds = JSON.parse(readFileSync('onchain/ethereum/config/proceeds.json', 'utf8'));
  const metadataBaseURI = 'https://cdn.mons.shop/111k-sepolia/probe/';
  const { initialReceiver: initialDeliveryReceiver } = JSON.parse(readFileSync('onchain/ethereum/config/delivery-routing.json', 'utf8'));
  const manifest = { ...proceeds, protocolVersion: 15, chainId: 31337,
    rpcUrl: 'http://127.0.0.1:8545', contractAddress: `0x${'7'.repeat(40)}`, deploymentBlock: 0,
    quoteSigner: fixture.signer, metadataBaseURI, initialDeliveryReceiver, deliveryConfigId: 1 };
  const types = ['uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'bool', 'bytes32',
    'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256'];
  const stats = [111n, 0n, 0n, 100n, 1100n, true, `0x${'0'.repeat(64)}`, 50n, 1n, 0n, 1n, 0n];
  try {
    for (const scenario of [
      { name: 'legacy stats', values: stats.slice(0, 10), limit: 18, crates: 111, valid: false },
      { name: 'wrong cap', values: stats, limit: 30, crates: 111, valid: false },
      { name: 'old reservation', values: stats, limit: 18, crates: 88, valid: false },
      { name: 'claims exceed allocation', values: [...stats.slice(0, 11), 2n], limit: 18, crates: 111, valid: false },
      { name: 'cap exceeded', values: [...stats.slice(0, 10), 19n, 0n], limit: 18, crates: 111, valid: false },
      { name: 'unreserved relic', values: [110n, ...stats.slice(1)], limit: 18, crates: 111, valid: false },
      { name: 'wrong receipt range', values: stats, limit: 18, crates: 111, receiptOffset: 2000000, valid: false },
      { name: 'missing claimed mask', values: stats, limit: 18, crates: 111, mask: null, valid: false },
      { name: 'invalid claimed mask', values: stats, limit: 18, crates: 111, mask: 1 << 18, valid: false },
      { name: 'mask count mismatch', values: stats, limit: 18, crates: 111, mask: 1, valid: false },
      { name: 'nonsequential claimed mask', values: [...stats.slice(0, 11), 1n], limit: 18, crates: 111, mask: 1 << 17, valid: true },
      { name: 'current interface', values: stats, limit: 18, crates: 111, valid: true },
      { name: 'capped interface', values: [...stats, 500n, 0n], limit: 18, crates: 111, valid: true },
      { name: 'disabled discounts', values: [...stats, 0n, 0n], limit: 18, crates: 111, valid: true },
      { name: 'public relic interface', values: [333n, ...stats.slice(1), 500n, 0n, 2n], limit: 18, crates: 111, mask: 3, valid: true },
      { name: 'public relic mask mismatch', values: [333n, ...stats.slice(1), 500n, 0n, 2n], limit: 18, crates: 111, mask: 1, valid: false },
      { name: 'public relic capacity exceeded', values: [5555n, ...stats.slice(1), 500n, 0n, 18n], limit: 18, crates: 111, mask: (1 << 18) - 1, valid: false },
      { name: 'public relic crates missing', values: [...stats, 500n, 0n, 2n], limit: 18, crates: 111, mask: 3, valid: false },
      { name: 'partial discount totals', values: [...stats, 500n], limit: 18, crates: 111, valid: false },
      { name: 'invalid discount cap', values: [...stats, 5556n, 0n], limit: 18, crates: 111, valid: false, discountError: true },
      { name: 'discount cap exceeded', values: [...stats, 1n, 2n], limit: 18, crates: 111, valid: false, discountError: true },
      { name: 'discount supply exceeded', values: [...stats, 500n, 112n], limit: 18, crates: 111, valid: false, discountError: true },
      { name: 'discount manifest mismatch', values: [...stats, 500n, 0n], limit: 18, crates: 111, valid: false, manifestCap: 499, manifestError: true },
      { name: 'discount manifest missing', values: [...stats, 500n, 0n], limit: 18, crates: 111, valid: false, manifestCap: null, manifestError: true },
      { name: 'legacy manifest with cap', values: stats, limit: 18, crates: 111, valid: false, manifestCap: 500, manifestError: true },
    ]) {
      const maxDiscountedMints = scenario.manifestCap === null ? undefined : scenario.manifestCap ??
        (scenario.values.length >= 14 ? Number(scenario.values[12]) : undefined);
      writeFileSync(deploymentFile, JSON.stringify({ ...manifest, maxDiscountedMints }));
      const responses = {
        [encodeCall('quoteSigner()', [], [])]: encodeAbi(['address'], [fixture.signer]),
        [encodeCall('MAX_UNBOX_QUANTITY()', [], [])]: encodeAbi(['uint256'], [15]),
        [encodeCall('getTokenInfos(uint256[])', ['uint256[]'], [[]])]: encodeAbi(['(uint8,uint256,address)[]'], [[]]),
        [encodeCall('previewTokenURIs(uint8[],uint256[])', ['uint8[]', 'uint256[]'], [[], []])]: encodeAbi(['string[]'], [[]]),
        [encodeCall('stats(address)', ['address'], [`0x${'0'.repeat(40)}`])]: encodeAbi(types.slice(0, scenario.values.length), scenario.values),
        [encodeCall('baseURI()', [], [])]: encodeAbi(['string'], [metadataBaseURI]),
        [encodeCall('MAX_RELICS()', [], [])]: encodeAbi(['uint256'], [scenario.limit]),
        [encodeCall('CRATES_PER_RELIC()', [], [])]: encodeAbi(['uint256'], [scenario.crates]),
        [encodeCall('RELIC_RECEIPT_OFFSET()', [], [])]: encodeAbi(['uint256'], [scenario.receiptOffset ?? 3000000]),
        [encodeCall('getRelicClaimedMask()', [], [])]: scenario.mask === null ? '0x' : encodeAbi(['uint256'], [scenario.mask ?? 0]),
      };
      const preload = `data:text/javascript,${encodeURIComponent(`
        const responses = ${JSON.stringify(responses)};
        globalThis.fetch = async (_url, options) => {
          const { method, params } = JSON.parse(options.body);
          const result = method === 'eth_chainId' ? '0x7a69' : method === 'web3_clientVersion' ? 'anvil/test'
            : method === 'eth_getCode' ? '0x1234' : responses[params[0].data];
          if (result === undefined) throw new Error('RELIC_PROBE_ACCEPTED');
          return new Response(JSON.stringify({ result }));
        };
      `)}`;
      const result = spawnSync(process.execPath, ['--import', 'tsx', '--import', preload, 'scripts/ethereum111k-dev-api.ts'], {
        encoding: 'utf8', timeout: 20_000,
        env: { ...process.env, ETHEREUM_111K_LOCAL_DEPLOYMENT: deploymentFile },
      });
      assert.ifError(result.error);
      assert.equal(result.status, 1, scenario.name);
      assert.match(result.stderr, scenario.valid ? /RELIC_PROBE_ACCEPTED/ : scenario.discountError
        ? /invalid discount usage/ : scenario.manifestError ? /discount cap does not match/ : /current relic claim availability interface/, scenario.name);
    }
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test('proceeds configuration accepts two through 32 recipients and the committed mint configuration', () => {
  const config = JSON.parse(readFileSync('onchain/ethereum/config/proceeds.json', 'utf8'));
  assert.deepEqual(parseProceedsConfig(config), {
    mintRecipients: config.mintRecipients.map((address: string) => address.toLowerCase()),
    mintSharesBps: config.mintSharesBps,
  });
  for (let count = 2; count <= 32; count++) {
    const mintRecipients = Array.from({ length: count }, (_, index) => `0x${(index + 1).toString(16).padStart(40, '0')}`);
    const mintSharesBps = Array.from({ length: count }, (_, index) => index === 0 ? 10_000 - count + 1 : 1);
    assert.equal(parseProceedsConfig({ mintRecipients, mintSharesBps }).mintRecipients.length, count);
  }
});

test('proceeds configuration normalizes checksummed mint payees including an Anvil buyer', () => {
  const mintRecipients = ['0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC', `0x${'9'.repeat(40)}`];
  assert.deepEqual(parseProceedsConfig({ mintRecipients, mintSharesBps: [5000, 5000] }), {
    mintRecipients: mintRecipients.map(address => address.toLowerCase()), mintSharesBps: [5000, 5000],
  });
});

test('proceeds preflight rejects malformed splits and invalid mint recipient addresses', () => {
  const first = `0x${'a'.repeat(40)}`;
  const second = `0x${'b'.repeat(40)}`;
  const valid = { mintRecipients: [first, second], mintSharesBps: [5000, 5000] };
  for (const invalid of [
    null, {}, { ...valid, mintRecipients: [first] },
    { ...valid, mintRecipients: Array(33).fill(first), mintSharesBps: Array(33).fill(1) },
    { ...valid, mintSharesBps: [10_000] }, { ...valid, mintSharesBps: [0, 10_000] },
    { ...valid, mintSharesBps: [-1, 10_001] }, { ...valid, mintSharesBps: [5000.5, 4999.5] },
    { ...valid, mintSharesBps: ['5000', 5000] }, { ...valid, mintSharesBps: [4999, 5000] },
    { ...valid, mintRecipients: [first, first.toUpperCase().replace('0X', '0x')] },
    ...[null, 1, '0x123', `0x${'0'.repeat(40)}`, `0x${'g'.repeat(40)}`].map(address => ({ ...valid, mintRecipients: [first, address] })),
  ]) assert.throws(() => parseProceedsConfig(invalid));
  assert.throws(() => parseProceedsConfig(valid, first));
});
