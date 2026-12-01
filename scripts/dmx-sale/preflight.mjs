import { chainState, confirmedBlock, ids, provider, safeFailure } from './sepolia.mjs';

try {
  const client = provider();
  const state = await chainState(client, ids, await confirmedBlock(client));
  console.log(JSON.stringify({...state, selected: ids.length, unissued: ids.length - state.issuedIds.length}, null, 2));
} catch (error) {
  console.error(safeFailure(error));
  process.exitCode = 1;
}
