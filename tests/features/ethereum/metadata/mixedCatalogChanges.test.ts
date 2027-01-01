import assert from 'node:assert/strict';
import test from 'node:test';
import { mixedCatalogChanges } from '../../../../scripts/ethereum-metadata/mixedCatalogChanges.ts';
import collections from '../../../../scripts/ethereum-metadata/reveal-assets/111k_devnet/collection-blocks.json';
import { mainnet111kArtists } from '../../../../shared/ethereum/mainnet111kArtists.ts';
import { getRevealCatalog, getRevealCatalogDescriptor } from '../../../../shared/ethereum/revealCatalogRegistry.ts';
import { selectRevealCollectionBlocks, validateRevealCollectionBlocks } from '../../../../shared/ethereum/revealCollectionBlocks.ts';

function release(version: number) {
  const blocks: unknown = collections;
  validateRevealCollectionBlocks(blocks);
  const predecessor = getRevealCatalog('111k-v' + (version - 1))!;
  const target = getRevealCatalog('111k-v' + version)!;
  const lookup = selectRevealCollectionBlocks(blocks, getRevealCatalogDescriptor(target.catalogVersion))!;
  return { predecessor, target, lookup };
}

test('the summary groups painting overrides by artist without exposing artwork IDs or ranges', () => {
  const { predecessor, target, lookup } = release(13);
  const changes = mixedCatalogChanges(predecessor, target, lookup, mainnet111kArtists);
  assert.deepEqual(changes.blocks, [{ family: 'paintings', collectionBlock: 'driflady bodies', added: 1230, credits: [
    { artists: ['evil biscuit'], count: 613 }, { artists: ['gremlins2movie'], count: 488 }, { artists: ['meinong'], count: 129 },
  ] }]);
  assert.equal(changes.artistMappingSha256, mainnet111kArtists.sha256);
});

test('sparse animations count each GIF and poster separately, including a block shared by two families', () => {
  const { predecessor, target, lookup } = release(15);
  assert.deepEqual(mixedCatalogChanges(predecessor, target, lookup), {
    addedByFamily: { paintings: 109, videos: 0, '3d': 0, animated: 2 },
    mediaFilesAdded: { png: 111, gif: 2 }, paintingAlternatesAdded: 0,
    blocks: [
      { family: 'paintings', collectionBlock: 'imago', added: 109 },
      { family: 'animated', collectionBlock: 'imago', added: 2 },
    ],
  });
});

test('v32 preserves earlier driflady credits and counts the All Spring JPEG originals', () => {
  const { predecessor, target, lookup } = release(32);
  const changes = mixedCatalogChanges(predecessor, target, lookup, mainnet111kArtists);
  assert.deepEqual(changes.mediaFilesAdded, { jpeg: 365, png: 3874 });
  assert.deepEqual(changes.blocks, [
    { family: 'paintings', collectionBlock: "All Spring, This Small Impossibility—To Paint the Sound of a Butterfly's Wings",
      added: 365, credits: [{ artists: ['parker ito'], count: 365 }] },
    { family: 'paintings', collectionBlock: 'driflady', added: 3874, credits: [
      { artists: ['evil biscuit', 'meinong', 'gremlins2movie', 'tojiba brand manager', 'turtle', 'dido pynell'], count: 3874 },
    ] },
  ]);
  const [earlier] = lookup.ranges.painting.find(([, block]) => block === 'driflady')!;
  assert.ok(earlier <= predecessor.categories.paintings.count);
  assert.deepEqual(mainnet111kArtists.get('driflady', 'painting', earlier), ['evil biscuit', 'turtle', 'gremlins2movie', 'meinong']);
});
