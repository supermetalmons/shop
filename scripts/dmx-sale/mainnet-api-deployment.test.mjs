import assert from 'node:assert/strict';
import test from 'node:test';
import {currentMainnetApiDeployment, readCurrentMainnetApiDeployment, sameMainnetApiDeployment,
  validateMainnetApiDeployment} from './mainnet-api-deployment.mjs';

const expected = {controller: `0x${'11'.repeat(20)}`, collection: `0x${'22'.repeat(20)}`,
  deploymentBlock: 26544671, deploymentBlockHash: `0x${'33'.repeat(32)}`};
const versionId = '44444444-4444-4444-8444-444444444444';
const deploymentId = '55555555-5555-4555-8555-555555555555';

function fixture() {
  const current = {id: deploymentId, created_on: '2026-12-03T00:00:00Z', versions: [{version_id: versionId, percentage: 100}]};
  const version = {id: versionId, resources: {bindings: [
    ...Object.entries({ETHEREUM_DMX_MAINNET_STRIPE_ENABLED: 'false', ETHEREUM_DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS: '20000',
      ETHEREUM_DMX_MAINNET_SALE_ADDRESS: expected.controller, ETHEREUM_DMX_MAINNET_SALE_DEPLOYMENT_BLOCK: '26544671',
      ETHEREUM_DMX_MAINNET_SALE_DEPLOYMENT_BLOCK_HASH: expected.deploymentBlockHash,
      ETHEREUM_TAROT_MAINNET_CONTRACT_ADDRESS: expected.collection, ETHEREUM_TAROT_MAINNET_ENABLED: 'true',
      ETHEREUM_TAROT_MAINNET_SPONSORSHIP_ENABLED: 'true'}).map(([name, text]) => ({name, type: 'plain_text', text})),
    ...['ETHEREUM_TAROT_MAINNET_SIGNER_SECRET', 'ETHEREUM_TAROT_MAINNET_RELAYER_SECRET', 'ETHEREUM_DMX_MAINNET_ALLOCATOR_SECRET']
      .map(name => ({name, type: 'secret_text'})),
  ]}};
  return {worker: 'mons-shop-api', accountId: 'e25f90fc073ea309b54b8b5144bf28e0', current, version,
    checkedAt: '2026-12-03T00:01:00.000Z'};
}

test('current API metadata is read twice around the selected version and saved only after verification', async () => {
  const proof = fixture();
  const reads = [];
  const saved = [];
  const result = await readCurrentMainnetApiDeployment(expected, {now: () => Date.parse(proof.checkedAt),
    read: async args => {
      reads.push(args);
      return structuredClone(args[0] === 'deployments' ? {deployments: [proof.current]} : {id: versionId, bindings: proof.version.resources.bindings});
    }, save: value => saved.push(value)});
  assert.deepEqual(reads, [['deployments', 'list'], ['versions', 'get', versionId], ['deployments', 'list']]);
  assert.deepEqual(saved, [proof]);
  assert.equal(result.apiVersionId, versionId);
  assert.equal(result.apiDeploymentId, deploymentId);
  assert.equal(result.stripePriceVerifiedFrom, 'current-deployed-api-binding');
  assert.equal(result.stripeUnitAmountCents, 20000);
  assert.match(result.apiBindingsSha256, /^[0-9a-f]{64}$/);
});

test('current hidden price, admission, deployment identity and claim controls are mandatory', () => {
  for (const [name, text] of Object.entries({ETHEREUM_DMX_MAINNET_STRIPE_ENABLED: 'true',
    ETHEREUM_DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS: '30000', ETHEREUM_DMX_MAINNET_SALE_ADDRESS: expected.collection,
    ETHEREUM_DMX_MAINNET_SALE_DEPLOYMENT_BLOCK: '26544672', ETHEREUM_DMX_MAINNET_SALE_DEPLOYMENT_BLOCK_HASH: `0x${'44'.repeat(32)}`,
    ETHEREUM_TAROT_MAINNET_CONTRACT_ADDRESS: expected.controller, ETHEREUM_TAROT_MAINNET_ENABLED: 'false',
    ETHEREUM_TAROT_MAINNET_SPONSORSHIP_ENABLED: 'false'})) {
    const proof = fixture();
    proof.version.resources.bindings.find(binding => binding.name === name).text = text;
    assert.throws(() => validateMainnetApiDeployment(proof, expected), /current API binding/);
  }
  for (const name of ['ETHEREUM_TAROT_MAINNET_SIGNER_SECRET', 'ETHEREUM_TAROT_MAINNET_RELAYER_SECRET',
    'ETHEREUM_DMX_MAINNET_ALLOCATOR_SECRET']) {
    const proof = fixture();
    proof.version.resources.bindings = proof.version.resources.bindings.filter(binding => binding.name !== name);
    assert.throws(() => validateMainnetApiDeployment(proof, expected), /credential binding/);
  }
});

test('deployment selection uses creation time and rejects malformed provider fields', () => {
  const {current} = fixture();
  const previous = {...current, id: '66666666-6666-4666-8666-666666666666', created_on: '2026-12-02T00:00:00Z'};
  for (const rows of [[previous, current], [current, previous]]) {
    assert.deepEqual(currentMainnetApiDeployment(rows), current);
  }
  for (const row of [{...current, id: [deploymentId]}, {...current, created_on: 1},
    {...current, versions: [{version_id: [versionId], percentage: 100}]}, {...current, versions: [null]}]) {
    assert.throws(() => currentMainnetApiDeployment([row]));
  }
});

test('ambiguous, partial, wrong-version and duplicate-binding metadata is rejected', () => {
  const proof = fixture();
  assert.throws(() => currentMainnetApiDeployment([]));
  assert.throws(() => currentMainnetApiDeployment([proof.current, {...proof.current, id: '66666666-6666-4666-8666-666666666666'}]));
  for (const versions of [[{version_id: versionId, percentage: 50}],
    [{version_id: versionId, percentage: 100}, {version_id: '66666666-6666-4666-8666-666666666666', percentage: 0}]]) {
    assert.throws(() => currentMainnetApiDeployment([{...proof.current, versions}]));
  }
  assert.throws(() => validateMainnetApiDeployment({...proof, worker: 'another-worker'}, expected));
  assert.throws(() => validateMainnetApiDeployment({...proof, accountId: 'another-account'}, expected));
  assert.throws(() => validateMainnetApiDeployment({...proof, version: {...proof.version, id: '66666666-6666-4666-8666-666666666666'}}, expected));
  proof.version.resources.bindings.push({...proof.version.resources.bindings[0]});
  assert.throws(() => validateMainnetApiDeployment(proof, expected), /Invalid deployed API bindings/);
});

test('staged acceptance distinguishes disabled preparation from enabled live fulfillment', () => {
  const proof = fixture();
  const bindings = proof.version.resources.bindings;
  assert.throws(() => validateMainnetApiDeployment(proof, {...expected, stage: 'prepared'}), /current API binding/);
  bindings.find(binding => binding.name === 'ETHEREUM_DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS').text = '19900';
  assert.equal(validateMainnetApiDeployment(proof, {...expected, stage: 'prepared'}).stripeUnitAmountCents, 19900);
  assert.throws(() => validateMainnetApiDeployment(proof, {...expected, stage: 'closed'}), /current API binding/);
  bindings.find(binding => binding.name === 'ETHEREUM_DMX_MAINNET_STRIPE_ENABLED').text = 'true';
  assert.throws(() => validateMainnetApiDeployment(proof, {...expected, stage: 'open'}), /credential binding/);
  bindings.push({name: 'STRIPE_WEBHOOK_SECRET', type: 'secret_text'});
  assert.throws(() => validateMainnetApiDeployment(proof, {...expected, stage: 'open'}), /live Stripe credentials/);
  bindings.push({name: 'STRIPE_RESTRICTED_KEY_LIVE', type: 'secret_text'});
  for (const stage of ['open', 'unfunded', 'prepared-enabled']) validateMainnetApiDeployment(proof, {...expected, stage});
  assert.throws(() => validateMainnetApiDeployment(proof, {...expected, stage: 'prepared'}));
});

test('a redeployment during metadata capture fails before saving a successful snapshot', async () => {
  const proof = fixture();
  let readCount = 0;
  let saved = false;
  await assert.rejects(readCurrentMainnetApiDeployment(expected, {read: async args => {
    if (args[0] === 'versions') return {id: versionId, bindings: proof.version.resources.bindings};
    return {deployments: [{...proof.current, ...(readCount++ ? {id: '66666666-6666-4666-8666-666666666666'} : {})}]};
  }, save: () => {saved = true;}}), /changed during metadata/);
  assert.equal(saved, false);
});

test('acceptance detects new deployments and binding drift while allowing different observation times', () => {
  const proof = fixture();
  const before = validateMainnetApiDeployment(proof, expected);
  sameMainnetApiDeployment(before, {...before, apiObservedAt: '2026-12-03T00:02:00Z'});
  for (const field of ['apiDeploymentId', 'apiVersionId', 'apiBindingsSha256']) {
    assert.throws(() => sameMainnetApiDeployment(before, {...before, [field]: 'changed'}), /changed during acceptance/);
  }
  assert.throws(() => sameMainnetApiDeployment({}, before), /Missing current/);
  const reordered = structuredClone(proof);
  reordered.version.resources.bindings.reverse();
  sameMainnetApiDeployment(before, validateMainnetApiDeployment(reordered, expected));
  reordered.version.resources.bindings.push({name: 'UNRELATED_SETTING', type: 'plain_text', text: 'changed'});
  assert.throws(() => sameMainnetApiDeployment(before, validateMainnetApiDeployment(reordered, expected)), /changed during acceptance/);
});
