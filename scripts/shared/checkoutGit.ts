import { execFileSync } from 'node:child_process';

export function runCheckoutGit(root: string, args: readonly string[], environmentOverrides?: NodeJS.ProcessEnv): string {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')));
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', env: { ...env, ...environmentOverrides } });
}
