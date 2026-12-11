import { CliExit, runMain } from 'cf';
import { buffer } from 'node:stream/consumers';

const [database] = process.argv.slice(2);
try {
  const sql = (await buffer(process.stdin)).toString('utf8');
  await runMain(['d1', 'query', database, '--sql=' + sql]);
} catch (error) {
  process.exitCode = error instanceof CliExit ? error.code : 1;
}
