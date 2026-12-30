import { globSync, readFileSync } from 'node:fs';
import { matchesGlob, resolve } from 'node:path';
import ts from 'typescript';
import { normalizeLocalImports } from './localImports.ts';

export const productionExportReasons = {
  platform: 'Cloudflare discovers this entry point through the recorded Worker configuration.',
  tooling: 'The recorded repository tool consumes this export outside the production entry graph.',
  compatibility: 'The recorded guide explains why this dormant compatibility API remains supported.',
} as const;

type Issue = readonly [file: string, kind: string, name: string];
type Exception = readonly [...Issue, reason: keyof typeof productionExportReasons, evidence: string];

const toolDirectories = ['scripts', 'onchain/ethereum/scripts'];
const viteConfigs = ['vite.config.ts', 'cloud/workers/*/vite.config.ts'];
const workerConfigs = 'cloud/workers/*/cloudflare.config.ts';
const operatorConfigs = 'scripts/ops/*.wrangler.jsonc';
const namedExports = new Set(['exports', 'nsExports', 'types', 'nsTypes']);

function key(issue: readonly string[]): string {
  return JSON.stringify(issue.slice(0, 3));
}

function exportName(name: string) {
  return name.slice(name.lastIndexOf('.') + 1);
}

function symbolKey([file, , name]: readonly string[]) {
  return JSON.stringify([file, exportName(name)]);
}

function isTest(path: string) {
  return path.startsWith('tests/') || /\/(?:test|runtime-test)\//.test(path) || /\.test\.[cm]?[jt]sx?$/.test(path);
}

function recordReference(checker: ts.TypeChecker, used: Set<ts.Symbol>, symbol: ts.Symbol | undefined) {
  while (symbol && !used.has(symbol)) {
    used.add(symbol);
    if (!(symbol.flags & ts.SymbolFlags.Alias) || !symbol.declarations?.some(d =>
      ts.isImportClause(d) || ts.isImportSpecifier(d) || ts.isExportSpecifier(d) || ts.isExportAssignment(d))) break;
    symbol = checker.getImmediateAliasedSymbol(symbol);
  }
}

function collectReferences(source: ts.SourceFile, checker: ts.TypeChecker, names: Set<string>, used: Set<ts.Symbol>, tool: boolean) {
  const localNames = new Set(names);
  function collectAliases(node: ts.Node) {
    if ((ts.isImportClause(node) || ts.isImportSpecifier(node) || ts.isBindingElement(node)) &&
      node.name && ts.isIdentifier(node.name)) localNames.add(node.name.text);
    ts.forEachChild(node, collectAliases);
  }
  function recordMember(node: ts.Node, name: string) {
    const type = checker.getTypeAtLocation(node);
    for (const target of tool && type.isUnion() ? type.types : [type]) {
      recordReference(checker, used, target.getProperty(name));
    }
  }
  function recordComputedMember(node: ts.Node, key: ts.Expression) {
    const type = checker.getTypeAtLocation(key);
    for (const item of tool && type.isUnion() ? type.types : [type]) {
      if (item.isStringLiteral() && names.has(item.value)) recordMember(node, item.value);
    }
  }
  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
    if (ts.isBindingElement(node) && ts.isIdentifier(node.name) && ts.isObjectBindingPattern(node.parent)) {
      if (node.propertyName && ts.isComputedPropertyName(node.propertyName)) visit(node.propertyName.expression);
      if (node.initializer) visit(node.initializer);
      return;
    }
    if (ts.isElementAccessExpression(node)) recordComputedMember(node.expression, node.argumentExpression);
    if (ts.isIdentifier(node) && localNames.has(node.text)) {
      if (tool && ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) {
        recordMember(node.parent.expression, node.text);
        return;
      }
      const symbol = ts.isShorthandPropertyAssignment(node.parent)
        ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
      const binding = symbol?.valueDeclaration;
      if (binding && ts.isBindingElement(binding) && ts.isObjectBindingPattern(binding.parent)) {
        const property = binding.propertyName ?? binding.name;
        if (ts.isComputedPropertyName(property)) {
          recordComputedMember(binding.parent, property.expression);
          return;
        }
        if ((ts.isIdentifier(property) || ts.isStringLiteralLike(property)) && names.has(property.text)) {
          recordMember(binding.parent, property.text);
          return;
        }
      }
      recordReference(checker, used, symbol);
    }
    ts.forEachChild(node, visit);
  }
  collectAliases(source);
  visit(source);
}

function propertyValue(type: ts.Type, key: string) {
  const property = type.getProperty(key)?.valueDeclaration;
  if (property && ts.isPropertyAssignment(property)) return property.initializer;
  if (property && ts.isShorthandPropertyAssignment(property)) return property.name;
}

function collectWorkerReferences(root: string, files: string[], program: ts.Program, evidence: Map<string, Set<ts.Symbol>>) {
  const checker = program.getTypeChecker();
  const resources: Record<string, unknown> = JSON.parse(ts.sys.readFile(resolve(root, 'cloud/workers/api/resources.json')) ?? '{}');
  const services: { service: string; entrypoint: string; file: string }[] = [];
  for (const file of globSync(operatorConfigs, { cwd: root })) {
    const { config, error } = ts.parseConfigFileTextToJson(file, readFileSync(resolve(root, file), 'utf8'));
    if (error) throw new Error(`Invalid Worker configuration: ${file}`);
    for (const { service, entrypoint } of config.services ?? []) {
      if (typeof service !== 'string' || typeof entrypoint !== 'string') continue;
      services.push({ service, entrypoint, file });
    }
    evidence.set(file, new Set());
  }
  function collectWorker(worker: ts.ObjectLiteralExpression, file: string) {
    const config = checker.getTypeAtLocation(worker);
    const entry = propertyValue(config, 'entrypoint');
    if (!entry) return;
    const members = checker.getTypeAtLocation(entry);
    if (!members.getProperties().length) throw new Error(`Cannot resolve the Worker entry point in ${file}`);
    const used = evidence.get(file)!;
    recordReference(checker, used, members.getProperty('default'));
    const name = propertyValue(config, 'name');
    if (name && services.length) {
      const type = checker.getTypeAtLocation(name);
      const symbol = checker.getSymbolAtLocation(name);
      const id = symbol && (symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol);
      const service = type.isStringLiteral() ? type.value : id && resources[id.name];
      if (typeof service !== 'string') throw new Error(`Cannot resolve the Worker name in ${worker.getSourceFile().fileName}`);
      for (const binding of services) {
        if (binding.service === service) recordReference(checker, evidence.get(binding.file)!, members.getProperty(binding.entrypoint));
      }
    }
    const registrations = config.getProperty('exports');
    if (registrations) {
      for (const symbol of checker.getTypeOfSymbolAtLocation(registrations, worker).getProperties()) {
        recordReference(checker, used, members.getProperty(symbol.name));
      }
    }
  }
  for (const file of files) {
    if (!matchesGlob(file, workerConfigs)) continue;
    evidence.set(file, new Set());
    function visit(node: ts.Node) {
      if (ts.isObjectLiteralExpression(node)) collectWorker(node, file);
      ts.forEachChild(node, visit);
    }
    visit(program.getSourceFile(resolve(root, file))!);
  }
}

function filterTestExports(issues: readonly Issue[], entries: Exception[], root: string): Issue[] {
  const reviewed = new Set(entries.map(symbolKey));
  const manual = new Map(entries.map(entry => [key(entry), entry]));
  const candidates = new Map<Issue, string>();
  for (const issue of issues) {
    const [, kind, name] = issue;
    if (namedExports.has(kind)) candidates.set(issue, exportName(name));
  }
  if (!candidates.size) return [...issues];
  const directories = ['tests', 'cloud/workers/*/{test,runtime-test}', ...toolDirectories];
  const files = globSync([
    ...directories.map(dir => dir + '/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'),
    ...viteConfigs, workerConfigs,
  ], { cwd: root, exclude: ['**/node_modules/**'] });
  const options: ts.CompilerOptions = {
    allowJs: true, types: [], lib: ['lib.es2015.d.ts'], jsx: ts.JsxEmit.Preserve,
    target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    moduleDetection: ts.ModuleDetectionKind.Force,
  };
  const host = ts.createCompilerHost(options);
  const toolFiles = new Set(files.filter(file => !isTest(file)).map(file => resolve(root, file)));
  host.fileExists = file => !file.includes('/node_modules/') && ts.sys.fileExists(file);
  host.readFile = file => {
    const text = ts.sys.readFile(file);
    if (!text || file.includes('/node_modules/') || /\.d\.[cm]?ts$/.test(file) || !/\.[cm]?[jt]sx?$/.test(file)) return text;
    // Keep structurally identical module namespaces distinct in the checker's in-memory program.
    return normalizeLocalImports(file, text, { includeToolTargets: toolFiles.has(file) }) +
      '\n;export const __shopModuleIdentity = ' + JSON.stringify(file) + ';\n';
  };
  const program = ts.createProgram(files.map(file => resolve(root, file)), options, host);
  const checker = program.getTypeChecker();
  const names = new Set(candidates.values());
  for (const source of program.getSourceFiles()) {
    for (const statement of source.statements) {
      if (!ts.isExportDeclaration(statement) || !statement.exportClause || !ts.isNamedExports(statement.exportClause)) continue;
      for (const item of statement.exportClause.elements) names.add(item.name.text);
    }
  }
  const tests = new Set<ts.Symbol>();
  const registrations = new Map<string, Set<ts.Symbol>>();
  const tools = new Map<string, Set<ts.Symbol>>();
  collectWorkerReferences(root, files, program, registrations);
  for (const file of files) {
    const path = resolve(root, file);
    const tool = toolFiles.has(path);
    const used = tool ? new Set<ts.Symbol>() : tests;
    collectReferences(program.getSourceFile(path)!, checker, names, used, tool);
    if (tool) tools.set(file, used);
  }
  const consumers = [...registrations.values(), ...tools.values()];
  return issues.filter(issue => {
    const name = candidates.get(issue);
    if (!name) return true;
    const source = program.getSourceFile(resolve(root, issue[0]));
    const module = source && checker.getSymbolAtLocation(source);
    const symbol = module && checker.getExportsOfModule(module).find(item => item.name === name);
    const existing = manual.get(key(issue));
    if (existing && existing[3] !== 'compatibility') {
      const [, , , reason, file] = existing;
      const evidence = reason === 'platform' ? registrations : tools;
      if (!symbol || !evidence.get(file)?.has(symbol)) {
        throw new Error(`Evidence no longer references ${issue[0]}#${name}: ${file}`);
      }
    }
    return reviewed.has(symbolKey(issue)) || name === 'default' || !symbol || !tests.has(symbol) ||
      consumers.some(used => used.has(symbol));
  });
}

function parseProductionExportExceptions(value: unknown): Exception[] {
  if (!Array.isArray(value)) throw new Error('Production export exceptions must be an array.');
  const seen = new Set<string>();
  return value.map((entry): Exception => {
    if (!Array.isArray(entry) || entry.length !== 5 || entry.some(field => typeof field !== 'string' || !field.trim())) {
      throw new Error('Each production export exception requires file, kind, name, reason, and evidence.');
    }
    const [file, kind, name, reason, evidence] = entry as [string, string, string, string, string];
    if (!Object.hasOwn(productionExportReasons, reason)) throw new Error(`Unknown production export reason: ${reason}`);
    if (evidence.startsWith('/') || evidence.split('/').some(part => !part || part === '.' || part === '..')) {
      throw new Error(`Evidence must be a repository-relative path: ${evidence}`);
    }
    const id = key([file, kind, name]);
    if (seen.has(id)) throw new Error(`Duplicate production export exception: ${id}`);
    seen.add(id);
    const tool = toolDirectories.some(dir => evidence.startsWith(dir + '/')) ||
      [...viteConfigs, workerConfigs].some(pattern => matchesGlob(evidence, pattern));
    if (reason === 'tooling' && (isTest(evidence) || !tool) ||
      reason === 'platform' && !matchesGlob(evidence, workerConfigs) && !matchesGlob(evidence, operatorConfigs) ||
      reason === 'compatibility' && !evidence.endsWith('.md')) {
      throw new Error(`Evidence does not match ${reason}: ${evidence}`);
    }
    return [file, kind, name, reason as keyof typeof productionExportReasons, evidence];
  });
}

export function reviewProductionExports(
  issues: readonly Issue[],
  value: unknown,
  root: string,
  update = false,
) {
  const baseline = parseProductionExportExceptions(value);
  const actual = filterTestExports(issues, baseline, root);
  if (update) {
    const known = new Set(baseline.map(key));
    const added = actual.filter(issue => !known.has(key(issue)));
    if (added.length) {
      throw new Error(`New production exports need an explicit reason and evidence before updating:\n${added.map(issue => `  ${issue.join(' | ')}`).join('\n')}`);
    }
  }
  const remaining = new Set(actual.map(key));
  const reviewed = update ? baseline.filter(entry => remaining.has(key(entry))) : baseline;
  for (const [, kind, name, reason, evidence] of reviewed) {
    if (reason !== 'compatibility' && namedExports.has(kind)) continue;
    const source = readFileSync(resolve(root, evidence), 'utf8');
    if (reason !== 'compatibility' && !new RegExp(`\\b${RegExp.escape(name)}\\b`).test(source)) {
      throw new Error(`Evidence no longer references ${name}: ${evidence}`);
    }
  }
  return { actual, reviewed };
}
