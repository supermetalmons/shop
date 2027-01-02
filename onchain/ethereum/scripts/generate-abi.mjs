import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import deployedInterface from '../fixtures/nft111k-interface.json' with { type: 'json' };
import dmxInterface from '../fixtures/dmx-interface.json' with { type: 'json' };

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
  const fixed = /^(.+)\[(\d+)\]$/.exec(type);
  if (fixed) return `Array<${decodedType({ ...parameter, type: fixed[1] })}> & { length: ${fixed[2]} }`;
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
  const head = `${type}${name ? ' ' + name : ''}(${inputs.map(parameterDeclaration).join(', ')})`;
  if (type === 'event') return anonymous ? `${head} anonymous` : head;
  const mutability = stateMutability === 'nonpayable' ? '' : ` ${stateMutability}`;
  if (type === 'constructor') return head + mutability;
  const returns = outputs.length ? ` returns (${outputs.map(parameterDeclaration).join(', ')})` : '';
  return head + mutability + returns;
}

function resolve(abi, type, name, contract = 'NFT111K') {
  const matches = abi.filter(entry => entry.type === type && entry.name === name &&
    (name !== 'safeTransferFrom' || entry.inputs.length === 3));
  if (matches.length !== 1) throw new Error(`Expected exactly one ${contract} ${type} binding for ${name ?? type}`);
  return matches[0];
}

function hash(entry) {
  return '0x' + bytesToHex(keccak_256(utf8ToBytes(signature(entry))));
}

function binding(entry) {
  const { name, inputs, outputs, alias = name } = entry;
  if (entry.type === 'event') {
    const indexed = inputs.filter(field => field.indexed);
    const data = inputs.filter(field => !field.indexed);
    assert.ok(!entry.anonymous && indexed.every(field => /^(address|bool|u?int\d+|bytes\d+)$/.test(field.type)),
      `Unsupported event binding: ${name}`);
    return `export const ${name} = /* @__PURE__ */ bindEvent<${tuple(indexed)}, ${tuple(data)}>(\n` +
      `  '${hash(entry)}', ${schema(indexed)}, ${schema(data)},\n);`;
  }
  return `export const ${alias} = /* @__PURE__ */ bindFunction<${tuple(inputs, true)}, ${tuple(outputs)}>(\n` +
    `  '${hash(entry).slice(0, 10)}', ${schema(inputs, true)}, ${schema(outputs)},\n);`;
}

function bindings(entries, path) {
  const functions = entries.map(binding);
  const imports = entries.some(entry => entry.type === 'event') ? 'bindEvent, bindFunction' : 'bindFunction';
  const hexImport = functions.some(fn => fn.includes('Hex')) ? `import type { Hex } from '${path}protocol.ts';\n` : '';
  return `import { ${imports} } from '${path}abi.ts';\n${hexImport}\n${functions.join('\n')}\n`;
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

function checkedInterface(abis, contract, declarations = dmxInterface[contract]) {
  return Object.fromEntries(declarations.map(expected => {
    const [, type, name] = /^(function|event|constructor)(?: (\w+))?\(/.exec(expected);
    const entry = resolve(abis[contract], type, name, contract);
    assert.equal(declaration(entry), expected, `${contract} interface changed: ${expected}`);
    return [name ?? type, entry];
  }));
}

export function generateDmxBindings(abis) {
  const cards = checkedInterface(abis, 'TarotCards');
  const renderer = abis.IDMXRenderer.filter(entry => entry.type === 'function');
  assert.deepEqual(renderer.map(declaration).sort(), dmxInterface.IDMXRenderer.toSorted(), 'IDMXRenderer interface changed');
  // Solidity excludes the inherited IERC165 method from type(IDMXRenderer).interfaceId.
  const rendererId = renderer.filter(entry => entry.name !== 'supportsInterface')
    .reduce((id, entry) => id ^ BigInt(hash(entry).slice(0, 10)), 0n);
  const surface = [];
  let sale;
  for (const contract of ['DMXSaleController', 'DMXSaleControllerV2', 'DMXSaleControllerV3']) {
    surface.push(...dmxInterface[contract]);
    sale = checkedInterface(abis, contract, surface);
  }
  const passkeyMethods = [cards.safeTransferFrom, cards.ownerOf, cards.supportsInterface].map(declaration);
  return {
    'shared/ethereum/tarotCards.generated.ts': bindings([
      cards.claim, cards.claimTo, cards.claimed, cards.mintTo, cards.mintToAuthorized, cards.redeem,
      cards.MAX_CARDS, cards.INITIAL_CARDS, cards.RECEIPT_OFFSET, cards.MAX_AUTHORIZATION_LIFETIME,
      cards.owner, cards.ownerOf, cards.quoteSigner, cards.mintingPaused, cards.redemptionsPaused, cards.usedRedemptionOrders,
      cards.TarotClaimed, cards.CardsMinted, cards.CardsRedeemed, cards.Transfer,
    ], './') + `export const passkeyTokenMethods = ${JSON.stringify(passkeyMethods, null, 2)} as const;\n`,
    'shared/ethereum/dmxSale.generated.ts': bindings([
      sale.buy, sale.buyDiscounted, sale.collection, sale.PRICE, sale.MAX_QUANTITY, sale.remaining, sale.saleOpen,
      sale.ownedCards, sale.predecessor, sale.initialCount, sale.discountState, sale.allocationOperator,
      sale.allocatePaidOrder, sale.allocatedCards, sale.allocationOrderOf,
      sale.CardsPurchased, sale.DiscountApplied, sale.PaidOrderAllocated,
    ], './'),
    'onchain/ethereum/scripts/dmx.generated.ts': bindings([
      cards.name, cards.symbol, cards.pendingOwner, cards.renderer, cards.contractURI, cards.eip712Domain,
      cards.MAX_TOKEN_ID, cards.REDEMPTION_RECEIPT_OFFSET, cards.receiptTokenId, cards.redemptionReceiptTokenId,
      cards.supportsInterface, cards.setRenderer, sale.acceptCollectionOwnership,
      { ...resolve(renderer, 'function', 'contractURI', 'IDMXRenderer'), alias: 'rendererContractURI' },
      cards.OwnershipTransferred, cards.RendererUpdated, cards.BatchMetadataUpdate, cards.ContractURIUpdated,
    ], '../../../shared/ethereum/') +
      `export const constructorTypes = ${schema(cards.constructor.inputs)} as const;\n` +
      `export const setRendererSignature = '${signature(cards.setRenderer)}';\n` +
      `export const rendererInterfaceId = '0x${rendererId.toString(16).padStart(8, '0')}';\n`,
  };
}

if (import.meta.main) {
  const project = new URL('../', import.meta.url);
  const readAbi = async name => JSON.parse(await readFile(new URL(`out/${name}.sol/${name}.json`, project), 'utf8')).abi;
  const abi = await readAbi('NFT111K');
  const dmx = Object.fromEntries(await Promise.all(Object.keys(dmxInterface).map(async name => [name, await readAbi(name)])));
  const files = {
    'shared/ethereum/abi.generated.ts': `export const nft111KAbi = ${JSON.stringify(abi, null, 2)} as const;\n`,
    ...generateBindings(abi),
    ...generateDmxBindings(dmx),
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
