import type { Hex } from 'viem';
import assert from 'node:assert/strict';
import test, { afterEach, beforeEach, mock } from 'node:test';
import { createElement } from 'react';
import type { AuthenticationResponseJSON } from '@simplewebauthn/browser';
import { passkeySequenceReviewDigest, passkeySafeTransfer } from '../../../shared/passkeySafe.ts';
import { tarotReceiptTokenId } from '../../../shared/ethereum/tarot.ts';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';

let browser = setupFrontendDom();
const { act, render, fireEvent, cleanup, waitFor, within } = await import('@testing-library/react');
const { passkeyApi } = await import('../../../src/passkeys/client.ts');
const { default: WalletPage } = await import('../../../src/passkeys/WalletPage.tsx');
const { resolveAppRoute } = await import('../../../src/routes.ts');
const wallet = { address: '0x1111111111111111111111111111111111111111', chainId: 11155111 } as const;
const recipient = '0x2222222222222222222222222222222222222222';
const collection = '0x3333333333333333333333333333333333333333';
const challengeId = '00000000-0000-4000-8000-000000000001';
const hash = '0x' + 'a'.repeat(64);
const options = { challenge: '', userVerification: 'required' } as const;
const card = { collection, tokenId: 6, kind: 'card' } as const;
const receipt = { collection, tokenId: tarotReceiptTokenId(6), kind: 'receipt' } as const;
const session = { wallet, credentialId: 'synced-id' };

const readOpenTransfers = passkeyApi.openTransfers;
beforeEach(() => {
  mock.method(passkeyApi, 'openTransfers', async () => ({tickets:[], nextCursor:null}));
  browser.dom.window.close();
  browser = setupFrontendDom();
  Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
  Object.defineProperty(window, 'PublicKeyCredential', { configurable: true, value: class {} });
  Object.defineProperty(navigator, 'credentials', { configurable: true, value: { create() {}, get() {} } });
});
afterEach(() => { cleanup(); mock.restoreAll(); });

test('wallet opens directly, logs in from a new browser, and sends a receipt independently of the card', async t => {
  assert.equal(resolveAppRoute({ pathname: '/wallet/' }).kind, 'passkey-wallet');
  t.mock.method(passkeyApi, 'session', async () => null);
  t.mock.method(passkeyApi, 'login', async () => session);
  let sent = false;
  const inventory = t.mock.method(passkeyApi, 'inventory', async () => ({ collection, assets: sent ? [card] : [card, receipt] }));
  const prepare = t.mock.method(passkeyApi, 'prepare', async () => ({ wallet, collection, tokenId: receipt.tokenId, recipient, nonce: '0', challengeId, digestVersion: 2 as const, reviewVersion: 2 as const, options }));
  const approve = t.mock.method(passkeyApi, 'approve', async () => ({} as AuthenticationResponseJSON));
  t.mock.method(passkeyApi, 'status', async () => ({ operationId: challengeId, state: 'prepared' as const, transactionHash: null }));
  const submit = t.mock.method(passkeyApi, 'submit', async () => {
    sent = true;
    return { operationId: challengeId, state: 'confirmed' as const, transactionHash: hash };
  });
  const logout = t.mock.method(passkeyApi, 'logout', async () => {});
  const view = render(createElement(WalletPage));
  fireEvent.click(await view.findByRole('button', { name: 'Use an existing passkey' }));
  fireEvent.click(await view.findByRole('button', { name: 'Send NFC Card Receipt #6' }));
  fireEvent.change(view.getByLabelText('Recipient’s Ethereum address'), { target: { value: wallet.address } });
  fireEvent.click(view.getByRole('button', { name: 'Review transfer' }));
  assert.match(view.getByRole('alert').textContent ?? '', /different/);
  fireEvent.change(view.getByLabelText('Recipient’s Ethereum address'), { target: { value: recipient } });
  fireEvent.click(view.getByRole('button', { name: 'Review transfer' }));
  assert.ok(view.getByText('NFC Card Receipt #6 · Token ' + receipt.tokenId));
  assert.ok(view.getByText(recipient));
  assert.equal(approve.mock.callCount(), 0);
  fireEvent.click(view.getByRole('button', { name: 'Confirm with passkey' }));
  const link = await view.findByRole('link', { name: 'View transaction' });
  assert.equal(link.getAttribute('href'), 'https://sepolia.etherscan.io/tx/' + hash);
  await waitFor(() => assert.ok(!view.queryByRole('button', { name: 'Send NFC Card Receipt #6' })));
  assert.ok(view.getByRole('button', { name: 'Send Mutating Card #6' }));
  assert.deepEqual(prepare.mock.calls[0].arguments.slice(0, 4), [wallet, collection, receipt.tokenId, recipient]);
  assert.equal(submit.mock.callCount(), 1);
  assert.equal(approve.mock.callCount(), 1);
  assert.equal(inventory.mock.callCount(), 2);
  fireEvent.click(view.getByRole('button', { name: 'Sign out' }));
  await view.findByRole('button', { name: 'Use an existing passkey' });
  assert.equal(logout.mock.callCount(), 1);
});

test('reload resumes an accepted transfer by its operation ID without another signing prompt', async t => {
  const key = 'mons.shop.passkey.transfer:11155111:' + wallet.address + ':' + challengeId;
  window.localStorage.setItem(key, JSON.stringify({ operationId: challengeId, asset: { tokenId: receipt.tokenId, kind: 'receipt' }, recipient }));
  t.mock.method(passkeyApi, 'session', async () => session);
  t.mock.method(passkeyApi, 'inventory', async () => ({ collection, assets: [card] }));
  const status = t.mock.method(passkeyApi, 'status', async () => ({ operationId: challengeId, state: 'confirmed' as const, transactionHash: hash }));
  const approve = t.mock.method(passkeyApi, 'approve');
  const submit = t.mock.method(passkeyApi, 'submit');
  const view = render(createElement(WalletPage));
  await view.findByRole('link', { name: 'View transaction' });
  assert.deepEqual(status.mock.calls[0].arguments.slice(0, 2), [challengeId, wallet]);
  assert.equal(approve.mock.callCount(), 0);
  assert.equal(submit.mock.callCount(), 0);
  assert.equal(window.localStorage.getItem(key), null);
});

test('the signing challenge commits to the exact NFT, recipient, network, wallet, collection and Safe nonce', async t => {
  const nonce = '7';
  const digest = passkeySafeTransfer(wallet.address, collection, receipt.tokenId, recipient, nonce, challengeId).transfer.hash;
  const altered = passkeySafeTransfer(wallet.address, collection, card.tokenId, recipient, nonce, challengeId).transfer.hash;
  let challenge = Buffer.from(altered.slice(2), 'hex').toString('base64url');
  const post = t.mock.method(globalThis, 'fetch', async () => Response.json({
    wallet, collection, tokenId: receipt.tokenId, recipient, nonce, challengeId, digestVersion: 2, reviewVersion: 2, options: { challenge, userVerification: 'required' },
  }));
  const signal = new AbortController().signal;
  await assert.rejects(passkeyApi.prepare(wallet, collection, receipt.tokenId, recipient, signal), /verify the wallet response/);
  const otherId = '11111111-1111-4111-8111-111111111111';
  for (const intentId of [otherId, undefined]) {
    const reused = passkeySafeTransfer(wallet.address, collection, receipt.tokenId, recipient, nonce, intentId).transfer.hash;
    challenge = Buffer.from(reused.slice(2), 'hex').toString('base64url');
    await assert.rejects(passkeyApi.prepare(wallet, collection, receipt.tokenId, recipient, signal), /verify the wallet response/);
  }
  challenge = Buffer.from(digest.slice(2), 'hex').toString('base64url');
  const checked = await passkeyApi.prepare(wallet, collection, receipt.tokenId, recipient, signal);
  assert.equal(checked.options.challenge, challenge);
  const [url, init] = post.mock.calls.at(-1)!.arguments as unknown as [string, RequestInit];
  assert.equal(url, '/api/passkeys/transfer/prepare');
  assert.equal(init.credentials, 'same-origin');
  assert.deepEqual(JSON.parse(init.body as string), { expectedWallet: wallet.address, tokenId: receipt.tokenId, recipient, collection, digestVersion: 2, reviewVersion: 2 });
});

test('wallet inventory continues through empty pages after a user transfers all items on a page', async t => {
  const pages: unknown[] = [{ wallet, collection, assets: [], nextCursor: 17 }, { wallet, collection, assets: [card, receipt], nextCursor: null }];
  const post = t.mock.method(globalThis, 'fetch', async () => Response.json(pages.shift()));
  const result = await passkeyApi.inventory(wallet, new AbortController().signal);
  assert.deepEqual(result.assets, [card, receipt]);
  assert.deepEqual(JSON.parse((post.mock.calls[1].arguments as unknown as [string, RequestInit])[1].body as string), { cursor: 17 });
});

for (const cancel of [false, true]) test(`inventory keeps the same wallet and cursor during a rate-limit pause (cancel=${cancel})`, async t => {
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 2_000_000_000_000});
  const cursor = {collection, tokenId: card.tokenId};
  const requests: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: RequestInfo | URL, init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body)));
    if (requests.length === 1) return Response.json({wallet, collection, assets: [card], nextCursor: cursor});
    if (requests.length === 2) return Response.json({}, {status: 429, headers: {'Retry-After': '90'}});
    return Response.json({wallet, collection, assets: [receipt], nextCursor: null});
  });
  const controller = new AbortController();
  const result = passkeyApi.inventory(wallet, controller.signal);
  await act(async () => undefined);
  const firstPage = {allCollections: true, expectedWallet: wallet.address};
  const secondPage = {...firstPage, cursor};
  assert.deepEqual(requests, [firstPage, secondPage]);
  await act(async () => t.mock.timers.tick(89_999));
  assert.equal(requests.length, 2);
  if (cancel) {
    controller.abort();
    await assert.rejects(result, error => error === controller.signal.reason);
    await act(async () => t.mock.timers.tick(90_000));
    assert.equal(requests.length, 2);
  } else {
    await act(async () => t.mock.timers.tick(1));
    assert.deepEqual((await result).assets, [card, receipt]);
    assert.deepEqual(requests, [firstPage, secondPage, secondPage]);
  }
});

test('inventory and transfer preserve duplicate IDs across current and historical collections', async t => {
  const historical = '0x4444444444444444444444444444444444444444';
  const cursor = { collection, tokenId: card.tokenId };
  const next = { ...card, collection: historical };
  const pages = [{ wallet, collection, assets: [card], nextCursor: cursor }, { wallet, collection, assets: [next], nextCursor: null }];
  const fetchPage = t.mock.method(globalThis, 'fetch', async () => Response.json(pages.shift()));
  const inventory = await passkeyApi.inventory(wallet, new AbortController().signal);
  assert.deepEqual(inventory.assets, [card, next]);
  const query = (index: number) => JSON.parse((fetchPage.mock.calls[index].arguments as unknown as [string, RequestInit])[1].body as string);
  assert.deepEqual(query(0), { allCollections: true, expectedWallet: wallet.address });
  assert.deepEqual(query(1), { allCollections: true, expectedWallet: wallet.address, cursor });
  t.mock.method(passkeyApi, 'session', async () => session);
  t.mock.method(passkeyApi, 'inventory', async () => inventory);
  const prepare = t.mock.method(passkeyApi, 'prepare', async () => { throw new Error('End before passkey prompt'); });
  const view = render(createElement(WalletPage));
  const old = await view.findByRole('button', { name: 'Send Mutating Card #6 from ' + historical });
  assert.ok(view.getByRole('button', { name: 'Send Mutating Card #6 from ' + collection }));
  assert.ok(within(old.closest('li')!).getByText('Collection ' + historical));
  fireEvent.click(old);
  fireEvent.change(view.getByLabelText('Recipient’s Ethereum address'), { target: { value: recipient } });
  fireEvent.click(view.getByRole('button', { name: 'Review transfer' }));
  assert.ok(view.getByText(historical));
  fireEvent.click(view.getByRole('button', { name: 'Confirm with passkey' }));
  await view.findByRole('alert');
  assert.deepEqual(prepare.mock.calls[0].arguments.slice(0, 4), [wallet, historical, card.tokenId, recipient]);
});

for (const [statusCode, kind, forget] of [
  [404, undefined, false], [503, undefined, false], [409, 'passkey-wallet-changed', false], [404, 'passkey-transfer-not-found', true],
] as const) test('transfer tracking honors scoped error ' + statusCode + ' ' + kind, async t => {
  const key = 'mons.shop.passkey.transfer:11155111:' + wallet.address + ':' + challengeId;
  window.localStorage.setItem(key, JSON.stringify({ operationId: challengeId, asset: card, recipient }));
  t.mock.method(passkeyApi, 'session', async () => session);
  t.mock.method(passkeyApi, 'inventory', async () => ({ collection, assets: [card] }));
  const post = t.mock.method(globalThis, 'fetch', async () => Response.json({ error: { message: 'Service response', details: { kind } } }, { status: statusCode }));
  const view = render(createElement(WalletPage));
  if (kind === 'passkey-wallet-changed') await view.findByRole('button', { name: 'Use an existing passkey' });
  else await view.findByRole('alert');
  const [url, options] = post.mock.calls[0].arguments as unknown as [string, RequestInit];
  assert.equal(url, '/api/passkeys/transfer/status');
  assert.deepEqual(JSON.parse(options.body as string), { expectedWallet: wallet.address, operationId: challengeId });
  assert.equal(window.localStorage.getItem(key) === null, forget);
});

test('a transfer requiring sponsor intervention remains trackable', async t => {
  const key = 'mons.shop.passkey.transfer:11155111:' + wallet.address + ':' + challengeId;
  window.localStorage.setItem(key, JSON.stringify({ operationId: challengeId, asset: card, recipient }));
  t.mock.method(passkeyApi, 'session', async () => session);
  t.mock.method(passkeyApi, 'inventory', async () => ({ collection, assets: [card] }));
  const error = 'The sponsor transaction needs attention.';
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    operationId: challengeId, state: 'recovery-required', error, transactionHash: hash.replace('0x', '0X'),
  }));
  const view = render(createElement(WalletPage));
  await view.findByText(error);
  assert.ok(window.localStorage.getItem(key));
  const link = view.getByRole('link', { name: 'View transaction' });
  assert.equal(link.getAttribute('href'), 'https://sepolia.etherscan.io/tx/' + hash);
  assert.ok(!view.queryByRole('button', { name: 'Retry submission' }));
});

test('wallet can read a legacy API response and an unscoped fallback cannot delete a ticket', async t => {
  const unsupported = () => Response.json({ error: { code: 'invalid-argument' } }, { status: 400 });
  const remaining = [unsupported(), Response.json({ wallet, collection, assets: [{ kind: 'card', tokenId: 6 }], nextCursor: null }),
    unsupported(), Response.json({ error: { code: 'not-found', details: { kind: 'passkey-transfer-not-found' } } }, { status: 404 })];
  const post = t.mock.method(globalThis, 'fetch', async () => remaining.shift()!);
  const signal = new AbortController().signal;
  const held = await passkeyApi.inventory(wallet, signal);
  assert.deepEqual(held.assets, [card]);
  assert.deepEqual(JSON.parse((post.mock.calls[1].arguments as unknown as [string, RequestInit])[1].body as string), {});
  await assert.rejects(passkeyApi.status(challengeId, wallet, signal), { status: 404, kind: undefined });
});

test('an explicitly identified historical holding remains available while there is no current collection', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ wallet, collection: null, assets: [card], nextCursor: null }));
  const held = await passkeyApi.inventory(wallet, new AbortController().signal);
  assert.deepEqual(held, { collection: null, assets: [card] });
});

for (const fallback of [true,false]) test(`a fresh wallet session finds an open transfer during an inventory outage (session storage available=${fallback})`, async t => {
  const key = 'mons.shop.passkey.transfer:11155111:' + wallet.address + ':' + challengeId;
  const prototype = Object.getPrototypeOf(window.localStorage) as Storage;
  const write = prototype.setItem;
  t.mock.method(prototype, 'setItem', function(this: Storage, name: string, value: string) {
    if (this === window.localStorage) throw new Error('Storage unavailable');
    if (fallback) write.call(this, name, value);
  });
  t.mock.method(passkeyApi, 'session', async () => session);
  let sent = false;
  const ticket = {operationId:challengeId, asset:card, recipient};
  t.mock.method(passkeyApi, 'inventory', async () => {
    if (sent) throw new Error('Ownership RPC unavailable');
    return { collection, assets: [card] };
  });
  t.mock.method(passkeyApi, 'openTransfers', async () => ({tickets:sent ? [ticket] : [], nextCursor:null}));
  t.mock.method(passkeyApi, 'prepare', async () => ({ wallet, collection, tokenId: card.tokenId, recipient, nonce: '0', challengeId,
    digestVersion: 2 as const, reviewVersion: 2 as const, options }));
  const approval = t.mock.method(passkeyApi, 'approve', async () => ({} as AuthenticationResponseJSON));
  const submit = t.mock.method(passkeyApi, 'submit', async () => {
    sent = true;
    throw new TypeError('Connection interrupted');
  });
  let settled = false;
  t.mock.method(passkeyApi, 'status', async () => ({
    operationId:challengeId, state:settled ? 'confirmed' as const : 'pending' as const, transactionHash:hash,
  }));
  const view = render(createElement(WalletPage));
  fireEvent.click(await view.findByRole('button', { name: 'Send Mutating Card #6' }));
  fireEvent.change(view.getByLabelText('Recipient’s Ethereum address'), {target:{value:recipient}});
  fireEvent.click(view.getByRole('button', {name:'Review transfer'}));
  fireEvent.click(view.getByRole('button', {name:'Confirm with passkey'}));
  await view.findByRole('link', {name:'View transaction'});
  view.unmount();
  window.sessionStorage.clear();
  window.localStorage.clear();
  settled = true;
  const resumed = render(createElement(WalletPage));
  await resumed.findByRole('region', {name:'Completed transfer'});
  assert.equal(submit.mock.callCount(), 1);
  assert.equal(approval.mock.callCount(), 1);
  assert.equal(window.localStorage.getItem(key), null);
  assert.equal(window.sessionStorage.getItem(key), null);
});

test('open transfers paginate with the pinned wallet', async t => {
  const ids = [crypto.randomUUID(), crypto.randomUUID()].sort();
  const ticket = (i: number) => ({operationId: ids[i], asset: card, recipient});
  const fetch = t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(JSON.parse(init!.body as string).expectedWallet, wallet.address);
    assert.ok(String(url).endsWith('/transfer/open'));
    if (!JSON.parse(init!.body as string).cursor) return Response.json({tickets:[ticket(0)], nextCursor:ids[0]});
    assert.equal(JSON.parse(init!.body as string).cursor, ids[0]);
    return Response.json({tickets:[ticket(1)], nextCursor:null});
  });
  const signal = new AbortController().signal;
  const first = await readOpenTransfers(wallet, signal);
  assert.deepEqual(first, {tickets:[ticket(0)], nextCursor:ids[0]});
  assert.deepEqual(await readOpenTransfers(wallet, signal, first.nextCursor!), {tickets:[ticket(1)], nextCursor:null});
  assert.equal(fetch.mock.callCount(), 2);
});

for (const trigger of ['timer', 'focus']) test(`an empty recovery list discovers a later admission on ${trigger}`, async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'], now:2_000_000_000_000});
  let admitted = false;
  const ticket = {operationId:challengeId, asset:card, recipient};
  t.mock.method(passkeyApi, 'session', async () => session);
  t.mock.method(passkeyApi, 'inventory', async () => ({collection,assets:[]}));
  t.mock.method(passkeyApi, 'openTransfers', async () => ({tickets:admitted ? [ticket] : [], nextCursor:null}));
  const status = t.mock.method(passkeyApi, 'status', async () => ({operationId:challengeId, state:'pending' as const, transactionHash:hash}));
  const view = render(createElement(WalletPage));
  await act(async () => undefined);
  assert.equal(status.mock.callCount(), 0);
  admitted = true;
  await act(async () => {
    if (trigger === 'timer') t.mock.timers.tick(30_000);
    else window.dispatchEvent(new window.Event('focus'));
  });
  assert.equal(status.mock.callCount(), 1);
  assert.ok(view.getByRole('link', {name:'View transaction'}));
});

test('a large transfer backlog shares the read budget and every ticket gets a turn', async t => {
  const now = 2_000_000_000_000;
  t.mock.timers.enable({apis:['Date','setTimeout'], now});
  const tickets = Array.from({length:40}, () => ({operationId:crypto.randomUUID(), asset:card, recipient}));
  const starts: number[] = [];
  const seen = new Set<string>();
  t.mock.method(passkeyApi, 'session', async () => session);
  t.mock.method(passkeyApi, 'inventory', async () => ({collection,assets:[]}));
  t.mock.method(passkeyApi, 'openTransfers', async (_wallet:unknown,_signal:AbortSignal,cursor?:string) => {
    starts.push(Date.now());
    const page = tickets.slice(cursor ? tickets.findIndex(t => t.operationId === cursor) + 1 : 0);
    return {tickets:page.slice(0,16), nextCursor:page.length > 16 ? page[15].operationId : null};
  });
  t.mock.method(passkeyApi, 'status', async (id:string) => {
    starts.push(Date.now());
    seen.add(id);
    return {operationId:id, state:'pending' as const, transactionHash:hash};
  });
  const view = render(createElement(WalletPage));
  await act(async () => undefined);
  for (let minute = 0; minute < 3; minute++) {
    await act(async () => window.dispatchEvent(new window.Event('focus')));
    assert.ok(starts.filter(at => at === now + minute * 60_000).length <= 20);
    await act(async () => t.mock.timers.tick(60_000));
  }
  assert.equal(seen.size, tickets.length);
  assert.equal(view.getAllByRole('region', {name:'Transfer status'}).length, tickets.length);
});

test('open-list pagination retains its first page and shares a rate-limit pause across wallet tabs', async t => {
  const now = 2_000_000_000_000;
  t.mock.timers.enable({apis:['Date','setTimeout'],now});
  const messages: unknown[] = [];
  let peer: {onmessage?: (event: {data:unknown}) => void} | undefined;
  class Channel {
    onmessage?: (event: {data:unknown}) => void;
    constructor(name: string) { if (name.endsWith('transfer-reads')) peer = this; }
    postMessage(data: unknown) { messages.push(data); }
    close() {}
  }
  Object.defineProperty(window, 'BroadcastChannel', {configurable:true,value:Channel});
  const {PasskeyError} = await import('../../../src/passkeys/client.ts');
  const ticket = {operationId:challengeId, asset:card, recipient};
  const requests: (string | undefined)[] = [];
  t.mock.method(passkeyApi, 'session', async () => session);
  t.mock.method(passkeyApi, 'inventory', async () => ({collection,assets:[]}));
  t.mock.method(passkeyApi, 'status', async () => ({operationId:challengeId,state:'pending' as const,transactionHash:hash}));
  t.mock.method(passkeyApi, 'openTransfers', async (_wallet:unknown,_signal:AbortSignal,cursor?:string) => {
    requests.push(cursor);
    if (!cursor) return {tickets:[ticket],nextCursor:challengeId};
    if (requests.length === 2) throw new PasskeyError('Slow down', 429, undefined, undefined, 60_000);
    return {tickets:[],nextCursor:null};
  });
  const view = render(createElement(WalletPage));
  await act(async () => undefined);
  assert.ok(view.getByText('Sending Mutating Card #6'));
  assert.ok(messages.includes(now + 60_000));
  assert.ok(peer?.onmessage);
  peer.onmessage({data:now + 90_000});
  await act(async () => t.mock.timers.tick(60_000));
  assert.deepEqual(requests, [undefined, challengeId]);
  await act(async () => t.mock.timers.tick(30_000));
  assert.deepEqual(requests, [undefined, challengeId, challengeId]);
});

test('a malformed operation ID cannot block recovery of a valid ticket in the other store', async t => {
  const prefix = 'mons.shop.passkey.transfer:11155111:' + wallet.address + ':';
  const invalid = 'a'.repeat(36);
  window.localStorage.setItem(prefix + invalid, JSON.stringify({operationId:invalid,asset:receipt,recipient}));
  window.sessionStorage.setItem(prefix + challengeId, JSON.stringify({operationId:challengeId,asset:card,recipient}));
  t.mock.method(passkeyApi, 'session', async () => session);
  t.mock.method(passkeyApi, 'inventory', async () => ({collection,assets:[receipt]}));
  const status = t.mock.method(passkeyApi,'status',async (operationId: string) => ({operationId, state:'confirmed' as const, transactionHash:hash}));
  const view = render(createElement(WalletPage));
  await view.findByRole('region', {name:'Completed transfer'});
  assert.deepEqual(status.mock.calls.map(call=>call.arguments[0]),[challengeId]);
});

test('transfer observation pauses when hidden, backs off and honors Retry-After across visibility changes', async t => {
  let visible = false;
  Object.defineProperty(document,'visibilityState',{configurable:true,get:()=>visible?'visible':'hidden'});
  const show = async (value:boolean) => act(async () => {visible=value; document.dispatchEvent(new window.Event('visibilitychange'));});
  t.mock.timers.enable({apis:['Date','setTimeout'],now:2_000_000_000_000});
  const advance = async (ms:number) => act(async () => t.mock.timers.tick(ms));
  window.sessionStorage.setItem('mons.shop.passkey.transfer:11155111:'+wallet.address+':'+challengeId,
    JSON.stringify({operationId:challengeId,asset:card,recipient}));
  t.mock.method(passkeyApi,'session',async()=>session);
  t.mock.method(passkeyApi,'inventory',async()=>({collection,assets:[card]}));
  let reads = 0;
  t.mock.method(globalThis,'fetch',async () => ++reads===1
    ? Response.json({error:{code:'resource-exhausted',message:'Try again later.'}},{status:429,headers:{'Retry-After':'90'}})
    : Response.json({operationId:challengeId,state:'pending',transactionHash:hash}));
  await act(async () => {render(createElement(WalletPage));});
  assert.equal(reads,0);
  await show(true);
  assert.equal(reads,1);
  await show(false);
  await advance(40_000);
  await show(true);
  await advance(49_999);
  assert.equal(reads,1);
  await advance(1);
  assert.equal(reads,2);
  await advance(5_000);
  assert.equal(reads,3);
  await advance(5_000);
  assert.equal(reads,3);
  await show(false);
  await advance(120_000);
  assert.equal(reads,3);
  await show(true);
  assert.equal(reads,4);
});

test('new transfer preparation cannot downgrade to a reusable approval on an older server', async t => {
  const post = t.mock.method(globalThis, 'fetch', async () => Response.json({
    error: { code: 'invalid-argument', message: 'Invalid Ethereum request.' },
  }, { status: 400 }));
  await assert.rejects(passkeyApi.prepare(wallet, collection, card.tokenId, recipient, new AbortController().signal), /Refresh the wallet/);
  assert.equal(post.mock.callCount(), 1);
});

for (const chainId of [1,11155111] as const) test(`claim recovery sends the expected wallet and network to both WebAuthn endpoints (${chainId})`, async t => {
  const { default: ResumeClaim } = await import('../../../src/passkeys/ResumeClaim.tsx');
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'PublicKeyCredential');
  Object.defineProperty(globalThis, 'PublicKeyCredential', { configurable: true, value: window.PublicKeyCredential });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'PublicKeyCredential', previous);
    else Reflect.deleteProperty(globalThis, 'PublicKeyCredential');
  });
  const credential = Uint8Array.from([1, 2, 3]).buffer;
  Object.defineProperty(navigator, 'credentials', { configurable: true, value: { get: async () => ({
    id: 'AQID', rawId: credential, type: 'public-key', getClientExtensionResults: () => ({}),
    response: { authenticatorData: credential, clientDataJSON: credential, signature: credential },
  }) } });
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = String(url);
    calls.push({ path, body: JSON.parse(String(init?.body)) });
    if (path.endsWith('/login/options')) return Response.json({ challengeId, options: { challenge: 'AQID', userVerification: 'required', rpId: 'mons.shop' } });
    return Response.json({ error: { code: 'failed-precondition', message: 'That passkey belongs to another wallet.' } }, { status: 409 });
  });
  const resume = t.mock.fn(() => true);
  const view = render(createElement(ResumeClaim, { wallet: wallet.address, resume, disabled: false, chainId }));
  fireEvent.click(view.getByRole('button', { name: 'Sign in to resume claim' }));
  assert.match((await view.findByRole('alert')).textContent ?? '', /another wallet/);
  assert.deepEqual(calls.map(call => [call.path, call.body.expectedWallet]), [
    ['/api/passkeys/login/options', wallet.address], ['/api/passkeys/login/verify', wallet.address],
  ]);
  assert.ok(calls.every(call=>call.body.chainId===(chainId===1?1:undefined)));
  assert.equal(resume.mock.callCount(), 0);
});

test('a stale wallet tab sends a scoped logout and releases its stale view when the account changed', async t => {
  t.mock.method(passkeyApi, 'session', async () => session);
  t.mock.method(passkeyApi, 'inventory', async () => ({ collection, assets: [] }));
  const post = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ error: { code: 'failed-precondition', message: 'Your active wallet changed.', details: {kind:'passkey-wallet-changed'} } }, {status:409}));
  const view = render(createElement(WalletPage));
  fireEvent.click(await view.findByRole('button', { name: 'Sign out' }));
  await view.findByRole('button', { name: 'Use an existing passkey' });
  assert.match(view.getByRole('alert').textContent ?? '', /active wallet changed/);
  const [path, init] = post.mock.calls[0].arguments as unknown as [string, RequestInit];
  assert.equal(path, '/api/passkeys/logout');
  assert.deepEqual(JSON.parse(String(init.body)), {expectedWallet:wallet.address});
});

test('an NFC wallet link shows only the wallet that received the claim after another tab signs in', async t => {
  const route = resolveAppRoute({ pathname: '/wallet', hash: '#wallet=' + wallet.address });
  assert.equal(route.expectedPasskeyWallet, wallet.address);
  t.mock.method(passkeyApi, 'session', async () => ({ ...session, wallet: { ...wallet, address: recipient } }));
  const login = t.mock.method(passkeyApi, 'login', async () => session);
  const inventory = t.mock.method(passkeyApi, 'inventory', async () => ({ collection, assets: [card] }));
  const view = render(createElement(WalletPage, { expectedWallet: route.expectedPasskeyWallet }));
  const button = await view.findByRole('button', { name: 'Use an existing passkey' });
  assert.ok(view.getByText(wallet.address));
  assert.equal(view.queryByText(recipient), null);
  assert.equal(inventory.mock.callCount(), 0);
  fireEvent.click(button);
  await view.findByRole('button', { name: 'Send Mutating Card #6' });
  assert.deepEqual(login.mock.calls[0].arguments.slice(1), [undefined, wallet.address, 11155111]);
  assert.deepEqual(inventory.mock.calls[0].arguments[0], wallet);
});

test('matching wallet links restore immediately and malformed wallet scopes cannot open the current account', async t => {
  const getSession = t.mock.method(passkeyApi, 'session', async () => session);
  t.mock.method(passkeyApi, 'inventory', async () => ({ collection, assets: [card] }));
  const good = render(createElement(WalletPage, { expectedWallet: wallet.address }));
  await good.findByRole('button', { name: 'Send Mutating Card #6' });
  good.unmount();
  const bad = render(createElement(WalletPage, { expectedWallet: 'bad address' }));
  assert.match(bad.getByRole('alert').textContent ?? '', /invalid address/);
  assert.equal(getSession.mock.callCount(), 1);
});

test('explicitly choosing a competing transfer tracks both approvals through reload and resolution', async t => {
  const prefix = 'mons.shop.passkey.transfer:11155111:' + wallet.address + ':';
  const secondId = '00000000-0000-4000-8000-000000000002';
  window.localStorage.setItem(prefix + challengeId, JSON.stringify({ operationId: challengeId, asset: card, recipient }));
  t.mock.method(passkeyApi, 'session', async () => session);
  t.mock.method(passkeyApi, 'inventory', async () => ({ collection, assets: [card, receipt] }));
  let settled = false;
  const read = t.mock.method(passkeyApi, 'status', async (id: string) => {
    if (id === secondId) return { operationId: id, state: settled ? 'confirmed' as const : 'pending' as const, transactionHash: hash };
    if (settled) return { operationId: id, state: 'failed' as const, transactionHash: null, error: 'Another approval used this wallet nonce.' };
    return { operationId: id, state: 'recovery-required' as const, approvalOutstanding: true as const, transactionHash: hash };
  });
  const prepare = t.mock.method(passkeyApi, 'prepare', async () => ({ wallet, collection, tokenId: receipt.tokenId, recipient, nonce: '0', challengeId: secondId, digestVersion: 2 as const, reviewVersion: 2 as const, options }));
  const approve = t.mock.method(passkeyApi, 'approve', async () => ({} as AuthenticationResponseJSON));
  const submit = t.mock.method(passkeyApi, 'submit', async () => ({ operationId: secondId, state: 'pending' as const, transactionHash: hash }));
  const view = render(createElement(WalletPage));
  const choose = await view.findByRole('button', { name: 'Choose another transfer' });
  assert.ok(view.getByText(/which approvals would compete/));
  const sendReceipt = view.getByRole('button', { name: 'Send NFC Card Receipt #6' }) as HTMLButtonElement;
  assert.equal(sendReceipt.disabled, true);
  fireEvent.click(choose);
  fireEvent.click(sendReceipt);
  fireEvent.change(view.getByLabelText('Recipient’s Ethereum address'), { target: { value: recipient } });
  fireEvent.click(view.getByRole('button', { name: 'Review transfer' }));
  assert.equal(approve.mock.callCount(), 0);
  fireEvent.click(view.getByRole('button', { name: 'Confirm with passkey' }));
  await view.findByText('Sending NFC Card Receipt #6');
  assert.equal(view.getAllByRole('region', { name: 'Transfer status' }).length, 2);
  assert.ok(window.localStorage.getItem(prefix + challengeId));
  assert.ok(window.localStorage.getItem(prefix + secondId));
  view.unmount();
  settled = true;
  const reads = read.mock.callCount();
  const reload = render(createElement(WalletPage));
  await reload.findByRole('region', { name: 'Completed transfer' });
  assert.match(reload.getByRole('alert').textContent ?? '', /Another approval/);
  assert.deepEqual(read.mock.calls.slice(reads).map(call => call.arguments[0]).sort(), [challengeId, secondId]);
  assert.equal(prepare.mock.calls[0].arguments[6], challengeId);
  assert.equal(submit.mock.callCount(), 1);
  assert.equal(approve.mock.callCount(), 1);
  assert.equal(window.localStorage.getItem(prefix + challengeId), null);
  assert.equal(window.localStorage.getItem(prefix + secondId), null);
});

test('a new browser reviews each outstanding approval before signing a competing transfer', async t => {
  const thirdParty = '0x4444444444444444444444444444444444444444';
  const otherApproval = { hash:hash as Hex, collection, tokenId: card.tokenId, recipient: thirdParty, nonce:'0' } as const;
  const newerApproval = { ...otherApproval, hash: ('0x' + 'b'.repeat(64)) as Hex, tokenId: receipt.tokenId, nonce:'1' };
  const bodies: Record<string, unknown>[] = [];
  const digest = passkeySafeTransfer(wallet.address, collection, receipt.tokenId, recipient, '0', challengeId).transfer.hash;
  t.mock.method(passkeyApi, 'session', async () => session);
  t.mock.method(passkeyApi, 'inventory', async () => ({ collection, assets: [card, receipt] }));
  t.mock.method(globalThis, 'fetch', async (_url: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    if (bodies.length <= 2) return Response.json({ error: { code: 'failed-precondition', details: {
      kind: 'passkey-outstanding-approvals', nonce: '0', approvals: bodies.length === 1 ? [otherApproval] : [otherApproval, newerApproval],
    } } }, { status: 409 });
    return Response.json({ wallet, collection, tokenId: receipt.tokenId, recipient, nonce: '0', challengeId, digestVersion: 2, reviewVersion: 2,
      options: { challenge: Buffer.from(digest.slice(2), 'hex').toString('base64url'), userVerification: 'required' } });
  });
  const approve = t.mock.method(passkeyApi, 'approve', async () => ({} as AuthenticationResponseJSON));
  t.mock.method(passkeyApi, 'status', async () => ({ operationId: challengeId, state: 'pending' as const, transactionHash: hash }));
  t.mock.method(passkeyApi, 'submit', async () => ({ operationId: challengeId, state: 'pending' as const, transactionHash: hash }));
  const view = render(createElement(WalletPage));
  fireEvent.click(await view.findByRole('button', { name: 'Send NFC Card Receipt #6' }));
  fireEvent.change(view.getByLabelText('Recipient’s Ethereum address'), { target: { value: recipient } });
  fireEvent.click(view.getByRole('button', { name: 'Review transfer' }));
  fireEvent.click(view.getByRole('button', { name: 'Confirm with passkey' }));
  const acknowledge = () => view.findByRole('button', { name: 'Acknowledge and confirm with passkey' });
  await acknowledge();
  assert.equal(view.getAllByText('To ' + thirdParty).length, 1);
  assert.equal(approve.mock.callCount(), 0);
  fireEvent.click(await acknowledge());
  await waitFor(() => assert.equal(view.getAllByText('To ' + thirdParty).length, 2));
  assert.equal(approve.mock.callCount(), 0);
  assert.ok(view.getByText(/Both this transfer and a later transfer may succeed/));
  assert.ok(view.getByText(/At wallet nonce 0/));
  fireEvent.click(await view.findByRole('button', {name:'Acknowledge and advance wallet nonce'}));
  await view.findByRole('region', { name: 'Transfer status' });
  assert.equal(approve.mock.callCount(), 1);
  assert.deepEqual(bodies.map(body => body.approvalReview), [undefined,
    {nonce:'0',digest:passkeySequenceReviewDigest(wallet.address,'0',[otherApproval])},
    {nonce:'0',digest:passkeySequenceReviewDigest(wallet.address,'0',[otherApproval,newerApproval])}]);
  assert.ok(bodies.every(body => !('acknowledgedApprovals' in body)));
});

test('a malformed approval list never authorizes a competing transfer', async t => {
  const item = { hash, collection, tokenId: receipt.tokenId, recipient };
  for (const approvals of [[], [{ ...item, tokenId: String(receipt.tokenId) }], [item, item]]) {
    const post = t.mock.method(globalThis, 'fetch', async () => Response.json({ error: { details: {
      kind: 'passkey-outstanding-approvals', nonce: '0', approvals,
    } } }, { status: 409 }));
    await assert.rejects(passkeyApi.prepare(wallet, collection, receipt.tokenId, recipient, new AbortController().signal),
      /verify the wallet response/);
    post.mock.restore();
  }
});

test('failed mined sponsor attempts from an older server stay under observation until the Safe nonce is settled', async t => {
  const result = { operationId: challengeId, state: 'failed', transactionHash: hash };
  let consumed = false;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ...result, ...(consumed ? { safeNonceConsumed: true } : {}) }));
  const signal = new AbortController().signal;
  assert.equal((await passkeyApi.status(challengeId, wallet, signal)).state, 'recovery-required');
  consumed = true;
  assert.equal((await passkeyApi.status(challengeId, wallet, signal)).state, 'failed');
});

test('returning to a cached wallet page revalidates its session before displaying any holdings', async t => {
  const fresh = Promise.withResolvers<null>();
  const check = t.mock.method(passkeyApi, 'session', async () => session as typeof session | null);
  t.mock.method(passkeyApi, 'inventory', async () => ({ collection, assets: [card] }));
  const view = render(createElement(WalletPage));
  await view.findByRole('button', { name: 'Send Mutating Card #6' });
  check.mock.mockImplementationOnce(() => fresh.promise);
  act(() => window.dispatchEvent(new window.PageTransitionEvent('pagehide', { persisted: true })));
  act(() => window.dispatchEvent(new window.PageTransitionEvent('pageshow', { persisted: true })));
  assert.equal(view.queryByRole('button', { name: 'Send Mutating Card #6' }), null);
  await act(async () => fresh.resolve(null));
  await view.findByRole('button', { name: 'Use an existing passkey' });
  assert.equal(view.queryByText(wallet.address), null);
});

test('another tab’s session change supersedes an in-flight foreground check and hides the old wallet', async t => {
  const delayed = Promise.withResolvers<typeof session | null>();
  const latest = Promise.withResolvers<typeof session | null>();
  const reads = [Promise.resolve(session), delayed.promise, latest.promise];
  t.mock.method(passkeyApi, 'session', () => reads.shift()!);
  t.mock.method(passkeyApi, 'inventory', async () => ({ collection, assets: [card] }));
  const view = render(createElement(WalletPage, { expectedWallet: wallet.address }));
  await view.findByRole('button', { name: 'Send Mutating Card #6' });
  act(() => window.dispatchEvent(new window.Event('focus')));
  assert.equal(view.queryByRole('button', { name: 'Send Mutating Card #6' }), null);
  act(() => window.dispatchEvent(new window.StorageEvent('storage', { key: 'mons.shop.passkey.session-change', newValue: 'changed' })));
  await act(async () => latest.resolve(null));
  await act(async () => delayed.resolve(session));
  assert.ok(view.getByRole('button', { name: 'Use an existing passkey' }));
  assert.equal(view.queryByRole('button', { name: 'Send Mutating Card #6' }), null);
});

test('wallet and NFC requests keep caller cancellation and timeouts without AbortSignal.any', async t => {
  const { tarotApi } = await import('../../../src/ethereum/tarotApi.ts');
  const descriptors = ['any', 'timeout'] as const;
  for (const method of descriptors) {
    const descriptor = Object.getOwnPropertyDescriptor(AbortSignal, method)!;
    Object.defineProperty(AbortSignal, method, { configurable: true, value: undefined });
    t.after(() => Object.defineProperty(AbortSignal, method, descriptor));
  }
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(globalThis, 'fetch', async (_url: RequestInfo | URL, init?: RequestInit) => {
    const signal = init!.signal!;
    signal.throwIfAborted();
    return await new Promise<Response>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  });
  const lifetime = new AbortController();
  const sessionRequest = passkeyApi.session(lifetime.signal);
  const reason = new Error('Page closed');
  lifetime.abort(reason);
  await assert.rejects(sessionRequest, error => error === reason);
  const status = tarotApi.status({ testnet: true, code: challengeId, tokenId: 6 }, new AbortController().signal);
  t.mock.timers.tick(30_000);
  await assert.rejects(status, { name: 'TimeoutError' });
});

test('returning from a hidden tab preserves its transfer form only after the same session is verified', async t => {
  let visible = true;
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visible ? 'visible' : 'hidden' });
  const refreshed = Promise.withResolvers<typeof session>();
  const reads = [Promise.resolve(session), refreshed.promise];
  t.mock.method(passkeyApi, 'session', () => reads.shift()!);
  t.mock.method(passkeyApi, 'inventory', async () => ({ collection, assets: [card] }));
  const view = render(createElement(WalletPage));
  fireEvent.click(await view.findByRole('button', { name: 'Send Mutating Card #6' }));
  fireEvent.change(view.getByLabelText('Recipient’s Ethereum address'), { target: { value: recipient } });
  act(() => { visible = false; document.dispatchEvent(new window.Event('visibilitychange')); });
  act(() => { visible = true; document.dispatchEvent(new window.Event('visibilitychange')); });
  assert.equal(view.queryByRole('form'), null);
  assert.equal(view.queryByRole('button', { name: 'Review transfer' }), null);
  await act(async () => refreshed.resolve({ ...session, wallet: { ...wallet } }));
  assert.equal((view.getByLabelText('Recipient’s Ethereum address') as HTMLInputElement).value, recipient);
});

test('logout notifies other tabs without persisting the wallet or a credential', async t => {
  Object.defineProperty(window, 'BroadcastChannel', { configurable: true, value: undefined });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }));
  await passkeyApi.logout(new AbortController().signal, wallet);
  const mark = window.localStorage.getItem('mons.shop.passkey.session-change');
  assert.match(mark ?? '', /^[\da-f-]{36}$/i);
  assert.ok(!mark?.includes(wallet.address) && !mark?.includes(session.credentialId));
});

test('approval review stays bound to the original nonce and uses a constant-size request for a large set', async t => {
  const hashes = Array.from({length:300}, (_, index) => '0x' + index.toString(16).padStart(64, '0'));
  const approvals = hashes.map(hash => ({hash:hash as Hex,collection,recipient,tokenId:card.tokenId,nonce:'5'} as const));
  const digest = passkeySequenceReviewDigest(wallet.address,'4',approvals)!;
  assert.equal(passkeySequenceReviewDigest(wallet.address,'4',[...approvals].reverse()), digest);
  assert.notEqual(passkeySequenceReviewDigest(wallet.address,'5',approvals), digest);
  assert.notEqual(passkeySequenceReviewDigest(wallet.address,'4',approvals.map(item => ({...item,nonce:'4'}))), digest);
  const proof = passkeySafeTransfer(wallet.address, collection, card.tokenId, recipient, '5', challengeId);
  const post = t.mock.method(globalThis, 'fetch', async () => Response.json({
    wallet, collection, tokenId:card.tokenId, recipient, nonce:'5', challengeId, digestVersion:2, reviewVersion:2,
    options:{challenge:Buffer.from(proof.transfer.hash.slice(2),'hex').toString('base64url'),userVerification:'required'},
  }));
  await assert.rejects(passkeyApi.prepare(wallet,collection,card.tokenId,recipient,new AbortController().signal,{nonce:'4',digest},challengeId),
    /verify the wallet response/);
  const [, init] = post.mock.calls[0].arguments as unknown as [string, RequestInit];
  assert.ok(String(init.body).length < 600);
  assert.deepEqual(JSON.parse(String(init.body)).approvalReview, {nonce:'4',digest});
});

test('a transient session check keeps a signed transfer hidden until its session can be verified again', async t => {
  const sessionCheck = t.mock.method(passkeyApi, 'session', async () => session);
  t.mock.method(passkeyApi, 'inventory', async () => ({ collection, assets:[card] }));
  t.mock.method(passkeyApi, 'prepare', async () => ({ wallet, collection, tokenId:card.tokenId, recipient, nonce:'0', challengeId,
    digestVersion:2 as const, reviewVersion:2 as const, options }));
  const proof = {} as AuthenticationResponseJSON;
  const approve = t.mock.method(passkeyApi, 'approve', async () => proof);
  t.mock.method(passkeyApi, 'status', async () => ({operationId:challengeId,state:'prepared' as const,transactionHash:null}));
  let sends = 0;
  t.mock.method(passkeyApi, 'submit', async (id: string, response: AuthenticationResponseJSON) => {
    assert.equal(id,challengeId);
    assert.equal(response,proof);
    if (++sends === 1) throw new TypeError('Lost response');
    return {operationId:challengeId,state:'confirmed' as const,transactionHash:hash};
  });
  const view = render(createElement(WalletPage));
  fireEvent.click(await view.findByRole('button',{name:'Send Mutating Card #6'}));
  fireEvent.change(view.getByLabelText('Recipient’s Ethereum address'),{target:{value:recipient}});
  fireEvent.click(view.getByRole('button',{name:'Review transfer'}));
  fireEvent.click(view.getByRole('button',{name:'Confirm with passkey'}));
  await view.findByRole('button',{name:'Retry submission'});
  sessionCheck.mock.mockImplementationOnce(async () => { throw new TypeError('Session read failed'); });
  await act(async () => window.dispatchEvent(new window.Event('focus')));
  const retry = await view.findByRole('button',{name:'Check session again'});
  assert.equal(view.queryByRole('button',{name:'Retry submission'}),null);
  assert.equal(view.queryByRole('button',{name:'Use an existing passkey'}),null);
  fireEvent.click(retry);
  fireEvent.click(await view.findByRole('button',{name:'Retry submission'}));
  await view.findByRole('region',{name:'Completed transfer'});
  assert.equal(approve.mock.callCount(),1);
  assert.equal(sends,2);
});

test('an old unsigned-looking failure cannot retire a ticket without explicit private-approval closure', async t => {
  const result = {operationId:challengeId,state:'failed',transactionHash:null};
  let closed = false;
  t.mock.method(globalThis,'fetch',async () => Response.json({...result,...(closed ? {privateApprovalClosed:true} : {})}));
  const signal = new AbortController().signal;
  assert.equal((await passkeyApi.status(challengeId,wallet,signal)).state,'recovery-required');
  closed = true;
  assert.equal((await passkeyApi.status(challengeId,wallet,signal)).state,'failed');
});

test('an admitted historical transfer shows its transaction and drops stale recovery and progress responses', async t => {
  window.localStorage.setItem('mons.shop.passkey.transfer:11155111:'+wallet.address+':'+challengeId,
    JSON.stringify({operationId:challengeId,asset:card,recipient}));
  t.mock.method(passkeyApi,'session',async()=>session);
  t.mock.method(passkeyApi,'inventory',async()=>({collection,assets:[card]}));
  const history = {operationId:challengeId,state:'recovery-required' as const,approvalOutstanding:true as const,transactionHash:null};
  const pending = {operationId:challengeId,state:'pending' as const,transactionHash:hash};
  const states = [history, pending, history, { ...history, transactionHash:hash }, pending];
  t.mock.method(passkeyApi,'status',async()=>states.shift()!);
  const poll = () => act(async () => document.dispatchEvent(new window.Event('visibilitychange')));
  const view = render(createElement(WalletPage));
  await view.findByRole('button',{name:'Choose another transfer'});
  await poll();
  assert.ok(view.getByRole('link',{name:'View transaction'}));
  assert.equal(view.queryByRole('button',{name:'Choose another transfer'}),null);
  await poll();
  assert.ok(view.getByRole('link',{name:'View transaction'}));
  assert.equal(view.queryByRole('button',{name:'Choose another transfer'}),null);
  await poll();
  assert.ok(view.getByRole('button',{name:'Choose another transfer'}));
  await poll();
  assert.ok(view.getByRole('button',{name:'Choose another transfer'}));
});

test('a declined assertion keeps the wallet signed in and returns to review for a fresh approval', async t => {
  const nextId = crypto.randomUUID();
  t.mock.method(passkeyApi,'session',async()=>session);
  t.mock.method(passkeyApi,'inventory',async()=>({collection,assets:[card]}));
  const prepare = t.mock.method(passkeyApi,'prepare',async()=>({wallet,collection,tokenId:card.tokenId,recipient,nonce:'0',
    challengeId:nextId,digestVersion:2 as const,reviewVersion:2 as const,options}));
  prepare.mock.mockImplementationOnce(async()=>({wallet,collection,tokenId:card.tokenId,recipient,nonce:'0',
    challengeId,digestVersion:2 as const,reviewVersion:2 as const,options}));
  const approve=t.mock.method(passkeyApi,'approve',async()=>({} as AuthenticationResponseJSON));
  t.mock.method(passkeyApi,'status',async (id:string)=>({operationId:id,state:'prepared' as const,transactionHash:null}));
  const sends: string[]=[];
  t.mock.method(globalThis,'fetch',async (url:RequestInfo|URL,init?:RequestInit)=>{
    assert.ok(String(url).endsWith('/transfer/submit'));
    const {challengeId:id}=JSON.parse(String(init?.body));
    sends.push(id);
    return Response.json(id===challengeId ? {operationId:id,state:'failed',transactionHash:null,privateApprovalClosed:true,assertionRejected:true,
      error:'Review the transfer and approve it again.'} : {operationId:id,state:'confirmed',transactionHash:hash});
  });
  const view=render(createElement(WalletPage));
  fireEvent.click(await view.findByRole('button',{name:'Send Mutating Card #6'}));
  fireEvent.change(view.getByLabelText('Recipient’s Ethereum address'),{target:{value:recipient}});
  fireEvent.click(view.getByRole('button',{name:'Review transfer'}));
  fireEvent.click(view.getByRole('button',{name:'Confirm with passkey'}));
  await view.findByText('Review the transfer and approve it again.');
  assert.ok(view.getByRole('button',{name:'Sign out'}));
  const review=view.getByRole('region',{name:'Send NFT'});
  assert.ok(within(review).getByText(recipient));
  assert.ok(within(review).getByText(collection));
  assert.deepEqual(sends,[challengeId]);
  assert.equal(approve.mock.callCount(),1);
  fireEvent.click(within(review).getByRole('button',{name:'Confirm with passkey'}));
  await view.findByRole('region',{name:'Completed transfer'});
  assert.deepEqual(sends,[challengeId,nextId]);
  assert.equal(approve.mock.callCount(),2);
});

test('mainnet wallet routes retain the requested network and reject ambiguous selectors', async t => {
  const route = resolveAppRoute({pathname:'/wallet',search:'?network=mainnet',hash:'#wallet='+wallet.address});
  assert.equal(route.passkeyWalletChainId,1);
  assert.equal(route.expectedPasskeyWallet,wallet.address);
  assert.equal(resolveAppRoute({pathname:'/wallet'}).passkeyWalletChainId,undefined);
  assert.equal(resolveAppRoute({pathname:'/wallet',search:'?network=sepolia'}).passkeyWalletChainId,undefined);
  for (const search of ['?network=unknown','?network=mainnet&network=sepolia']) {
    assert.equal(resolveAppRoute({pathname:'/wallet',search}).passkeyWalletChainId,null);
  }
  const read=t.mock.method(passkeyApi,'session');
  const view=render(createElement(WalletPage,{chainId:null}));
  assert.match(view.getByRole('alert').textContent ?? '',/unsupported network/);
  assert.equal(read.mock.callCount(),0);
});

test('mainnet session and wallet provisioning are pinned to the chain and displayed credential', async t => {
  const mainnet={...wallet,chainId:1 as const};
  const unprovisioned={wallet:null,credentialId:session.credentialId,chainId:1 as const,needsProvisioning:true as const};
  let response: unknown=session;
  const calls:Array<{path:string;body:Record<string,unknown>}>=[];
  t.mock.method(globalThis,'fetch',async(url:RequestInfo|URL,init?:RequestInit)=>{
    calls.push({path:String(url),body:JSON.parse(String(init?.body))});
    return Response.json(response);
  });
  const signal=new AbortController().signal;
  await assert.rejects(passkeyApi.session(signal,1),/verify the wallet response/);
  assert.deepEqual(calls[0],{path:'/api/passkeys/session',body:{chainId:1}});
  response=unprovisioned;
  assert.deepEqual(await passkeyApi.session(signal,1),unprovisioned);
  response={...session,wallet:mainnet};
  assert.deepEqual(await passkeyApi.provision(unprovisioned,signal),response);
  assert.deepEqual(calls.at(-1),{path:'/api/passkeys/wallet/provision',body:{chainId:1,expectedCredentialId:session.credentialId}});
  response={...session,wallet:mainnet,credentialId:'another-passkey'};
  await assert.rejects(passkeyApi.provision(unprovisioned,signal),/verify the wallet response/);
  response={...unprovisioned,chainId:11155111};
  await assert.rejects(passkeyApi.session(signal,1),/verify the wallet response/);
});

test('an existing passkey provisions its mainnet wallet only after an explicit action', async t => {
  const mainnet={...wallet,chainId:1 as const};
  const missing={wallet:null,credentialId:session.credentialId,chainId:1 as const,needsProvisioning:true as const};
  const read=t.mock.method(passkeyApi,'session',async()=>missing);
  const provision=t.mock.method(passkeyApi,'provision',async()=>({...session,wallet:mainnet}));
  const registration=t.mock.method(passkeyApi,'prepareRegistration');
  const inventory=t.mock.method(passkeyApi,'inventory',async()=>({collection,assets:[card]}));
  const view=render(createElement(WalletPage,{chainId:1}));
  const create=await view.findByRole('button',{name:'Create wallet on Ethereum Mainnet'});
  assert.equal(provision.mock.callCount(),0);
  assert.equal(inventory.mock.callCount(),0);
  assert.equal(read.mock.calls[0].arguments[1],1);
  fireEvent.click(create);
  await view.findByRole('button',{name:'Send Mutating Card #6'});
  assert.deepEqual(provision.mock.calls[0].arguments[0],missing);
  assert.equal(registration.mock.callCount(),0);
  assert.deepEqual(inventory.mock.calls[0].arguments[0],mainnet);
  assert.ok(view.getByText('Ethereum Mainnet'));
});

test('mainnet wallet requests never retry against the legacy Sepolia API contract', async t => {
  const mainnet={...wallet,chainId:1 as const};
  const post=t.mock.method(globalThis,'fetch',async()=>Response.json({error:{code:'invalid-argument',message:'Unsupported version'}},{status:400}));
  const signal=new AbortController().signal;
  for(const call of [()=>passkeyApi.inventory(mainnet,signal),()=>passkeyApi.status(challengeId,mainnet,signal),
    ()=>passkeyApi.submit(challengeId,{} as AuthenticationResponseJSON,mainnet,signal)]) {
    post.mock.resetCalls();
    await assert.rejects(call(),/Unsupported version/);
    assert.equal(post.mock.callCount(),1);
    const [,init]=post.mock.calls[0].arguments as unknown as [string,RequestInit];
    assert.equal(JSON.parse(String(init.body)).chainId,1);
  }
});

test('mainnet transfer approval rejects a Sepolia digest even at the same wallet and NFT addresses', async t => {
  const mainnet={...wallet,chainId:1 as const};
  const sepoliaHash=passkeySafeTransfer(wallet.address,collection,card.tokenId,recipient,'0',challengeId,11155111).transfer.hash;
  const mainnetHash=passkeySafeTransfer(wallet.address,collection,card.tokenId,recipient,'0',challengeId,1).transfer.hash;
  assert.notEqual(sepoliaHash,mainnetHash);
  let challenge=Buffer.from(sepoliaHash.slice(2),'hex').toString('base64url');
  const post=t.mock.method(globalThis,'fetch',async()=>Response.json({wallet:mainnet,collection,tokenId:card.tokenId,recipient,
    nonce:'0',challengeId,digestVersion:2,reviewVersion:2,options:{challenge,userVerification:'required'}}));
  const signal=new AbortController().signal;
  await assert.rejects(passkeyApi.prepare(mainnet,collection,card.tokenId,recipient,signal),/verify the wallet response/);
  challenge=Buffer.from(mainnetHash.slice(2),'hex').toString('base64url');
  assert.equal((await passkeyApi.prepare(mainnet,collection,card.tokenId,recipient,signal)).wallet.chainId,1);
  const [,init]=post.mock.calls[1].arguments as unknown as [string,RequestInit];
  assert.equal(JSON.parse(String(init.body)).chainId,1);
});

test('mainnet recovery uses mainnet links and never removes a Sepolia transfer with the same operation ID', async t => {
  const mainnet={...wallet,chainId:1 as const};
  const ticket=JSON.stringify({operationId:challengeId,asset:card,recipient});
  const sepoliaKey='mons.shop.passkey.transfer:11155111:'+wallet.address+':'+challengeId;
  const mainnetKey='mons.shop.passkey.transfer:1:'+wallet.address+':'+challengeId;
  window.localStorage.setItem(sepoliaKey,ticket);window.localStorage.setItem(mainnetKey,ticket);
  t.mock.method(passkeyApi,'session',async()=>({...session,wallet:mainnet}));
  t.mock.method(passkeyApi,'inventory',async()=>({collection,assets:[receipt]}));
  const status=t.mock.method(passkeyApi,'status',async()=>({operationId:challengeId,state:'confirmed' as const,transactionHash:hash}));
  const view=render(createElement(WalletPage,{chainId:1}));
  const link=await view.findByRole('link',{name:'View transaction'});
  assert.equal(link.getAttribute('href'),'https://etherscan.io/tx/'+hash);
  assert.deepEqual(status.mock.calls[0].arguments.slice(0,2),[challengeId,mainnet]);
  assert.equal(window.localStorage.getItem(mainnetKey),null);
  assert.equal(window.localStorage.getItem(sepoliaKey),ticket);
});

test('mainnet registration verification rejects another network and retains its requested scope', async t => {
  const mainnet={...wallet,chainId:1 as const};
  const proof={challengeId,response:{id:session.credentialId} as Parameters<typeof passkeyApi.verifyRegistration>[0]['response'],expiresAt:Date.now()+1000,chainId:1 as const};
  let result=session as {wallet:{address:string;chainId:number};credentialId:string};
  const post=t.mock.method(globalThis,'fetch',async()=>Response.json(result));
  const signal=new AbortController().signal;
  await assert.rejects(passkeyApi.verifyRegistration(proof,signal),/verify the wallet response/);
  result={...session,wallet:mainnet};
  assert.deepEqual(await passkeyApi.verifyRegistration(proof,signal),result);
  for(const {arguments:args} of post.mock.calls){
    const [url,init]=args as unknown as [string,RequestInit];
    assert.equal(url,'/api/passkeys/register/verify');assert.equal(JSON.parse(String(init.body)).chainId,1);
  }
});

test('an authenticated mainnet account can sign out without provisioning a wallet', async t => {
  const missing={wallet:null,credentialId:session.credentialId,chainId:1 as const,needsProvisioning:true as const};
  t.mock.method(passkeyApi,'session',async()=>missing);
  const provision=t.mock.method(passkeyApi,'provision');
  const post=t.mock.method(globalThis,'fetch',async()=>Response.json({ok:true}));
  const view=render(createElement(WalletPage,{chainId:1}));
  fireEvent.click(await view.findByRole('button',{name:'Sign out'}));
  await view.findByRole('button',{name:'Use an existing passkey'});
  assert.equal(view.queryByRole('button',{name:'Create wallet on Ethereum Mainnet'}),null);
  const [url,init]=post.mock.calls[0].arguments as unknown as [string,RequestInit];
  assert.equal(url,'/api/passkeys/logout');assert.deepEqual(JSON.parse(String(init.body)),{expectedCredentialId:session.credentialId,chainId:1});
  assert.equal(provision.mock.callCount(),0);
});

test('switching wallet networks hides the previous network while the matching session is checked', async t => {
  const mainnet={...wallet,chainId:1 as const};
  const pending=Promise.withResolvers<{wallet:typeof mainnet;credentialId:string}>();
  const read=t.mock.method(passkeyApi,'session',async()=>session as {wallet:{address:string;chainId:1|11155111};credentialId:string});
  const inventory=t.mock.method(passkeyApi,'inventory',async()=>({collection,assets:[card]}));
  const view=render(createElement(WalletPage));
  await view.findByRole('button',{name:'Send Mutating Card #6'});
  read.mock.mockImplementationOnce(()=>pending.promise);
  view.rerender(createElement(WalletPage,{chainId:1}));
  assert.equal(view.queryByRole('button',{name:'Send Mutating Card #6'}),null);
  assert.equal(view.queryByText('Ethereum Sepolia'),null);
  await act(async()=>pending.resolve({...session,wallet:mainnet}));
  await view.findByRole('button',{name:'Send Mutating Card #6'});
  assert.ok(view.getByText('Ethereum Mainnet'));
  assert.deepEqual(inventory.mock.calls.map(call=>call.arguments[0]?.chainId),[11155111,1]);
});
