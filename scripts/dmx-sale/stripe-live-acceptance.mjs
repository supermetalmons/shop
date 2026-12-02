import { randomUUID } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { parseAbi, zeroHash } from 'viem';
import { STRIPE_CHECKOUT_OPERATION_HEADER } from '../../shared/contracts.ts';
import { parseDmxStripeOrders } from '../../shared/ethereum/dmxStripeOrders.ts';
import { DMX_STRIPE_DROP_ID } from '../../shared/ethereum/dmxStripe.ts';
import { DMX_GUEST_SESSION_PATH } from '../../shared/ethereum/dmxGuest.ts';
import { withMetadataLock } from '../ethereum-metadata/lock.ts';
import { writeOwnershipFile } from '../shared/ownershipFile.ts';
import { assertTarotCredentialPin, loadTarotClaimLinks, privateDirectory, TAROT_CREDENTIAL_PIN_PATH } from '../tarot/claimLinks.ts';
import { replacementJournal } from './replacement.mjs';
import { frozenInventoryCheck, replacementAddress } from './replacementSupport.mjs';
import { admin, collection, digest, ids, provider, root } from './sepolia.mjs';

const origin = 'https://mons.shop';
const hash = value => typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value);
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const requireValue = (condition, message) => { if (!condition) throw new Error(message); };

export function acceptanceJournal(directory, projectRoot = root) {
  privateDirectory(directory, projectRoot);
  const filename = resolve(directory, 'state.json');
  return {
    async read() {
      const stat = await lstat(filename).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
      if (!stat) return null;
      requireValue(stat.isFile() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0, 'Unsafe acceptance journal permissions.');
      return JSON.parse(await readFile(filename, 'utf8'));
    },
    async save(state) { await writeOwnershipFile(filename, state); },
  };
}

export class DmxStripeLiveAcceptance {
  constructor({identity, journal, loadLinks, unallocatedCard, fetch: request = fetch, now = Date.now, createId = randomUUID}) {
    Object.assign(this, {identity, journal, loadLinks, unallocatedCard, request, now, createId});
  }

  async state(required = true) {
    const state = await this.journal.read();
    if (!state) {
      requireValue(!required, 'Create the acceptance checkout first.');
      return {version: 1, chainId: 11155111, collection: this.identity.collection, controller: this.identity.controller,
        quantity: 1, operationId: this.createId(), createdAtMs: this.now()};
    }
    requireValue(state.version === 1 && state.chainId === 11155111 && state.quantity === 1 && uuid(state.operationId) &&
      state.collection === this.identity.collection && state.controller === this.identity.controller,
    'Acceptance journal does not match this testnet replacement.');
    if (state.checkout) {
      let url;
      try { url = new URL(state.checkout.url); } catch {}
      requireValue(/^cs_test_[A-Za-z0-9_]+$/.test(state.checkout.id || '') && url?.protocol === 'https:' &&
        url.hostname === 'checkout.stripe.com' && !url.username && !url.password, 'Saved Stripe checkout is invalid.');
    }
    return state;
  }

  async call(state, path, body, extraHeaders = {}, {persistCookies = true} = {}) {
    const response = await this.request(origin + path, {method: body === undefined ? 'GET' : 'POST',
      headers: {Accept: 'application/json', Origin: origin, 'X-Mons-CSRF': '1',
        ...(body === undefined ? {} : {'Content-Type': 'application/json'}),
        ...(state.cookie ? {Cookie: state.cookie} : {}), ...extraHeaders},
      ...(body === undefined ? {} : {body: JSON.stringify(body)}),
      cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(30_000)});
    const cookies = new Map((state.cookie || '').split('; ').filter(Boolean).map(value => {
      const index = value.indexOf('='); return [value.slice(0, index), value.slice(index + 1)];
    }));
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(';', 1)[0];
      const index = pair.indexOf('=');
      if (index > 0) cookies.set(pair.slice(0, index), pair.slice(index + 1));
    }
    if (response.headers.getSetCookie().length) {
      state.cookie = [...cookies].map(([name, value]) => `${name}=${value}`).join('; ');
      if (persistCookies) await this.journal.save(state);
    }
    const text = await response.text();
    requireValue(text.length <= 131_072, 'Acceptance response exceeded its size limit.');
    let value;
    try { value = JSON.parse(text); } catch { throw new Error(`Acceptance endpoint returned invalid JSON (HTTP ${response.status}).`); }
    return {status: response.status, value};
  }

  async guestSession(state) {
    requireValue(!state.checkout || state.subject, 'The acceptance checkout is missing its original owner.');
    const candidate = {...state};
    const authentication = await this.call(candidate, `/api${DMX_GUEST_SESSION_PATH}`, {}, {}, {persistCookies: false});
    const subject = authentication.value?.subject;
    requireValue((authentication.status === 200 || authentication.status === 201) && /^anon:[0-9a-f-]{36}$/.test(subject || '') &&
      candidate.cookie && (!state.subject || state.subject === subject), 'The original DMX guest checkout session is unavailable.');
    state.cookie = candidate.cookie;
    state.subject = subject;
    await this.journal.save(state);
  }

  async config(state, creating = false) {
    const response = await this.call(state, '/api/ethereum/dmx-sale/config');
    const value = response.value;
    requireValue(response.status === 200 && value?.chainId === 11155111 && value.collectionAddress === this.identity.collection &&
      value.controllerAddress === this.identity.controller && Number.isInteger(value.remaining) && value.remaining >= 0 && value.remaining <= 499,
    'The live configuration does not match the replacement controller.');
    if (creating) requireValue(value.saleOpen && value.remaining > 0 && value.stripeCheckout?.enabled &&
      Number.isInteger(value.stripeCheckout.unitAmountCents) && value.stripeCheckout.unitAmountCents >= 50,
    'Testnet Stripe checkout is not open.');
    state.remaining = value.remaining;
    state.saleOpen = value.saleOpen === true;
    return value;
  }

  async create() {
    const state = await this.state(false);
    const config = await this.config(state, true);
    if (!state.checkout) {
      state.initialRemaining ??= config.remaining;
      state.unitAmountCents ??= config.stripeCheckout.unitAmountCents;
      await this.journal.save(state);
    }
    await this.guestSession(state);
    if (state.checkout) return {state: 'checkout_created', checkoutUrl: state.checkout.url, quantity: 1, resumed: true};
    const response = await this.call(state, '/api/checkout/session', {dropId: DMX_STRIPE_DROP_ID, quantity: 1,
      returnUrl: `${origin}/${DMX_STRIPE_DROP_ID}`}, {[STRIPE_CHECKOUT_OPERATION_HEADER]: state.operationId});
    const checkout = response.value;
    let url;
    try { url = new URL(checkout?.url); } catch {}
    requireValue(response.status === 200 && checkout?.livemode === false && /^cs_test_[A-Za-z0-9_]+$/.test(checkout.id || '') &&
      url?.protocol === 'https:' && url.hostname === 'checkout.stripe.com' && !url.username && !url.password,
    'The server did not return a valid Stripe test checkout.');
    state.checkout = {id: checkout.id, url: url.href};
    await this.journal.save(state);
    return {state: 'checkout_created', checkoutUrl: state.checkout.url, quantity: 1, resumed: false};
  }

  async cardStatus(state, tokenId, options = {}) {
    const manifest = await this.loadLinks();
    const link = manifest.links.find(value => value.tokenId === tokenId);
    requireValue(link, 'The original physical-card link is unavailable.');
    const response = await this.call(state, '/api/ethereum/tarot/status', {testnet: true, tokenId, code: link.code,
      includeFinalized: true, ...(state.claim?.tokenId === tokenId ? {requestId: state.claim.requestId} : {})});
    if (options.denied) {
      requireValue(response.status === 401 && response.value?.error?.code === 'unauthenticated', 'An unallocated sale link was unexpectedly active.');
      return {denied: true};
    }
    const value = response.value;
    requireValue(response.status === 200 && value?.config?.chainId === 11155111 && value.config.contractAddress === this.identity.collection &&
      value.config.testnet === true && value.tokenId === tokenId && value.receiptTokenId === 999_999 + tokenId && typeof value.claimed === 'boolean',
    'The original NFC status did not match the allocated card.');
    return value;
  }

  async inspect(state) {
    requireValue(state.checkout?.id && state.subject && state.cookie, 'The acceptance checkout is incomplete.');
    await this.config(state);
    await this.guestSession(state);
    const response = await this.call(state, '/api/checkout/dmx/orders', {sessionIds: [state.checkout.id]});
    requireValue(response.status === 200, 'The original private order session could not be read.');
    const orders = parseDmxStripeOrders(response.value);
    const order = orders.find(value => value.sessionId === state.checkout.id);
    state.orderState = order?.state ?? 'not_visible';
    if (order) requireValue(order.quantity === 1, 'Acceptance order quantity changed.');
    if (order?.delivery) {
      const cardIds = order.delivery.items.map(value => value.refId);
      requireValue(!state.cardIds || JSON.stringify(state.cardIds) === JSON.stringify(cardIds), 'Acceptance card assignment changed.');
      state.cardIds = cardIds;
      state.deliveryId = order.delivery.deliveryId;
    }
    if (state.cardIds?.length) {
      const status = await this.cardStatus(state, state.cardIds[0]);
      const finalized = status.finalizedState;
      requireValue(!finalized || Number.isSafeInteger(finalized.blockNumber) && finalized.blockNumber > 0 &&
        hash(finalized.blockHash) && typeof finalized.claimed === 'boolean', 'Invalid finalized original-card state.');
      const backend = status.backendClaim;
      if (backend && state.claim) {
        requireValue(backend.requestId === state.claim.requestId && backend.recipient?.toLowerCase() === this.identity.admin,
          'The sponsored claim does not match this acceptance request.');
        if (backend.transactionHash) {
          requireValue(hash(backend.transactionHash), 'Invalid sponsored claim transaction.');
          state.claim.transactionHash = backend.transactionHash;
        }
      }
      state.card = {enabled: status.config.enabled === true, claimed: status.claimed,
        finalizedClaimed: finalized?.claimed === true, finalizedBlockNumber: finalized?.blockNumber ?? null,
        finalizedBlockHash: finalized?.blockHash ?? null,
        backendState: backend?.state ?? null, backendFinalized: backend?.finalized === true};
      if (state.claim?.transactionHash) {
        const manifest = await this.loadLinks();
        const code = manifest.links.find(value => value.tokenId === state.cardIds[0]).code;
        const confirm = await this.call(state, '/api/ethereum/tarot/confirm', {testnet: true, tokenId: state.cardIds[0], code,
          wallet: this.identity.admin, transactionHash: state.claim.transactionHash, includeFinalized: true});
        requireValue(confirm.status === 200 && confirm.value?.tokenId === state.cardIds[0] &&
          confirm.value.receiptTokenId === 999_999 + state.cardIds[0] &&
          confirm.value.transactionHash?.toLowerCase() === state.claim.transactionHash.toLowerCase() &&
          ['pending', 'confirmed', 'failed'].includes(confirm.value.status) &&
          (!confirm.value.finalized || Number.isSafeInteger(confirm.value.blockNumber) && confirm.value.blockNumber > 0 && hash(confirm.value.blockHash)),
        'Claim confirmation failed.');
        state.claim.confirmation = {status: confirm.value.status, finalized: confirm.value.finalized === true,
          blockNumber: confirm.value.blockNumber, blockHash: confirm.value.blockHash};
      }
    }
    state.observedAtMs = this.now();
    await this.journal.save(state);
    return state;
  }

  summary(state) {
    return {state: state.orderState, quantity: 1, assignedCount: state.cardIds?.length ?? 0,
      remainingPublicSupply: state.remaining, saleOpen: state.saleOpen,
      originalLinkEnabled: state.card?.enabled ?? false, claimed: state.card?.claimed ?? false,
      finalizedClaim: state.claim?.confirmation?.status === 'confirmed' && state.claim.confirmation.finalized === true &&
        state.card?.finalizedClaimed === true && state.card.finalizedBlockNumber >= state.claim.confirmation.blockNumber,
      claimState: state.card?.backendState ?? null};
  }

  async status() { return this.summary(await this.inspect(await this.state())); }

  async claim() {
    const state = await this.inspect(await this.state());
    requireValue(state.orderState === 'ready_to_ship' && state.cardIds?.length === 1 && state.card?.enabled,
      'The paid card is not ready for its original-link claim.');
    if (state.card.claimed) return this.summary(state);
    state.claim ??= {tokenId: state.cardIds[0], requestId: this.createId()};
    requireValue(uuid(state.claim.requestId) && state.claim.tokenId === state.cardIds[0], 'Acceptance claim identity changed.');
    await this.journal.save(state);
    const manifest = await this.loadLinks();
    const link = manifest.links.find(value => value.tokenId === state.claim.tokenId);
    const response = await this.call(state, '/api/ethereum/tarot/claim', {testnet: true, tokenId: state.claim.tokenId,
      code: link.code, recipient: this.identity.admin, requestId: state.claim.requestId});
    const claim = response.value?.backendClaim;
    requireValue(response.status === 200 && response.value.tokenId === state.claim.tokenId &&
      response.value.receiptTokenId === 999_999 + state.claim.tokenId &&
      claim?.requestId === state.claim.requestId && claim.recipient?.toLowerCase() === this.identity.admin,
    'The sponsored claim request did not return its original identity.');
    if (claim.transactionHash) {
      requireValue(hash(claim.transactionHash), 'Invalid sponsored claim transaction.');
      state.claim.transactionHash = claim.transactionHash;
    }
    state.card.backendState = claim.state;
    await this.journal.save(state);
    return this.summary(state);
  }

  async verify() {
    const state = await this.inspect(await this.state());
    const summary = this.summary(state);
    requireValue(state.orderState === 'ready_to_ship' && summary.assignedCount === 1 && summary.finalizedClaim,
      'The paid original-link claim is not finalized yet.');
    requireValue(state.remaining <= state.initialRemaining - 1, 'Public sale supply has not reflected the allocation.');
    const manifest = await this.loadLinks();
    const unaffected = manifest.links.find(link => !ids.includes(link.tokenId));
    requireValue(unaffected, 'No unaffected NFC control is available.');
    const control = await this.cardStatus(state, unaffected.tokenId);
    requireValue(control.config.enabled === true, 'Unaffected NFC claiming is unavailable.');
    const deniedId = await this.unallocatedCard(state.cardIds);
    await this.cardStatus(state, deniedId, {denied: true});
    state.verifiedAtMs = this.now();
    state.controls = {unaffectedTokenId: unaffected.tokenId, deniedTokenId: deniedId};
    await this.journal.save(state);
    return {...summary, complete: true, originalCredentialSetPreserved: true, unaffectedLinkUsable: true,
      unallocatedSaleLinkDenied: true, publicSupplyReduced: true};
  }
}

async function liveDependencies(directory) {
  const journal = replacementJournal(directory);
  const source = journal.record('source');
  requireValue(source.version === 2 && source.chainId === 11155111 && source.collection === collection && source.admin === admin &&
    Number.isSafeInteger(source.startNonce) && source.startNonce >= 0 && journal.files().some(name => /^open-verified(?:-\d+)?\.json$/.test(name)),
  'A verified open Sepolia V2 release is required.');
  const inventory = journal.record('inventory');
  frozenInventoryCheck(inventory, source, ids, digest);
  const identity = {collection, admin, controller: replacementAddress(source)};
  const loadLinks = async () => {
    const manifest = loadTarotClaimLinks(resolve(root, '.operations/dmx-sepolia-v3'), root);
    const pin = JSON.parse(await readFile(resolve(root, TAROT_CREDENTIAL_PIN_PATH), 'utf8'));
    assertTarotCredentialPin(manifest, pin);
    requireValue(manifest.contractAddress === collection, 'Original physical links refer to another collection.');
    return manifest;
  };
  const abi = parseAbi(['function issued(uint256) view returns(bool)', 'function allocationOrderOf(uint256) view returns(bytes32)']);
  const unallocatedCard = async assigned => {
    const client = provider();
    requireValue(await client.getChainId() === 11155111, 'Acceptance RPC is not Sepolia.');
    const block = await client.getBlock({blockTag: 'latest'});
    const candidates = inventory.ids.filter(id => !assigned.includes(id)).slice(0, 32);
    const result = await client.multicall({allowFailure: false, blockNumber: block.number, contracts: candidates.flatMap(id => [
      {address: collection, abi, functionName: 'issued', args: [BigInt(id)]},
      {address: identity.controller, abi, functionName: 'allocationOrderOf', args: [BigInt(id)]},
    ])});
    requireValue((await client.getBlock({blockNumber: block.number})).hash === block.hash, 'Control-card read reorganized; retry verification.');
    const candidate = candidates.find((_, index) => result[index * 2] === false && result[index * 2 + 1] === zeroHash);
    requireValue(candidate, 'No unallocated control card was found in the bounded sample.');
    return candidate;
  };
  return {identity, loadLinks, unallocatedCard};
}

if (import.meta.main) {
  try {
    const {values, positionals} = parseArgs({allowPositionals: true, options: {directory: {type: 'string', default: resolve(root, '.operations/dmx-sale-sepolia-v2')}}});
    const command = positionals[0];
    requireValue(positionals.length === 1 && ['create', 'status', 'claim', 'verify'].includes(command), 'Use create, status, claim, or verify.');
    const directory = resolve(values.directory);
    const acceptance = resolve(directory, 'acceptance');
    privateDirectory(acceptance, root);
    const result = await withMetadataLock(resolve(acceptance, 'command.lock'), async () => {
      const runner = new DmxStripeLiveAcceptance({...await liveDependencies(directory), journal: acceptanceJournal(acceptance)});
      return runner[command]();
    });
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(String(error?.message || 'Acceptance failed.').split('\n')[0].replace(/https?:\/\/\S+|0x[0-9a-f]{40,64}/gi, '[redacted]'));
    process.exitCode = 1;
  }
}
