import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../node_modules/cf/bin/cf', import.meta.url));
const typesFile = '.cloudflare/types/index.d.ts';
const scratch = mkdtempSync(join(tmpdir(), 'mons-worker-types-'));
try {
  symlinkSync(resolve('cloudflare.config.ts'), join(scratch, 'cloudflare.config.ts'));
  execFileSync(process.execPath, [cli, 'workers', 'types'], { cwd: scratch, stdio: ['ignore', 'ignore', 'inherit'] });
  if (!readFileSync(typesFile).equals(readFileSync(join(scratch, typesFile)))) {
    throw new Error('Worker types are stale. Run cf workers types in the Worker directory.');
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
