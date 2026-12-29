import assert from 'node:assert/strict';
import { fstatSync, fsyncSync, mkdirSync, mkdtempDisposableSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { updateReleaseIndex } from '../../../scripts/generateReleaseIndex.ts';

const historical = '[v15 original caption](111k-catalog-v15/README.md)';
const latest = '[v16 with 2 eggs ready for holder claims, 1 egg hatched, and 3 artworks for future reveals](111k-catalog-v16/README.md)';
const initial = `# Releases\r\n| 111K mainnet artwork catalog | ${historical}, [Artist credits](artists/README.md), [v10 historical](111k-catalog-v10/README.md) |\r\nOther notes\n`;

function fixture(root: string, source = initial) {
  const releases = join(root, 'releases');
  const index = join(releases, 'README.md');
  mkdirSync(releases);
  writeFileSync(index, source);
  function add(version: number, overrides: object = {}) {
    const directory = join(releases, `111k-catalog-v${version}`);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'README.md'), 'Release notes');
    writeFileSync(join(directory, 'verification.json'), JSON.stringify({
      chainId: 1,
      verifiedUtc: '2026-12-18T19:50:54Z',
      registry: { catalogVersion: `111k-v${version}`, state: 'active', operationPointerCleared: true },
      publication: { publiclyReadyAtVerification: 2, hatchedAtVerification: 1, futureAllocations: 3 },
      ...overrides,
    }));
    return directory;
  }
  add(15);
  return {
    add,
    read: () => readFileSync(index, 'utf8'),
    check: () => updateReleaseIndex(root, '--check'),
    write: () => updateReleaseIndex(root, '--write'),
  };
}

test('only completed mainnet releases are added, preserving historical links and line endings', () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), 'release-index-'));
  const { add, read, check, write } = fixture(directory.path);
  add(16);
  add(17, { chainId: 11155111 });
  add(18, { verifiedUtc: undefined });
  add(19, { registry: { catalogVersion: '111k-v19', state: 'active', operationPointerCleared: false } });
  assert.throws(check, /generate:release-index/);
  assert.equal(read(), initial);
  write();
  const expected = initial.replace(historical, latest + ', ' + historical);
  assert.equal(read(), expected);
  check();
  write();
  assert.equal(read(), expected);
});

test('generation sorts catalog links and refreshes stale captions', () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), 'release-index-'));
  const stale = '[v16 stale](./111k-catalog-v16/README.md)';
  const { add, read, check, write } = fixture(directory.path, initial.replace(historical, historical + ', ' + stale));
  add(16);
  assert.throws(check, /generate:release-index/);
  write();
  assert.equal(read(), initial.replace(historical, latest + ', ' + historical));
  check();
});

test('duplicate links and missing release pages fail without rewriting the index', () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), 'release-index-'));
  const duplicate = initial.replace(historical, historical + ', ' + historical.replace('](', '](./'));
  const { add, read, write } = fixture(directory.path, duplicate);
  assert.throws(write, /Duplicate/);
  unlinkSync(join(add(16), 'README.md'));
  assert.throws(write, /release page/);
  assert.equal(read(), duplicate);
});

test('an interrupted index write preserves the prior file for offline replay', () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), 'release-index-'));
  const { add, read, check, write } = fixture(directory.path);
  add(16);
  assert.throws(() => updateReleaseIndex(directory.path, '--write', {
    writeFileSync(file) {
      writeFileSync(file, '# Releases');
      throw new Error('disk full');
    },
  }), /disk full/);
  assert.equal(read(), initial);
  assert.ok(!readdirSync(join(directory.path, 'releases')).some(name => name.endsWith('.tmp')));
  write();
  assert.equal(read(), initial.replace(historical, latest + ', ' + historical));
  check();
});

test('index replay retries a failed directory sync after a successful rename', () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), 'release-index-'));
  const { add, read, check } = fixture(directory.path);
  add(16);
  const syncs: string[] = [];
  const write = () => updateReleaseIndex(directory.path, '--write', {
    fsyncSync(fd) {
      const parent = fstatSync(fd).isDirectory();
      syncs.push(parent ? 'directory' : 'file');
      if (parent && syncs.length === 2) throw new Error('sync interrupted');
      fsyncSync(fd);
    },
  });
  assert.throws(write, /sync interrupted/);
  assert.equal(read(), initial.replace(historical, latest + ', ' + historical));
  write();
  assert.deepEqual(syncs, ['file', 'directory', 'directory']);
  check();
});
