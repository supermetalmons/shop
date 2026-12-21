import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareHistoricalCheckout } from './historical-benchmark.mjs';

const candidateCommit = 'b184cb4cbed24e0f306ee27d18c06d84debe3018';
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repositoryRoot = resolve(packageRoot, '../..');
const history = process.argv[2] === '--history';
const args = process.argv.slice(history ? 3 : 2);
if (args.length > 1) throw new Error('Usage: node --import tsx scripts/benchmark-delivery-configs.mjs [--history] [output.json]');
const script = history ? 'scripts/benchmark-registered-delivery.mjs' : 'scripts/benchmark-delivery-configs.mjs';
const defaultOutput = join(packageRoot, 'benchmarks', history ?
  'registered-delivery-reproduction.json' : 'v10-registered-delivery-reproduction.json');
const outputPath = resolve(args[0] || defaultOutput);
const repositoryStat = statSync(repositoryRoot);
let ancestor = outputPath;
while (!existsSync(ancestor)) ancestor = dirname(ancestor);
let insideRepository = false;
for (ancestor = realpathSync(ancestor);; ancestor = dirname(ancestor)) {
  const entry = statSync(ancestor);
  if (entry.dev === repositoryStat.dev && entry.ino === repositoryStat.ino) {
    insideRepository = true;
    break;
  }
  if (ancestor === dirname(ancestor)) break;
}
const outputStat = lstatSync(outputPath, { throwIfNoEntry: false });
const defaultDirectory = statSync(dirname(defaultOutput));
const outputDirectory = statSync(dirname(outputPath), { throwIfNoEntry: false });
const isDefaultOutput = basename(outputPath) === basename(defaultOutput) &&
  outputDirectory?.dev === defaultDirectory.dev && outputDirectory?.ino === defaultDirectory.ino;
assert.ok((!outputStat || (outputStat.isFile() && outputStat.nlink === 1)) &&
  (isDefaultOutput || !insideRepository),
  'Historical delivery reports are protected; use the reproduction output or a path outside the repository');
const directory = mkdtempSync(join(tmpdir(), '111k-historical-delivery-'));
const checkout = join(directory, 'checkout');
try {
  prepareHistoricalCheckout(repositoryRoot, candidateCommit, checkout);
  process.stderr.write(`Reproducing the historical registered-delivery comparison at ${candidateCommit}.\n`);
  execFileSync(process.execPath, ['--import', 'tsx', script, outputPath], {
    cwd: join(checkout, 'onchain/ethereum'), env: process.env, stdio: 'inherit',
  });
} finally {
  rmSync(directory, { recursive: true, force: true });
}
