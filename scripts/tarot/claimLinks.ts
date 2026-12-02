import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { TAROT_CHAIN_ID, TAROT_MAX_CARDS, tarotCodeHashInput } from '../../shared/ethereum/tarot.ts';
import { normalizeEthereumAddress } from '../../shared/ethereum/protocol.ts';
import { DMX_CLAIM_FENCE, DMX_CLAIM_FENCE_IDS, DMX_SEPOLIA_SALE_REVOKED_AT_MS } from '../../shared/ethereum/dmxSepoliaClaimFence.ts';

type ClaimLink = { tokenId: number; code: string; url: string };
const saleFence = 'dmx-sale-sepolia-v1';
const saleRevokedAtMs = DMX_SEPOLIA_SALE_REVOKED_AT_MS;
const reserved = new Set(DMX_CLAIM_FENCE_IDS);
export type TarotClaimLinks = { version: 1; chainId: number; contractAddress: string; createdAtMs: number; links: ClaimLink[]; saleFence?: typeof saleFence };
type Credential = { tokenId: number; codeHash: string };
export type TarotCredentialDatabase = { query(sql: string): Record<string, unknown>[]; executeCommand(sql: string): unknown };
export const TAROT_CREDENTIAL_PIN_PATH = 'releases/dmx-sepolia-v3/credential-set.json';

export function inheritedTarotSaleFence(source: TarotClaimLinks): Pick<TarotClaimLinks, 'saleFence'> {
  return source.contractAddress === DMX_CLAIM_FENCE.collection || source.saleFence === saleFence ? { saleFence } : {};
}

function revokedAt(manifest: TarotClaimLinks, id: number): number | null {
  if (!reserved.has(id)) return null;
  if (manifest.contractAddress === DMX_CLAIM_FENCE.collection) return saleRevokedAtMs;
  return manifest.saleFence === saleFence ? manifest.createdAtMs : null;
}

export function tarotCredentials(manifest: TarotClaimLinks): Credential[] {
  if (manifest.version !== 1 || manifest.chainId !== TAROT_CHAIN_ID ||
    normalizeEthereumAddress(manifest.contractAddress) !== manifest.contractAddress ||
    !Number.isSafeInteger(manifest.createdAtMs) || manifest.createdAtMs < 0 ||
    (manifest.saleFence !== undefined && manifest.saleFence !== saleFence) ||
    !Array.isArray(manifest.links) || manifest.links.length !== TAROT_MAX_CARDS) throw new Error('Invalid private Tarot link manifest.');
  const unique = new Set<string>();
  return manifest.links.map((link, index) => {
    if (link.tokenId !== index + 1 || typeof link.code !== 'string' || link.code !== link.code.toLowerCase() ||
      unique.has(link.code) || link.url !== tarotLinkUrl(link.tokenId, link.code)) throw new Error('Invalid private Tarot claim link.');
    unique.add(link.code);
    return { tokenId: link.tokenId, codeHash: createHash('sha256').update(tarotCodeHashInput({
      chainId: manifest.chainId, contractAddress: manifest.contractAddress, tokenId: link.tokenId, code: link.code,
    })).digest('hex') };
  });
}

function tarotLinkUrl(tokenId: number, code: string): string {
  return `https://mons.shop/nfc?code=${code}&tokenId=${tokenId}&testnet=true`;
}

export function privateDirectory(directory: string, root: string, mode: 'create' | 'existing' = 'create'): void {
  const allowed = resolve(root, '.operations');
  const target = resolve(directory);
  const child = relative(allowed, target);
  if (!child || child.startsWith(`..${sep}`) || child === '..' || isAbsolute(child)) throw new Error('Tarot secrets must be stored beneath .operations/.');
  if (mode === 'create') mkdirSync(allowed, { recursive: true, mode: 0o700 });
  let current = allowed;
  if (lstatSync(current).isSymbolicLink() || realpathSync(current) !== resolve(realpathSync(root), '.operations')) {
    throw new Error('Unsafe private operations directory.');
  }
  for (const part of child.split(sep)) {
    current = resolve(current, part);
    if (mode === 'create' && !existsSync(current)) mkdirSync(current, { mode: 0o700 });
    const stat = lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) throw new Error('Tarot secret directories must have mode 0700.');
  }
}

function readPrivateManifest(path: string): TarotClaimLinks {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) throw new Error('Tarot link manifests must have mode 0600.');
  let manifest: TarotClaimLinks;
  try { manifest = JSON.parse(readFileSync(path, 'utf8')) as TarotClaimLinks; }
  catch { throw new Error('Invalid private Tarot link manifest.'); }
  tarotCredentials(manifest);
  return manifest;
}

export function writeTarotJsonOnce(filename: string, value: unknown, mode: 0o600 | 0o644 = 0o600): void {
  const contents = JSON.stringify(value, null, 2) + '\n';
  const stat = lstatSync(filename, { throwIfNoEntry: false });
  if (stat) {
    if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o777) !== mode || readFileSync(filename, 'utf8') !== contents) {
      throw new Error('Existing Tarot artifact conflicts with the frozen operation.');
    }
    return;
  }
  const temporary = filename + '.' + randomUUID() + '.tmp';
  const descriptor = openSync(temporary, 'wx', mode);
  try {
    try { writeFileSync(descriptor, contents); fsyncSync(descriptor); }
    finally { closeSync(descriptor); }
    linkSync(temporary, filename);
  } finally { unlinkSync(temporary); }
  const parent = openSync(dirname(filename), 'r');
  try { fsyncSync(parent); } finally { closeSync(parent); }
}

export function freezeTarotClaimLinks(directory: string, manifest: TarotClaimLinks, root: string): TarotClaimLinks {
  tarotCredentials(manifest);
  privateDirectory(directory, root);
  writeTarotJsonOnce(resolve(directory, 'claim-links.private.json'), manifest);
  return loadTarotClaimLinks(directory, root);
}

export function createTarotClaimLinks(directory: string, contract: string, root: string): TarotClaimLinks {
  const contractAddress = normalizeEthereumAddress(contract);
  if (!contractAddress || /^0x0{40}$/.test(contractAddress)) throw new Error('A nonzero Tarot deployment address is required.');
  privateDirectory(directory, root);
  const filename = resolve(directory, 'claim-links.private.json');
  if (existsSync(filename)) {
    const manifest = readPrivateManifest(filename);
    if (manifest.contractAddress !== contractAddress) throw new Error('Existing Tarot links belong to another deployment.');
    return manifest;
  }
  const manifest: TarotClaimLinks = { version: 1, chainId: TAROT_CHAIN_ID, contractAddress, createdAtMs: Date.now(),
    links: Array.from({ length: TAROT_MAX_CARDS }, (_, index) => {
      const code = randomUUID();
      return { tokenId: index + 1, code, url: tarotLinkUrl(index + 1, code) };
    }) };
  return freezeTarotClaimLinks(directory, manifest, root);
}

export function loadTarotClaimLinks(directory: string, root: string): TarotClaimLinks {
  privateDirectory(directory, root, 'existing');
  return readPrivateManifest(resolve(directory, 'claim-links.private.json'));
}

export function tarotCredentialSql(manifest: TarotClaimLinks): string {
  const rows = tarotCredentials(manifest);
  return rows.map(({ tokenId, codeHash }) => `INSERT INTO tarot_claim_codes(chain_id,contract_address,token_id,code_hash,created_at_ms,revoked_at_ms) VALUES (${TAROT_CHAIN_ID},'${manifest.contractAddress}',${tokenId},'${codeHash}',${manifest.createdAtMs},${revokedAt(manifest, tokenId) ?? 'NULL'}) ON CONFLICT(chain_id,contract_address,token_id) DO UPDATE SET code_hash=CASE WHEN tarot_claim_codes.code_hash=excluded.code_hash AND tarot_claim_codes.created_at_ms=excluded.created_at_ms AND tarot_claim_codes.revoked_at_ms IS excluded.revoked_at_ms THEN tarot_claim_codes.code_hash ELSE NULL END;`).join('\n');
}

export function readTarotCredentials(manifest: TarotClaimLinks, database: TarotCredentialDatabase): Record<string, unknown>[] {
  tarotCredentials(manifest);
  const rows = database.query(`SELECT chain_id,contract_address,token_id,code_hash,created_at_ms,revoked_at_ms FROM tarot_claim_codes
    WHERE chain_id=${manifest.chainId} AND contract_address='${manifest.contractAddress}' ORDER BY token_id`);
  const activated = readTarotPaidActivationIds(manifest.chainId, manifest.contractAddress, database);
  return rows.map(row => activated.has(Number(row.token_id)) ? {...row, paid_allocation_valid: 1} : row);
}

export function readTarotPaidActivationIds(chainId: number, contractAddress: string,
  database: Pick<TarotCredentialDatabase, 'query'>): Set<number> {
  if (chainId !== DMX_CLAIM_FENCE.chainId || contractAddress !== DMX_CLAIM_FENCE.collection ||
    !database.query("SELECT name FROM sqlite_schema WHERE type='table' AND name='dmx_paid_claim_activations'").length) return new Set();
  return new Set(database.query(`SELECT a.token_id FROM dmx_paid_claim_activations a
    JOIN dmx_paid_claim_allocations p ON p.chain_id=a.chain_id
      AND p.controller_address=a.controller_address AND p.order_id=a.order_id
    JOIN tarot_claim_codes c ON c.chain_id=a.chain_id AND c.contract_address=a.contract_address AND c.token_id=a.token_id
    WHERE a.chain_id=${chainId} AND a.contract_address='${contractAddress}'
      AND p.contract_address=a.contract_address AND p.finalized=1
      AND json_extract(p.card_ids_json, '$[' || a.card_index || ']')=a.token_id
      AND c.code_hash=a.code_hash AND c.created_at_ms=a.credential_created_at_ms AND c.revoked_at_ms IS NULL
      AND (SELECT count(*) FROM dmx_paid_claim_activations all_cards WHERE all_cards.chain_id=p.chain_id
        AND all_cards.controller_address=p.controller_address AND all_cards.order_id=p.order_id)=p.quantity
      AND NOT EXISTS (SELECT 1 FROM dmx_retired_sepolia_deployments r
        WHERE r.chain_id=a.chain_id AND r.contract_address=a.contract_address)`)
    .map(row => Number(row.token_id)));
}

export function assertTarotDeploymentActive(manifest: TarotClaimLinks, database: TarotCredentialDatabase): void {
  tarotCredentials(manifest);
  const retired = database.query(`SELECT chain_id,contract_address FROM dmx_retired_sepolia_deployments
    WHERE chain_id=${manifest.chainId} AND contract_address='${manifest.contractAddress}'`);
  if (retired.length) throw new Error('The Sepolia credential deployment is retired.');
}

export function provisionTarotCredentials(manifest: TarotClaimLinks, database: TarotCredentialDatabase, root: string, targetPin?: string): Record<string, unknown>[] {
  assertExistingTarotCredentialPin(manifest, root, targetPin);
  assertTarotDeploymentActive(manifest, database);
  const existing = readTarotCredentials(manifest, database);
  verifyTarotCredentials(manifest, existing, false);
  if (existing.length === TAROT_MAX_CARDS) return existing;
  const existingIds = new Set(existing.map(row => Number(row.token_id)));
  const statements = tarotCredentialSql(manifest).split('\n')
    .filter((_, index) => !existingIds.has(manifest.links[index].tokenId));
  for (let offset = 0; offset < statements.length; offset += 50) {
    database.executeCommand(statements.slice(offset, offset + 50).join('\n'));
  }
  assertTarotDeploymentActive(manifest, database);
  const rows = readTarotCredentials(manifest, database);
  verifyTarotCredentials(manifest, rows, true);
  return rows;
}

export function verifyTarotCredentials(manifest: TarotClaimLinks, rows: Record<string, unknown>[], complete: boolean): void {
  const expected = new Map(tarotCredentials(manifest).map(row => [row.tokenId, row.codeHash]));
  const seen = new Set<number>();
  if (complete && rows.length !== TAROT_MAX_CARDS) throw new Error('Tarot credential provisioning is incomplete.');
  for (const row of rows) {
    const tokenId = Number(row.token_id);
    const paidActivation = manifest.contractAddress === DMX_CLAIM_FENCE.collection && reserved.has(tokenId) &&
      row.revoked_at_ms === null && row.paid_allocation_valid === 1;
    if (seen.has(tokenId) || row.chain_id !== TAROT_CHAIN_ID || row.contract_address !== manifest.contractAddress ||
      expected.get(tokenId) !== row.code_hash || row.created_at_ms !== manifest.createdAtMs ||
      row.revoked_at_ms !== revokedAt(manifest, tokenId) && !paidActivation) {
      throw new Error('Existing Tarot credentials conflict with the private manifest.');
    }
    seen.add(tokenId);
  }
}

export function tarotCredentialPin(manifest: TarotClaimLinks) {
  const credentials = tarotCredentials(manifest);
  const scope = { version: 1, chainId: manifest.chainId, contractAddress: manifest.contractAddress, credentialCount: credentials.length,
    ...(manifest.saleFence ? {saleFence: manifest.saleFence} : {}) };
  const credentialSetSha256 = createHash('sha256').update('mons:tarot:credential-set:v1\n')
    .update(JSON.stringify({ ...scope, credentials })).digest('hex');
  return { ...scope, credentialSetSha256 };
}

export function assertTarotCredentialPin(manifest: TarotClaimLinks, pin: unknown): void {
  const expected = tarotCredentialPin(manifest);
  if (!pin || typeof pin !== 'object' || Array.isArray(pin) ||
    (pin as Record<string, unknown>).saleFence !== manifest.saleFence ||
    Object.entries(expected).some(([key, value]) => (pin as Record<string, unknown>)[key] !== value) ||
    !('verifiedAt' in pin) || typeof pin.verifiedAt !== 'string' || !Number.isFinite(Date.parse(pin.verifiedAt))) {
    throw new Error('Private Tarot manifest does not match the verified credential set.');
  }
}

export function assertExistingTarotCredentialPin(manifest: TarotClaimLinks, root: string, targetPin = TAROT_CREDENTIAL_PIN_PATH): void {
  const filename = resolve(root, targetPin);
  const activeFile = resolve(root, TAROT_CREDENTIAL_PIN_PATH);
  if (filename !== activeFile && existsSync(activeFile)) {
    const active = JSON.parse(readFileSync(activeFile, 'utf8'));
    if (active.contractAddress === manifest.contractAddress) assertTarotCredentialPin(manifest, active);
  }
  if (existsSync(filename)) assertTarotCredentialPin(manifest, JSON.parse(readFileSync(filename, 'utf8')));
}

export function recordVerifiedTarotCredentials(manifest: TarotClaimLinks, rows: Record<string, unknown>[], root: string, targetPin = TAROT_CREDENTIAL_PIN_PATH): void {
  verifyTarotCredentials(manifest, rows, true);
  const filename = resolve(root, targetPin);
  if (existsSync(filename)) {
    assertExistingTarotCredentialPin(manifest, root, targetPin);
    return;
  }
  const pin = { ...tarotCredentialPin(manifest), verifiedAt: new Date().toISOString() };
  mkdirSync(dirname(filename), { recursive: true });
  writeTarotJsonOnce(filename, pin, 0o644);
}
