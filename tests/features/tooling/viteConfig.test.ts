import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { JSDOM } from 'jsdom';
import { build, createServer, normalizePath, resolveConfig } from 'vite';
import { getBuildInfo } from '../../../src/lib/buildInfo.ts';
import { normalizeMonsApiOrigin } from '../../../src/lib/monsApiOrigin.ts';
import { CARD_NFT_2_COMMON_CARD_ID_VALUES } from '../../../shared/cardNft2CommonIds.ts';
import { preorderRoutes } from '../../../shared/api/preorders.ts';
import { createViteConfig, rewriteDependencyPublicRpcFallbacks } from '../../../vite.config.ts';

async function buildStorefront(t: TestContext, time: number) {
  const config = createViteConfig('production', process.cwd(), time);
  const result = await build({
    ...config, configFile: false, logLevel: 'silent', build: { ...config.build, write: false },
  });
  assert.ok(!Array.isArray(result) && 'output' in result);
  const html = result.output.find(item => item.fileName === 'index.html');
  assert.ok(html?.type === 'asset');
  const { window } = new JSDOM(String(html.source));
  t.after(() => window.close());
  const chunks = result.output.filter(item => item.type === 'chunk');
  return {
    chunks,
    label: getBuildInfo(window.document),
    scripts: new Map(chunks.map(chunk => [chunk.fileName, hash('sha256', chunk.code)])),
  };
}

test('production storefront builds', async t => {
  const time = new Date(2026, 0, 5, 12, 34, 56, 999).getTime();
  const first = await buildStorefront(t, time);

  await t.test('the catalog and public mint previews render independently of wallet and reveal code', () => {
    const { chunks } = first;
    const byName = new Map(chunks.map(chunk => [chunk.fileName, chunk]));
    function graph(entry?: string) {
      const imports = new Set(chunks.filter(chunk => chunk.isEntry || (entry && chunk.facadeModuleId?.endsWith(entry))));
      for (const chunk of imports) {
        for (const name of chunk.imports) {
          const imported = byName.get(name);
          if (imported) imports.add(imported);
        }
      }
      const modules = [...imports].flatMap(chunk => chunk.moduleIds);
      const bytes = [...imports].reduce((sum, chunk) => sum + gzipSync(chunk.code).length, 0);
      return { modules, bytes };
    }
    const catalog = graph();
    assert.ok(catalog.modules.some(id => id.endsWith('/components/DropsPanel.tsx')));
    assert.ok(!catalog.modules.some(id => id.endsWith('/lib/dropContent.ts')));
    assert.ok(!catalog.modules.some(id => id.includes('/node_modules/buffer/')));
    assert.ok(catalog.bytes < 130_000, `Catalog requires ${catalog.bytes} bytes of gzipped JavaScript`);
    const preview = graph('/shop/ui/PendingMintPanel.tsx');
    assert.ok(preview.modules.some(id => id.endsWith('/components/MintPanel.tsx')));
    assert.deepEqual(preview.modules.filter(id => id.includes('/@solana/') || id.endsWith('/App.tsx') ||
      id.endsWith('/lib/shopApi.ts') || id.includes('/three/') ||
      /\/lib\/(?:dropContent|interactiveCardPackReveal|ponchoDrifellaReveal)\.ts$/.test(id)), []);
    assert.ok(preview.bytes < 200_000, `Preview requires ${preview.bytes} bytes of gzipped JavaScript`);
    const artwork = graph('/components/NfcPage.tsx');
    assert.ok(artwork.modules.some(id => id.endsWith('/components/NfcTarotCard.tsx')));
    assert.deepEqual(artwork.modules.filter(id => id.includes('/@solana/') || id.includes('/@solana-mobile/') ||
      id.endsWith('/App.tsx') || id.endsWith('/useEthereumWallet.ts') || id.endsWith('/useTarotClaim.ts') ||
      id.endsWith('/TarotClaimRuntime.tsx')), []);
    assert.ok(artwork.bytes < 135_000, `NFC artwork requires ${artwork.bytes} bytes of gzipped JavaScript`);
    const shop = graph('/src/ShopRoute.tsx');
    for (const module of ['/wallet/WalletContext.tsx', '/hooks/useStripeCheckoutRecovery.ts', '/lib/boxMinter.ts',
      '/shop/purchase/useShopPurchaseActions.ts', '/shop/ui/ShopWalletControl.tsx', '/ethereum/useEthereumWallet.ts']) {
      assert.ok(shop.modules.some(id => id.endsWith(module)), `${module} must be ready with the shop`);
    }
    assert.deepEqual(shop.modules.filter(id => id.includes('/node_modules/qrcode/') || id.endsWith('/events/events.js') ||
      /\/components\/(?:NfcPage|NfcTarotCard|ClaimForm|ReceiptTransferForm)\.tsx$/.test(id)), []);
    assert.ok(chunks.some(chunk => chunk.isDynamicEntry && chunk.moduleIds.some(id => id.endsWith('/qrcode/lib/browser.js'))));
    assert.deepEqual(shop.modules.filter(id => id.includes('/three/') || id.endsWith('/useTarotClaim.ts') ||
      /\/(?:TarotClaimRuntime|MiNotePackViewer|ClearCardThreeViewer)\.tsx$/.test(id)), []);
    assert.deepEqual(shop.modules.filter(id => id.endsWith('/api/fulfillment.ts') ||
      id.endsWith('/shared/fulfillmentOrders.ts') || id.endsWith('/shared/addressRequirements.ts') ||
      id.endsWith('/shared/shipstationPackage.ts') || id.endsWith('/shared/shipstationCarriers.ts')), []);
    assert.ok(!shop.modules.some(id => id.endsWith('/components/DeliveryForm.tsx')));
    assert.ok(!shop.modules.some(id => id.endsWith('/shared/ethereum/checkout.ts')));
    const browserModules = chunks.flatMap(chunk => chunk.moduleIds);
    const operatorFiles = ['/shared/ethereum/abi.generated.ts', '/scripts/shared/nft111k.generated.ts',
      '/scripts/shared/dmxAbi.ts', '/onchain/ethereum/fixtures/dmx-interface.json', '/onchain/ethereum/scripts/dmx.generated.ts'];
    assert.deepEqual(browserModules.filter(id => operatorFiles.some(file => id.endsWith(file))), []);
    const bindings = '/shared/ethereum/nft111k.generated.ts';
    assert.ok(graph('/ethereum/Ethereum111kPage.tsx').modules.some(id => id.endsWith(bindings)));
    for (const startup of [shop, catalog, preview, artwork]) {
      assert.ok(!startup.modules.some(id => id.endsWith(bindings)));
    }
    assert.ok(browserModules.some(id => id.endsWith('/shared/api/tarot.ts')));
    assert.deepEqual(browserModules.filter(id => id.endsWith('/shared/ethereum/dmxSepoliaClaimFence.ts') ||
      id.endsWith('/releases/dmx-sale-sepolia-v1/reserved-ids.json')), []);
    const dmx = graph('/ethereum/DmxSaleRuntime.tsx');
    for (const module of ['/ethereum/dmxMint.ts', '/ethereum/useDmxPurchase.ts',
      '/ethereum/dmxPurchaseJournal.ts', '/shared/ethereum/dmxStripeOrders.ts']) {
      assert.ok(dmx.modules.some(id => id.endsWith(module)), module);
      assert.ok(!shop.modules.some(id => id.endsWith(module)), `${module} must stay out of shop startup`);
    }
    assert.deepEqual(dmx.modules.filter(id => id.endsWith('/components/DeliveryForm.tsx') ||
      id.endsWith('/shared/ethereum/tarot.ts') || id.endsWith('/ethereum/useEthereum111k.ts')), []);
    assert.ok(!shop.modules.some(id => id.endsWith('/shared/cardNft2CommonIds.json')));
    const headroom = 470_000 - shop.bytes;
    assert.ok(headroom >= 20 * 1024, `Shop startup requires ${shop.bytes} gzip bytes, leaving ${headroom} bytes`);
    for (const overlay of ['ShopRevealLayer', 'PonchoRevealOverlay', 'MiNotePackRevealOverlay', 'ClearCardRevealOverlay']) {
      const module = `/${overlay}.tsx`;
      assert.ok(shop.modules.some(id => id.endsWith(module)), `${overlay} must open without another import`);
      assert.ok(!preview.modules.some(id => id.endsWith(module)));
    }
  });

  await t.test('Mi Note preorder APIs and catalog stay out of every storefront chunk', () => {
    const modules = first.chunks.flatMap(chunk => chunk.moduleIds);
    assert.deepEqual(modules.filter(id => /\/shared\/(?:api\/)?preorder/i.test(id)), []);
    for (const { path } of Object.values(preorderRoutes)) {
      assert.ok(!first.chunks.some(chunk => chunk.code.includes(path)), `${path} must stay out of the storefront`);
    }
  });

  await t.test('changing only the build time updates the HTML label and preserves every JS chunk', async t => {
    const second = await buildStorefront(t, time + 60_000);
    assert.equal(first.label, 'build mon 12:34');
    assert.equal(second.label, 'build mon 12:35');
    assert.deepEqual(second.scripts, first.scripts);
  });
});

test('production card data preserves every common ID in the original order', async () => {
  const result = await build({
    ...createViteConfig('production'),
    configFile: false, logLevel: 'silent',
    build: { write: false, lib: { entry: join(process.cwd(), 'shared/cardNft2CommonIds.ts'), formats: ['es'] } },
  });
  const output = Array.isArray(result) ? result[0] : result;
  assert.ok('output' in output);
  const entry = output.output.find(chunk => chunk.type === 'chunk' && chunk.isEntry);
  assert.ok(entry?.type === 'chunk');
  const bundled = await import('data:text/javascript;base64,' + Buffer.from(entry.code).toString('base64'));
  assert.deepEqual(bundled.CARD_NFT_2_COMMON_CARD_ID_VALUES, CARD_NFT_2_COMMON_CARD_ID_VALUES);
  assert.ok(Object.isFrozen(bundled.CARD_NFT_2_COMMON_CARD_ID_VALUES));
});

test('private operator files are denied alongside Vite default sensitive files', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mons-vite-private-'));
  let server: Awaited<ReturnType<typeof createServer>> | undefined;
  t.after(async () => {
    await server?.close();
    await rm(root, { recursive: true, force: true });
  });
  const config = createViteConfig('test', root);
  const defaults = await resolveConfig({ configFile: false, envDir: false, logLevel: 'silent' }, 'serve', 'test');
  for (const pattern of defaults.server.fs.deny) assert.ok(config.server?.fs?.deny?.includes(pattern));
  assert.ok(config.server?.fs?.deny?.includes('**/.operations/**'));
  const privateContent = 'synthetic-private-operator-data';
  const privateFiles = ['.operations/private/nfc.csv', '.env', '.env.local', 'private.pem', '.npmrc', '.yarnrc.yml', '.git/config',
    'cloud/workers/api/.dev.vars', 'cloud/workers/api/.dev.vars.development', 'cloud/workers/api/.cloudflare/state/v3/local.sqlite',
    'cloud/workers/api/.wrangler/state/v3/local.sqlite'];
  for (const name of privateFiles) {
    const filename = join(root, name);
    await mkdir(dirname(filename), { recursive: true });
    await writeFile(filename, privateContent);
  }
  await writeFile(join(root, 'ordinary.txt'), 'ordinary public file');
  server = await createServer({
    ...config, root, publicDir: false, configFile: false, envDir: false,
    cacheDir: join(root, 'vite-cache'), logLevel: 'silent', appType: 'custom',
    server: { ...config.server, host: '127.0.0.1', port: 0, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [], entries: [] },
  });
  await server.listen();
  const address = server.httpServer?.address();
  assert.ok(address && typeof address === 'object');
  const origin = `http://127.0.0.1:${address.port}`;
  assert.equal(await (await fetch(`${origin}/ordinary.txt`)).text(), 'ordinary public file');
  for (const name of privateFiles) {
    for (const pathname of [`/${name}`, `/@fs/${normalizePath(join(root, name))}`]) {
      for (const query of ['', '?raw']) {
        const response = await fetch(origin + pathname + query);
        assert.equal(response.status, 403, pathname + query);
        assert.ok(!(await response.text()).includes(privateContent));
      }
    }
  }
});

test('the NFC document head saves the scan and scrubs its URL before the app loads', async t => {
  const server = await createServer({
    ...createViteConfig('test'), configFile: false, cacheDir: '.cache/vite-tests', logLevel: 'silent',
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [], entries: [] },
  });
  t.after(() => server.close());
  const template = await readFile(new URL('../../../index.html', import.meta.url), 'utf8');
  const html = await server.transformIndexHtml('/nfc', template);
  const code = '00000000-0000-4000-8000-000000000001';
  const { window } = new JSDOM(html.split('</head>')[0], {
    url: `https://shop.example/nfc?code=${code}&tokenId=10&testnet=true#card`, runScripts: 'dangerously',
  });
  t.after(() => window.close());
  assert.equal(getBuildInfo(window.document), 'local dev');
  assert.equal(window.location.href, 'https://shop.example/nfc?tokenId=10&testnet=true#card');
  assert.equal(window.localStorage.getItem('mons.shop.tarot.claim:sepolia:10'), code);
});

test('dependency RPC fallbacks use the same configured mons API origin', () => {
  const apiOrigin = normalizeMonsApiOrigin('https://candidate-api.example/');
  assert.equal(normalizeMonsApiOrigin(undefined), 'https://api.mons.shop');
  const source = [
    'https://api.mainnet-beta.solana.com/',
    'http://api.mainnet-beta.solana.com',
    'https://api.devnet.solana.com/',
    'http://api.devnet.solana.com',
  ].join(' ');
  const transformed = rewriteDependencyPublicRpcFallbacks(source, '/repo/node_modules/solana/index.js', apiOrigin);

  assert.equal(
    transformed,
    [
      'https://candidate-api.example/rpc/mainnet-beta',
      'https://candidate-api.example/rpc/mainnet-beta',
      'https://candidate-api.example/rpc/devnet',
      'https://candidate-api.example/rpc/devnet',
    ].join(' '),
  );
});

test('dependency RPC fallback rewriting never invents an unsupported testnet route', () => {
  const source = 'https://api.testnet.solana.com http://api.testnet.solana.com/';
  assert.equal(
    rewriteDependencyPublicRpcFallbacks(source, '/repo/node_modules/solana/index.js', normalizeMonsApiOrigin(undefined)),
    undefined,
  );
});

test('dependency RPC fallback rewriting does not touch application source', () => {
  const source = 'https://api.mainnet-beta.solana.com/';
  assert.equal(rewriteDependencyPublicRpcFallbacks(source, '/repo/src/app.ts', normalizeMonsApiOrigin(undefined)), undefined);
});
