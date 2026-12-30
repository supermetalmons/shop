import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRevealAssetCatalog } from '../../scripts/ethereum-metadata/assetImport.ts';
import { buildRevealCollectionBlocks } from '../../scripts/ethereum-metadata/collectionBlocks.ts';
import { prepareMixedRelease } from '../../scripts/ethereum-metadata/mixedAllocation.ts';
import { mixedCatalogChanges } from '../../scripts/ethereum-metadata/mixedCatalogChanges.ts';
import { preflightMixedMedia } from '../../scripts/ethereum-metadata/mixedMedia.ts';
import { buildMixedReleasePackage } from '../../scripts/ethereum-metadata/mixedReleasePackage.ts';
import supplement from '../../shared/ethereum/ownerHatchingCatalog.json';
import { validateOwnerHatchingCatalog } from '../../shared/ethereum/ownerHatchingCatalog.ts';
import { computeRevealCatalogDescriptor } from '../../shared/ethereum/revealAssetCatalog.ts';
import { decodeRevealCatalogPackage, revealCatalogPackageHash } from '../../shared/ethereum/revealCatalogPackage.ts';
import { lookupRevealCollectionBlock, selectRevealCollectionBlocks } from '../../shared/ethereum/revealCollectionBlocks.ts';
import { checkRevealMedia } from '../../shared/ethereum/revealMediaPreflight.ts';
import { mixedAllocationCounts, mixedReleaseBlockHash } from '../../shared/ethereum/revealMixedAllocation.ts';

const old = [640, 480, 'Cows'];
const rows = { 'paintings/1.png': old, '3d/1.png': old, 'animated/1.png': old, 'videos/1.mp4': old, 'videos/1.webp': old };
const source = JSON.stringify(rows);
const predecessor = buildRevealAssetCatalog(source, { catalogVersion: '111k-v5', availableEggs: 111_111 });
const prior = computeRevealCatalogDescriptor(predecessor);
const previous = buildRevealCollectionBlocks({ source, frozenSource: source, catalog: predecessor });
const html = [1200, 900, 'DriFPS'];
const ownerSupplement: unknown = supplement;
validateOwnerHatchingCatalog(ownerSupplement);
const release = prepareMixedRelease({
  originalSource: JSON.stringify({ ...rows, 'html/1.png': html, 'html/2.png': html, 'html/2.html': html }),
  predecessorSource: source, predecessor, ownerSupplement, collectionBlocks: previous, installedCatalogs: [predecessor],
  policy: { batchId: 'html-release', deploymentId: 'fixture', chainId: 11155111, contractAddress: '0x' + '1'.repeat(40),
    metadataBaseUri: 'https://cdn.mons.shop/111k-sepolia/', deploymentBlock: 1, originCatalogVersion: prior.catalogVersion,
    predecessor: prior, targetVersion: '111k-v6', quotas: [{ collections: ['DriFPS'], ownerCount: 1 }] },
});
const { definition, targetCatalog, collectionBlocks } = release;
assert.equal(definition.version, 2);
const mainnet = { ...definition, chainId: 1, metadataBaseUri: 'https://cdn.mons.shop/111k/' };

test('adding HTML preserves the previous block digest and packages both future and holder artworks', () => {
  assert.equal(mixedReleaseBlockHash(collectionBlocks, prior), mixedReleaseBlockHash(previous, prior));
  assert.equal(lookupRevealCollectionBlock(selectRevealCollectionBlocks(collectionBlocks, prior), 'html', 1), null);
  assert.deepEqual(mixedAllocationCounts(mainnet), { preassignedCount: 1, totalCount: 2, ordinaryCount: 0, readyCount: 1, futureCount: 1 });
  const pkg = buildMixedReleasePackage({ ...release, definition: mainnet });
  const decoded = decodeRevealCatalogPackage(pkg, revealCatalogPackageHash(pkg));
  assert.deepEqual(decoded.targetCatalog, targetCatalog);
  assert.equal(lookupRevealCollectionBlock(decoded.blocks, 'html', 2), 'DriFPS');
  assert.deepEqual(mixedCatalogChanges(predecessor, targetCatalog, decoded.blocks, decoded.artists), {
    addedByFamily: { paintings: 0, videos: 0, '3d': 0, animated: 0, html: 2 },
    mediaFilesAdded: { png: 2, html: 2 }, paintingAlternatesAdded: 0,
    blocks: [{ family: 'html', collectionBlock: 'DriFPS', added: 2, credits: [{ artists: ['new art program'], count: 2 }] }],
    artistMappingSha256: decoded.artists.sha256,
  });
  const wrong = structuredClone(pkg);
  delete wrong.collectionBlocks.catalogs[0].counts.html;
  assert.throws(() => decodeRevealCatalogPackage(wrong, revealCatalogPackageHash(wrong)), /collection blocks/);
  const missing = structuredClone(pkg);
  delete missing.artists.source.DriFPS;
  assert.throws(() => decodeRevealCatalogPackage(missing, revealCatalogPackageHash(missing)), /Missing 111k mainnet artist credits/);
});

test('mixed preflight checks both HTML companions and traits even for poster-only exports', async () => {
  const checked = new Set<string>();
  const verify = (mime = 'text/html; charset=utf-8', status = 200, headers = {}) => preflightMixedMedia(mainnet, targetCatalog, async input => {
    const path = String(input).replace('https://cdn.lil.org/nft/111k/html/', '');
    checked.add(path);
    if (path.endsWith('.json')) return Response.json({ 'collection block': 'DriFPS', attributes: [] });
    const scene = path.endsWith('.html');
    return new Response('sample', { status: scene ? status : 200,
      headers: { 'Content-Type': scene ? mime : 'image/png', 'Access-Control-Allow-Origin': '*', ...headers } });
  }, undefined, collectionBlocks, predecessor);
  const result = await verify();
  assert.equal(result.mediaObjects, 4);
  assert.equal(result.traitSources, 2);
  assert.deepEqual([...checked].sort(), ['1.html', '1.png', '2.html', '2.png', 'json/v0/1.json', 'json/v0/2.json']);
  await assert.rejects(verify('text/plain'), /media failed.*\.html/);
  await assert.rejects(verify('text/html', 404), /media failed.*\.html/);
  await assert.rejects(verify('text/html', 200, { 'Content-Disposition': 'attachment' }), /inline display/);
  await assert.rejects(verify('text/html', 200, { 'X-Frame-Options': 'SAMEORIGIN' }), /inline display/);
  await assert.rejects(verify('text/html', 200, { 'Content-Security-Policy': "frame-ancestors 'self'" }), /frame-ancestors/);
});

test('HTML preflight respects each enforced frame policy on the shop and both VVV origins', async () => {
  const url = 'https://cdn.lil.org/nft/111k/html/1.html';
  const origins = ['https://mons.shop', 'https://vvv.so', 'https://www.vvv.so'];
  const seen: string[] = [];
  const check = (policy: string, type = 'text/html') => checkRevealMedia(url, [type], async (_, init) => {
    const origin = new Headers(init?.headers).get('Origin')!;
    seen.push(`${init?.method} ${origin}`);
    return new Response(init?.method === 'HEAD' ? null : 'sample', { headers: { 'Content-Type': type, 'Access-Control-Allow-Origin': origin,
      'Access-Control-Expose-Headers': 'Content-Security-Policy',
      'Content-Security-Policy': policy, 'Content-Security-Policy-Report-Only': "frame-ancestors 'none'" } });
  });
  await check("default-src 'none'; FRAME-ANCESTORS 'self' https://mons.shop:443 https://vvv.so/ https://*.vvv.so");
  assert.deepEqual(seen, origins.flatMap(origin => [`HEAD ${origin}`, `GET ${origin}`]));
  await check('frame-ancestors *, frame-ancestors https:; frame-ancestors none');
  await check("default-src 'none'");
  await check("frame-ancestors 'none'", 'image/png');
  await assert.rejects(check("frame-ancestors 'none'"), /frame-ancestors.*mons\.shop/);
  await assert.rejects(check('frame-ancestors; frame-ancestors *'), /frame-ancestors/);
  await assert.rejects(check('frame-ancestors https://mons.shop https://*.vvv.so'), /display on https:\/\/vvv\.so/);
  await assert.rejects(check('frame-ancestors *, frame-ancestors mons.shop vvv.so'), /display on https:\/\/www\.vvv\.so/);
  await assert.rejects(check('frame-ancestors https://mons.shop.example https://mons.shop:8080'), /frame-ancestors/);
  for (const method of ['GET', 'HEAD']) {
    await assert.rejects(checkRevealMedia(url, ['text/html'], async (_, init) => new Response('sample', {
      headers: { 'Content-Type': 'text/html', 'Access-Control-Allow-Origin': '*',
        ...(init?.method === method && { 'Content-Security-Policy': "frame-ancestors 'none'" }) },
    })), /frame-ancestors/);
  }
});

test('only enforced frame-ancestors overrides X-Frame-Options and attachments remain blocked', async () => {
  const url = 'https://cdn.lil.org/nft/111k/html/1.html';
  const allowed = 'frame-ancestors https://mons.shop https://vvv.so https://www.vvv.so';
  const verify = (policy: string, extra: Record<string, string> = {}) => checkRevealMedia(url, ['text/html'], async (_, init) =>
    new Response(init?.method === 'HEAD' ? null : 'sample', { headers: {
      'Content-Type': 'text/html', 'Access-Control-Allow-Origin': '*', 'X-Frame-Options': 'DENY',
      'Access-Control-Expose-Headers': 'Content-Security-Policy, X-Frame-Options',
      'Content-Security-Policy': policy, 'Content-Security-Policy-Report-Only': allowed, ...extra,
    } }));
  await verify(allowed);
  await verify("default-src 'self', " + allowed + ', frame-ancestors *', { 'X-Frame-Options': 'SAMEORIGIN' });
  await assert.rejects(verify(''), /inline display/);
  await assert.rejects(verify("default-src 'self'"), /inline display/);
  await assert.rejects(verify(allowed + ', frame-ancestors mons.shop vvv.so'), /frame-ancestors.*www\.vvv\.so/);
  await assert.rejects(verify(allowed, { 'Content-Disposition': 'attachment; filename="1.html"' }), /inline display/);
  await verify(allowed, { 'Access-Control-Expose-Headers': '*' });
  await verify(allowed, { 'Access-Control-Expose-Headers': 'ETag,content-security-policy, X-FRAME-OPTIONS' });
  await assert.rejects(verify(allowed, { 'Access-Control-Expose-Headers': 'X-Frame-Options' }), /must expose Content-Security-Policy/);
  await assert.rejects(verify(allowed, { 'Access-Control-Expose-Headers': 'Content-Security-Policy' }), /must expose X-Frame-Options/);
});
