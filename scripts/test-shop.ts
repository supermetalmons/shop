import { globSync, readFileSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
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

  const api = globSync(['cloud/workers/api/test/*.test.ts', 'tests/api/*.test.ts', 'tests/integration/*.test.ts'], { cwd: root });
  const unit: string[] = [];
  for (const name of globSync('tests/*.test.ts', { cwd: root })) {
    const suite = usesWorker(resolve(root, name)) ? api : unit;
    suite.push(name);
  }
  return { api, unit };
}

export function shopTestCommand(suite: string, args: string[], root = process.cwd()) {
  if (suite !== 'api' && suite !== 'unit' && suite !== 'runtime') throw new Error('Expected api, runtime or unit.');
  const files = suite === 'runtime' ? globSync('cloud/workers/api/runtime-test/*.test.ts', { cwd: root }) : shopTestSuites(root)[suite];
  if (!files.length) throw new Error(`No ${suite} tests found.`);
  const flags = [...args];
  if (suite !== 'unit' && !flags.some(arg => arg === '--test-concurrency' || arg.startsWith('--test-concurrency='))) {
    flags.push(`--test-concurrency=${suite === 'api' ? 4 : 3}`);
  }
  return { args: ['--import', 'tsx', '--test', ...flags, ...files], count: files.length };
}

if (import.meta.main) {
  const [suite, ...args] = process.argv.slice(2);
  const command = shopTestCommand(suite, args);
  runValidationCommand(process.execPath, command.args, {
    cwd: process.cwd(), label: `Running ${command.count} ${suite} test files`,
  });
}
