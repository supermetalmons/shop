import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareHistoricalCheckout } from './historical-benchmark.mjs';

const candidateCommit = 'd37e03bc17db5fb6b08463f6a61c84c6a7335c2c';
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repositoryRoot = resolve(packageRoot, '../..');
if (process.argv.length > 3) throw new Error('Usage: node --import tsx scripts/compare-gas.mjs [output.json]');
const outputPath = resolve(process.argv[2] || join(packageRoot, 'benchmarks/optimizer-500-reproduction.json'));
assert.notEqual(outputPath, join(packageRoot, 'benchmarks/optimizer-500-comparison.json'),
  'The original optimizer report is historical; choose a separate reproduction output');
const directory = mkdtempSync(join(tmpdir(), '111k-historical-optimizer-'));
const checkout = join(directory, 'checkout');
try {
  prepareHistoricalCheckout(repositoryRoot, candidateCommit, checkout);
  process.stderr.write(`Reproducing the historical optimizer comparison at ${candidateCommit}.\n`);
  execFileSync(process.execPath, ['--import', 'tsx', 'scripts/compare-gas.mjs', outputPath], {
    cwd: join(checkout, 'onchain/ethereum'), env: process.env, stdio: 'inherit',
  });
} finally {
  rmSync(directory, { recursive: true, force: true });
}
