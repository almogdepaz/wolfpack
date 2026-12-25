import { describe, expect, test } from "bun:test";
import { join, relative } from "node:path";
import ts from "typescript";
import { CREATABLE_HARNESSES, KNOWN_AGENT_KINDS, OPENABLE_HARNESSES } from "../../src/agent-kind";
import { AGENT_STATUS_AUTHORITIES, AGENT_STATUS_FRESHNESSES, AGENT_STATUS_SOURCES } from "../../src/agent-status-contract";
import { CLI_ATTACH_PREFILL_MODES, TERMINAL_PREFILL_MODES } from "../../src/terminal-prefill";

const ROOT = join(import.meta.dirname, "..", "..");
const FIXTURE = "tests/fixtures/taxonomy-ownership.ts";
type Rule = { name: string; owner: string; domains: readonly (readonly string[])[]; fields: RegExp };
const TAXONOMIES: Rule[] = [
  {
    name: "agent-kind", owner: "src/agent-kind.ts",
    domains: [KNOWN_AGENT_KINDS, OPENABLE_HARNESSES, CREATABLE_HARNESSES],
    fields: /^(agentKind|harness)$/,
  },
  {
    name: "terminal-prefill-mode", owner: "src/terminal-prefill.ts",
    domains: [TERMINAL_PREFILL_MODES, CLI_ATTACH_PREFILL_MODES],
    fields: /^(prefill|prefillMode)$/,
  },
  {
    name: "agent-status-source", owner: "src/agent-status-contract.ts",
    domains: [AGENT_STATUS_AUTHORITIES, AGENT_STATUS_FRESHNESSES, AGENT_STATUS_SOURCES],
    fields: /^(statusSource|authority|freshness)$/,
  },
];

const VALUE_OPERATORS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken,
]);
type Finding = { path: string; position: string; rule: string; value: string };

function sameDomain(values: readonly string[], domain: readonly string[]): boolean {
  return values.length === domain.length && domain.every(member => values.includes(member));
}

// Indexed-access types such as AgentKind resolve to literal unions, not named aliases.
// Compare the entire domain, never just a shared member like "custom" or "none".
function matches(type: ts.Type | undefined, rule: Rule): boolean {
  if (!type?.isUnion()) return false;
  const members = type.types.filter(t => !(t.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)));
  if (!members.every(t => t.isStringLiteral())) return false;
  const values = members.map(t => t.value);
  return rule.domains.some(domain => sameDomain(values, domain));
}

function isRuleSite(checker: ts.TypeChecker, literal: ts.StringLiteralLike, rule: Rule): boolean {
  const parent = literal.parent;
  if (ts.isPropertyAssignment(parent) && parent.name === literal) {
    const record = checker.getContextualType(parent.parent);
    return !!record && rule.domains.some(domain => sameDomain(record.getProperties().map(p => p.name), domain));
  }
  if (ts.isArrayLiteralExpression(parent)) {
    const values = parent.elements.filter(ts.isStringLiteralLike).map(element => element.text);
    if (values.length === parent.elements.length && rule.domains.some(domain => sameDomain(values, domain))) return true;
  }
  const context = checker.getContextualType(literal);
  if (matches(context, rule)) return true;
  // Untyped defaults and conditional initializers can introduce a new local union.
  const binding = ts.isConditionalExpression(parent) ? parent.parent : parent;
  if (!context && (ts.isVariableDeclaration(binding) || ts.isPropertyAssignment(binding))) {
    return ts.isIdentifier(binding.name) && rule.fields.test(binding.name.text);
  }

  // Comparisons and case labels do not receive a contextual type. Use the
  // declared operand type so earlier branches narrowing it do not hide a raw value.
  let operand: ts.Expression;
  if (ts.isBinaryExpression(parent) && VALUE_OPERATORS.has(parent.operatorToken.kind)) {
    operand = parent.left === literal ? parent.right : parent.left;
  } else if (ts.isCaseClause(parent)) operand = parent.parent.parent.expression;
  else return false;
  const symbol = checker.getSymbolAtLocation(operand);
  const type = symbol ? checker.getTypeOfSymbol(symbol) : checker.getTypeAtLocation(operand);
  if (matches(type, rule)) return true;
  // At unvalidated input boundaries, only the operand itself can identify the field.
  return !!symbol && rule.fields.test(symbol.name) && !!(checker.getNonNullableType(type).flags &
    (ts.TypeFlags.String | ts.TypeFlags.Unknown | ts.TypeFlags.Any));
}

function taxonomyBypasses(): Finding[] {
  const files = ts.sys.readDirectory(ROOT, [".ts", ".js"], ["**/*.bundle.js", "src/public-assets.ts", "**/node_modules"],
    ["src/**/*", "public/**/*", "scripts/**/*"]);
  for (const rule of TAXONOMIES) expect(files).toContain(join(ROOT, rule.owner));
  files.push(join(ROOT, FIXTURE));
  const program = ts.createProgram(files, {
    target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true, allowJs: true, types: [], noEmit: true,
  });
  const checker = program.getTypeChecker();
  const findings: Finding[] = [];
  for (const file of files) {
    const source = program.getSourceFile(file);
    if (!source) throw new Error(`Missing taxonomy input: ${file}`);
    const path = relative(ROOT, file).replaceAll("\\", "/");
    const visit = (node: ts.Node): void => {
      if (ts.isStringLiteralLike(node) && !ts.isLiteralTypeNode(node.parent)) {
        for (const rule of TAXONOMIES) {
          if (path === rule.owner || !rule.domains.some(domain => domain.includes(node.text))) continue;
          if (!isRuleSite(checker, node, rule)) continue;
          const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
          findings.push({ path, position: `${line + 1}:${character + 1}`, rule: rule.name, value: node.text });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return findings;
}

describe("taxonomy ownership", () => {
  test("flags raw domain values, not nearby words or canonical references", () => {
    const findings = taxonomyBypasses();
    expect(findings.filter(f => f.path === FIXTURE).map(f => [f.rule, f.value])).toEqual([
      ["agent-kind", "claude"], ["agent-kind", "custom"], ["agent-kind", "codex"], ["terminal-prefill-mode", "viewport"],
      ["agent-kind", "pi"],
      ["terminal-prefill-mode", "full"], ["terminal-prefill-mode", "viewport"], ["terminal-prefill-mode", "none"],
      ["agent-kind", "pi"],
      ["agent-status-source", "program"], ["agent-status-source", "fresh"], ["agent-status-source", "program-status"],
    ]);
    expect(findings.filter(f => f.path !== FIXTURE)).toEqual([]);
  });
});
