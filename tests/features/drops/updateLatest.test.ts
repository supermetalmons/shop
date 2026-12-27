import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('latest prepares the installed Playwright browser before checks and respects externally managed browsers', t => {
  const root = mkdtempSync(join(tmpdir(), 'shop-latest-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const nodeVersion = readFileSync(new URL('../../../.nvmrc', import.meta.url), 'utf8').trim();
  const { packageManager } = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'));
  copyFileSync(new URL('../../../scripts/updateLatest.mjs', import.meta.url), join(root, 'updateLatest.mjs'));
  writeFileSync(join(root, 'toolchain.mjs'), `Object.defineProperty(process, 'version', { value: 'v${nodeVersion}' });`);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ workspaces: [], devDependencies: { playwright: '1.0.0' } }));
  writeFileSync(join(root, 'package-lock.json'), '{}');
  mkdirSync(join(root, 'node_modules/npm-check-updates'), { recursive: true });
  writeFileSync(join(root, 'node_modules/npm-check-updates/index.js'), "module.exports = async () => ({ playwright: '2.0.0' });");
  mkdirSync(join(root, 'node_modules/playwright'));
  writeFileSync(join(root, 'node_modules/playwright/cli.js'), `
    console.log('event: ' + process.argv.slice(2).join(' '));
    if (process.env.FAIL_BROWSER) process.exit(1);
  `);
  writeFileSync(join(root, 'npm'), `#!/bin/sh
case "$1" in
  --version) echo '${packageManager.split('@')[1]}' ;;
  view) echo '"1.0.0"' ;;
  install) echo 'event: dependencies' ;;
  install-scripts) echo '{}' ; [ -z "$FAIL_REVIEW" ] ;;
  run) echo "event: $2" ;;
  *) exit 2 ;;
esac
`, { mode: 0o755 });

  function run(env = {}, args: string[] = [], status = 0) {
    const result = spawnSync(process.execPath, ['--import', './toolchain.mjs', 'updateLatest.mjs', ...args], {
      cwd: root, env: { PATH: root, ...env }, encoding: 'utf8',
    });
    assert.equal(result.status, status, result.stderr);
    return [...result.stdout.matchAll(/^event: (.+)$/gm)].map(match => match[1]);
  }

  const browser = 'install --only-shell --no-remove chromium';
  assert.deepEqual(run({}, ['--check']), []);
  assert.deepEqual(run({ FAIL_REVIEW: '1' }, [], 1), ['dependencies']);
  assert.deepEqual(run({ FAIL_BROWSER: '1' }, [], 1), ['dependencies', browser]);
  assert.deepEqual(run(), ['dependencies', browser, 'check']);
  assert.deepEqual(run({ SHOP_HEADLESS_CHROMIUM: '/custom/chromium' }), ['dependencies', 'check']);
  assert.deepEqual(run({ PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1' }), ['dependencies', 'check']);
  assert.deepEqual(run({ PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: 'false' }), ['dependencies', browser, 'check']);
});
