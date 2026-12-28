import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import deployedInterface from '../fixtures/nft111k-interface.json' with { type: 'json' };

const methods = [
  'mintCrates', 'mintCratesDiscounted', 'mintWarehouses', 'claimRelic',
  'unboxCrate', 'unboxCrates', 'unboxWarehouse', 'unboxRelic',
  'safeTransferFrom', 'redeemForDelivery', 'claimCrateReceipt',
  'usedClaims', 'usedDeliveryOrders', 'deliveryConfigs', 'quoteSigner',
  'stats', 'publicRelicStats', 'freeMintAllowances', 'getRelicClaimedMask', 'getTokenInfos',
  'MAX_RELICS', 'baseURI', 'setBaseURI',
];

const toolMethods = [
  'saleActive', 'redemptionsPaused', 'previewTokenURIs',
  'MAX_UNBOX_QUANTITY', 'CRATES_PER_RELIC', 'RELIC_RECEIPT_OFFSET', 'deliveryConfigCount',
  'mintRecipientCount', 'mintRecipients', 'mintSharesBps', 'totalMintReceived',
  'totalMintReleased', 'mintReleased', 'releasableMint',
];

const fixtureMethods = [
  'allocateRelics', 'mintRelic', 'mintFree', 'mintFreeRelic',
  'setFreeMintAllowances', 'setPublicRelicSale', 'setPublicRelicFreeMintAllowances',
  'getTokenInfo', 'tokenURI', 'previewTokenURI',
];

const events = [
  'Transfer', 'CrateUnboxed', 'DeliveryRedeemed', 'CrateReceiptClaimed', 'CratesPurchased',
  'WarehousesPurchased', 'RelicClaimed', 'WarehouseUnboxed', 'RelicUnboxed', 'CratesUnboxed',
];

const aliases = {
  safeTransferFrom: 'transfer', getRelicClaimedMask: 'relicClaimedMask',
  getTokenInfo: 'tokenInfo', getTokenInfos: 'tokenInfos',
};

function canonicalType({ type, components }) {
  return type.startsWith('tuple') ? `(${components.map(canonicalType).join(',')})${type.slice(5)}` : type;
}

function decodedType(parameter) {
  const { type, components } = parameter;
  if (type.endsWith('[]')) return `${decodedType({ ...parameter, type: type.slice(0, -2) })}[]`;
  if (type === 'tuple') return tuple(components);
  if (/^u?int\d+$/.test(type)) return 'bigint';
  if (/^bytes\d*$/.test(type)) return 'Hex';
  if (type === 'address' || type === 'string') return 'string';
  if (type === 'bool') return 'boolean';
  throw new Error(`Unsupported contract binding type: ${type}`);
}

function tuple(parameters, input = false) {
  const fields = parameters.map(parameter => {
    const label = parameter.name ? `${parameter.name}: ` : '';
    if (!input || parameter.type !== 'tuple') return label + decodedType(parameter);
    const names = parameter.components.map(field => field.name);
    if (names.includes('') || new Set(names).size !== names.length) throw new Error('Contract struct fields need unique names');
    return label + `{ ${parameter.components.map(field => `${field.name}: ${decodedType(field)}`).join('; ')} }`;
  });
  return `[${fields.join(', ')}]`;
}

function schema(parameters, input = false) {
  return `[${parameters.map(parameter => {
    if (!input || parameter.type !== 'tuple') return `'${canonicalType(parameter)}'`;
    return `{ ${parameter.components.map(field => `${field.name}: '${canonicalType(field)}'`).join(', ')} }`;
  }).join(', ')}]`;
}

function signature({ name, inputs }) {
  return `${name}(${inputs.map(canonicalType).join(',')})`;
}

function parameterDeclaration({ type, name, indexed, components }) {
  const field = type.startsWith('tuple')
    ? `(${components.map(parameterDeclaration).join(', ')})${type.slice(5)}` : type;
  return [field, indexed && 'indexed', name].filter(Boolean).join(' ');
}

function declaration({ type, name, inputs, outputs, stateMutability, anonymous }) {
  const head = `${type} ${name}(${inputs.map(parameterDeclaration).join(', ')})`;
  if (type === 'event') return anonymous ? `${head} anonymous` : head;
  const mutability = stateMutability === 'nonpayable' ? '' : ` ${stateMutability}`;
  const returns = outputs.length ? ` returns (${outputs.map(parameterDeclaration).join(', ')})` : '';
  return head + mutability + returns;
}

function resolve(abi, type, name) {
  const matches = abi.filter(entry => entry.type === type && entry.name === name &&
    (name !== 'safeTransferFrom' || entry.inputs.length === 3));
  if (matches.length !== 1) throw new Error(`Expected exactly one NFT111K ${type} binding for ${name}`);
  return matches[0];
}

function hash(entry) {
  return '0x' + bytesToHex(keccak_256(utf8ToBytes(signature(entry))));
}

function binding(entry) {
  const { name, inputs, outputs } = entry;
  return `export const ${name} = /* @__PURE__ */ bindFunction<${tuple(inputs, true)}, ${tuple(outputs)}>(\n` +
    `  '${hash(entry).slice(0, 10)}', ${schema(inputs, true)}, ${schema(outputs)},\n);`;
}

function bindings(entries, path) {
  const functions = entries.map(binding);
  const hexImport = functions.some(fn => fn.includes('Hex')) ? `import type { Hex } from '${path}protocol.ts';\n` : '';
  return `import { bindFunction } from '${path}abi.ts';\n${hexImport}\n${functions.join('\n')}\n`;
}

function signatures(functions, logs) {
  const calls = functions.map(entry => `  ${aliases[entry.name] ?? entry.name}: '${signature(entry)}',`);
  const topics = logs.map(entry => `  ${entry.name}: '${hash(entry)}',`);
  const stats = functions.find(entry => entry.name === 'stats').outputs[0].components;
  return `export const ETHEREUM_FUNCTIONS = {\n${calls.join('\n')}\n} as const;\n\n` +
    `export const ETHEREUM_EVENT_TOPICS = {\n${topics.join('\n')}\n} as const;\n\n` +
    `export const STATS_FIELDS = ${schema(stats)} as const;\n`;
}

export function generateBindings(abi) {
  const method = name => resolve(abi, 'function', name);
  const app = methods.map(method);
  const tools = toolMethods.map(method);
  const functions = [...app, ...tools, ...fixtureMethods.map(method)];
  const logs = events.map(name => resolve(abi, 'event', name));
  assert.deepEqual([...functions, ...logs].map(declaration).sort(), deployedInterface.toSorted(),
    'NFT111K bindings must match the deployed mainnet v1 and Sepolia v17 interface');
  return {
    'shared/ethereum/nft111k.generated.ts': bindings(app, './'),
    'scripts/shared/nft111k.generated.ts': bindings(tools, '../../shared/ethereum/'),
    'shared/ethereum/nft111kSignatures.generated.ts': signatures(functions, logs),
  };
}

if (import.meta.main) {
  const project = new URL('../', import.meta.url);
  const { abi } = JSON.parse(await readFile(new URL('out/NFT111K.sol/NFT111K.json', project), 'utf8'));
  const files = {
    'shared/ethereum/abi.generated.ts': `export const nft111KAbi = ${JSON.stringify(abi, null, 2)} as const;\n`,
    ...generateBindings(abi),
  };
  for (const [file, source] of Object.entries(files)) {
    const target = new URL(`../../${file}`, project);
    if (process.argv.includes('--check')) {
      const existing = await readFile(target, 'utf8').catch(() => '');
      if (existing !== source) throw new Error(`Generated ABI is stale: ${fileURLToPath(target)}`);
    } else {
      await writeFile(target, source);
    }
  }
}
