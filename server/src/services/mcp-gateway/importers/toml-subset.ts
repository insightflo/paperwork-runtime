// Zero-dep TOML subset parser for Codex `config.toml` (`[mcp_servers.<name>]` and friends).
// Supports tables, [[array tables]], dotted/quoted keys, strings, numbers, booleans, arrays, inline tables.
type Table = Record<string, unknown>;
const newTable = (): Table => Object.create(null) as Table;
const BARE_KEY = /[A-Za-z0-9_-]/u;
const ESCAPES: Record<string, string> = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\" };

class Reader {
  pos = 0;
  constructor(readonly src: string) {}
  get eof(): boolean { return this.pos >= this.src.length; }
  peek(): string { return this.src[this.pos] ?? ""; }
  fail(msg: string): never { throw new Error(`toml: ${msg} at offset ${this.pos}`); }
  skipInline(): void { while (this.peek() === " " || this.peek() === "\t") this.pos += 1; }
  skipComment(): void { if (this.peek() === "#") while (!this.eof && this.peek() !== "\n") this.pos += 1; }
  skipBlank(): void {
    for (;;) {
      this.skipInline(); this.skipComment();
      if (this.peek() === "\n" || this.peek() === "\r") this.pos += 1; else return;
    }
  }
  endOfLine(): void {
    this.skipInline(); this.skipComment();
    if (!this.eof && !/[\r\n]/u.test(this.peek())) this.fail("unexpected trailing characters");
  }
}

function readString(r: Reader): string {
  const quote = r.peek();
  if (r.src.startsWith(quote.repeat(3), r.pos)) r.fail("multi-line strings are not supported");
  r.pos += 1;
  let out = "";
  for (;;) {
    if (r.eof || r.peek() === "\n") r.fail("unterminated string");
    const ch = r.peek();
    r.pos += 1;
    if (ch === quote) return out;
    if (quote === "'" || ch !== "\\") { out += ch; continue; }
    const esc = r.peek();
    r.pos += 1;
    if (esc === "u" || esc === "U") {
      const len = esc === "u" ? 4 : 8;
      const hex = r.src.slice(r.pos, r.pos + len);
      if (!new RegExp(`^[0-9A-Fa-f]{${len}}$`, "u").test(hex)) r.fail("bad unicode escape");
      out += String.fromCodePoint(parseInt(hex, 16));
      r.pos += len;
    } else if (esc in ESCAPES) out += ESCAPES[esc]!;
    else r.fail("bad escape");
  }
}

function readKey(r: Reader): string[] {
  const parts: string[] = [];
  for (;;) {
    r.skipInline();
    if (r.peek() === '"' || r.peek() === "'") parts.push(readString(r));
    else {
      const start = r.pos;
      while (BARE_KEY.test(r.peek() || " ")) r.pos += 1;
      if (r.pos === start) r.fail("expected key");
      parts.push(r.src.slice(start, r.pos));
    }
    r.skipInline();
    if (r.peek() !== ".") return parts;
    r.pos += 1;
  }
}

function expectEquals(r: Reader): void {
  r.skipInline();
  if (r.peek() !== "=") r.fail("expected =");
  r.pos += 1;
}

function readValue(r: Reader): unknown {
  r.skipInline();
  const ch = r.peek();
  if (ch === '"' || ch === "'") return readString(r);
  if (ch === "[") {
    r.pos += 1;
    const items: unknown[] = [];
    for (;;) {
      r.skipBlank();
      if (r.peek() === "]") { r.pos += 1; return items; }
      items.push(readValue(r));
      r.skipBlank();
      if (r.peek() === ",") r.pos += 1;
      else if (r.peek() !== "]") r.fail("expected , or ]");
    }
  }
  if (ch === "{") {
    r.pos += 1;
    const table = newTable();
    for (;;) {
      r.skipInline();
      if (r.peek() === "}") { r.pos += 1; return table; }
      assign(table, readKey(r), (expectEquals(r), readValue(r)));
      r.skipInline();
      if (r.peek() === ",") r.pos += 1;
      else if (r.peek() !== "}") r.fail("expected , or }");
    }
  }
  const start = r.pos;
  while (!r.eof && !/[\s,\]}#]/u.test(r.peek())) r.pos += 1;
  const word = r.src.slice(start, r.pos);
  if (word === "true" || word === "false") return word === "true";
  if (/^[+-]?\d[\d_]*(\.\d+)?([eE][+-]?\d+)?$/u.test(word)) return Number(word.replaceAll("_", ""));
  return r.fail(`unsupported value "${word.slice(0, 20)}"`);
}

function descend(root: Table, path: string[]): Table {
  let node = root;
  for (const key of path) {
    let next = node[key];
    if (next === undefined) { next = newTable(); node[key] = next; }
    if (Array.isArray(next)) next = next[next.length - 1];
    if (typeof next !== "object" || next === null) throw new Error(`toml: key "${key}" is not a table`);
    node = next as Table;
  }
  return node;
}

function assign(table: Table, path: string[], value: unknown): void {
  const parent = descend(table, path.slice(0, -1));
  const key = path[path.length - 1]!;
  if (key in parent) throw new Error(`toml: duplicate key "${key}"`);
  parent[key] = value;
}

export function parseToml(text: string): Record<string, unknown> {
  const r = new Reader(text.replace(/^\uFEFF/u, ""));
  const root = newTable();
  let current = root;
  for (;;) {
    r.skipBlank();
    if (r.eof) return root;
    if (r.peek() === "[") {
      const isArray = r.src[r.pos + 1] === "[";
      r.pos += isArray ? 2 : 1;
      const path = readKey(r);
      if (!r.src.startsWith(isArray ? "]]" : "]", r.pos)) r.fail("unterminated table header");
      r.pos += isArray ? 2 : 1;
      if (isArray) {
        const parent = descend(root, path.slice(0, -1));
        const key = path[path.length - 1]!;
        const list = (parent[key] ??= []) as unknown[];
        if (!Array.isArray(list)) r.fail("array table conflicts with existing key");
        current = newTable();
        list.push(current);
      } else {
        current = descend(root, path);
      }
    } else {
      const path = readKey(r);
      expectEquals(r);
      assign(current, path, readValue(r));
    }
    r.endOfLine();
  }
}
