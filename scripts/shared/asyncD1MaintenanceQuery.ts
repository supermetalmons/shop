import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createOperatorDirectory, operatorEnvironment } from './cloudflareCli.ts';
import { d1QueryArguments } from './d1MaintenanceRunner.ts';
import type { CommerceD1Row } from './commerceD1Maintenance.ts';

type Execution = { file: string; args: string[]; input: string; timeoutMs: number };
type Execute = (execution: Execution) => Promise<string>;

const execute: Execute = async ({ file, args, input, timeoutMs }) => {
  using directory = createOperatorDirectory();
  const child = spawn(file, args, {
    cwd: directory.path, env: operatorEnvironment(), timeout: timeoutMs, killSignal: 'SIGKILL',
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
  });
  const maxBuffer = 32 * 1024 * 1024;
  const output: Buffer[] = [];
  let stdoutSize = 0;
  let stderrSize = 0;
  child.stdout.on('data', (chunk: Buffer) => {
    stdoutSize += chunk.length;
    if (stdoutSize <= maxBuffer) output.push(chunk);
    else child.kill('SIGKILL');
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderrSize += chunk.length;
    if (stderrSize > maxBuffer) child.kill('SIGKILL');
  });
  child.stdin.on('error', () => {});
  child.stdin.end(input);
  child.stdio[3]?.on('data', () => {});
  const [status] = await once(child, 'close').catch(() => [null]);
  if (status !== 0 || stdoutSize > maxBuffer || stderrSize > maxBuffer) throw new Error('Async D1 request failed or timed out.');
  return Buffer.concat(output, stdoutSize).toString('utf8');
};

export function createAsyncD1MaintenanceQuery(database: 'ops', run: Execute = execute): (sql: string) => Promise<CommerceD1Row[]> {
  return async sql => {
    const output = await run({ file: process.execPath, input: sql, timeoutMs: 15_000, args: d1QueryArguments(database) });
    const parsed: unknown = JSON.parse(output.trim());
    if (!Array.isArray(parsed) || parsed.length !== 1 || parsed[0]?.success !== true || !Array.isArray(parsed[0]?.results)) {
      throw new Error('Async D1 returned an invalid statement result.');
    }
    return parsed[0].results;
  };
}
