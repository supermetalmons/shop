import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, watch, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Plugin } from 'vite';
import { discountProofFiles } from '../../shared/discountProofs.ts';
import { buildDiscountMerkleData } from './deploymentDiscounts.ts';
import { DISCOUNT_MERKLE_DATASET_DIRECTORY, requireDiscountMerkleDatasetIdentity } from './discountMerkleDataset.ts';

const checksumModule = 'virtual:discount-proof-checksums';

function proofAssets(directory: string) {
  const assets = new Map<string, string>();
  const checksums: Record<string, string[]> = {};
  for (const file of readdirSync(directory, { withFileTypes: true })) {
    if (!file.name.endsWith('.json')) continue;
    if (!file.isFile()) throw new Error(`Invalid discount dataset: ${file.name}`);
    const family = file.name.slice(0, -5);
    const { root, proofs } = JSON.parse(readFileSync(join(directory, file.name), 'utf8'));
    requireDiscountMerkleDatasetIdentity({ dropFamily: family, rootHex: root });
    if (!proofs || typeof proofs !== 'object' || Array.isArray(proofs) || !Object.keys(proofs).length) {
      throw new Error(`Missing discount proofs in ${file.name}`);
    }
    const rebuilt = buildDiscountMerkleData(Object.keys(proofs));
    if (rebuilt.root.toString('hex') !== root) {
      throw new Error(`Incomplete or incorrect wallet list in ${file.name}`);
    }
    if (!isDeepStrictEqual(proofs, rebuilt.proofs)) throw new Error(`Invalid discount proof in ${file.name}`);
    const buckets = Array.from({ length: discountProofFiles.count }, (): Record<string, string[]> => ({}));
    for (const [address, proof] of Object.entries(rebuilt.proofs)) {
      buckets[discountProofFiles.bucketFor(address)][address] = proof;
    }
    checksums[root] = buckets.map((entries, bucket) => {
      const source = JSON.stringify({ root, bucket, proofs: entries });
      assets.set(discountProofFiles.path(family, root, bucket), source);
      return createHash('sha256').update(source).digest('hex');
    });
  }
  return { assets, checksums };
}

// Rolldown tracks edits to known files but misses additions and removals in a watched directory.
function watchProofFiles(root: string, directory: string) {
  const cache = join(root, '.cache');
  mkdirSync(cache, { recursive: true });
  const stamp = join(cache, `discount-watch-${randomUUID()}`);
  let revision = 0;
  writeFileSync(stamp, '0');
  const watcher = watch(directory, { persistent: false }, (_, name) => {
    if (!name || name.endsWith('.json')) writeFileSync(stamp, String(++revision));
  });
  return { stamp, close() { watcher.close(); rmSync(stamp, { force: true }); } };
}

export function discountProofAssets(): Plugin {
  let directory: string;
  let files: ReturnType<typeof proofAssets> = { assets: new Map(), checksums: {} };
  let changes: ReturnType<typeof watchProofFiles> | undefined;
  return {
    name: 'discount-proof-assets',
    configResolved(config) {
      directory = join(config.root, DISCOUNT_MERKLE_DATASET_DIRECTORY);
      if (config.build.watch) changes = watchProofFiles(config.root, directory);
    },
    closeWatcher() { changes?.close(); },
    buildStart() {
      if (this.environment.mode === 'dev') return;
      if (changes) this.addWatchFile(changes.stamp);
      files = proofAssets(directory);
    },
    resolveId(id) {
      if (id === checksumModule) return '\0' + id;
    },
    load(id) {
      if (id !== '\0' + checksumModule) return;
      if (changes) this.addWatchFile(changes.stamp);
      return `export default ${JSON.stringify(files.checksums)};`;
    },
    generateBundle() {
      for (const [fileName, source] of files.assets) {
        this.emitFile({ type: 'asset', fileName, source });
      }
    },
    configureServer(server) {
      const reload = () => {
        try {
          files = proofAssets(directory);
          return true;
        } catch (error) {
          server.config.logger.error(`Failed to load discount proofs: ${error}`);
          return false;
        }
      };
      if (existsSync(directory)) reload();
      server.watcher.on('all', (_, file) => {
        if (dirname(file) !== directory || !file.endsWith('.json') || !reload()) return;
        for (const { moduleGraph } of Object.values(server.environments)) {
          const module = moduleGraph.getModuleById('\0' + checksumModule);
          if (module) moduleGraph.invalidateModule(module);
        }
        server.ws.send({ type: 'full-reload' });
      });
      server.middlewares.use((request, response, next) => {
        if (!request.url?.startsWith(`/${discountProofFiles.directory}/`)) return next();
        const body = files.assets.get(request.url.slice(1).split('?')[0]);
        response.setHeader('Cache-Control', 'no-store');
        response.setHeader('Content-Type', 'application/json');
        response.statusCode = body ? 200 : 404;
        response.end(body);
      });
    },
  };
}
