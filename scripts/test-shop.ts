import { globSync, readFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import ts from 'typescript';
import { runValidationCommand } from './check-all.mjs';

function moduleNames(file: string) {
  const code = readFileSync(file, 'utf8');
  const names = new Set(ts.preProcessFile(code, true, true).importedFiles.map(item => item.fileName));
  if (!/\bimport\s*\(\s*[^\s'"]/.test(code)) return names;

  const bindings = new Map<string, string>();
  function specifier(node: ts.Expression | undefined): string | undefined {
    if (!node) return;
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isIdentifier(node)) return bindings.get(node.text);
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'href') return specifier(node.expression);
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'URL') {
      return specifier(node.arguments?.[0]);
    }
    if (ts.isTemplateExpression(node)) {
      if (/[?#]/.test(node.head.text)) return node.head.text;
      const first = node.templateSpans[0];
      if (!node.head.text && /^[?#]/.test(first.literal.text)) return specifier(first.expression);
    }
  }
  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      const value = specifier(node.initializer);
      if (value) bindings.set(node.name.text, value);
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const value = specifier(node.arguments[0]);
      if (value) names.add(value);
    }
    ts.forEachChild(node, visit);
  }
  visit(ts.createSourceFile(file, code, ts.ScriptTarget.Latest));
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
