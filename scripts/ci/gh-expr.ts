// A small evaluator for the GitHub Actions expressions CI's own guards need to
// read semantically, not as text: `==`, `!=`, `&&`, `||`, `!`, parentheses,
// string, number and boolean literals, context paths, `format()`,
// `startsWith()` and `contains()`. `&&` and `||` return an operand, as Actions
// does, so `cond && 'a' || 'b'` works. PURE: no I/O.

export type Ctx = Record<string, unknown>;
type Tok = { t: "str" | "num" | "id" | "op"; v: string };

function lex(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) { i++; continue; }
    if (c === "'") {
      let s = "";
      i++;
      for (;;) {
        if (i >= src.length) throw new Error(`unterminated string in ${src}`);
        if (src[i] === "'" && src[i + 1] === "'") { s += "'"; i += 2; continue; }
        if (src[i] === "'") { i++; break; }
        s += src[i++];
      }
      out.push({ t: "str", v: s });
      continue;
    }
    const two = src.slice(i, i + 2);
    if (["==", "!=", "&&", "||"].includes(two)) { out.push({ t: "op", v: two }); i += 2; continue; }
    if ("()!,".includes(c)) { out.push({ t: "op", v: c }); i++; continue; }
    const num = /^-?\d+(\.\d+)?/.exec(src.slice(i));
    if (num) { out.push({ t: "num", v: num[0] }); i += num[0].length; continue; }
    const id = /^[A-Za-z_][A-Za-z0-9_\-]*(\.(\*|[A-Za-z_][A-Za-z0-9_\-]*))*/.exec(src.slice(i));
    if (id) { out.push({ t: "id", v: id[0] }); i += id[0].length; continue; }
    throw new Error(`cannot read ${JSON.stringify(src.slice(i))} in ${src}`);
  }
  return out;
}

export const truthy = (v: unknown) => !(v === false || v === 0 || v === "" || v === null || v === undefined);
const str = (v: unknown) => (v === null || v === undefined ? "" : String(v));

function lookup(path: string, ctx: Ctx): unknown {
  let cur: unknown = ctx;
  for (const part of path.split(".")) {
    if (part === "*") return Array.isArray(cur) ? cur : [];
    if (Array.isArray(cur)) cur = cur.map((x) => (x as Record<string, unknown>)?.[part]);
    else cur = (cur as Record<string, unknown> | undefined)?.[part];
  }
  return cur ?? null;
}

const FUNCS: Record<string, (...a: unknown[]) => unknown> = {
  format: (f, ...a) => str(f).replace(/\{(\d+)\}/g, (_, n) => str(a[Number(n)])),
  startswith: (s, p) => str(s).toLowerCase().startsWith(str(p).toLowerCase()),
  endswith: (s, p) => str(s).toLowerCase().endsWith(str(p).toLowerCase()),
  contains: (h, n) => (Array.isArray(h) ? h.some((x) => str(x).toLowerCase() === str(n).toLowerCase()) : str(h).toLowerCase().includes(str(n).toLowerCase())),
};

/** PURE. Evaluate one expression (without the `${{ }}`) against a context. */
export function evaluate(src: string, ctx: Ctx): unknown {
  const toks = lex(src);
  let p = 0;
  const peek = () => toks[p];
  const eat = (v?: string) => {
    const t = toks[p++];
    if (!t || (v !== undefined && t.v !== v)) throw new Error(`expected ${v ?? "a token"} in ${src}`);
    return t;
  };
  const primary = (): unknown => {
    const t = eat();
    if (t.t === "op" && t.v === "(") { const v = or(); eat(")"); return v; }
    if (t.t === "str") return t.v;
    if (t.t === "num") return Number(t.v);
    if (t.t === "id") {
      if (t.v === "true") return true;
      if (t.v === "false") return false;
      if (t.v === "null") return null;
      if (peek()?.v === "(") {
        eat("(");
        const args: unknown[] = [];
        while (peek()?.v !== ")") { args.push(or()); if (peek()?.v === ",") eat(","); }
        eat(")");
        const fn = FUNCS[t.v.toLowerCase()];
        if (!fn) throw new Error(`unknown function ${t.v} in ${src}`);
        return fn(...args);
      }
      return lookup(t.v, ctx);
    }
    throw new Error(`unexpected ${t.v} in ${src}`);
  };
  const unary = (): unknown => (peek()?.v === "!" ? (eat("!"), !truthy(unary())) : cmp());
  const cmp = (): unknown => {
    const l = primary();
    const op = peek()?.v;
    if (op === "==" || op === "!=") {
      eat();
      const r = primary();
      const eq = typeof l === "string" && typeof r === "string" ? l.toLowerCase() === r.toLowerCase() : l === r;
      return op === "==" ? eq : !eq;
    }
    return l;
  };
  const and = (): unknown => { let v = unary(); while (peek()?.v === "&&") { eat(); const r = unary(); v = truthy(v) ? r : v; } return v; };
  const or = (): unknown => { let v = and(); while (peek()?.v === "||") { eat(); const r = and(); v = truthy(v) ? v : r; } return v; };
  const v = or();
  if (p !== toks.length) throw new Error(`trailing tokens in ${src}`);
  return v;
}

/** PURE. A YAML value: every `${{ }}` inside it replaced by its value. A whole-value expression keeps its type. */
export function interpolate(value: unknown, ctx: Ctx): unknown {
  if (typeof value !== "string") return value;
  const whole = /^\s*\$\{\{([\s\S]*)\}\}\s*$/.exec(value);
  if (whole && !whole[1]!.includes("}}")) return evaluate(whole[1]!, ctx);
  return value.replace(/\$\{\{([\s\S]*?)\}\}/g, (_, e: string) => str(evaluate(e, ctx)));
}
