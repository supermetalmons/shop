import ts from 'typescript';

const moduleUrl = Symbol('import.meta.url');
type PathValue = string | typeof moduleUrl | Set<string> | undefined;
type Binding = { depth: number; value: PathValue; writes?: Set<string>; unordered?: boolean };
type Scope = Map<string, Binding>;
type ImportOptions = { possibleImports?: Set<string>; includeToolTargets?: boolean };

function alternatives(...values: PathValue[]) {
  const paths = new Set<string>();
  for (const value of values) {
    if (typeof value === 'string') paths.add(value);
    if (value instanceof Set) for (const path of value) paths.add(path);
  }
  return paths;
}

export function normalizeLocalImports(file: string, code: string, options: ImportOptions = {}): string {
  if (!/\bimport\s*\(/.test(code)) return code;
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  const scopes: Scope[] = [];
  const functionScopes: Scope[] = [];
  const bindings = new Map<ts.Node, Scope>();
  let depth = 0;
  let loops = 0;
  let phase: 'declare' | 'collect' | 'resolve' = 'declare';
  let start = 0;
  let result = '';

  function lookup(name: string) {
    return scopes.findLast(scope => scope.has(name))?.get(name);
  }

  function declare(name: ts.BindingName, scope: Scope, value?: PathValue) {
    if (ts.isIdentifier(name)) {
      if (phase === 'declare') {
        scope.set(name.text, { depth, value: undefined });
        return;
      }
      const binding = scope.get(name.text)!;
      binding.value = value;
      if (phase === 'collect' && binding.writes) binding.writes = alternatives(binding.writes, value);
    } else {
      for (const element of name.elements) if (ts.isBindingElement(element)) declare(element.name, scope);
    }
  }

  function specifier(node: ts.Expression | undefined): PathValue {
    if (!node) return;
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isIdentifier(node)) {
      const binding = lookup(node.text);
      if (binding && (binding.unordered || binding.depth < depth)) return binding.writes ?? binding.value;
      return binding?.value;
    }
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) return specifier(node.expression);
    if (ts.isConditionalExpression(node)) return alternatives(specifier(node.whenTrue), specifier(node.whenFalse));
    if (ts.isPropertyAccessExpression(node)) {
      if (node.name.text === 'href') return specifier(node.expression);
      if (node.name.text === 'url' && ts.isMetaProperty(node.expression) &&
        node.expression.keywordToken === ts.SyntaxKind.ImportKeyword) return moduleUrl;
    }
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'URL') {
      const [path, base] = node.arguments ?? [];
      const value = specifier(path);
      if (!base && value === moduleUrl) return moduleUrl;
      if (specifier(base) !== moduleUrl) return;
      return value === '.' || value === './' ? moduleUrl : value;
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = specifier(node.left);
      if (typeof left === 'string' && /[?#]/.test(left)) return left;
      const right = specifier(node.right);
      if (typeof right === 'string' && /^[?#]/.test(right)) return typeof left === 'string' ? left + right : left;
    }
    if (ts.isTemplateExpression(node)) {
      if (/[?#]/.test(node.head.text)) return node.head.text;
      const first = node.templateSpans[0];
      if (!node.head.text && /^[?#]/.test(first.literal.text)) return specifier(first.expression);
    }
  }

  function assign(node: ts.BinaryExpression) {
    const { left, operatorToken, parent } = node;
    const property = ts.isPropertyAccessExpression(left) ? left.name.text :
      ts.isElementAccessExpression(left) && ts.isStringLiteralLike(left.argumentExpression) ? left.argumentExpression.text : undefined;
    if (property === 'search' || property === 'hash') return;
    const target = ts.isPropertyAccessExpression(left) || ts.isElementAccessExpression(left) ? left.expression : left;
    if (!ts.isIdentifier(target)) return;
    const binding = lookup(target.text);
    if (!binding) return;
    const direct = target === left && operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      scopes.at(-1)!.get(target.text) === binding && ts.isExpressionStatement(parent) &&
      (ts.isSourceFile(parent.parent) || ts.isBlock(parent.parent));
    const next = specifier(node.right);
    if (phase === 'collect') {
      binding.writes = alternatives(binding.writes, binding.value, next);
      binding.unordered ||= binding.depth < depth || loops > 0;
    }
    binding.value = direct ? next : alternatives(binding.value, next);
  }

  function importSuffix(argument: ts.Expression) {
    const value = specifier(argument);
    if (value instanceof Set) {
      const paths = new Set([...value].map(path => path.split(/[?#]/, 1)[0]).filter(path => path.startsWith('.')));
      for (const path of paths) options.possibleImports?.add(path);
      if (options.includeToolTargets && paths.size) {
        const modules = [...paths].map(path => 'typeof import(' + JSON.stringify(path) + ')');
        return ' as Promise<' + modules.join(' | ') + '>';
      }
    }
    const path = typeof value === 'string' ? value.split(/[?#]/, 1)[0] : undefined;
    if (path?.startsWith('.') && (!ts.isStringLiteralLike(argument) || argument.text !== path)) {
      return ', import(' + JSON.stringify(path) + ')';
    }
  }

  function visit(node: ts.Node) {
    const fn = ts.isFunctionLike(node);
    const functionScope = ts.isSourceFile(node) || fn;
    const iteration = ts.isIterationStatement(node, false);
    const loop = ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node);
    const scoped = functionScope || (ts.isBlock(node) && !ts.isFunctionLike(node.parent)) || ts.isCatchClause(node) ||
      (loop && node.initializer && ts.isVariableDeclarationList(node.initializer) && node.initializer.flags & ts.NodeFlags.BlockScoped);
    if (scoped) {
      if (phase === 'declare') bindings.set(node, new Map());
      scopes.push(bindings.get(node)!);
      if (functionScope) functionScopes.push(bindings.get(node)!);
    }
    if (fn) depth++;
    if (iteration) loops++;
    if (ts.isVariableDeclaration(node)) {
      const isVar = ts.isVariableDeclarationList(node.parent) && !(node.parent.flags & ts.NodeFlags.BlockScoped);
      if (phase === 'declare' || !isVar || node.initializer) {
        declare(node.name, (isVar ? functionScopes : scopes).at(-1)!, phase === 'declare' ? undefined : specifier(node.initializer));
      }
    }
    if (ts.isParameter(node)) declare(node.name, scopes.at(-1)!);
    const suffix = phase === 'resolve' && ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length && importSuffix(node.arguments[0]);
    if (suffix) {
      const position = node.getStart(source);
      result += code.slice(start, position) + '(';
      start = position;
    }
    ts.forEachChild(node, visit);
    if (suffix) {
      result += code.slice(start, node.end) + suffix + ')';
      start = node.end;
    }
    if (phase !== 'declare' && ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) assign(node);
    if (iteration) loops--;
    if (fn) depth--;
    if (functionScope) functionScopes.pop();
    if (scoped) scopes.pop();
  }
  // Hoisted helpers and later loop iterations can write paths before an earlier import runs.
  visit(source);
  phase = 'collect';
  visit(source);
  phase = 'resolve';
  visit(source);
  return start ? result + code.slice(start) : code;
}
