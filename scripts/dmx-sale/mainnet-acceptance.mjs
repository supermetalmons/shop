import {randomUUID} from 'node:crypto';
import {lstat, readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {getContractAddress} from 'viem';
import {STRIPE_CHECKOUT_OPERATION_HEADER} from '../../shared/contracts.ts';
import {DMX_MAINNET_STRIPE_DROP_ID} from '../../shared/ethereum/dmxStripe.ts';
import {mainnetSaleRevokedAtMs} from '../../shared/ethereum/dmxMainnetClaimFence.ts';
import binding from '../../releases/dmx-mainnet-v1/credential-binding.json' with {type: 'json'};
import {withMetadataLock} from '../ethereum-metadata/lock.ts';
import {writeOwnershipFile} from '../shared/ownershipFile.ts';
import {privateDirectory} from '../tarot/claimLinks.ts';
import {loadMainnetClaimLinks, mainnetCredentialFingerprint} from '../tarot/mainnetClaims.ts';
import {replacementJournal} from './replacement.mjs';
import {acceptedV2SourceSha256, MainnetClosedRelease, mainnetReleaseSteps} from './mainnet-release.mjs';
import {admin, collection, digest, mainnetDirectory, reservedIds, root, unitPriceWei} from './mainnet-state.mjs';

const origin = 'https://mons.shop';
const configPath = '/api/ethereum/dmx-sale/mainnet/config';
const guestPath = '/api/auth/dmx/session';
const checkoutPath = '/api/checkout/session';
const statusPath = '/api/ethereum/tarot/status';
const allowedPaths = new Set([configPath, guestPath, checkoutPath, statusPath]);
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const hash = value => typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value);
const sha256 = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;
const requireValue = (condition, message) => { if (!condition) throw new ClosedAcceptanceError(message); };

export class ClosedAcceptanceError extends Error {}

export function closedStripePublicConfig(value) {
  return value === undefined || value !== null && typeof value === 'object' && !Array.isArray(value) &&
    value.enabled === false && (value.unitAmountCents === undefined || value.unitAmountCents === 20000);
}

export function validateMainnetApiDeployment(proof, expected) {
  const versionId = proof?.version?.id;
  requireValue(typeof versionId === 'string' && versionId.length > 0 && versionId.length <= 128 &&
    Array.isArray(proof.current?.versions) && proof.current.versions.length === 1 &&
    proof.current.versions[0].version_id === versionId && proof.current.versions[0].percentage === 100 &&
    proof.unrelatedBindingsUnchanged === true && Number.isFinite(Date.parse(proof.checkedAt)),
  'The deployed API proof does not identify one current version at 100 percent.');
  const bindings = proof.version.resources?.bindings;
  requireValue(Array.isArray(bindings), 'The deployed API binding proof is unavailable.');
  for (const [name, text] of Object.entries({ETHEREUM_DMX_MAINNET_STRIPE_ENABLED: 'false',
    ETHEREUM_DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS: '20000', ETHEREUM_DMX_MAINNET_SALE_ADDRESS: expected.controller})) {
    const matches = bindings.filter(binding => binding.name === name);
    requireValue(matches.length === 1 && matches[0].type === 'plain_text' && matches[0].text === text,
      'The deployed API binding proof does not match the closed mainnet configuration.');
  }
  const value = proof.config;
  requireValue(value?.chainId === 1 && value.collectionAddress === expected.collection && value.controllerAddress === expected.controller &&
    value.priceWei === unitPriceWei && value.remaining === 499 && value.maxQuantity === 15 && value.saleOpen === false &&
    (value.hasPurchases === undefined || value.hasPurchases === false) && closedStripePublicConfig(value.stripeCheckout),
  'The deployed API proof contains an unexpected public sale configuration.');
  return {apiVersionId: versionId, stripePriceVerifiedFrom: 'deployed-api-binding', stripeUnitAmountCents: 20000};
}

export function closedMainnetIdentity(source, proof) {
  requireValue(source?.version === 1 && source.chainId === 1 && source.collection === collection && source.admin === admin &&
    source.unitPriceWei === unitPriceWei && source.reserveHash === digest(reservedIds) &&
    source.acceptedSourceSha256 === acceptedV2SourceSha256 && Number.isSafeInteger(source.startNonce) && source.startNonce >= 0,
  'The acceptance source is not the accepted mainnet V2 release.');
  requireValue(source.address === getContractAddress({from: admin, nonce: BigInt(source.startNonce)}).toLowerCase(),
    'The acceptance source controller does not match its frozen deployment.');
  requireValue(source.baseline?.credentials?.originalCredentialSetSha256 === binding.credentialSetSha256,
    'The release does not pin the original mainnet credential set.');
  requireValue(proof?.complete === true && proof.allFinalized === true && proof.chainId === 1 && proof.collection === collection &&
    proof.controller === source.address && proof.admin === admin && proof.allocator === source.allocator &&
    proof.unitPriceWei === unitPriceWei && proof.remaining === reservedIds.length && proof.saleOpen === false &&
    proof.allocatedCount === 0 && proof.startNonce === source.startNonce && hash(proof.runtimeHash) && positiveInteger(proof.block),
  'A finalized closed mainnet release proof is required before acceptance.');
  requireValue(JSON.stringify(Object.keys(proof.transactions ?? {})) === JSON.stringify(mainnetReleaseSteps),
    'The closed release proof is missing a deployment step.');
  let previousBlock = 0;
  for (const name of mainnetReleaseSteps) {
    const transaction = proof.transactions[name];
    requireValue(transaction?.finalized === true && hash(transaction.hash) && hash(transaction.blockHash) &&
      transaction.nonce === source.steps?.[name]?.nonce && positiveInteger(transaction.block) &&
      transaction.block >= previousBlock && transaction.block <= proof.block,
    'The finalized deployment transaction proof does not match the frozen source.');
    previousBlock = transaction.block;
  }
  return {chainId: 1, collection, controller: source.address, sourceSha256: digest(source),
    closedProofSha256: digest(proof), originalCredentialSetSha256: binding.credentialSetSha256,
    deploymentBlock: proof.transactions.deploy.block, deploymentBlockHash: proof.transactions.deploy.blockHash};
}

export function closedMainnetSamples(manifest) {
  requireValue(Array.isArray(manifest?.links), 'The original mainnet link manifest is unavailable.');
  const reserved = new Set(reservedIds);
  const groups = new Map();
  for (const id of reservedIds) if (!groups.has(mainnetSaleRevokedAtMs(id))) groups.set(mainnetSaleRevokedAtMs(id), id);
  const eligible = manifest.links.map(link => link.tokenId).filter(id => !reserved.has(id));
  requireValue(eligible.length >= 3, 'Existing non-sale NFC controls are unavailable.');
  return {reserved: [...new Set([...groups.values(), reservedIds[Math.floor(reservedIds.length / 2)], reservedIds.at(-1)])],
    eligible: [eligible[0], eligible[Math.floor(eligible.length / 2)], eligible.at(-1)]};
}

export function closedAcceptanceJournal(directory, projectRoot = root) {
  privateDirectory(directory, projectRoot);
  const filename = resolve(directory, 'state.json');
  return {
    async read() {
      const stat = await lstat(filename).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
      if (!stat) return null;
      requireValue(stat.isFile() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0,
        'Unsafe closed acceptance journal permissions.');
      try { return JSON.parse(await readFile(filename, 'utf8')); }
      catch { throw new ClosedAcceptanceError('The closed acceptance journal is invalid.'); }
    },
    async save(state) { await writeOwnershipFile(filename, state); },
    async evidence(value) { await writeOwnershipFile(resolve(directory, 'verification.json'), value); },
  };
}

function cookiesAfter(current, response) {
  const cookies = new Map((current ?? '').split('; ').filter(Boolean).map(pair => {
    const index = pair.indexOf('=');
    return [pair.slice(0, index), pair.slice(index + 1)];
  }));
  for (const raw of response.headers.getSetCookie()) {
    const pair = raw.split(';', 1)[0];
    const index = pair.indexOf('=');
    if (index > 0) cookies.set(pair.slice(0, index), pair.slice(index + 1));
  }
  return [...cookies].map(([name, value]) => `${name}=${value}`).join('; ');
}

export class MainnetClosedAcceptance {
  constructor({identity, apiDeployment, journal, samples, loadLinks, fetch: request = fetch, now = Date.now, createId = randomUUID}) {
    Object.assign(this, {identity, apiDeployment, journal, samples, loadLinks, request, now, createId});
    requireValue(typeof apiDeployment?.apiVersionId === 'string' && apiDeployment.apiVersionId.length > 0 &&
      apiDeployment.stripePriceVerifiedFrom === 'deployed-api-binding' && apiDeployment.stripeUnitAmountCents === 20000,
    'A verified deployed API binding proof is required.');
    requireValue(identity?.chainId === 1 && identity.collection === collection && /^0x[0-9a-f]{40}$/.test(identity.controller ?? '') &&
      sha256(identity.sourceSha256) && sha256(identity.closedProofSha256) && sha256(identity.originalCredentialSetSha256),
    'Invalid closed acceptance identity.');
    const reserved = new Set(reservedIds);
    requireValue(JSON.stringify(Object.keys(samples ?? {}).sort()) === JSON.stringify(['eligible', 'reserved']) &&
      Array.isArray(samples.reserved) && Array.isArray(samples.eligible) &&
      samples.reserved.length > 0 && samples.reserved.length <= 8 && samples.eligible.length > 0 && samples.eligible.length <= 8 &&
      samples.reserved.every(id => reserved.has(id)) && samples.eligible.every(id => positiveInteger(id) && id <= 777 && !reserved.has(id)) &&
      new Set([...samples.reserved, ...samples.eligible]).size === samples.reserved.length + samples.eligible.length,
    'Invalid closed acceptance NFC controls.');
  }

  async state(required) {
    const state = await this.journal.read();
    if (!state) {
      requireValue(!required, 'Run closed acceptance before verifying it.');
      const operationId = this.createId();
      requireValue(uuid(operationId), 'Invalid closed acceptance operation ID.');
      return {version: 1, identity: this.identity, samples: this.samples, operationId, createdAtMs: this.now()};
    }
    requireValue(state.version === 1 && JSON.stringify(state.identity) === JSON.stringify(this.identity) &&
      JSON.stringify(state.samples) === JSON.stringify(this.samples) && uuid(state.operationId) && positiveInteger(state.createdAtMs),
    'The acceptance journal does not match this frozen mainnet release.');
    requireValue(!state.unexpectedCheckout, 'An unexpected checkout response requires private-journal reconciliation before retrying.');
    requireValue((state.subject === undefined) === (state.cookie === undefined), 'The original acceptance guest session is incomplete.');
    if (state.subject !== undefined) requireValue(/^anon:[0-9a-f-]{36}$/.test(state.subject) && typeof state.cookie === 'string' &&
      state.cookie.length > 0 && state.cookie.length <= 16_384 && !/[\r\n]/.test(state.cookie), 'The original acceptance guest session is invalid.');
    return state;
  }

  async call(state, path, body, extraHeaders = {}) {
    requireValue(allowedPaths.has(path) && (path === configPath ? body === undefined : body !== undefined),
      'This acceptance runner only permits configuration, guest-session, rejection, and NFC-status checks.');
    let response;
    try {
      response = await this.request(origin + path, {method: body === undefined ? 'GET' : 'POST',
        headers: {Accept: 'application/json', Origin: origin, 'X-Mons-CSRF': '1',
          ...(body === undefined ? {} : {'Content-Type': 'application/json'}),
          ...(state.cookie ? {Cookie: state.cookie} : {}), ...extraHeaders},
        ...(body === undefined ? {} : {body: JSON.stringify(body)}), cache: 'no-store', redirect: 'error',
        signal: AbortSignal.timeout(30_000)});
    } catch { throw new ClosedAcceptanceError('A closed acceptance endpoint is unavailable; retry the same journal.'); }
    const text = await response.text();
    requireValue(text.length <= 131_072, 'Closed acceptance response exceeded its size limit.');
    let value;
    try { value = JSON.parse(text); }
    catch { throw new ClosedAcceptanceError(`Closed acceptance returned invalid JSON (HTTP ${response.status}).`); }
    return {status: response.status, value, cookie: cookiesAfter(state.cookie, response)};
  }

  async config(state) {
    const response = await this.call(state, configPath);
    const value = response.value;
    requireValue(response.status === 200 && value?.chainId === 1 && value.collectionAddress === this.identity.collection &&
      value.controllerAddress === this.identity.controller && value.priceWei === unitPriceWei && value.maxQuantity === 15 &&
      value.remaining === 499 && value.saleOpen === false && (value.hasPurchases === undefined || value.hasPurchases === false) &&
      closedStripePublicConfig(value.stripeCheckout),
    'The live mainnet configuration is not the expected closed, untouched V2 sale.');
    return {chainId: 1, collection: this.identity.collection, controller: this.identity.controller, unitPriceWei,
      remaining: 499, saleOpen: false, stripeEnabled: false, hasPurchases: false, ...this.apiDeployment};
  }

  async guest(state) {
    const response = await this.call(state, guestPath, {});
    const subject = response.value?.subject;
    requireValue((response.status === 200 || response.status === 201) && /^anon:[0-9a-f-]{36}$/.test(subject ?? '') &&
      /(?:^|; )__Host-mons_dmx_v1=[^;\s]+/.test(response.cookie) && (!state.subject || state.subject === subject),
    'The original DMX guest acceptance session is unavailable.');
    state.cookie = response.cookie;
    state.subject = subject;
    await this.journal.save(state);
  }

  async rejectCheckout(state) {
    await this.config(state);
    if (state.checkoutRejection) {
      requireValue(state.checkoutRejection.status === 409 && state.checkoutRejection.errorCode === 'failed-precondition' &&
        positiveInteger(state.checkoutRejection.observedAtMs), 'Invalid saved closed-checkout rejection evidence.');
      return;
    }
    state.probeAttemptedAtMs ??= this.now();
    await this.journal.save(state);
    const response = await this.call(state, checkoutPath, {dropId: DMX_MAINNET_STRIPE_DROP_ID, quantity: 1,
      returnUrl: `${origin}/${DMX_MAINNET_STRIPE_DROP_ID}`}, {[STRIPE_CHECKOUT_OPERATION_HEADER]: state.operationId});
    const serialized = JSON.stringify(response.value);
    const checkoutReturned = /cs_(?:live|test)_[A-Za-z0-9_]+|checkout\.stripe\.com/i.test(serialized) ||
      response.value?.url !== undefined || response.value?.id !== undefined;
    if (checkoutReturned || response.status >= 200 && response.status < 300) {
      state.unexpectedCheckout = {status: response.status, value: response.value, observedAtMs: this.now()};
      await this.journal.save(state);
      throw new ClosedAcceptanceError('Closed admission returned an unexpected checkout; its response is retained privately.');
    }
    requireValue(response.status === 409 && response.value?.error?.code === 'failed-precondition' &&
      response.value.error.message === 'DMX Stripe checkout is unavailable.', 'Closed Stripe admission did not return the expected rejection.');
    state.checkoutRejection = {status: 409, errorCode: 'failed-precondition', observedAtMs: this.now()};
    await this.journal.save(state);
  }

  async nfc(state) {
    const manifest = await this.loadLinks();
    let denied = 0;
    let available = 0;
    let unclaimed = 0;
    for (const [kind, ids] of Object.entries(this.samples)) {
      for (const tokenId of ids) {
        const link = manifest.links.find(value => value.tokenId === tokenId);
        requireValue(link && typeof link.code === 'string' && link.code.length > 0, 'An original NFC sample is unavailable.');
        const response = await this.call(state, statusPath, {testnet: false, tokenId, code: link.code, includeFinalized: true});
        if (kind === 'reserved') {
          requireValue(response.status === 401 && response.value?.error?.code === 'unauthenticated',
            'A reserved original mainnet NFC link was unexpectedly available.');
          ++denied;
        } else {
          const value = response.value;
          requireValue(response.status === 200 && value?.config?.chainId === 1 && value.config.contractAddress === this.identity.collection &&
            value.config.testnet === false && value.config.enabled === true && value.tokenId === tokenId &&
            value.receiptTokenId === tokenId + 999_999 && typeof value.claimed === 'boolean',
          'An existing non-sale mainnet NFC status is unavailable or identifies another collection.');
          ++available;
          if (!value.claimed) ++unclaimed;
        }
      }
    }
    requireValue(unclaimed > 0, 'The NFC control sample contains no unclaimed existing card.');
    return {reservedSamplesDenied: denied, existingSamplesAvailable: available, unclaimedExistingSamples: unclaimed,
      originalCredentialManifestVerified: true, claimRequestsSent: 0};
  }

  async check(mode) {
    requireValue(mode === 'run' || mode === 'verify', 'Use run or verify for closed mainnet acceptance.');
    const state = await this.state(mode === 'verify');
    if (mode === 'verify') requireValue(state.checkoutRejection?.status === 409 &&
      state.checkoutRejection.errorCode === 'failed-precondition', 'Run the closed-checkout rejection check before verification.');
    await this.config(state);
    if (!state.subject) await this.journal.save(state);
    await this.guest(state);
    if (mode === 'run') await this.rejectCheckout(state);
    const nfc = await this.nfc(state);
    const config = await this.config(state);
    const summary = {version: 1, mode, verifiedAtMs: this.now(), complete: true, ...config,
      sourceSha256: this.identity.sourceSha256, closedProofSha256: this.identity.closedProofSha256,
      finalizedDeploymentProofMatched: true, checkoutRejected: true, checkoutRejectionStatus: 409,
      checkoutCreated: false, onchainTransactionsSent: 0, ...nfc};
    state.lastVerification = summary;
    await this.journal.save(state);
    if (this.journal.evidence) await this.journal.evidence(summary);
    return summary;
  }

  run() { return this.check('run'); }
  verify() { return this.check('verify'); }
}

function liveDependencies(directory) {
  privateDirectory(directory, root, 'existing');
  const journal = replacementJournal(directory);
  const {source} = new MainnetClosedRelease({client: null, journal}).source();
  const identity = closedMainnetIdentity(source, journal.record('closed-complete'));
  const apiDeployment = validateMainnetApiDeployment(journal.record('api-deployed'), identity);
  const loadLinks = async () => {
    const manifest = loadMainnetClaimLinks(resolve(root, '.operations/dmx-mainnet-v1'), root);
    requireValue(mainnetCredentialFingerprint(manifest) === identity.originalCredentialSetSha256,
      'The original mainnet credential manifest changed.');
    return manifest;
  };
  return loadLinks().then(manifest => ({identity, apiDeployment, loadLinks, samples: closedMainnetSamples(manifest)}));
}

if (import.meta.main) {
  try {
    const {values, positionals} = parseArgs({allowPositionals: true, options: {directory: {type: 'string', default: mainnetDirectory}}});
    const command = positionals[0];
    requireValue(positionals.length === 1 && ['run', 'verify'].includes(command), 'Use run or verify for closed mainnet acceptance.');
    const directory = resolve(values.directory);
    const dependencies = await liveDependencies(directory);
    const acceptance = resolve(directory, 'acceptance');
    privateDirectory(acceptance, root);
    const result = await withMetadataLock(resolve(acceptance, 'command.lock'), () =>
      new MainnetClosedAcceptance({...dependencies, journal: closedAcceptanceJournal(acceptance)})[command]());
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error instanceof ClosedAcceptanceError ? error.message : 'Closed mainnet acceptance failed; inspect the private release journal.');
    process.exitCode = 1;
  }
}
