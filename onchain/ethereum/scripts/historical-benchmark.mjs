import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export function prepareHistoricalCheckout(repositoryRoot, candidateCommit, checkout) {
  const git = args => execFileSync('git', args, { cwd: repositoryRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git(['cat-file', '-e', `${candidateCommit}^{commit}`]);
  git(['clone', '--quiet', '--shared', '--no-checkout', repositoryRoot, checkout]);
  git(['-C', checkout, 'sparse-checkout', 'set', 'onchain/ethereum', 'shared/ethereum']);
  git(['-C', checkout, 'checkout', '--quiet', '--detach', candidateCommit]);
  const packageRoot = join(checkout, 'onchain/ethereum');
  for (const cwd of [checkout, packageRoot]) {
    execFileSync('npm', ['ci', '--ignore-scripts', '--include=dev', '--no-fund', '--no-audit', '--prefer-offline'],
      { cwd, stdio: ['ignore', 'ignore', 'inherit'] });
  }
  const pinnedPackage = JSON.parse(git(['show', `${candidateCommit}:onchain/ethereum/package.json`]));
  const pinnedRoot = JSON.parse(git(['show', `${candidateCommit}:package.json`]));
  for (const [name, version] of Object.entries(pinnedPackage.devDependencies)) {
    assert.equal(JSON.parse(readFileSync(join(packageRoot, 'node_modules', name, 'package.json'), 'utf8')).version,
      version, `Historical contract dependency changed: ${name}`);
  }
  for (const name of ['@noble/curves', '@noble/hashes']) {
    assert.equal(JSON.parse(readFileSync(join(checkout, 'node_modules', name, 'package.json'), 'utf8')).version,
      pinnedRoot.dependencies[name], `Historical signing dependency changed: ${name}`);
  }
}
