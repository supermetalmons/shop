const replayInputs = ['original-input.json', 'preflight.json', 'source.json.gz'] as const;
const archive = ['preflight.json', 'source.json.gz', 'manifest.json.gz', 'collection-blocks.json', 'verification.json'] as const;

export const catalogArchiveFixtures = {
  '111k-catalog-v11': archive,
  '111k-catalog-v14': archive,
  '111k-catalog-v15': archive,
  '111k-catalog-v22': archive,
  '111k-catalog-v23': archive,
} as const;

const files = {
  ...catalogArchiveFixtures,
  '111k-catalog-v6': ['predecessor-source.json'],
  '111k-catalog-v9': ['source.json.gz', 'source-normalization.json'],
  '111k-catalog-v10': [
    'collection-blocks.json', 'definition.json', 'mainnet-mixed-20261117.journal.json', 'manifest.json.gz',
    'original-input.json', 'owner-supplement.json', 'predecessor-collection-blocks.json',
    'predecessor-owner-supplement.json', 'source.json.gz',
  ],
  '111k-catalog-v17': replayInputs,
  '111k-catalog-v18': [...replayInputs, 'manifest.json.gz'],
  '111k-mainnet-duplicate-correction-2026-11-19': ['definition.json', 'duplicate-painting-groups.csv.gz'],
  '111k-mainnet-v1': ['deployment-closed.json'],
  '111k-mainnet-v1/rare-crate-2026-11-12': ['116666.json', 'journal.json'],
  '111k-relic-images-2026-11-11': ['preflight.json'],
  '111k-relic-names-2026-11-11': ['verification.json'],
  '111k-testnet-cleanup-2026-11-08': ['local-artifacts.json'],
  'dmx-mainnet-claim-revocation-v1': ['disabled-ids.json'],
  'dmx-mainnet-v1': ['credential-binding.json', 'deployments.json'],
  'dmx-metadata-v8': ['metadata-manifest.json'],
  'dmx-redemption-v1': ['metadata-manifest.json', 'metadata.json'],
  'dmx-sale-mainnet-v2': ['deployment.json'],
  'dmx-sale-mainnet-v3': ['deployment.json'],
  'dmx-sale-sepolia-v1': ['deployment.json', 'reserved-ids.json'],
  'dmx-sale-sepolia-v2': ['verification.json'],
  'dmx-sepolia-v3': ['collection-deployment.json', 'credential-set.json'],
  'mi-note-cards': ['inventory.json'],
  'mi-note-cards/preorder-upgrade': ['manifest.json'],
  'mi-note-cards-devnet': ['activation.json', 'inventory.json'],
  'mi-note-cards-devnet/preorder-upgrade': ['manifest.json'],
  'solana-legacy-restoration-2026-12-11': ['completion.json'],
  'solana-legacy-retirement-2026-12-11': ['retirement.json'],
} as const;

type Release = keyof typeof files;

export function releaseInput<D extends Release>(directory: D, file: typeof files[D][number]) {
  return `releases/${directory}/${file}`;
}

export const releaseInputs: ReadonlySet<string> = new Set(
  (Object.keys(files) as Release[]).flatMap(directory => files[directory].map(file => releaseInput(directory, file))),
);
