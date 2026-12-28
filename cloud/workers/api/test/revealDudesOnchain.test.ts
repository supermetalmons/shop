import assert from 'node:assert/strict';
import test from 'node:test';
import { PublicKey } from '@solana/web3.js';
import {
  BOX_MINTER_CONFIG_ACCOUNT_SIZE_DROP_SEED,
  BOX_MINTER_CONFIG_ACCOUNT_SIZE_SPLIT_PAYMENTS_V1,
  BOX_MINTER_CONFIG_DISCRIMINATOR,
  BOX_MINTER_SPLIT_PAYMENTS_V1_MAGIC,
  BOX_MINTER_SPLIT_PAYMENTS_V1_VERSION,
} from '../../../../shared/boxMinterConfigCodec.ts';
import { MPL_CORE_PROGRAM_ID, runtimeForDrop, type ProviderContext } from '../src/revealDudesDomain.ts';
import { validateOnchainConfig } from '../src/revealDudesOnchain.ts';

const runtime = runtimeForDrop('mi_note_cards_devnet');
const { config } = runtime;
const admin = new PublicKey(Buffer.alloc(32, 1));
const collection = { owner: MPL_CORE_PROGRAM_ID.toBase58(), data: ['', 'base64'] };

function u32(value: number) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
}

function configAccount({ metadataBase = config.metadataBase, itemsPerBox = runtime.itemsPerBox } = {}) {
  const { deliveryPaymentReceiver, mintProceeds } = config.paymentRouting!;
  const string = (value: string) => Buffer.concat([u32(Buffer.byteLength(value)), Buffer.from(value)]);
  const base = Buffer.concat([
    BOX_MINTER_CONFIG_DISCRIMINATOR, admin.toBuffer(), new PublicKey(deliveryPaymentReceiver).toBuffer(),
    runtime.collectionMint.toBuffer(), Buffer.alloc(48), u32(config.operationsConfig!.maxSupply),
    Buffer.from([config.maxPerTx, itemsPerBox]), u32(0),
    string(config.namePrefix), string(config.symbol), string(metadataBase),
    Buffer.from([0, 1, 0]), string(config.figureNamePrefix),
  ], BOX_MINTER_CONFIG_ACCOUNT_SIZE_DROP_SEED);
  const data = Buffer.concat([
    base, BOX_MINTER_SPLIT_PAYMENTS_V1_MAGIC, Buffer.from([BOX_MINTER_SPLIT_PAYMENTS_V1_VERSION, mintProceeds.length]),
    Buffer.concat(mintProceeds.map(({ address }) => new PublicKey(address).toBuffer()), 3 * 32),
    Buffer.from(mintProceeds.map(({ percentage }) => percentage)),
  ], BOX_MINTER_CONFIG_ACCOUNT_SIZE_SPLIT_PAYMENTS_V1);
  return { owner: runtime.boxMinterProgramId.toBase58(), data: [data.toString('base64'), 'base64'] };
}

function provider(value: unknown[], requests: unknown[] = []): ProviderContext {
  return {
    apiKey: 'test-key', signal: new AbortController().signal,
    fetch: async (_input, init) => {
      const { id, method, params } = JSON.parse(String(init?.body));
      requests.push({ method, params });
      return Response.json({ jsonrpc: '2.0', id, result: { value } });
    },
  };
}

test('reveal reads the split-payment operations config and checks collection ownership without requiring a layout', async () => {
  const requests: unknown[] = [];
  const result = await validateOnchainConfig(provider([collection, configAccount()], requests), runtime);
  assert.deepEqual(requests, [{
    method: 'getMultipleAccounts',
    params: [[config.collectionMint, config.operationsConfig!.boxMinterConfigPda], { commitment: 'confirmed', encoding: 'base64' }],
  }]);
  assert.deepEqual(result, { admin, coreCollection: runtime.collectionMint });
});

test('reveal preserves account validation order and normalized mismatch details', async () => {
  const account = configAccount();
  const failure = (value: unknown[], message: string, details?: unknown, code = 'failed-precondition') =>
    assert.rejects(validateOnchainConfig(provider(value), runtime), { name: 'RevealDudesError', code, message, details });
  await failure([collection], 'Reveal provider returned an invalid account response.', undefined, 'unavailable');
  for (const value of [[null, account], [{}, null]]) {
    await failure(value, 'On-chain mint configuration is missing.', { dropId: runtime.dropId });
  }
  const wrongOwner = { ...collection, owner: admin.toBase58() };
  await failure([wrongOwner, {}], 'BOX_MINTER_CONFIG_PDA is invalid.');
  await failure([wrongOwner, account], 'COLLECTION_MINT is not an MPL Core collection account.');
  await failure([collection, wrongOwner], 'BOX_MINTER_CONFIG_PDA has an unexpected owner.');
  await failure([collection, { ...account, data: ['', 'base58'] }], 'Reveal provider returned invalid account data.', undefined, 'unavailable');
  await failure([collection, configAccount({ itemsPerBox: 6 })],
    'Invalid on-chain itemsPerBox: 6 (expected 0..5)', { itemsPerBox: 6 });
  await failure([collection, configAccount({ metadataBase: 'https://example.com/other/json/boxes/' })],
    'Committed drop configuration does not match the on-chain config.', {
      dropId: runtime.dropId, configuredMetadataBase: config.metadataBase, onchainMetadataBase: 'https://example.com/other',
    });
});

test('reveal config reads retain RPC error details after the retry', async () => {
  const ids: string[] = [];
  const error = { code: -32005, message: 'Node is temporarily unhealthy', data: { numSlotsBehind: 10 } };
  await assert.rejects(validateOnchainConfig({
    apiKey: 'test-key', signal: new AbortController().signal,
    fetch: async (_input, init) => {
      const { id } = JSON.parse(String(init?.body));
      ids.push(id);
      return Response.json({ jsonrpc: '2.0', id, error });
    },
  }, runtime), {
    name: 'RevealRpcError', code: 'unavailable', message: error.message,
    rpcCode: error.code, rpcData: error.data, details: { upstreamCode: error.code },
  });
  assert.equal(ids.length, 2);
  assert.notEqual(ids[0], ids[1]);
});
