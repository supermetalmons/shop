import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { parseMetadataJson } from '../../cloud/workers/api/src/ethereumMetadataJson.ts';
import { isEthereumMetadata } from '../../shared/api/ethereumItems.ts';
import { ethereumRevealRoutes as routes } from '../../shared/api/ethereumReveal.ts';
import { ETHEREUM_REVEAL_CATALOG_VERSION } from '../../shared/ethereum/revealDeployment.ts';
import { EthereumCatalogChangedError } from '../../src/ethereum/catalogRevision.ts';
import { requestEthereumRoute } from '../../src/ethereum/request.ts';
import { ethereumRevealApi as client } from '../../src/ethereum/revealApi.ts';
import { ethereumApiWorker, testCollection } from '../helpers/ethereumApiWorker.ts';

function revealWorker(t: TestContext) {
  const { ops, env } = ethereumApiWorker(t);
  const scope = { ...testCollection, contractAddress: '0x' + 'ab'.repeat(20) };
  const collection = { ...scope, dropId: '111k_devnet', deploymentId: 'reveal-test', catalogRevision: 0 };
  const template = { name: '{{tokenId}}', image: 'https://example.com/image.png', attributes: [], description: '' };
  ops.prepare(`INSERT INTO ethereum_reveal_deployments
    (deployment_id,drop_id,chain_id,contract_address,metadata_base_uri,deployment_block,catalog_version,template_json,
      template_sha256,state,revision,created_at_ms,updated_at_ms,provisioned_at_ms,activated_at_ms)
    VALUES(?,?,?,?,'https://cdn.mons.shop/111k-sepolia/',100,?,?,?,'active',3,1,3,2,3)`)
    .run(collection.deploymentId, collection.dropId, scope.chainId, scope.contractAddress,
      ETHEREUM_REVEAL_CATALOG_VERSION, JSON.stringify(template), '0'.repeat(64));
  const original = '0x' + 'a'.repeat(64);
  const replacement = '0x' + 'b'.repeat(64);
  const metadata = parseMetadataJson(`{"name":"Artwork","image":"${template.image}","attributes":[{"trait_type":"seed","value":9007199254740993}]}`);
  assert.ok(isEthereumMetadata(metadata));
  const artwork = { ...metadata, tokenId: '1', crateTokenId: '111112', category: 'painting' as const, aspectRatio: { width: 1, height: 1 },
    observation: { transactionHash: original, blockHash: '0x' + 'c'.repeat(64), blockNumber: 150 } };
  const result = { ...collection, artworks: [artwork], retryAfterMs: 0 };
  env.ETHEREUM_REVEAL = { getByName: () => ({
    catalogSnapshot: async () => assert.fail('Unexpected catalog read'),
    revealTransaction: async () => ({ kind: 'ready', value: { ...result, status: 'revealed' } }),
    revealTokens: async () => ({ kind: 'ready', value: { ...result, unresolved: [{ tokenId: '2', status: 'unminted' }] } }),
    ownerHatchingReady: async () => ({ ...collection, tokenIds: ['1'] }),
    ownerHatch: async () => ({ ...result, unresolved: [] }),
  }) };
  return { scope, collection, original, replacement };
}

test('111K reveal and hatching round-trip through the Worker with the original observation and precise traits', async t => {
  const { scope, collection, original, replacement } = revealWorker(t);
  const query = new URLSearchParams({ chainId: String(scope.chainId), contractAddress: scope.contractAddress });
  const ready = await requestEthereumRoute(routes.ready, scope, { query });
  assert.deepEqual(ready.tokenIds, ['1']);
  const body = { ...scope, tokenId: ready.tokenIds[0], signature: '0xab' };
  const hatch = await requestEthereumRoute(routes.hatch, body, { body, preserveTraitNumbers: true });
  const transaction = await client.transaction(collection, replacement);
  const tokens = await client.tokens(collection, ['1', '1', '2']);
  assert.equal(transaction.artworks[0].observation.transactionHash, original);
  assert.equal(transaction.artworks[0].attributes?.[0].value, '9007199254740993');
  assert.deepEqual(tokens.artworks, transaction.artworks);
  assert.deepEqual(hatch.artworks, tokens.artworks);
  assert.deepEqual(tokens.unresolved, [{ tokenId: '2', status: 'unminted' }]);
  await assert.rejects(client.transaction({ ...collection, deploymentId: 'previous' }, replacement), EthereumCatalogChangedError);
});

test('reveal and hatching accept mixed-case contracts and hexadecimal request IDs across the Worker boundary', async t => {
  const { scope, replacement } = revealWorker(t);
  const mixed = { ...scope, contractAddress: '0x' + 'Ab'.repeat(20) };
  const query = new URLSearchParams({ chainId: String(mixed.chainId), contractAddress: mixed.contractAddress });
  const ready = await requestEthereumRoute(routes.ready, mixed, { query });
  assert.equal(ready.contractAddress, scope.contractAddress);
  const body = { ...mixed, tokenId: '0x01', signature: '0xab' };
  const hatch = await requestEthereumRoute(routes.hatch, body, { body, preserveTraitNumbers: true });
  assert.equal(hatch.artworks[0].tokenId, '1');
  const transaction = await client.transaction(mixed, replacement);
  assert.deepEqual(transaction.artworks, hatch.artworks);
  const batch = { ...mixed, tokenIds: ['1', '0x01', '0x2'] };
  const tokens = await requestEthereumRoute(routes.tokens, batch, { body: batch, preserveTraitNumbers: true });
  assert.deepEqual(await client.tokens(mixed, batch.tokenIds), tokens);
  assert.deepEqual(tokens.artworks, hatch.artworks);
  assert.deepEqual(tokens.unresolved, [{ tokenId: '2', status: 'unminted' }]);

  assert.equal(routes.hatch.decode(hatch, { ...body, contractAddress: testCollection.contractAddress }), null);
  for (const tokenId of ['0x2', '01', '0x' + '0'.repeat(76) + '1']) {
    assert.equal(routes.hatch.decode(hatch, { ...body, tokenId }), null);
  }
  assert.equal(routes.hatch.decode({ ...hatch, artworks: [{ ...hatch.artworks[0], tokenId: '0x01' }] }, body), null);
  assert.equal(routes.tokens.decode(tokens, { ...batch, tokenIds: ['1', '02'] }), null);
  assert.equal(routes.tokens.decode({ ...tokens, artworks: [...tokens.artworks, ...tokens.artworks] }, batch), null);
  assert.equal(routes.tokens.decode({ ...tokens, unresolved: [] }, batch), null);
  for (const contractAddress of ['invalid', '0x' + '0'.repeat(40)]) {
    assert.equal(routes.ready.decode({ ...ready, contractAddress }, { ...mixed, contractAddress }), null);
  }
});

test('VVV receives the same HTML artwork through mainnet hatch, recovery and mixed unpack responses', async t => {
  const scope = { chainId: 1, contractAddress: '0x08cded8258730bda384ff198001e47a1b50f7f9d' };
  const body = { ...scope, tokenId: '123', signature: '0xab' };
  const collection = { ...scope, deploymentId: 'mainnet-v1', dropId: '111k', catalogRevision: 17 };
  const html = {
    tokenId: body.tokenId, crateTokenId: '111112', name: body.tokenId, category: 'html' as const, metadataRevision: 6,
    image: 'https://cdn.lil.org/nft/111k/html/1.png', animation_url: 'https://cdn.lil.org/nft/111k/html/1.html',
    aspectRatio: { width: 4, height: 3 }, collectionBlock: 'Example block',
    attributes: [{ trait_type: 'collection block', value: 'Example block' }, { trait_type: 'artist', value: 'Example artist' },
      { trait_type: 'type', value: 'html' }],
    observation: { transactionHash: '0x' + '1'.repeat(64), blockNumber: 25000000, blockHash: '0x' + '2'.repeat(64) },
  };
  const result = { ...collection, artworks: [html], unresolved: [], retryAfterMs: 0 };
  const { ops, env } = ethereumApiWorker(t, 'https://vvv.so');
  const template = { name: '{{tokenId}}', description: '', image: 'https://cdn.lil.org/nft/111k/placeholder.png', attributes: [] };
  ops.prepare(`INSERT INTO ethereum_reveal_deployments
    (deployment_id,drop_id,chain_id,contract_address,metadata_base_uri,deployment_block,catalog_version,template_json,
      template_sha256,state,revision,created_at_ms,updated_at_ms,provisioned_at_ms,activated_at_ms)
    VALUES('mainnet-v1','111k',1,?,'https://cdn.mons.shop/111k/',100,?,?,?,'active',3,1,3,2,3)`)
    .run(scope.contractAddress, ETHEREUM_REVEAL_CATALOG_VERSION, JSON.stringify(template), '0'.repeat(64));
  const painting = { tokenId: '124', name: '124', category: 'painting' as const, crateTokenId: html.crateTokenId,
    image: 'https://cdn.lil.org/nft/111k/paintings/1.png', aspectRatio: html.aspectRatio, observation: html.observation };
  const mixed = { ...collection, status: 'revealed' as const, artworks: [painting, html], retryAfterMs: 0 };
  env.ETHEREUM_REVEAL = { getByName: () => ({
    catalogSnapshot: async () => assert.fail('Unexpected catalog read'),
    revealTransaction: async () => ({ kind: 'ready', value: mixed }),
    revealTokens: async () => ({ kind: 'ready', value: result }),
    ownerHatchingReady: async () => ({ ...collection, tokenIds: [] }),
    ownerHatch: async () => result,
  }) };
  assert.deepEqual(await requestEthereumRoute(routes.hatch, body, { body }), result);
  assert.deepEqual(await client.tokens(scope, [html.tokenId]), result);
  assert.deepEqual(await client.transaction(scope, html.observation.transactionHash), mixed);
});
