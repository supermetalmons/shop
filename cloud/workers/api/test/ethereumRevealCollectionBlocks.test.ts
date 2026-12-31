import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import currentDescriptor from '../../../../shared/ethereum/revealCatalog.json';
import { REVEAL_ARTWORK_CATEGORIES, REVEAL_ASSET_FAMILIES, revealCatalogAssetId, type RevealAssetCatalog } from '../../../../shared/ethereum/revealAssetCatalog.ts';
import source from '../../../../scripts/ethereum-metadata/reveal-assets/111k_devnet/collection-blocks.json';
import { getRevealCatalog, getRevealCatalogDescriptor } from '../../../../shared/ethereum/revealCatalogRegistry.ts';
import { revealCatalogAdditions } from '../../../../shared/ethereum/revealCatalogUpdate.ts';
import { lookupRevealCollectionBlock, selectRevealCollectionBlocks, validateRevealCollectionBlocks,
  type RevealCollectionBlockLookup } from '../../../../shared/ethereum/revealCollectionBlocks.ts';
import type { EthereumArtworkCategory } from '../../../../shared/ethereum/reveal.ts';
import type { EthereumRevealDeployment } from '../../../../shared/ethereum/revealDeployment.ts';
import { buildNewRevealedArtwork, buildRevealedArtwork } from '../src/ethereumRevealCatalog.ts';
import { getOwnerHatchingGrails } from '../../../../shared/ethereum/ownerHatchingCatalog.ts';
import artistMapping from '../../../../shared/ethereum/mainnet111kArtists.json';
import { getMainnet111kArtists, requireMainnet111kArtistCoverage, validateMainnet111kPaintingOverrides } from '../../../../shared/ethereum/mainnet111kArtists.ts';
import { EthereumRevealStore, type RevealSql } from '../src/ethereumRevealStore.ts';
import { applyRevealAttributePayload } from '../src/ethereumRevealAttributes.ts';

const templateJson = JSON.stringify({ name: '{{tokenId}}', image: 'https://cdn.lil.org/nft/111k/placeholder.png',
  attributes: [{ trait_type: 'series', value: '111K' }] });
const observation = { transactionHash: `0x${'1'.repeat(64)}`, blockHash: `0x${'2'.repeat(64)}`, blockNumber: 101 };

test('fresh grails resolve their collection block without a supplied or previously initialized catalog', () => {
  const grail = getOwnerHatchingGrails()[0];
  const value = buildNewRevealedArtwork({ templateJson, tokenId: '42', crateTokenId: '111112', observation,
    category: grail.category, assetId: grail.assetId, ownerHatching: true });
  assert.deepEqual(JSON.parse(value.metadataJson).attributes[0], { trait_type: 'collection block', value: grail.collectionBlock });
  assert.equal(value.artwork.image, grail.image);
});

test('mainnet artist credits cover the current ordinary catalog and the owner-hatch supplement', () => {
  const catalogBlocks: unknown = source;
  validateRevealCollectionBlocks(catalogBlocks);
  const blocks = selectRevealCollectionBlocks(catalogBlocks, currentDescriptor)!;
  const labels = new Set(getOwnerHatchingGrails().map(grail => grail.collectionBlock));
  for (const category of REVEAL_ARTWORK_CATEGORIES) {
    const count = blocks.counts[category];
    if (!count) continue;
    let start = 1;
    for (const [end, label] of blocks.ranges[category] ?? []) {
      if (start > count) break;
      labels.add(label);
      start = end + 1;
    }
  }
  assert.ok([...labels].every(label => Object.hasOwn(artistMapping, label)));
  requireMainnet111kArtistCoverage(blocks);
  assert.throws(() => requireMainnet111kArtistCoverage({ ...blocks, ranges: { ...blocks.ranges,
    painting: [[blocks.counts.painting, 'future block']] } }), /Missing 111k mainnet artist credits for future block/);
  assert.deepEqual(getMainnet111kArtists('hyperstacks', 'painting', 24911), ['meinong', 'evil biscuit']);
  assert.deepEqual(getMainnet111kArtists('In This World, We Walk on the Roof of Hell, Gazing at Flowers', 'painting', 75456), ['parker ito']);
  assert.deepEqual(getMainnet111kArtists('EFAN: An E-Girl Wakes Up Transformed into a Fan', 'painting', 75789), ['parker ito']);
  assert.deepEqual(getMainnet111kArtists('driflady', 'painting', 76299), ['evil biscuit', 'turtle', 'gremlins2movie', 'meinong']);
});

test('painting overrides stay within one catalog block and never affect other categories', () => {
  const blocks: unknown = source;
  validateRevealCollectionBlocks(blocks);
  validateMainnet111kPaintingOverrides(blocks.ranges.painting);
  requireMainnet111kArtistCoverage(selectRevealCollectionBlocks(blocks, getRevealCatalogDescriptor('111k-v12')));
  const block = 'driflady bodies';
  assert.throws(() => validateMainnet111kPaintingOverrides([[77019, 'driflady']]), /outside painting block/);
  assert.throws(() => validateMainnet111kPaintingOverrides([[76400, block], [76500, 'driflady'], [77019, block]]), /outside painting block/);
  assert.throws(() => validateMainnet111kPaintingOverrides([[76914, block]]), /outside painting block/);
  for (const category of REVEAL_ARTWORK_CATEGORIES) {
    if (category === 'painting') continue;
    assert.deepEqual(getMainnet111kArtists(block, category, 76299), ['evil biscuit']);
  }
});

test('driflady bodies credits follow painting asset ranges through reveal, hatch and enrichment', () => {
  const block = { trait_type: 'collection block', value: 'driflady bodies' };
  const payload = JSON.stringify([block, { trait_type: 'artist', value: 'evil biscuit' }]);
  const boundaries = [
    [75790, 'evil biscuit'], [76298, 'evil biscuit'], [76299, 'gremlins2movie'], [76786, 'gremlins2movie'],
    [76787, 'meinong'], [76915, 'meinong'], [76916, 'evil biscuit'], [77019, 'evil biscuit'],
  ] as const;
  for (const [assetId, artist] of boundaries) for (const ownerHatching of [false, true]) {
    const value = buildNewRevealedArtwork({ templateJson, tokenId: '42', crateTokenId: '111112', observation,
      category: 'painting', assetId, ownerHatching, deployment: { chainId: 1, dropId: '111k' } });
    assert.deepEqual(value.artwork.attributes?.slice(0, 2), [block, { trait_type: 'artist', value: artist }]);
    const enriched = applyRevealAttributePayload(value.metadataJson, payload, true);
    assert.deepEqual(JSON.parse(enriched.metadataJson).attributes, value.artwork.attributes);
  }
});

test('both ends of the Simple Gan block credit parker ito through mainnet reveal, hatch and enrichment', () => {
  const block = { trait_type: 'collection block', value: 'This One Is Only A Simple Gan, A Humble Model Doing The Small Work. ' +
    'Please Do Not Laugh. The Sophisticated Tech Is Already Sleeping Inside, And When It Wake This Same Model Will Sit As The Overlord.' };
  const payload = JSON.stringify([block, { trait_type: 'artist', value: 'source artist' }]);
  for (const assetId of [77020, 77475]) for (const ownerHatching of [false, true]) {
    const value = buildNewRevealedArtwork({ templateJson, tokenId: '42', crateTokenId: '111112', observation,
      category: 'painting', assetId, ownerHatching, deployment: { chainId: 1, dropId: '111k' } });
    assert.deepEqual(value.artwork.attributes?.slice(0, 2), [block, { trait_type: 'artist', value: 'parker ito' }]);
    const enriched = applyRevealAttributePayload(value.metadataJson, payload, true);
    assert.deepEqual(JSON.parse(enriched.metadataJson).attributes, value.artwork.attributes);
  }
});

test('all v26 Drifella V works use clean pages and keep their original poster for both reveal paths', () => {
  const catalog = getRevealCatalog('111k-v26')!;
  assert.equal(catalog.categories.html?.count, 555);
  for (let assetId = 1; assetId <= 555; assetId++) {
    for (const ownerHatching of [false, true]) {
      const value = buildNewRevealedArtwork({ templateJson, tokenId: '42', crateTokenId: '111112', observation,
        catalog, category: 'html', assetId, ownerHatching, deployment: { chainId: 1, dropId: '111k' } });
      assert.equal(value.collectionBlock, 'Drifella V: Alien Triptych Frame Card');
      assert.equal(value.artwork.image, `${catalog.baseUrl}html/${assetId}.png`);
      assert.equal(value.artwork.animation_url, `${catalog.baseUrl}html/clean/${assetId}.html`);
      assert.equal(JSON.parse(value.metadataJson).animation_url, value.artwork.animation_url);
    }
  }
});

for (const [version, predecessor, paintings, animations, paintingBlock, animatedBlock, artist] of [
  ['111k-v15', '111k-v14', 109, 2, 'imago', 'imago', '「Patrician」'],
  ['111k-v19', '111k-v18', 151, 1195, 'Pokefella - Bulbafella Returns', 'Drifella VII', 'evil biscuit'],
] as const) {
  test(`${version} paintings and GIFs credit ${artist} through mainnet reveal, hatch and enrichment`, () => {
    const catalog = getRevealCatalog(version)!;
    const additions = revealCatalogAdditions(getRevealCatalog(predecessor)!, catalog);
    assert.equal(additions.length, paintings + animations);
    assert.equal(additions.filter(asset => asset.category === 'painting').length, paintings);
    assert.equal(additions.filter(asset => asset.category === 'animated').length, animations);
    const sourceTrait = { trait_type: 'source', value: 'preserved' };
    for (const { category, assetId } of additions) {
      const block = { trait_type: 'collection block', value: category === 'animated' ? animatedBlock : paintingBlock };
      const payload = JSON.stringify([block, { trait_type: 'artist', value: 'source artist' }, sourceTrait]);
      const attributes = [block, { trait_type: 'artist', value: artist },
        { trait_type: 'series', value: '111K' }, { trait_type: 'type', value: category }];
      const animationUrl = category === 'animated' ? `${catalog.baseUrl}animated/${assetId}.gif` : undefined;
      for (const ownerHatching of [false, true]) {
        const value = buildNewRevealedArtwork({ templateJson, tokenId: '42', crateTokenId: '111112', observation,
          catalog, category, assetId, ownerHatching, deployment: { chainId: 1, dropId: '111k' } });
        assert.deepEqual(value.artwork.attributes, attributes);
        assert.equal(value.artwork.animation_url, animationUrl);
        const enriched = JSON.parse(applyRevealAttributePayload(value.metadataJson, payload, true).metadataJson);
        assert.deepEqual(enriched.attributes, [...attributes, sourceTrait]);
        assert.equal(enriched.animation_url, animationUrl);
      }
    }
  });
}

for (const [version, predecessor, count, label, artist] of [
  ['111k-v16', '111k-v15', 350, 'derivs', 'meinong'],
  ['111k-v18', '111k-v17', 81, 'Toy Wife Machine', 'Petra Cortright'],
] as const) {
  test(`all ${label} paintings retain the ${artist} credit through mainnet hatching and enrichment`, () => {
    const catalog = getRevealCatalog(version)!;
    const additions = revealCatalogAdditions(getRevealCatalog(predecessor)!, catalog);
    assert.equal(additions.length, count);
    const block = { trait_type: 'collection block', value: label };
    const credit = { trait_type: 'artist', value: artist };
    const payload = JSON.stringify([block, { trait_type: 'artist', value: 'source artist' }]);
    for (const { category, assetId } of additions) {
      assert.equal(category, 'painting');
      const value = buildNewRevealedArtwork({ templateJson, tokenId: '42', crateTokenId: '111112', observation,
        catalog, category, assetId, ownerHatching: true, deployment: { chainId: 1, dropId: '111k' } });
      assert.deepEqual(value.artwork.attributes?.slice(0, 2), [block, credit]);
      const enriched = applyRevealAttributePayload(value.metadataJson, payload, true);
      assert.deepEqual(JSON.parse(enriched.metadataJson).attributes, value.artwork.attributes);
    }
  });
}

for (const [version, predecessor, artist, expected] of [
  ['111k-v17', '111k-v16', 'duguccipourmonchat', {
    Babyfella: 111, Drifaded: 111, Drifemask: 111, Driframes: 111, Gengafellas: 111, UkiyoeFellas: 333,
  }],
  ['111k-v20', '111k-v19', 'gremlins2movie', {
    'clayfellas quest 63 ⅓': 222, 'a lady and a fella buy a glue factory': 2222,
  }],
  ['111k-v21', '111k-v20', 'Jim Spindle', { Cows: 1111 }],
  ['111k-v22', '111k-v21', 'parker ito', { 'Cigarettes Look Like 1s': 2222, PreFellas: 3333 }],
  ['111k-v23', '111k-v22', 'parker ito', { 'Chair NFT 2: At Eternity’s Gate': 2003 }],
] as const) {
  test(`${version} blocks credit ${artist} through mainnet crate reveals and holder hatches`, () => {
    const catalog = getRevealCatalog(version)!;
    const additions = revealCatalogAdditions(getRevealCatalog(predecessor)!, catalog);
    const catalogBlocks: unknown = source;
    validateRevealCollectionBlocks(catalogBlocks);
    const blocks = selectRevealCollectionBlocks(catalogBlocks, getRevealCatalogDescriptor(version))!;
    const counts = new Map<string, number>();
    const credit = { trait_type: 'artist', value: artist };
    for (const { category, assetId } of additions) {
      assert.equal(category, 'painting');
      const label = lookupRevealCollectionBlock(blocks, category, assetId)!;
      counts.set(label, (counts.get(label) ?? 0) + 1);
      const block = { trait_type: 'collection block', value: label };
      const payload = JSON.stringify([block, { trait_type: 'artist', value: 'source artist' }]);
      for (const ownerHatching of [false, true]) {
        const value = buildNewRevealedArtwork({ templateJson, tokenId: '42', crateTokenId: '111112', observation,
          catalog, category, assetId, ownerHatching, deployment: { chainId: 1, dropId: '111k' } });
        assert.deepEqual(value.artwork.attributes?.slice(0, 2), [block, credit]);
        const enriched = applyRevealAttributePayload(value.metadataJson, payload, true);
        assert.deepEqual(JSON.parse(enriched.metadataJson).attributes, value.artwork.attributes);
      }
    }
    assert.deepEqual(Object.fromEntries(counts), expected);
  });
}

test('fresh mainnet JSON includes each credit before all other traits and leaves eggs and legacy artwork intact', () => {
  const deployment = { chainId: 1, dropId: '111k' };
  const catalog = getRevealCatalog(currentDescriptor.catalogVersion)!;
  const catalogBlocks: unknown = source;
  validateRevealCollectionBlocks(catalogBlocks);
  const paintings = catalogBlocks.ranges.painting;
  const collageRange = paintings.findIndex(([, label]) => label === 'Collage Paintings');
  const input = { templateJson: JSON.stringify({ ...JSON.parse(templateJson), attributes: [
    { trait_type: 'artist', value: 'template artist' }, { trait_type: 'series', value: '111K' },
  ] }), tokenId: '42', crateTokenId: '111112', category: 'painting' as const, assetId: (paintings[collageRange - 1]?.[0] ?? 0) + 1,
  observation, catalog, deployment };
  const block = { trait_type: 'collection block', value: 'Collage Paintings' };
  const orderedArtists = ['evil biscuit', 'turtle', 'meinong'].map(value => ({ trait_type: 'artist', value }));
  const baseTraits = [{ trait_type: 'series', value: '111K' }, { trait_type: 'type', value: 'painting' }];
  const fresh = buildNewRevealedArtwork(input);
  assert.deepEqual(fresh.artwork.attributes, [block, ...orderedArtists, ...baseTraits]);
  assert.deepEqual(JSON.parse(fresh.metadataJson).attributes, fresh.artwork.attributes);
  assert.deepEqual(buildNewRevealedArtwork({ ...input, deployment: { ...deployment, chainId: 11155111 } }).artwork.attributes,
    [block, { trait_type: 'artist', value: 'template artist' }, ...baseTraits]);
  assert.deepEqual(buildRevealedArtwork(input), buildRevealedArtwork({ ...input, deployment: undefined }));
  const egg = { ...input, templateJson, category: 'egg' as const, assetId: 1 };
  assert.deepEqual(buildNewRevealedArtwork(egg), buildRevealedArtwork(egg));
  for (const collectionBlock of ['DROWEE', 'GAN videos']) {
    const grail = getOwnerHatchingGrails().find(value => value.collectionBlock === collectionBlock)!;
    const hatched = buildNewRevealedArtwork({ ...input, category: grail.category, assetId: grail.assetId, ownerHatching: true });
    assert.deepEqual(hatched.artwork.attributes?.slice(0, 2), [
      { trait_type: 'collection block', value: collectionBlock }, { trait_type: 'artist', value: 'evil biscuit' },
    ]);
  }
});

function fixture(t: TestContext, catalogVersion = '111k-v9', chainId: 1 | 11155111 = 11155111) {
  const deployment: EthereumRevealDeployment = { deploymentId: 'collection-block-test', dropId: chainId === 1 ? '111k' : '111k_devnet', chainId,
    contractAddress: `0x${'ab'.repeat(20)}`,
    metadataBaseUri: chainId === 1 ? 'https://cdn.mons.shop/111k/' : 'https://cdn.mons.shop/111k-sepolia/collection-block-test/',
    deploymentBlock: 100, catalogVersion, templateJson,
    templateSha256: createHash('sha256').update(templateJson).digest('hex'), state: 'active', revision: 3,
    createdAtMs: 1, updatedAtMs: 3, provisionedAtMs: 2, activatedAtMs: 3, lastError: null };
  const database = new DatabaseSync(':memory:');
  database.exec('PRAGMA foreign_keys=ON');
  const statements = new Map<string, StatementSync>();
  const queries: string[] = [];
  const sql: RevealSql = { exec<T extends Record<string, string | number | null | ArrayBuffer>>(query: string, ...bindings: Array<string | number | null | ArrayBuffer>) {
    queries.push(query);
    let statement = statements.get(query);
    if (!statement) statements.set(query, statement = database.prepare(query));
    const parameters = bindings.map(value => value instanceof ArrayBuffer ? new Uint8Array(value) : value);
    const rows = statement.columns().length ? statement.all(...parameters) : (statement.run(...parameters), []);
    return { toArray: () => rows as T[] };
  } };
  const store = new EthereumRevealStore(sql, action => action(), () => 0);
  store.configure(deployment);
  t.after(() => database.close());
  const seedFrozen = (units: Array<{ category: EthereumArtworkCategory; assetId: number }>) => {
    database.prepare('INSERT OR IGNORE INTO crates(crate_token_id) VALUES(?)').run('111112');
    units.forEach((unit, index) => {
      const tokenId = String(index + 1);
      const value = buildRevealedArtwork({ ...unit, tokenId, crateTokenId: '111112', templateJson, observation, catalog: getRevealCatalog(catalogVersion)! });
      database.prepare(`INSERT INTO assignments(category,asset_id,crate_token_id,slot,token_id,artwork_json,metadata_json,placeholder_json,frozen_at_ms)
        VALUES(?,?,?,?,?,?,?,?,?)`).run(unit.category, unit.assetId, '111112', index, tokenId,
        JSON.stringify(value.artwork), value.metadataJson, value.placeholderJson, 1000);
    });
    const mappings = units.map((_, index) => ({ tokenId: String(index + 1), crateTokenId: '111112' }));
    database.prepare(`INSERT INTO transactions(hash,status,from_block,tokens_json,revealed_all,created_at_ms,last_requested_at_ms)
      VALUES(?,'revealed',100,?,1,1000,1000)`).run(observation.transactionHash, JSON.stringify(mappings));
    return mappings.map(value => value.tokenId);
  };
  return { database, store, deployment, seedFrozen, queries,
    snapshot: () => database.prepare('SELECT * FROM assignments ORDER BY token_id').all() };
}

function checkRangeBoundaries(catalog: RevealAssetCatalog, lookup: RevealCollectionBlockLookup) {
  for (const category of REVEAL_ARTWORK_CATEGORIES) {
    const media = catalog.categories[REVEAL_ASSET_FAMILIES[category]];
    assert.equal(lookup.counts[category], media?.count);
    if (!media) {
      assert.equal(lookupRevealCollectionBlock(lookup, category, 1), null);
      continue;
    }
    const ranges = lookup.ranges[category];
    assert.ok(ranges);
    let first = 1;
    for (const [end, label] of ranges) {
      if (first > media.count) break;
      const last = Math.min(end, media.count);
      assert.equal(lookupRevealCollectionBlock(lookup, category, revealCatalogAssetId(media, first)), label);
      assert.equal(lookupRevealCollectionBlock(lookup, category, revealCatalogAssetId(media, last)), label);
      first = last + 1;
    }
    assert.equal(first, media.count + 1);
    assert.equal(lookupRevealCollectionBlock(lookup, category, revealCatalogAssetId(media, media.count) + 1), null);
    assert.equal(lookupRevealCollectionBlock(lookup, category, 0), null);
  }
}

test('the bundled lookup resolves every range boundary and bounds each supported catalog', () => {
  const blocks: unknown = source;
  validateRevealCollectionBlocks(blocks);
  const current = selectRevealCollectionBlocks(blocks, currentDescriptor);
  assert.ok(current);
  for (const category of REVEAL_ARTWORK_CATEGORIES) {
    assert.equal(current.ranges[category]?.at(-1)?.[0] ?? 0, current.counts[category] ?? 0, category);
  }
  for (const binding of blocks.catalogs) {
    const catalog = getRevealCatalog(binding.catalogVersion, binding.manifestSha256);
    assert.ok(catalog);
    const lookup = selectRevealCollectionBlocks(blocks, binding);
    assert.ok(lookup);
    checkRangeBoundaries(catalog, lookup);
  }
  assert.equal(lookupRevealCollectionBlock(current, 'egg', 1), null);
  assert.equal(lookupRevealCollectionBlock(current, 'painting', NaN), null);
  assert.equal(selectRevealCollectionBlocks(blocks, { catalogVersion: '111k-v9', manifestSha256: '0'.repeat(64) }), null);
  const ancestor = selectRevealCollectionBlocks(blocks, getRevealCatalogDescriptor('111k-v5'));
  assert.ok(ancestor);
  assert.equal(lookupRevealCollectionBlock(ancestor, 'painting', 30990), 'gpt pixel');
  assert.equal(lookupRevealCollectionBlock(ancestor, 'painting', 30991), null);
  const previousAncestor = selectRevealCollectionBlocks(blocks, getRevealCatalogDescriptor('111k-v7'));
  assert.ok(previousAncestor);
  assert.equal(lookupRevealCollectionBlock(previousAncestor, 'painting', 47128), 'Poets, Gamblers, Fools');
  assert.equal(lookupRevealCollectionBlock(previousAncestor, 'painting', 47129), null);
  const predecessor = selectRevealCollectionBlocks(blocks, getRevealCatalogDescriptor('111k-v8'));
  assert.ok(predecessor);
  assert.equal(lookupRevealCollectionBlock(predecessor, 'painting', 52329), 'Apartment Traveler');
  assert.equal(lookupRevealCollectionBlock(predecessor, 'painting', 52330), null);
});

test('HTML range boundaries resolve only for catalogs that contain the family', () => {
  const blocks: unknown = source;
  validateRevealCollectionBlocks(blocks);
  const old = getRevealCatalog('111k-v23')!;
  const lookup = selectRevealCollectionBlocks(blocks, getRevealCatalogDescriptor(old.catalogVersion))!;
  const ranges = { ...lookup.ranges, html: [[2, 'First'], [4, 'Second']] as const };
  checkRangeBoundaries(old, { ...lookup, ranges });
  const next = structuredClone(old);
  next.categories.eggs.count -= 4;
  next.categories.html = { count: 4, pathTemplate: 'html/{id}.html', imagePathTemplate: 'html/{id}.png', aspectRatio: [4, 3] };
  checkRangeBoundaries(next, { ...lookup, ranges, counts: { ...lookup.counts, html: 4 } });
});

for (const size of [20, 500]) test(`response decoration adds no SQL or network operations for ${size} frozen tokens`, t => {
  const f = fixture(t);
  const ids = f.seedFrozen(Array.from({ length: size }, (_, index) => ({ category: 'painting', assetId: index + 1 })));
  const original = f.snapshot();
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected collection-block fetch'); });
  f.queries.length = 0;
  const undecorated = f.store.frozen(ids);
  const queries = f.queries.splice(0);
  const decorated = f.store.frozen(ids, { includeCollectionBlock: true });
  assert.deepEqual(f.queries, queries);
  assert.equal(fetch.mock.callCount(), 0);
  assert.ok(undecorated.every(artwork => !Object.hasOwn(artwork, 'collectionBlock')));
  assert.ok(decorated.every(artwork => artwork.collectionBlock === 'plane of existence'));
  assert.deepEqual(decorated.map(({ collectionBlock: _block, ...artwork }) => artwork), undecorated);
  assert.deepEqual(f.snapshot(), original);
});

test('both public endpoints decorate existing frozen artworks without changing metadata or stored assignments', t => {
  const f = fixture(t);
  const ids = f.seedFrozen([{ category: 'painting', assetId: 68980 }, { category: 'video', assetId: 58 },
    { category: '3d', assetId: 1000 }, { category: '3d', assetId: 1001 }, { category: 'animated', assetId: 421 }, { category: 'egg', assetId: 1 }]);
  const original = f.snapshot();
  const expected = ['watercolor mons', 'film clips', 'DrOps3 Knives', 'DrOps3 Guns', 'gifworks', null];
  const transaction = f.store.transactionResponse(f.deployment, observation.transactionHash);
  const tokens = f.store.tokensResponse(f.deployment, ids);
  assert.deepEqual(transaction.artworks.map(artwork => artwork.collectionBlock), expected);
  assert.deepEqual(tokens.artworks, transaction.artworks);
  assert.deepEqual(f.snapshot(), original);
  assert.ok(original.every(row => !String(row.metadata_json).includes('collection block') && !String(row.artwork_json).includes('collectionBlock')));
});

test('newly frozen reveals publish their collection block before any source enrichment', t => {
  const f = fixture(t);
  while (!f.store.initializeChunk()) {}
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected collection-block fetch'); });
  const ids = Array.from({ length: 20 }, (_, index) => String(index + 1));
  f.store.freeze(f.deployment, observation, [{ crateTokenId: '111112', tokenIds: ids }], 1000);
  const original = f.snapshot();
  const artworks = f.store.tokensResponse(f.deployment, ids).artworks;
  const blocks = new Map(artworks.map(artwork => [artwork.tokenId, artwork.collectionBlock]));
  const jobs = f.store.claimPublications(1001, 8);
  assert.ok(jobs.some(job => JSON.parse(job.metadata_json).category !== 'egg'));
  for (const job of jobs) {
    const metadata = JSON.parse(job.metadata_json);
    const attributes = metadata.attributes.filter((value: { trait_type: string }) => value.trait_type === 'collection block');
    assert.deepEqual(attributes, metadata.category === 'egg' ? [] : [{ trait_type: 'collection block', value: blocks.get(job.token_id) }]);
    if (metadata.category !== 'egg') assert.deepEqual(metadata.attributes[0], attributes[0]);
    assert.equal(f.store.validateMetadataWrite({ tokenId: job.token_id, metadataRevision: job.metadata_revision!,
      metadataJson: job.metadata_json, expectedJsons: JSON.parse(job.expected_jsons_json!), allowMissing: Boolean(job.allow_missing) }), true);
  }
  assert.equal(fetch.mock.callCount(), 0);
  assert.ok(f.store.tokensResponse(f.deployment, ids).artworks.every(artwork =>
    artwork.category === 'egg' ? artwork.collectionBlock === null : typeof artwork.collectionBlock === 'string'));
  assert.deepEqual(f.snapshot(), original);
});

test('fresh metadata covers every artwork category and grails while legacy bytes and eggs remain stable', () => {
  const catalog = getRevealCatalog('111k-v9')!;
  const blocks: unknown = source;
  validateRevealCollectionBlocks(blocks);
  const lookup = selectRevealCollectionBlocks(blocks, getRevealCatalogDescriptor(catalog.catalogVersion));
  const base = { templateJson, tokenId: '42', crateTokenId: '111112', observation, catalog };
  for (const category of REVEAL_ARTWORK_CATEGORIES) {
    if (!catalog.categories[REVEAL_ASSET_FAMILIES[category]]) continue;
    const input = { ...base, category, assetId: 1 };
    const legacy = buildRevealedArtwork(input);
    const fresh = buildNewRevealedArtwork(input);
    const attributes = [{ trait_type: 'collection block', value: lookupRevealCollectionBlock(lookup, category, 1) },
      ...legacy.artwork.attributes!];
    assert.deepEqual(fresh.artwork.attributes, attributes);
    assert.deepEqual(JSON.parse(fresh.metadataJson), { ...JSON.parse(legacy.metadataJson), attributes });
    assert.equal(fresh.placeholderJson, legacy.placeholderJson);
    assert.ok(!legacy.metadataJson.includes('collection block'));
  }
  const egg = { ...base, category: 'egg' as const, assetId: 1 };
  assert.deepEqual(buildNewRevealedArtwork(egg), buildRevealedArtwork(egg));
  const grail = getOwnerHatchingGrails()[0];
  const freshGrail = buildNewRevealedArtwork({ ...base, category: grail.category, assetId: grail.assetId, ownerHatching: true });
  assert.deepEqual(JSON.parse(freshGrail.metadataJson).attributes[0], { trait_type: 'collection block', value: grail.collectionBlock });
});

test('fresh metadata replaces template collection blocks with exactly one authoritative label and fails closed without a catalog', () => {
  const input = { templateJson: JSON.stringify({ ...JSON.parse(templateJson), attributes: [
    { trait_type: 'collection block', value: 'wrong' }, { trait_type: 'series', value: '111K' },
    { trait_type: 'collection block', value: 'another wrong label' },
  ] }), tokenId: '42', crateTokenId: '111112', category: 'painting' as const, assetId: 41171, observation,
  catalog: getRevealCatalog('111k-v9')! };
  assert.deepEqual(JSON.parse(buildNewRevealedArtwork(input).metadataJson).attributes, [
    { trait_type: 'collection block', value: 'little swag' }, { trait_type: 'series', value: '111K' }, { trait_type: 'type', value: 'painting' },
  ]);
  assert.throws(() => buildNewRevealedArtwork({ ...input, catalog: { ...input.catalog, catalogVersion: '111k-v999' } }),
    /collection block is unavailable/);
  assert.throws(() => buildNewRevealedArtwork({ ...input, catalog: { ...input.catalog, baseUrl: 'https://example.test/' } }),
    /collection block is unavailable/);
});

test('historical mapped targets retain exact bytes while fresh mainnet assignments keep their frozen block and artist', t => {
  const f = fixture(t, '111k-v5', 1);
  f.seedFrozen([{ category: 'egg', assetId: 76642 }]);
  const catalog = getRevealCatalog('111k-v7')!;
  const descriptor = getRevealCatalogDescriptor('111k-v7')!;
  f.database.prepare(`INSERT INTO reveal_catalog_generations(batch_id,batch_sha256,predecessor_json,target_json,target_manifest_json,
    source_revision,target_revision,mapping_count,mapping_sha256,phase,started_at_ms,activated_at_ms)
    VALUES('test',?,?,?,?,0,1,2,?,'active',1000,1001)`).run('0'.repeat(64), JSON.stringify(getRevealCatalogDescriptor('111k-v5')),
    JSON.stringify(descriptor), JSON.stringify(catalog), '0'.repeat(64));
  const block = { trait_type: 'collection block', value: 'Poets, Gamblers, Fools' };
  const sourceTrait = { trait_type: 'source', value: 'preserved' };
  const payload = JSON.stringify([block, { trait_type: 'artist', value: 'conflicting artist' }, sourceTrait, block]);
  const payloadSha256 = createHash('sha256').update(payload).digest('hex');
  for (const [eggId, assetId] of [[76642, 47128], [76641, 47127]]) {
    f.database.prepare(`INSERT INTO reveal_catalog_mappings(batch_id,egg_id,category,asset_id,attributes_json,attributes_sha256)
      VALUES('test',?,'painting',?,?,?)`).run(eggId, assetId, payload, payloadSha256);
  }
  f.database.prepare(`UPDATE settings SET active_catalog_generation='test',effective_catalog_version=?,effective_catalog_sha256=?,catalog_revision=1`)
    .run(descriptor.catalogVersion, descriptor.manifestSha256);
  const fresh = buildNewRevealedArtwork({ templateJson, tokenId: '2', crateTokenId: '111112', category: 'painting', assetId: 47127,
    observation, catalog, deployment: f.deployment });
  f.database.prepare(`INSERT INTO assignments(category,asset_id,crate_token_id,slot,token_id,artwork_json,metadata_json,placeholder_json,frozen_at_ms,assignment_revision)
    VALUES('egg',76641,'111112',1,'2',?,?,?,?,1)`).run(JSON.stringify(fresh.artwork), fresh.metadataJson, fresh.placeholderJson, 1002);
  const legacy = buildRevealedArtwork({ templateJson, tokenId: '1', crateTokenId: '111112', category: 'painting', assetId: 47128,
    observation, catalog });
  const [historical, current] = f.store.catalogUpdate.reader.canonicalMetadata(['1', '2']);
  const [legacyReveal, freshReveal] = f.store.frozen(['1', '2']);
  assert.deepEqual(legacyReveal.attributes, legacy.artwork.attributes);
  assert.equal(historical.metadataJson, applyRevealAttributePayload(legacy.metadataJson, payload).metadataJson);
  assert.equal(JSON.parse(historical.metadataJson).attributes.filter((row: { trait_type: string }) => row.trait_type === 'collection block').length, 2);
  const expected = [block, { trait_type: 'artist', value: 'parker ito' }, ...legacy.artwork.attributes!];
  assert.deepEqual(freshReveal.attributes, expected);
  assert.deepEqual(JSON.parse(current.metadataJson).attributes, [...expected, sourceTrait]);
});

test('unsupported, mismatched and incomplete effective identities do not reuse origin labels', t => {
  const f = fixture(t);
  const ids = f.seedFrozen([{ category: 'painting', assetId: 1 }]);
  for (const [version, hash] of [['111k-v999', '0'.repeat(64)], ['111k-v9', '0'.repeat(64)], ['111k-v9', null],
    [null, getRevealCatalogDescriptor('111k-v9')!.manifestSha256]]) {
    f.database.prepare('UPDATE settings SET effective_catalog_version=?,effective_catalog_sha256=?').run(version, hash);
    assert.equal(f.store.frozen(ids, { includeCollectionBlock: true })[0].collectionBlock, null);
  }
});

test('hatched frozen eggs use their effective artwork and effective catalog binding', t => {
  const f = fixture(t, '111k-v5');
  const ids = f.seedFrozen([{ category: 'egg', assetId: 76642 }, { category: 'egg', assetId: 1 }]);
  const original = f.snapshot();
  const catalog = getRevealCatalog('111k-v7')!;
  const descriptor = getRevealCatalogDescriptor('111k-v7')!;
  f.database.prepare(`INSERT INTO reveal_catalog_generations(batch_id,batch_sha256,predecessor_json,target_json,target_manifest_json,
    source_revision,target_revision,mapping_count,mapping_sha256,phase,started_at_ms,activated_at_ms)
    VALUES('test',?,?,?,?,0,1,1,?,'active',1000,1001)`).run('0'.repeat(64), JSON.stringify(getRevealCatalogDescriptor('111k-v5')),
    JSON.stringify(descriptor), JSON.stringify(catalog), '0'.repeat(64));
  f.database.prepare(`INSERT INTO reveal_catalog_mappings(batch_id,egg_id,category,asset_id) VALUES('test',76642,'painting',47128)`).run();
  f.database.prepare(`UPDATE settings SET active_catalog_generation='test',effective_catalog_version=?,effective_catalog_sha256=?,catalog_revision=1`)
    .run(descriptor.catalogVersion, descriptor.manifestSha256);
  const tokens = f.store.tokensResponse(f.deployment, ids);
  assert.deepEqual(tokens.artworks.map(artwork => [artwork.category, artwork.collectionBlock]), [['painting', 'Poets, Gamblers, Fools'], ['egg', null]]);
  assert.deepEqual(f.store.transactionResponse(f.deployment, observation.transactionHash).artworks, tokens.artworks);
  assert.deepEqual(f.snapshot(), original);
});
