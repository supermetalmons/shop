import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseReceiptTokenIds, requireReceiptAddress } from './model.ts';
import { runReceiptOperation, type ReceiptOperationDependencies } from './operation.ts';

export const RECEIPT_USAGE = `Usage: npm run ethereum:receipts -- COMMAND --directory DIR [options]

Commands: prepare, sign, broadcast, verify, apply, observe, finalize
prepare --network mainnet --deployment-id mainnet-v1 --holder ADDRESS --token-ids IDS
        --image-manifest FILE --max-fee-wei INTEGER
sign    --signers PRIVATE_PROFILE_JSON [--renew-authorization]

All later phases use the frozen directory. This flow charges zero delivery fee,
burns only the selected artwork NFTs, and creates no shipping or Commerce order.
Images must already be uploaded. Finalize requires Ethereum finality and a
successful 305-second metadata observation before removing private raw journals.
`;
export function parseReceiptCliArgs(args: string[]) {
  const { values, positionals, tokens } = parseArgs({ args, allowPositionals: true, tokens: true, options: {
    directory: { type: 'string' }, network: { type: 'string' }, 'deployment-id': { type: 'string' }, holder: { type: 'string' },
    'token-ids': { type: 'string' }, 'image-manifest': { type: 'string' }, 'max-fee-wei': { type: 'string' },
    signers: { type: 'string' }, 'renew-authorization': { type: 'boolean' }, help: { type: 'boolean' },
  } });
  if (values.help) return null;
  const seen = new Set<string>();
  for (const token of tokens) if (token.kind === 'option') {
    assert.ok(!seen.has(token.name), `Duplicate option --${token.name}`); seen.add(token.name);
  }
  assert.equal(positionals.length, 1, RECEIPT_USAGE);
  const command = positionals[0] as Parameters<typeof runReceiptOperation>[0];
  assert.ok(['prepare', 'sign', 'broadcast', 'verify', 'apply', 'observe', 'finalize'].includes(command), RECEIPT_USAGE);
  assert.ok(!values['renew-authorization'] || command === 'sign', 'Authorization renewal applies only to sign');
  assert.ok(values.directory?.trim(), 'An operation --directory is required');
  const directory = resolve(values.directory!);
  const prepareOptions = ['network', 'deployment-id', 'holder', 'token-ids', 'image-manifest', 'max-fee-wei'] as const;
  if (command === 'prepare') {
    assert.equal(values.network, 'mainnet', 'Explicit --network mainnet is required');
    assert.equal(values['deployment-id'], 'mainnet-v1', 'Explicit --deployment-id mainnet-v1 is required');
    assert.ok(values['image-manifest']?.trim(), '--image-manifest is required');
    assert.ok(/^[1-9]\d{0,17}$/.test(values['max-fee-wei'] ?? ''), '--max-fee-wei must be positive decimal wei');
    assert.equal(values.signers, undefined, 'Signing profiles apply only to sign');
    return { command, directory, prepare: { directory, network: 'mainnet' as const, deploymentId: 'mainnet-v1' as const,
      holder: requireReceiptAddress(values.holder), tokenIds: parseReceiptTokenIds(values['token-ids'] ?? ''),
      renderManifestPath: resolve(values['image-manifest']!), maximumFeeWei: values['max-fee-wei']! } };
  }
  assert.ok(prepareOptions.every(key => values[key] === undefined), 'Later phases only accept frozen operation inputs');
  if (command === 'sign') assert.ok(values.signers?.trim(), 'Signing requires --signers');
  else assert.equal(values.signers, undefined, 'Signing profiles apply only to sign');
  return { command, directory, ...(values.signers ? { signers: resolve(values.signers) } : {}),
    ...(values['renew-authorization'] ? { renewAuthorization: true } : {}) };
}
export async function receiptCliMain(args: string[], dependencies: ReceiptOperationDependencies = {}): Promise<unknown> {
  const options = parseReceiptCliArgs(args);
  if (!options) return RECEIPT_USAGE;
  return runReceiptOperation(options.command, options, dependencies);
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  receiptCliMain(process.argv.slice(2)).then(result => console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2)))
    .catch(error => { console.error(error instanceof Error ? error.message : 'Receipt operation failed'); process.exitCode = 1; });
}
