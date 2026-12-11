import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {resolve} from 'node:path';
import {apiWorkerName, accountId as configuredAccount} from '../../cloud/workers/api/resources.ts';
import {cfBinary, createOperatorDirectory, operatorEnvironment} from '../shared/cloudflareCli.ts';
import {DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS} from '../../shared/ethereum/dmxStripe.ts';
import {writeJsonOnce} from '../shared/durableJsonJournal.ts';
import {privateDirectory} from '../tarot/claimLinks.ts';
import {digest, loadMainnetEnvironment, root} from './mainnet-state.mjs';

const worker = 'mons-shop-api';
const accountId = 'e25f90fc073ea309b54b8b5144bf28e0';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const hash = /^0x[0-9a-f]{64}$/;
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;

export function currentMainnetApiDeployment(rows) {
  assert.ok(Array.isArray(rows) && rows.length > 0 && rows.every(row => uuid.test(row?.id ?? '') &&
    Number.isFinite(Date.parse(row.created_on))), 'Current API deployment metadata is unavailable');
  const sorted = rows.toSorted((a, b) => Date.parse(b.created_on) - Date.parse(a.created_on));
  const current = sorted[0];
  assert.ok(sorted.length === 1 || Date.parse(current.created_on) > Date.parse(sorted[1].created_on),
    'Current API deployment is ambiguous');
  assert.ok(Array.isArray(current.versions) && current.versions.length === 1 &&
    uuid.test(current.versions[0].version_id ?? '') && current.versions[0].percentage === 100,
  'The API must serve one version at 100 percent');
  return {id: current.id, created_on: current.created_on, versions: current.versions};
}

export function validateMainnetApiDeployment(proof, expected) {
  const current = currentMainnetApiDeployment([proof.current]);
  assert.equal(proof.worker, worker, 'Wrong API Worker');
  assert.equal(proof.accountId, accountId, 'Wrong API account');
  assert.ok(Number.isFinite(Date.parse(proof.checkedAt)), 'Missing API observation time');
  assert.equal(proof.version?.id, current.versions[0].version_id, 'API version differs from the current deployment');
  assert.ok(Number.isSafeInteger(expected.deploymentBlock) && expected.deploymentBlock > 0 &&
    hash.test(expected.deploymentBlockHash ?? ''), 'Missing frozen controller deployment identity');
  const bindings = proof.version.resources?.bindings;
  assert.ok(Array.isArray(bindings) && bindings.every(binding => typeof binding?.name === 'string') &&
    new Set(bindings.map(binding => binding.name)).size === bindings.length, 'Invalid deployed API bindings');
  const stripeEnabled = ['prepared-enabled', 'open', 'unfunded'].includes(expected.stage);
  const stripeUnitAmountCents = !expected.stage || expected.stage === 'closed' ? 20000 : DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS;
  const required = {
    ETHEREUM_DMX_MAINNET_STRIPE_ENABLED: String(stripeEnabled),
    ETHEREUM_DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS: String(stripeUnitAmountCents),
    ETHEREUM_DMX_MAINNET_SALE_ADDRESS: expected.controller,
    ETHEREUM_DMX_MAINNET_SALE_DEPLOYMENT_BLOCK: String(expected.deploymentBlock),
    ETHEREUM_DMX_MAINNET_SALE_DEPLOYMENT_BLOCK_HASH: expected.deploymentBlockHash,
    ETHEREUM_TAROT_MAINNET_CONTRACT_ADDRESS: expected.collection,
    ETHEREUM_TAROT_MAINNET_ENABLED: 'true',
    ETHEREUM_TAROT_MAINNET_SPONSORSHIP_ENABLED: 'true',
  };
  for (const [name, text] of Object.entries(required)) {
    const binding = bindings.find(value => value.name === name);
    assert.ok(binding?.type === 'plain_text' && binding.text === text,
      `The current API binding does not match the expected mainnet configuration: ${name}`);
  }
  for (const name of ['ETHEREUM_TAROT_MAINNET_SIGNER_SECRET', 'ETHEREUM_TAROT_MAINNET_RELAYER_SECRET',
    'ETHEREUM_DMX_MAINNET_ALLOCATOR_SECRET', ...(stripeEnabled ? ['STRIPE_WEBHOOK_SECRET'] : [])]) {
    assert.equal(bindings.find(binding => binding.name === name)?.type, 'secret_text',
      `The current API is missing a required mainnet credential binding: ${name}`);
  }
  if (stripeEnabled) assert.ok(bindings.some(binding => binding.type === 'secret_text' &&
    ['STRIPE_SECRET_KEY_LIVE', 'STRIPE_RESTRICTED_KEY_LIVE'].includes(binding.name)), 'The current API is missing live Stripe credentials');
  return {apiVersionId: proof.version.id, apiDeploymentId: current.id,
    apiBindingsSha256: digest(canonical(bindings.toSorted((a, b) => a.name.localeCompare(b.name)))),
    apiObservedAt: proof.checkedAt, stripePriceVerifiedFrom: 'current-deployed-api-binding', stripeUnitAmountCents};
}

function cloudflareRead(args) {
  loadMainnetEnvironment();
  assert.equal(apiWorkerName, worker, 'Wrong local API Worker configuration');
  assert.equal(configuredAccount, accountId, 'Wrong local API account configuration');
  const env = operatorEnvironment();
  let output;
  try {
    using directory = createOperatorDirectory();
    output = execFileSync(process.execPath, [cfBinary, 'workers', ...args, '--worker', worker], {
      cwd: directory.path, encoding: 'utf8', env,
      stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000, maxBuffer: 8 * 1024 * 1024});
  } catch {throw new Error('Current API deployment lookup failed; retry verification');}
  try {return JSON.parse(output);}
  catch {throw new Error('Current API deployment lookup returned invalid JSON');}
}

export async function readCurrentMainnetApiDeployment(expected, {read = cloudflareRead, save, now = Date.now} = {}) {
  const current = currentMainnetApiDeployment((await read(['deployments', 'list'])).deployments);
  const {bindings, ...versionInfo} = await read(['versions', 'get', current.versions[0].version_id]);
  const version = {...versionInfo, resources: {bindings}};
  const after = currentMainnetApiDeployment((await read(['deployments', 'list'])).deployments);
  assert.deepEqual(after, current, 'API deployment changed during metadata verification');
  const proof = {worker, accountId, current, version, checkedAt: new Date(now()).toISOString()};
  const result = validateMainnetApiDeployment(proof, expected);
  if (save) await save(proof);
  return result;
}

export function sameMainnetApiDeployment(before, after) {
  for (const field of ['apiDeploymentId', 'apiVersionId', 'apiBindingsSha256']) {
    assert.ok(typeof before?.[field] === 'string' && before[field].length > 0, 'Missing current API deployment evidence');
    assert.equal(after?.[field], before[field], 'API deployment or bindings changed during acceptance');
  }
}

export function mainnetApiDeploymentReader(expected, directory) {
  return () => readCurrentMainnetApiDeployment(expected, {save: proof => {
    const output = resolve(directory, 'api-verifications');
    privateDirectory(output, root);
    writeJsonOnce(resolve(output, `check-${Date.now()}-${randomUUID()}.json`), proof);
  }});
}
