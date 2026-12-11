// Zero-dep JSONC stripper: removes // and /* */ comments plus trailing commas outside string literals.

/** Returns plain JSON text. String contents (including `https://`) are preserved verbatim. */
export function stripJsonc(text: string): string {
  let out = "";
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i]!;
    if (ch === '"') {
      let j = i + 1;
      while (j < n && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (ch === "/" && text[i + 1] === "/") {
      while (i < n && text[i] !== "\n" && text[i] !== "\r") i += 1;
    } else if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end === -1) throw new Error("jsonc_unterminated_block_comment");
      out += " ";
      i = end + 2;
    } else {
      out += ch;
      i += 1;
    }
  }
  return removeTrailingCommas(out);
}

/** Second pass over comment-free text: drops `,` directly before `}` or `]` outside strings. */
function removeTrailingCommas(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (ch === ",") {
      let j = i + 1;
      while (j < text.length && /\s/u.test(text[j]!)) j += 1;
      if (text[j] !== "}" && text[j] !== "]") out += ch;
      i += 1;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

export function parseJsonc(text: string): unknown {
  return JSON.parse(stripJsonc(text));
}
