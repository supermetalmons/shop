import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {keccak256, stringToHex} from 'viem';

export const root = fileURLToPath(new URL('../../', import.meta.url));
export const transactionGasCap = 16_777_216n;
const project = resolve(root, 'onchain/ethereum');

export function buildInput(artifactName = 'DMXSaleController') {
  assert.ok(['DMXSaleController', 'DMXSaleControllerV2', 'DMXSaleControllerV3'].includes(artifactName), 'Unsupported DMX controller build');
  const source = `src/${artifactName}.sol`;
  const artifact = JSON.parse(readFileSync(resolve(project, `out/${artifactName}.sol/${artifactName}.json`), 'utf8'));
  const {settings, compiler, sources: metadataSources} = artifact.metadata;
  assert.deepEqual(settings.compilationTarget, {[source]: artifactName});
  assert.equal(compiler.version, '0.8.38+commit.1835d247');
  assert.equal(settings.evmVersion, 'prague');
  assert.equal(settings.optimizer.enabled, true);
  assert.equal(settings.optimizer.runs, 200);
  const sources = {};
  for (const [file, metadata] of Object.entries(metadataSources)) {
    const src = resolve(project, file);
    assert.ok(src.startsWith(project + '/'));
    const content = readFileSync(src, 'utf8');
    assert.equal(keccak256(stringToHex(content)), metadata.keccak256, 'Rebuild stale artifact for ' + file);
    sources[file] = {content};
  }
  const {compilationTarget, ...compileSettings} = settings;
  const standardInput = {language: 'Solidity', sources, settings: {...compileSettings, outputSelection: {'*': {'*':
    ['abi', 'evm.bytecode', 'evm.deployedBytecode', 'metadata']}}}};
  return {standardInput, artifact};
}
