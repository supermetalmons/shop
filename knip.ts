import type { KnipConfig } from 'knip';
import { readdirSync } from 'node:fs';

const newDropEntries = readdirSync(new URL('./scripts/newDrops/', import.meta.url), { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith('.ts') && !entry.name.startsWith('.'))
  .map((entry) => `scripts/newDrops/${entry.name}`);

const config = {
  compilers: {
    json: () => 'export default null;',
  },
  ignoreIssues: {
    'src/lib/miNotePackRenderSetup.ts': ['exports', 'types'],
    'shared/ethereum/abi.generated.ts': ['files'],
    'shared/ethereum/revealCatalogChecksums.json': ['files'],
  },
  workspaces: {
    '.': {
      entry: [
        'src/renderer/main.tsx!',
        'src/static-render/clearCards.tsx!',
        'scripts/mi-note-video/harness.tsx',
        'scripts/shared/storefrontStartup.ts',
        'scripts/validate-api-bundle.ts',
        'scripts/mi-note-video/*.mjs',
        'scripts/mi-note-video/tests/*.{test.ts,test.mjs}',
        'src/lib/miNotePackRenderSetup.ts!',
        ...newDropEntries,
        'scripts/newPreorderCollections/*.ts',
        'tests/api/*.test.ts',
        'tests/integration/*.test.ts',
        'tests/types/*.ts',
        'tests/ethereum/*.test.ts',
        'tests/*.test.ts',
      ],
      project: [
        'src/**/*.{ts,tsx}!',
        'shared/**/*.ts!',
        'shared/**/*.json!',
        'scripts/**/*.{ts,mjs}',
        'scripts/mi-note-video/*.tsx',
        'tests/**/*.ts',
      ],
      ignoreDependencies: ['buffer'],
      ignoreBinaries: ['solana', 'forge', 'anvil', 'cast', 'magick'],
      ignoreExportsUsedInFile: { type: true },
    },
    'cloud/workers/api': {
      cloudflare: false,
      entry: ['src/index.ts!', 'cloudflare.config.ts!', 'test/*.test.ts', 'runtime-test/*.test.ts', 'runtime-test/*FixtureWorker.ts'],
      project: ['src/**/*.ts!', '*.{ts,json}!', '!package.json', 'test/**/*.ts', 'runtime-test/**/*.ts'],
      ignoreExportsUsedInFile: { type: true },
    },
    'cloud/workers/frontend': {
      cloudflare: false,
      entry: ['src/index.ts!', 'cloudflare.config.ts!', 'test/*.test.ts'],
      project: ['src/**/*.ts!', '*.{ts,json}!', '!package.json', 'test/**/*.ts'],
      ignoreExportsUsedInFile: { type: true },
    },
    'onchain/ethereum': {
      entry: ['scripts/*.mjs', 'fixtures/**/*.json'],
      project: ['scripts/*.mjs', 'fixtures/**/*.json'],
      ignoreDependencies: ['@openzeppelin/contracts', 'erc721a'],
      ignoreBinaries: ['forge', 'anvil'],
    },
  },
} satisfies KnipConfig;

export default config;
