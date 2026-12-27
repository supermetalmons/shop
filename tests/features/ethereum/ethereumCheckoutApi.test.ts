import assert from 'node:assert/strict';
import test, { afterEach, beforeEach } from 'node:test';
import { checkoutReturnUrl, normalizeCheckoutState, type EthereumCheckoutCreateRequest, type EthereumCheckoutStatusResponse } from '../../../shared/ethereum/checkout.ts';
import { resolveEthereum111kConfig } from '../../../shared/ethereum/config.ts';
import { ethereumAssetId } from '../../../shared/ethereum/protocol.ts';
import { checkoutApi } from '../../../src/checkout/api.ts';
import { ethereumApi } from '../../../src/ethereum/api.ts';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';
import { mockMethod } from '../../helpers/mockMethod.ts';

const checkoutId = '11111111-1111-4111-8111-111111111111';
const crateTokenId = '111112';
const config = resolveEthereum111kConfig({ contractAddress: '0x3333333333333333333333333333333333333333' });
let dom: ReturnType<typeof setupFrontendDom>['dom'];

beforeEach(() => { ({ dom } = setupFrontendDom()); });
afterEach(() => { dom.window.close(); });

function snapshot(state: string, callbackUrl = 'https://vvv.so/callback'): EthereumCheckoutStatusResponse {
  return {
    checkoutId, dropId: '111k_devnet', chainId: config.chainId, contractAddress: config.contractAddress!, config,
    tokenIds: [crateTokenId], items: [{ id: ethereumAssetId(config.chainId, config.contractAddress!, crateTokenId), chainId: config.chainId,
      contractAddress: config.contractAddress!, owner: '0x1111111111111111111111111111111111111111', tokenId: crateTokenId,
      kind: 'crate', displayId: 1, name: 'Crate #1', image: 'data:image/svg+xml,%3Csvg%2F%3E' }],
    unavailableTokenIds: [], wallet: null, status: 'ready', orderId: null, transactionHash: null, confirmations: 0,
    requiredConfirmations: config.confirmationBlocks, quoteExpiresAtMs: null, attempt: null,
    returnUrl: checkoutReturnUrl({ callbackUrl, checkoutId, state,
      result: 'canceled', chainId: config.chainId }),
  };
}

test('Ethereum reads preserve query parameters in browsers without URLSearchParams.size', async t => {
  const paths: string[] = [];
  const checkout = snapshot('');
  const address = checkout.items[0].owner;
  let payload: unknown = checkout;
  t.mock.getter(URLSearchParams.prototype, 'size', () => undefined);
  mockMethod(t, globalThis, 'fetch', async input => {
    const url = new URL(String(input));
    paths.push(url.href.slice(url.origin.length));
    return Response.json(payload);
  });
  await checkoutApi.status(checkoutId);
  payload = { items: [], nextCursor: null, observedBlock: 1 };
  await ethereumApi.inventory(config, address, 'page+2');
  payload = { orders: [] };
  await ethereumApi.shipments({ address, token: 'session', chainId: config.chainId, dropId: config.dropId, expiresAtMs: 123456000 });
  assert.deepEqual(paths, [
    `/ethereum/111k/checkout/status?checkoutId=${checkoutId}`,
    `/ethereum/111k/inventory?owner=${address}&cursor=page%2B2`,
    '/ethereum/shipments',
  ]);
});

for (const operation of ['create', 'status'] as const) {
  const request = (state = '', callbackUrl = 'https://vvv.so/callback', tokenIds = [crateTokenId]) => operation === 'create'
    ? checkoutApi.create({ requestId: checkoutId, dropId: '111k_devnet', tokenIds, callbackUrl, state })
    : checkoutApi.status(checkoutId);

  test(`checkout ${operation} preserves the maximum accepted Unicode state`, async context => {
    const state = '漢'.repeat(512);
    assert.equal(normalizeCheckoutState(state), state);
    const response = snapshot(state);
    assert.ok(response.returnUrl!.length > 4096);
    context.mock.method(globalThis, 'fetch', async () => Response.json(response));
    const checkout = await request(state);
    assert.equal(checkout.returnUrl, response.returnUrl);
    assert.equal(new URL(checkout.returnUrl!).searchParams.get('state'), state);
  });

  test(`checkout ${operation} rejects oversized return URLs`, async context => {
    const response = snapshot('a'.repeat(8192));
    assert.ok(response.returnUrl!.length > 8192);
    context.mock.method(globalThis, 'fetch', async () => Response.json(response));
    await assert.rejects(request(), /invalid response/);
  });

  test(`checkout ${operation} accepts return paths on both VVV origins`, async context => {
    let response = snapshot('opaque');
    context.mock.method(globalThis, 'fetch', async () => Response.json(response));
    for (const host of ['vvv.so', 'www.vvv.so']) {
      const callbackUrl = `https://${host}/111k-sepolia-test/floor`;
      response = snapshot('opaque', callbackUrl);
      const checkout = await request('opaque', callbackUrl);
      assert.equal(checkout.returnUrl, response.returnUrl);
      assert.equal(new URL(checkout.returnUrl!).searchParams.get('state'), 'opaque');
    }
  });

  test(`checkout ${operation} preserves HTTPS item images and editable metadata`, async context => {
    const response = snapshot('');
    Object.assign(response.items[0], { name: 'Updated crate #1', description: '',
      image: 'https://future-cdn.example/crate.webp', attributes: [{ trait_type: 'type', value: 'crate' }] });
    context.mock.method(globalThis, 'fetch', async () => Response.json(response));
    assert.deepEqual((await request()).items, response.items);
    response.items[0].image = 'https://user@future-cdn.example/crate.webp';
    await assert.rejects(request(), /invalid response/);
  });

  test(`checkout ${operation} accepts relics but rejects relic receipts`, async context => {
    const response = snapshot('');
    response.tokenIds = ['117189'];
    Object.assign(response.items[0], { id: ethereumAssetId(config.chainId, config.contractAddress!, '117189'),
      tokenId: '117189', kind: 'relic', displayId: 18, name: 'Relic #18',
      image: 'https://cdn.lil.org/nft/111k/relics/18.png' });
    context.mock.method(globalThis, 'fetch', async () => Response.json(response));
    assert.deepEqual((await request('', undefined, response.tokenIds)).items, response.items);
    response.tokenIds = ['3000018'];
    Object.assign(response.items[0], { id: ethereumAssetId(config.chainId, config.contractAddress!, '3000018'),
      tokenId: '3000018', kind: 'relic_receipt', name: 'Relic Receipt #18' });
    await assert.rejects(request('', undefined, response.tokenIds), /invalid response/);
  });

  test(`checkout ${operation} still rejects unsafe callbacks`, async context => {
    let response = snapshot('opaque');
    context.mock.method(globalThis, 'fetch', async () => Response.json(response));
    for (const callback of ['https://evil.example/callback', 'https://user@vvv.so/callback',
      'https://vvv.so:8443/callback', 'https://other.vvv.so/111k', 'https://vvv.so/callback#fragment',
      'http://www.vvv.so/111k', 'https://www.vvv.so.evil.example/111k', 'https://user@www.vvv.so/111k',
      'https://www.vvv.so:8443/111k', 'https://www.vvv.so/111k#fragment']) {
      response = snapshot('opaque');
      const url = new URL(callback);
      url.search = new URL(response.returnUrl!).search;
      response.returnUrl = url.href;
      await assert.rejects(request(), /not allowed/, callback);
    }
  });
}

test('checkout status rejects callback paths that exceed the original limit even before encoding', async t => {
  const response = snapshot('', 'https://vvv.so/' + 'a'.repeat(2034));
  t.mock.method(globalThis, 'fetch', async () => Response.json(response));
  await assert.rejects(checkoutApi.status(checkoutId), /invalid response/);
});

test('only saved production checkouts can return to the other Mons hostname', async t => {
  const callbackUrl = 'https://www.mons.shop/111k_devnet';
  let response = snapshot('opaque', callbackUrl);
  t.mock.method(globalThis, 'fetch', async () => Response.json(response));
  assert.deepEqual(await checkoutApi.status(checkoutId), response);
  await assert.rejects(checkoutApi.create({
    requestId: checkoutId, dropId: '111k_devnet', tokenIds: [crateTokenId], state: 'opaque', callbackUrl,
  }), /not allowed/);
  for (const candidate of ['https://www.mons.shop/other', 'https://www.mons.shop:8443/111k_devnet',
    'http://localhost:5173/111k_devnet', 'https://candidate-mons-shop.lil-org.workers.dev/111k_devnet']) {
    response = snapshot('opaque', candidate);
    await assert.rejects(checkoutApi.status(checkoutId), /not allowed/);
  }
});

test('checkout creation matches the complete selection, callback path and state, with a local legacy fallback', async t => {
  let response = snapshot('opaque');
  t.mock.method(globalThis, 'fetch', async () => Response.json(response));
  const body: EthereumCheckoutCreateRequest = { requestId: checkoutId, dropId: '111k_devnet', tokenIds: [crateTokenId],
    callbackUrl: 'https://vvv.so/callback', state: 'opaque' };
  const create = (patch: Partial<typeof body> = {}) => checkoutApi.create({ ...body, ...patch });
  await assert.rejects(create({ callbackUrl: undefined }), /invalid response/);
  await assert.rejects(create({ state: undefined }), /invalid response/);
  response = snapshot('opaque', 'https://vvv.so/other');
  await assert.rejects(create(), /invalid response/);
  response = { ...snapshot('opaque'), tokenIds: [crateTokenId, '111113'], unavailableTokenIds: ['111113'] };
  await assert.rejects(create(), /invalid response/);
  response = snapshot('', 'https://mons.shop/111k_devnet');
  const defaults = { callbackUrl: undefined, state: undefined };
  assert.equal((await create(defaults)).returnUrl, response.returnUrl);
  const legacy = response.returnUrl;
  delete response.returnUrl;
  assert.equal((await create(defaults)).returnUrl, legacy);
});

test('checkout submission only allows a wallet send for its own newly started attempt', async t => {
  const wallet = '0x1111111111111111111111111111111111111111';
  const session = { address: wallet, token: 'session', chainId: config.chainId, dropId: config.dropId, expiresAtMs: 123456000 };
  const attemptId = '22222222-2222-4222-8222-222222222222';
  const start = { checkoutId, attemptId, action: 'start', quoteDeadline: 123456 } as const;
  const checkout: EthereumCheckoutStatusResponse = {
    ...snapshot(''), status: 'submitting', wallet, orderId: 10, quoteExpiresAtMs: start.quoteDeadline * 1000,
    attempt: { attemptId, status: 'started', transactionHash: null },
    returnUrl: checkoutReturnUrl({ callbackUrl: 'https://vvv.so/callback', checkoutId, chainId: config.chainId, result: 'pending' }),
  };
  t.mock.method(globalThis, 'fetch', async () => Response.json({ checkout, canSend: true }));
  assert.equal((await checkoutApi.submission(start, session)).canSend, true);
  await assert.rejects(checkoutApi.submission({ ...start, attemptId: checkoutId }, session), /invalid response/);
  await assert.rejects(checkoutApi.submission({ ...start, quoteDeadline: 123455 }, session), /invalid response/);
  await assert.rejects(checkoutApi.submission({ checkoutId, attemptId, action: 'reject' }, session), /invalid response/);
  await assert.rejects(checkoutApi.submission(start, { ...session, address: config.contractAddress! }), /invalid response/);
});
