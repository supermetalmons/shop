import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

function startupHint(stderr: string, args: string[]): string | undefined {
  const flag = /(?:unexpected argument|unrecognized option|invalid value [^\n]+ for) '(--[a-z-]+)(?: <[^'>]+>)?'/i.exec(stderr)?.[1];
  if (flag && args.includes(flag)) return `Anvil rejected ${flag}. Check the installed Anvil version.`;
  if (/unknown hardfork/i.test(stderr)) return 'Anvil rejected the requested hardfork. Check the installed Anvil version.';
  if (/address already in use/i.test(stderr)) return 'The loopback address was already in use.';
}

export async function startAnvil(options: {
  chainId: number;
  hardfork: 'prague' | 'osaka';
  enableTxGasLimit?: boolean;
  rpcTimeoutMs?: number;
}) {
  const args = [
    '--host', '127.0.0.1', '--port', '0', '--chain-id', String(options.chainId), '--hardfork', options.hardfork,
    ...(options.enableTxGasLimit ? ['--enable-tx-gas-limit'] : []), '--color', 'never',
  ];
  const child = spawn('anvil', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let startupStderr: string | undefined = '';
  child.stderr.on('data', (chunk: Buffer) => {
    if (startupStderr !== undefined && startupStderr.length < 2048) {
      startupStderr += chunk.toString('utf8', 0, 2048 - startupStderr.length);
    }
  });
  let rpcUrl = '';
  const output = createInterface({ input: child.stdout });
  output.on('line', line => {
    const endpoint = /^Listening on (127\.0\.0\.1:\d+)$/.exec(line);
    if (!endpoint) return;
    rpcUrl = `http://${endpoint[1]}`;
    output.close();
    child.stdout.resume();
  });
  let spawnError: Error | undefined;
  child.on('error', error => { spawnError = error; });
  const closed = new Promise<true>(resolve => child.once('close', () => resolve(true)));

  async function stop() {
    child.kill('SIGTERM');
    if (await Promise.race([closed, delay(2000, false, { ref: false })])) return;
    child.kill('SIGKILL');
    if (!await Promise.race([closed, delay(2000, false, { ref: false })])) {
      throw new Error('Anvil did not exit after SIGKILL');
    }
  }

  let rpcId = 0;
  async function rpc<T>(
    method: string, params: unknown[] = [], signal = AbortSignal.timeout(options.rpcTimeoutMs ?? 10_000),
  ): Promise<T> {
    const response = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
      signal,
    }).catch(error => { throw new Error(`Local RPC ${method} failed`, { cause: error }); });
    const body = await response.json() as { result?: T; error?: { message: string } };
    if (!response.ok || body.error || body.result === undefined) throw new Error(body.error?.message || `RPC ${method} failed`);
    return body.result;
  }

  const startup = AbortSignal.timeout(5000);
  let lastError: unknown;
  do {
    if (rpcUrl) {
      try {
        const chainId = await rpc<string>('eth_chainId', [], startup);
        if (chainId !== `0x${options.chainId.toString(16)}`) throw new Error(`Unexpected Anvil chain ID ${chainId}`);
        startupStderr = undefined;
        return { rpcUrl, rpc, stop };
      } catch (error) {
        lastError = error;
      }
    }
  } while (!startup.aborted && !await Promise.race([closed, delay(25, false)]));
  const reason = spawnError?.message ?? child.signalCode ?? (child.exitCode !== null ? `exit code ${child.exitCode}` : 'readiness timeout');
  await stop();
  const hint = startupHint(startupStderr ?? '', args);
  throw new Error(`Anvil did not start: ${reason}${hint ? '. ' + hint : ''}`, { cause: lastError });
}
