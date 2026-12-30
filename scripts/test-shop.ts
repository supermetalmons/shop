import { globSync, readFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import ts from 'typescript';
import { runValidationCommand } from './check-all.mjs';
import { normalizeLocalImports } from './lib/localImports.ts';

function moduleNames(file: string) {
  const names = new Set<string>();
  const code = normalizeLocalImports(file, readFileSync(file, 'utf8'), { possibleImports: names });
  for (const item of ts.preProcessFile(code, true, true).importedFiles) names.add(item.fileName);
  return names;
}

function routineTests(root: string) {
  return globSync('tests/**/*.test.ts', { cwd: root, exclude: ['tests/ethereum/**'] }).sort();
}

export function shopTestSuites(root = process.cwd()) {
  const worker = resolve(root, 'cloud/workers/api/src') + sep;
  const options = { moduleResolution: ts.ModuleResolutionKind.Bundler, allowJs: true, resolveJsonModule: false };
  const imports = new Map<string, string[]>();
  function dependencies(file: string): string[] {
    const cached = imports.get(file);
    if (cached) return cached;
    const files = [...moduleNames(file)].flatMap(specifier => {
      const fileName = specifier.split(/[?#]/, 1)[0];
      if (!fileName.startsWith('.')) return [];
      const path = resolve(dirname(file), fileName);
      if (path.startsWith(worker)) return [path];
      const target = ts.resolveModuleName(fileName, file, options, ts.sys).resolvedModule;
      return target ? [resolve(target.resolvedFileName)] : [];
    });
    imports.set(file, files);
    return files;
  }

  function usesWorker(entry: string): boolean {
    const reachable = new Set([entry]);
    for (const file of reachable) {
      for (const dependency of dependencies(file)) {
        if (dependency.startsWith(worker)) return true;
        reachable.add(dependency);
      }
    }
    return false;
  }

  const api = globSync('cloud/workers/api/test/**/*.test.ts', { cwd: root });
  const unit: string[] = [];
  const shared = [join('tests', 'api') + sep, join('tests', 'integration') + sep];
  for (const file of routineTests(root)) {
    if (shared.some(directory => file.startsWith(directory)) || usesWorker(resolve(root, file))) api.push(file);
    else unit.push(file);
  }
  return { api: api.sort(), unit };
}

function suiteFiles(suite: string, root: string, feature?: string) {
  switch (suite) {
    case 'all': return routineTests(root);
    case 'feature': {
      if (!feature || !/^[\w-]+(?:\/[\w-]+)*$/.test(feature)) {
        throw new Error('Expected a directory under tests/features, for example account or ethereum/reveal.');
      }
      return globSync(`tests/features/${feature}/**/*.test.ts`, { cwd: root }).sort();
    }
    case 'api':
    case 'unit': return shopTestSuites(root)[suite];
    case 'runtime': return globSync('cloud/workers/api/runtime-test/**/*.test.ts', { cwd: root }).sort();
    case 'frontend': return globSync('cloud/workers/frontend/test/**/*.test.ts', { cwd: root }).sort();
    case 'ethereum': return globSync([
      'tests/features/ethereum/**/*.test.ts', 'tests/integration/**/ethereum*.test.ts',
      'tests/ethereum*.test.ts', 'tests/ethereum/**/*.test.ts',
    ], { cwd: root }).sort();
    default: throw new Error(`Unknown shop test suite: ${suite}`);
  }
}

export function shopTestCommand(suite: string, args: string[], root = process.cwd()) {
  const flags = [...args];
  const feature = suite === 'feature' ? flags.shift() : undefined;
  const files = suiteFiles(suite, root, feature);
  if (!files.length) throw new Error(`No ${feature ?? suite} tests found.`);
  if ((suite === 'api' || suite === 'runtime') && !flags.some(arg => arg === '--test-concurrency' || arg.startsWith('--test-concurrency='))) {
    flags.push(`--test-concurrency=${suite === 'api' ? 4 : 3}`);
  }
  return { args: ['--import', 'tsx', '--test', ...flags, ...files], count: files.length };
}

export function shopTestCommands(suite: string, args: string[], root = process.cwd(), nodeOptions = process.env.NODE_OPTIONS ?? '') {
  const command = shopTestCommand(suite, args, root);
  const reveal = join('cloud', 'workers', 'api', 'runtime-test', 'ethereum-reveal-runtime.test.ts');
  const inheritedTestOptions = /(?:^|\s)--(?:no[-_])?(?:experimental[-_])?test[-_]/.test(nodeOptions.replaceAll('"', ''));
  if (suite !== 'runtime' || args.length || inheritedTestOptions || command.count === 1 || !command.args.includes(reveal)) return [command];
  return [
    { args: ['--import', 'tsx', '--test', reveal], count: 1 },
    { args: command.args.filter(arg => arg !== reveal), count: command.count - 1 },
  ];
}

if (import.meta.main) {
  const [suite, ...args] = process.argv.slice(2);
  for (const command of shopTestCommands(suite, args)) {
    runValidationCommand(process.execPath, command.args, {
      cwd: process.cwd(), label: `Running ${command.count} test ${command.count === 1 ? 'file' : 'files'} (${suite === 'feature' ? args[0] : suite})`,
    });
  }
}
