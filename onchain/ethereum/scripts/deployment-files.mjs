import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { writeJsonOnce } from '../../../scripts/shared/durableJsonJournal.ts';
import { writeDurableFile } from '../../../scripts/shared/durableFile.ts';

export function deploymentJson(value) {
  return JSON.stringify(value, null, 2) + '\n';
}

export function freezeDeploymentInput(filePath, value) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  writeJsonOnce(filePath, value);
}

export function writeDeploymentFile(filePath, source, mode) {
  writeDurableFile({ filePath, source, mode, verificationMessage: 'Could not verify the saved deployment file.' });
}
