import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const paths = process.argv.slice(2);
if (!paths.length) throw new Error('Provide at least one API bundle path.');

const forbidden = [
  { label: 'Google API key', pattern: /AIza[0-9A-Za-z_-]{35}/ },
  { label: 'Stripe API key', pattern: /\b(?:s|r)k_(?:live|test)_[0-9A-Za-z]{16,}\b/ },
  { label: 'Stripe webhook secret', pattern: /\bwhsec_[0-9A-Za-z]{16,}\b/ },
  { label: 'private key', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
] as const;

function bundleFiles(path: string): string[] {
  if (statSync(path).isFile()) return [path];
  return readdirSync(path).flatMap(name => bundleFiles(join(path, name)));
}

const files = paths.flatMap(bundleFiles);
if (!files.length) throw new Error('The API Build Output contains no modules.');
const violations = files.flatMap((path) => {
  const content = readFileSync(path, 'utf8');
  return forbidden
    .filter(({ pattern }) => pattern.test(content))
    .map(({ label }) => ({ label, path }));
});

if (violations.length) {
  violations.forEach(({ label, path }) => console.error(`[api-bundle] Found ${label} in ${path}`));
  process.exitCode = 1;
} else {
  console.log('[api-bundle] No embedded credentials found.');
}
