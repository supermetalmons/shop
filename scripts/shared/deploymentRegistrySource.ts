import { isDeepStrictEqual } from 'node:util';
import { defaultSecondaryMarketHref } from '../../shared/deploymentCore.ts';
import { assertSharedProgramDropsUseExplicitConfigPdas, type DeploymentManifest } from '../../shared/deploymentRegistry.ts';
import {
  defaultStripeCheckoutEnabledForDropFamily,
  defaultStripeProductTaxCodeForDropFamily,
} from '../../shared/stripeCheckoutCore.ts';
import type { DeploymentDropConfigSerialized } from './deploymentRegistryTypes.ts';
import {
  assertNoBoxMinterConfigRegistryCollisions,
  assertReceiptPoolDropRelations,
  assertValidCanonicalRegistryRow,
  assertValidReceiptPoolDeployment,
  defaultFrontendBoxMediaForDropFamily,
  defaultFrontendFigureMediaForDropFamily,
  isPlainRecord,
  normalizeBoxMinterConfigTombstone,
  normalizeDeploymentDropForRegistry,
  normalizeReceiptPoolDeployment,
} from './deploymentRegistryValidation.ts';

function validateManifest(input: unknown, filePath: string): DeploymentManifest {
  if (!isPlainRecord(input) || Object.keys(input).length !== 3 ||
      !isPlainRecord(input.drops) || !isPlainRecord(input.tombstones) || !isPlainRecord(input.receiptPools)) {
    throw new Error(`Expected exactly three deployment maps (drops, tombstones, receiptPools) in ${filePath}`);
  }

  const drops = Object.fromEntries(Object.entries(input.drops).map(([registryKey, value]) => {
    if (isPlainRecord(value) && Object.hasOwn(value, 'dropId') && value.dropId !== registryKey) {
      throw new Error(`Canonical deployment registry key ${registryKey} does not match embedded dropId ${String(value.dropId)}: ${filePath}`);
    }
    const row = { registryKey, value, filePath };
    assertValidCanonicalRegistryRow(row);
    const drop = normalizeDeploymentDropForRegistry(row.value);
    if (!drop || drop.dropId !== registryKey) throw new Error(`Invalid deployment registry row ${registryKey}: ${filePath}`);
    return [registryKey, drop];
  }));
  const tombstones = Object.fromEntries(Object.entries(input.tombstones).map(([registryKey, value]) =>
    [registryKey, normalizeBoxMinterConfigTombstone({ registryKey, value, filePath })]));
  const receiptPools = Object.fromEntries(Object.entries(input.receiptPools).map(([registryKey, value]) => {
    const row = { registryKey, value, filePath };
    assertValidReceiptPoolDeployment(row);
    return [registryKey, normalizeReceiptPoolDeployment(row.value)];
  }));

  assertNoBoxMinterConfigRegistryCollisions({ drops, tombstones, filePath });
  assertSharedProgramDropsUseExplicitConfigPdas(drops);
  assertReceiptPoolDropRelations({ drops, receiptPools });
  return { drops, tombstones, receiptPools };
}

export function parseDeploymentRegistry(source: string, filePath: string): DeploymentManifest {
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch (cause) {
    throw new Error(`Invalid deployment registry JSON: ${filePath}`, { cause });
  }
  const scopes: Set<string>[] = [];
  for (const [token, literal, colon] of source.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|[{}]/g)) {
    if (token === '{') scopes.push(new Set());
    else if (token === '}') scopes.pop();
    else if (colon) {
      const name: string = JSON.parse(literal);
      const keys = scopes.at(-1)!;
      if (keys.has(name)) throw new Error(`Duplicate deployment registry key ${name}: ${filePath}`);
      keys.add(name);
    }
  }
  return validateManifest(value, filePath);
}

function omitDropDefaults(drop: DeploymentDropConfigSerialized) {
  const row = { ...drop };
  const family = row.dropFamily;
  if (row.secondaryMarketHref === defaultSecondaryMarketHref(row.dropId)) delete row.secondaryMarketHref;
  if (isDeepStrictEqual(row.figureMedia, defaultFrontendFigureMediaForDropFamily(family))) delete row.figureMedia;
  if (isDeepStrictEqual(row.boxMedia, defaultFrontendBoxMediaForDropFamily(family))) delete row.boxMedia;
  if (row.stripeCheckoutEnabled && row.stripeProductTaxCode === defaultStripeProductTaxCodeForDropFamily(family)) {
    delete row.stripeProductTaxCode;
  }
  if (row.stripeCheckoutEnabled === defaultStripeCheckoutEnabledForDropFamily(family)) delete row.stripeCheckoutEnabled;
  return row;
}

function sorted<T>(rows: Record<string, T>, serialize: (row: T) => T = row => row) {
  return Object.fromEntries(Object.keys(rows).sort().map(key => [key, serialize(rows[key])]));
}

export function renderDeploymentRegistryFile({ drops, tombstones, receiptPools }: DeploymentManifest): string {
  const validated = validateManifest({ drops, tombstones, receiptPools }, 'deployment manifest');
  return JSON.stringify({
    drops: sorted(validated.drops, omitDropDefaults),
    tombstones: sorted(validated.tombstones),
    receiptPools: sorted(validated.receiptPools),
  }, null, 2) + '\n';
}
