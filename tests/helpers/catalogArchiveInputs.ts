import assert from 'node:assert/strict';
import relics from '../../releases/111k-relic-images-2026-11-11/preflight.json';
import supplement from '../../releases/111k-catalog-v10/owner-supplement.json';
import type { catalogArchiveFixtures } from '../../scripts/shared/workerReleaseInputs.ts';

export type ArchiveVersion = keyof typeof catalogArchiveFixtures extends `111k-catalog-v${infer V extends number}` ? V : never;
type Row = [string, readonly unknown[]];

function catalogLine([path, items]: Row): string {
  return '  ' + JSON.stringify(path) + ': [' + items.map(item => JSON.stringify(item)).join(', ') + ']';
}

const exportJson = (lines: string[]) => '{\n' + lines.join(',\n') + '\n}\n';

export function formatCatalogRows(rows: readonly Row[]): string {
  return exportJson(rows.map(catalogLine));
}

const ownerArt = supplement.batches.flatMap(batch => batch.artworks);
const ownerLines = ownerArt.map(art => catalogLine(['animated/' + art.assetId + '.png', [art.width, art.height, art.collectionBlock]]));
const relicLines = relics.checks.filter(row => row.kind === 'canonical').sort((a, b) => a.id - b.id)
  .map(row => catalogLine(['relics/' + row.id + '.png', [row.width, row.height]]));

function paintingExport(lines: string[]) {
  const primary: string[] = [];
  const alternate: string[] = [];
  for (const line of lines) {
    const match = /^  "paintings\/(alt\/)?(\d+)\./.exec(line);
    if (match) (match[1] ? alternate : primary)[Number(match[2]) - 1] = line;
  }
  return exportJson(primary.concat(alternate)).replace(/[^\x00-\x7f]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

export function historicalCatalogInputs(revision: ArchiveVersion | 9, normalized: string) {
  // These pinned archives use pretty JSON. The exports put each tuple on one line.
  const lines = normalized.slice('{\n'.length, -'\n}\n'.length)
    .replaceAll('[\n    ', '[').replaceAll(',\n    ', ', ').replaceAll('\n  ]', ']').split(',\n');
  const lastAlt = lines.findLastIndex(line => line.startsWith('  "paintings/alt/'));
  assert.ok(lastAlt >= 0);
  lines.splice(lastAlt + 1, 0, ...relicLines);
  if (revision !== 9) {
    const anchor = '  "animated/' + (ownerArt[0].assetId - 1) + '.png":';
    const previous = lines.findIndex(line => line.startsWith(anchor));
    assert.ok(previous >= 0);
    lines.splice(previous + 1, 0, ...ownerLines);
  }
  const original = exportJson(lines);
  if (revision === 15) return { original, supplied: exportJson(lines.filter(line => !line.includes('.gif":'))) };
  if (revision === 22 || revision === 23) return { original, supplied: paintingExport(lines) };
  return { original };
}
