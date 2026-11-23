import { parse, parseExpressionAt, type Node } from "acorn";

export interface ContainedToolCall {
  name: string;
  input: unknown;
  /** Present only when the script emits every tool result in source order. */
  outputIndex?: number;
}

export interface ContainedToolResult {
  result: unknown;
  isError: boolean;
}

/** Merge polling results into the command they continue, keeping one visible command card. */
export function mergeCodexPollResults(
  calls: readonly ContainedToolCall[],
  results: readonly ContainedToolResult[],
): readonly ContainedToolResult[] {
  const merged = results.map((result) => ({ ...result }));
  const running = new Map<string, number>();
  for (const [position, call] of calls.entries()) {
    const index = call.outputIndex ?? position;
    const result = merged[index];
    if (result === undefined) continue;
    const name = call.name.replace(/^functions\./u, "");
    if (name === "write_stdin") {
      const sessionId = record(call.input)?.session_id;
      const target = sessionId === undefined ? undefined : running.get(String(sessionId));
      if (target === undefined || merged[target] === undefined) continue;
      merged[target] = { result: appendCommandOutput(merged[target]!.result, result.result), isError: merged[target]!.isError || result.isError };
      continue;
    }
    const sessionId = sessionIdOf(result.result);
    if (sessionId !== undefined) running.set(String(sessionId), index);
  }
  return merged;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function sessionIdOf(value: unknown): unknown {
  const object = record(value);
  if (object !== undefined) return object.session_id;
  if (typeof value !== "string") return undefined;
  try { return record(JSON.parse(value))?.session_id; } catch { return undefined; }
}

function appendCommandOutput(previous: unknown, next: unknown): unknown {
  const before = record(previous);
  const after = record(next);
  if (before !== undefined && after !== undefined && typeof before.output === "string" && typeof after.output === "string") {
    const combined: Record<string, unknown> = { ...before, ...after, output: [before.output, after.output].filter((value) => value.length > 0).join("\n") };
    if (after.session_id === undefined) delete combined.session_id;
    return combined;
  }
  if (typeof previous === "string" && typeof next === "string") return [previous, next].filter((value) => value.length > 0).join("\n");
  return next ?? previous;
}

/** Remove the host's exact success envelope before decoding emitted JSON records. */
export function codexExecOutput(output: string): string {
  return output.replace(/^Script completed\r?\nWall time:? *[\d.]+ seconds\r?\nOutput:\r?\n/u, "").trim();
}

/** Match explicit indexes, or emission order proven by inspecting the script. */
export function codexExecResults(result: unknown, count: number, ordered = false): readonly ContainedToolResult[] {
  const texts = Array.isArray(result)
    ? result.map((block) => typeof block === "object" && block !== null && "text" in block ? block.text : block)
    : [result];
  const records: unknown[] = [];
  for (const original of texts) {
    const value = typeof original === "string" ? codexExecOutput(original) : original;
    if (typeof value !== "string") { records.push(value); continue; }
    try {
      const parsed: unknown = JSON.parse(value);
      records.push(...(Array.isArray(parsed) ? parsed : [parsed]));
    } catch {
      // Host text blocks may contain adjacent or pretty-printed JSON records. Acorn finds each
      // value's boundary; JSON.parse still validates the exact slice as JSON, without evaluating it.
      let offset = 0;
      try {
        while (offset < value.length) {
          if (records.length >= count) return [];
          const expression = parseExpressionAt(value, offset, { ecmaVersion: "latest" });
          records.push(JSON.parse(value.slice(offset, expression.end)) as unknown);
          offset = expression.end;
          while (/\s/u.test(value[offset] ?? "")) offset++;
        }
      } catch { return []; }
    }
  }
  if (records.length !== count) return [];
  if (ordered && !records.some((record) => typeof record === "object" && record !== null && "i" in record)) {
    const results: ContainedToolResult[] = [];
    for (const record of records) {
      if (typeof record === "object" && record !== null && "status" in record) {
        if (record.status === "fulfilled" && "value" in record) results.push({ result: record.value, isError: false });
        else if (record.status === "rejected" && "reason" in record) results.push({ result: record.reason, isError: true });
        else return [];
      } else results.push({ result: record, isError: false });
    }
    return results;
  }
  const matched = new Map<number, ContainedToolResult>();
  for (const record of records) {
    if (typeof record !== "object" || record === null) return [];
    const fields = record as Record<string, unknown>;
    const index = fields.i;
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= count || matched.has(index)) return [];
    if (fields.status === "fulfilled" && "value" in fields) matched.set(index, { result: fields.value, isError: false });
    else if (fields.status === "rejected" && "reason" in fields) matched.set(index, { result: fields.reason, isError: true });
    else return [];
  }
  return Array.from({ length: count }, (_, index) => matched.get(index)!);
}

const cache = new Map<string, ContainedToolCall[]>();
let cachedCharacters = 0;

/** Bound both parsing work per script and the total retained source text. */
export function codexExecCalls(input: unknown): ContainedToolCall[] {
  // Both rollout normalizers wrap custom-tool bodies; archived and live sessions share this shape.
  if (typeof input === "object" && input !== null && !Array.isArray(input)) {
    input = (input as Record<string, unknown>).input;
  }
  if (typeof input !== "string" || input.length > 128_000) return [];
  const cached = cache.get(input);
  if (cached) {
    cache.delete(input);
    cache.set(input, cached);
    return cached;
  }
  const calls = parseCalls(input);
  cache.set(input, calls);
  cachedCharacters += input.length;
  while (cache.size > 64 || cachedCharacters > 1_000_000) {
    const oldest = cache.keys().next().value!;
    cachedCharacters -= oldest.length;
    cache.delete(oldest);
  }
  return calls;
}

/** Inspect Codex's JavaScript wrapper as syntax only; never execute transcript code. */
function parseCalls(input: string): ContainedToolCall[] {
  try {
    const root = parse(input, { ecmaVersion: "latest", sourceType: "module" });
    const calls: ContainedToolCall[] = [];
    const directReferences = new Set<Node>();
    let indirectReference = false;
    const pending: Node[] = [root];
    let visited = 0;
    while (pending.length > 0 && visited++ < 20_000) {
      const node = pending.pop()!;
      if (node.type === "CallExpression") {
        const call = node as ExtractNode;
        const callee = call.callee as ExtractNode | undefined;
        const object = callee?.object as ExtractNode | undefined;
        const property = callee?.property as ExtractNode | undefined;
        const name = callee?.computed === true ? literal(property) : property?.name;
        if (callee?.type === "MemberExpression" && object?.type === "Identifier" && object.name === "tools" && typeof name === "string") {
          directReferences.add(object);
          calls.push({ name, input: literal((call.arguments as Node[] | undefined)?.[0]) });
          if (calls.length > 100) return [];
        }
      }
      // Aliases, destructuring, dynamic names and shadowed host bindings could hide activities.
      // Fall back to exec instead of presenting only the subset we happened to recognize.
      if (node.type === "Identifier" && (node as ExtractNode).name === "tools" && !directReferences.has(node)) indirectReference = true;
      // Reverse the stack insertion so labels retain the script's source order.
      const children = Object.values(node).flatMap((value: unknown) => Array.isArray(value) ? value : [value])
        .filter((value): value is Node => typeof value === "object" && value !== null && "type" in value);
      pending.push(...children.reverse());
    }
    if (pending.length > 0 || indirectReference) return [];
    const body: readonly Node[] = root.body;
    const sequential = body.length === calls.length && body.every((statement) => {
      const expression = (statement as ExtractNode).expression as ExtractNode | undefined;
      const callee = expression?.callee as ExtractNode | undefined;
      const args = expression?.arguments as ExtractNode[] | undefined;
      const awaited = args?.[0];
      const call = awaited?.argument as ExtractNode | undefined;
      const member = call?.callee as ExtractNode | undefined;
      const object = member?.object as ExtractNode | undefined;
      return statement.type === "ExpressionStatement" && expression?.type === "CallExpression"
        && callee?.type === "Identifier" && callee.name === "text" && args?.length === 1
        && awaited?.type === "AwaitExpression" && call?.type === "CallExpression"
        && member?.type === "MemberExpression" && object?.type === "Identifier" && object.name === "tools";
    });
    return sequential || emitsPromiseResults(body.slice(-1), calls.length) || emitsPromiseResults(body.slice(-2), calls.length)
      ? calls.map((call, outputIndex) => ({ ...call, outputIndex })) : calls;
  } catch {
    // A partial streaming input or a future syntax extension stays an ordinary exec call.
    return [];
  }
}

type ExtractNode = Node & Record<string, unknown>;

/** Promise aggregates preserve input order; individual completion callbacks do not. */
function emitsPromiseResults(body: readonly Node[], count: number): boolean {
  const first = body[0] as ExtractNode | undefined;
  if (body.length === 1 && first?.type === "ExpressionStatement") {
    const expression = first.expression as ExtractNode;
    const member = expression.callee as ExtractNode | undefined;
    const args = expression.arguments as ExtractNode[] | undefined;
    const method = member?.property as ExtractNode | undefined;
    if (expression.type === "CallExpression" && member?.type === "MemberExpression" && !member.computed
      && method?.name === "forEach" && args?.length === 1 && args[0]?.type === "Identifier" && args[0].name === "text") {
      return promiseSize(member.object as ExtractNode) === count;
    }
    return promiseSize(textArgument(expression)) === count;
  }
  if (body.length !== 2 || first?.type !== "VariableDeclaration") return false;
  const declarations = first.declarations as ExtractNode[];
  const binding = declarations[0]?.id as ExtractNode | undefined;
  if (declarations.length !== 1 || binding?.type !== "Identifier" || ["tools", "text", "Promise"].includes(String(binding.name))
    || promiseSize(declarations[0]?.init as ExtractNode | undefined) !== count) return false;
  const last = body[1] as ExtractNode;
  const expression = last.expression as ExtractNode | undefined;
  const argument = textArgument(expression);
  if (argument?.type === "Identifier" && argument.name === binding.name) return true;
  const callee = expression?.callee as ExtractNode | undefined;
  const object = callee?.object as ExtractNode | undefined;
  const property = callee?.property as ExtractNode | undefined;
  const args = expression?.arguments as ExtractNode[] | undefined;
  if (expression?.type === "CallExpression" && callee?.type === "MemberExpression" && !callee.computed
    && object?.type === "Identifier" && object.name === binding.name && property?.name === "forEach" && args?.length === 1) {
    const callback = args[0]!;
    if (callback.type === "Identifier" && callback.name === "text") return true;
    if (callback.type === "ArrowFunctionExpression" && !callback.async) {
      const params = callback.params as ExtractNode[];
      const output = textArgument(callback.body as ExtractNode);
      return params.length === 1 && params[0]?.type === "Identifier" && params[0].name !== "text"
        && output?.type === "Identifier" && output.name === params[0].name;
    }
  }
  if (last.type === "ForOfStatement" && !last.await) {
    const right = last.right as ExtractNode;
    const left = last.left as ExtractNode;
    const declarations = left.declarations as ExtractNode[] | undefined;
    const item = declarations?.[0]?.id as ExtractNode | undefined;
    const loopBody = last.body as ExtractNode;
    const statements = loopBody.type === "BlockStatement" ? loopBody.body as ExtractNode[] : [loopBody];
    const output = textArgument(statements[0]?.expression as ExtractNode | undefined);
    return right.type === "Identifier" && right.name === binding.name && left.type === "VariableDeclaration"
      && declarations?.length === 1 && item?.type === "Identifier" && item.name !== "text"
      && statements.length === 1 && output?.type === "Identifier" && output.name === item.name;
  }
  return false;
}

function textArgument(expression: ExtractNode | undefined): ExtractNode | undefined {
  const callee = expression?.callee as ExtractNode | undefined;
  const args = expression?.arguments as ExtractNode[] | undefined;
  return expression?.type === "CallExpression" && callee?.type === "Identifier" && callee.name === "text" && args?.length === 1
    ? args[0] : undefined;
}

function promiseSize(expression: ExtractNode | undefined): number {
  const call = expression?.argument as ExtractNode | undefined;
  const member = call?.callee as ExtractNode | undefined;
  const object = member?.object as ExtractNode | undefined;
  const property = member?.property as ExtractNode | undefined;
  const args = call?.arguments as ExtractNode[] | undefined;
  const array = args?.[0];
  if (expression?.type !== "AwaitExpression" || call?.type !== "CallExpression" || member?.type !== "MemberExpression"
    || member.computed || object?.type !== "Identifier" || object.name !== "Promise"
    || !["all", "allSettled"].includes(String(property?.name)) || args?.length !== 1 || array?.type !== "ArrayExpression") return -1;
  const elements = array.elements as (ExtractNode | null)[];
  return elements.every((element) => {
    const callee = element?.callee as ExtractNode | undefined;
    const object = callee?.object as ExtractNode | undefined;
    return element?.type === "CallExpression" && callee?.type === "MemberExpression" && object?.type === "Identifier" && object.name === "tools";
  }) ? elements.length : -1;
}

/** Only literal arguments are safe to resolve; expressions and variables remain unknown. */
function literal(node: Node | undefined, depth = 0): unknown {
  if (!node || depth > 20) return undefined;
  const value = node as ExtractNode;
  if (node.type === "Literal") {
    return value.value === null || ["string", "number", "boolean"].includes(typeof value.value) ? value.value : undefined;
  }
  if (node.type === "TemplateLiteral" && (value.expressions as unknown[]).length === 0) {
    return ((value.quasis as ExtractNode[])[0]?.value as { cooked?: string } | undefined)?.cooked;
  }
  if (node.type === "ArrayExpression") return (value.elements as Node[]).map((child) => literal(child, depth + 1));
  if (node.type !== "ObjectExpression") return undefined;
  const entries: [string, unknown][] = [];
  for (const property of value.properties as ExtractNode[]) {
    if (property.type !== "Property" || property.method || property.kind !== "init") return undefined;
    const key = property.key as ExtractNode;
    const name = property.computed || key.type !== "Identifier" ? literal(key, depth + 1) : key.name;
    if (typeof name !== "string") return undefined;
    entries.push([name, literal(property.value as Node, depth + 1)]);
  }
  return Object.fromEntries(entries);
}
