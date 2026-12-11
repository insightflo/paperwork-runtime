import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  InlineAssetError,
  MAX_INLINED_ASSETS,
  MAX_INLINE_DEPTH,
  MAX_SINGLE_ASSET_BYTES,
  MAX_TOTAL_INLINED_BYTES,
  inlineLocalAssets,
  resolveConfinedLocalAssetPath,
} from "../services/inline-vis-assets.js";

let base: string;
let root: string;
let outside: string;

const write = (rel: string, content: string | Buffer) => {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};
const rejects = async (promise: Promise<unknown>, code: string) => {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(InlineAssetError);
  expect((error as InlineAssetError).code).toBe(code);
};

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "inline-vis-assets-")));
  root = path.join(base, "root");
  outside = path.join(base, "outside");
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "secret.txt"), "TOP-SECRET");
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

describe("limits", () => {
  it("pins the hardened budgets", () => {
    expect(MAX_TOTAL_INLINED_BYTES).toBe(16 * 1024 * 1024);
    expect(MAX_SINGLE_ASSET_BYTES).toBe(4 * 1024 * 1024);
    expect(MAX_INLINED_ASSETS).toBe(64);
    expect(MAX_INLINE_DEPTH).toBe(4);
  });
});

describe("resolveConfinedLocalAssetPath", () => {
  it("resolves files inside the root to their real path", () => {
    write("img/a.png", "x");
    expect(resolveConfinedLocalAssetPath(root, "img/a.png?v=1#frag")).toBe(path.join(root, "img", "a.png"));
  });

  it("ignores non-local references and missing files", () => {
    for (const ref of ["", "#top", "https://example.com/a.js", "data:text/plain,x", "//cdn.example.com/a.js", "/etc/passwd"]) {
      expect(resolveConfinedLocalAssetPath(root, ref), ref).toBeNull();
    }
    expect(resolveConfinedLocalAssetPath(root, "missing.png")).toBeNull();
  });

  it("rejects ../ traversal, including encoded forms", () => {
    for (const ref of ["../outside/secret.txt", "a/../../outside/secret.txt", "..%2Foutside%2Fsecret.txt", "%2e%2e/outside/secret.txt"]) {
      expect(() => resolveConfinedLocalAssetPath(root, ref), ref).toThrow(InlineAssetError);
    }
  });

  it("rejects a symlinked file that points outside the root", () => {
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "link.txt"));
    expect(() => resolveConfinedLocalAssetPath(root, "link.txt")).toThrow(/outside the root/);
  });

  it("rejects files reached through a symlinked directory that points outside the root", () => {
    fs.symlinkSync(outside, path.join(root, "linked-dir"));
    expect(() => resolveConfinedLocalAssetPath(root, "linked-dir/secret.txt")).toThrow(InlineAssetError);
  });

  it("allows symlinks that stay inside the root", () => {
    write("real/a.css", "body{}");
    fs.symlinkSync(path.join(root, "real"), path.join(root, "alias"));
    expect(resolveConfinedLocalAssetPath(root, "alias/a.css")).toBe(path.join(root, "real", "a.css"));
  });

  it("does not treat a sibling directory sharing the root prefix as inside", () => {
    const sibling = `${root}-evil`;
    fs.mkdirSync(sibling);
    fs.writeFileSync(path.join(sibling, "s.txt"), "x");
    expect(() => resolveConfinedLocalAssetPath(root, "../root-evil/s.txt")).toThrow(InlineAssetError);
  });
});

describe("inlineLocalAssets", () => {
  it("inlines scripts, stylesheets, images and CSS url()/@import", async () => {
    write("app.js", "window.answer = 42;");
    write("css/theme.css", "@import 'base.css';\nbody{background:url('../img/bg.png')}");
    write("css/base.css", "h1{color:red}");
    write("img/bg.png", Buffer.from([1, 2, 3]));
    write("img/logo.svg", "<svg/>");
    const html = [
      '<link rel="stylesheet" href="css/theme.css">',
      '<style>.x{background:url(img/logo.svg)}</style>',
      '<img src="img/logo.svg" alt="logo" style="background:url(img/bg.png)">',
      '<script src="app.js"></script>',
      '<script src="https://cdn.example.com/x.js"></script>',
      "<!-- <script src=\"app.js\"></script> -->",
    ].join("\n");
    const out = await inlineLocalAssets(html, root);
    expect(out).toContain("window.answer = 42;");
    expect(out).toContain("<script>window.answer = 42;</script>");
    expect(out).toContain("h1{color:red}");
    expect(out).not.toContain("@import");
    expect(out).toContain(`url(data:image/png;base64,${Buffer.from([1, 2, 3]).toString("base64")})`);
    expect(out).toContain(`src="data:image/svg+xml;base64,${Buffer.from("<svg/>").toString("base64")}"`);
    expect(out).toContain('src="https://cdn.example.com/x.js"');
    expect(out).toContain('<!-- <script src="app.js"></script> -->');
  });

  it("neutralizes closing tags inside inlined scripts", async () => {
    write("a.js", 'document.write("</script><b>x</b>")');
    const out = await inlineLocalAssets('<script src="a.js"></script>', root);
    expect(out.match(/<\/script/gi)).toHaveLength(1);
  });

  it("rejects traversal and symlink escapes referenced from markup or css", async () => {
    await rejects(inlineLocalAssets('<img src="../outside/secret.txt">', root), "path_escape");
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "link.js"));
    await rejects(inlineLocalAssets('<script src="link.js"></script>', root), "path_escape");
    write("evil.css", "a{background:url(../outside/secret.txt)}");
    await rejects(inlineLocalAssets('<link rel="stylesheet" href="evil.css">', root), "path_escape");
  });

  it("rejects an asset larger than the single-asset cap", async () => {
    write("big.png", Buffer.alloc(MAX_SINGLE_ASSET_BYTES + 1));
    await rejects(inlineLocalAssets('<img src="big.png">', root), "asset_too_large");
    write("ok.png", Buffer.alloc(100));
    await rejects(inlineLocalAssets('<img src="ok.png">', root, { limits: { maxSingleBytes: 99 } }), "asset_too_large");
  });

  it("enforces the aggregate budget, including repeated references to one asset", async () => {
    write("a.png", Buffer.alloc(600));
    write("b.png", Buffer.alloc(600));
    const limits = { maxTotalBytes: 1000 };
    await rejects(inlineLocalAssets('<img src="a.png"><img src="b.png">', root, { limits }), "total_too_large");
    await rejects(inlineLocalAssets('<img src="a.png"><img src="a.png">', root, { limits }), "total_too_large");
    await expect(inlineLocalAssets('<img src="a.png">', root, { limits })).resolves.toContain("data:image/png");
  });

  it("caps the number of distinct assets and cannot be configured above the hard limits", async () => {
    const refs: string[] = [];
    for (let index = 0; index <= MAX_INLINED_ASSETS; index++) {
      write(`i${index}.png`, "x");
      refs.push(`<img src="i${index}.png">`);
    }
    await rejects(inlineLocalAssets(refs.join(""), root, { limits: { maxAssets: 10_000 } }), "too_many_assets");
    await expect(inlineLocalAssets(refs.slice(0, MAX_INLINED_ASSETS).join(""), root)).resolves.toContain("data:image/png");
  });

  it("caps stylesheet @import nesting depth", async () => {
    for (let level = 1; level <= MAX_INLINE_DEPTH + 1; level++) {
      write(`s${level}.css`, level <= MAX_INLINE_DEPTH ? `@import "s${level + 1}.css";\n.l${level}{}` : ".leaf{}");
    }
    await rejects(inlineLocalAssets('<link rel="stylesheet" href="s1.css">', root), "depth_exceeded");
    write(`s${MAX_INLINE_DEPTH}.css`, ".l4{}");
    const out = await inlineLocalAssets('<link rel="stylesheet" href="s1.css">', root);
    expect(out).toContain(".l4{}");
    expect(out).not.toContain("@import");
  });

  it("leaves self-importing stylesheets without looping", async () => {
    write("loop.css", '@import "loop.css";\na{color:blue}');
    const out = await inlineLocalAssets('<link rel="stylesheet" href="loop.css">', root);
    expect(out).toContain("a{color:blue}");
  });
});
