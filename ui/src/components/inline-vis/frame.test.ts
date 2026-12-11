// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FRAME_CSP,
  FRAME_MAX_HEIGHT,
  FRAME_MIN_HEIGHT,
  clampFrameHeight,
  frameDocument,
  frameHeight,
  frameTheme,
  parseSafeFrameLink,
  readFrameContentHeight,
  readFrameLinkRequest,
} from "./frame";
import InlineVisFrame from "./InlineVisFrame";

const theme = frameTheme("dark", (name) => (name === "--background" ? "oklch(0.2 0 0)" : ""));
const linkMessage = (url: string) => ({
  jsonrpc: "2.0",
  id: "pw-link-1",
  method: "ui/open-link",
  params: { url },
});

describe("frame helpers", () => {
  it("clamps heights into [80, 2000]", () => {
    expect(clampFrameHeight(1)).toBe(FRAME_MIN_HEIGHT);
    expect(clampFrameHeight(99999)).toBe(FRAME_MAX_HEIGHT);
    expect(clampFrameHeight(300.4)).toBe(300);
    expect(frameHeight(null, undefined)).toBe(224);
    expect(frameHeight(150, 900)).toBe(150);
    expect(readFrameContentHeight({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 120 } })).toBe(120);
    expect(readFrameContentHeight({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: -4 } })).toBeUndefined();
  });

  it("emits the strict CSP meta before any preview content", () => {
    const doc = frameDocument('<!doctype html><html><head><script>window.x=1</script></head><body>hi</body></html>', { theme });
    expect(doc).toContain(`<meta http-equiv="Content-Security-Policy" content="${FRAME_CSP}">`);
    expect(FRAME_CSP).toBe("default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:;");
    expect(doc.indexOf("Content-Security-Policy")).toBeLessThan(doc.indexOf("window.x=1"));
    expect(doc.startsWith("<!doctype html><head>")).toBe(true);
    expect(frameDocument("<p>plain</p>", { theme })).toContain("<p>plain</p>");
    expect(frameDocument("<p>x</p>", { theme })).toContain("--background:oklch(0.2 0 0);");
  });

  it("allows only public https links", () => {
    expect(parseSafeFrameLink("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
    for (const bad of [
      "javascript:alert(1)",
      "data:text/html,<b>x</b>",
      "file:///etc/passwd",
      "http://example.com/",
      "https://localhost/x",
      "https://app.localhost/x",
      "https://user:pw@example.com/",
      "https://intranet/x",
      "https://printer.local/x",
      "https://127.0.0.1/",
      "https://2130706433/",
      "https://10.0.0.5/",
      "https://192.168.1.1/",
      "https://169.254.169.254/latest",
      "https://172.16.0.1/",
      "https://[::1]/",
      "not a url",
    ]) {
      expect(parseSafeFrameLink(bad), bad).toBeNull();
      expect(readFrameLinkRequest(linkMessage(bad)), bad).toBeUndefined();
    }
    expect(readFrameLinkRequest(linkMessage("https://example.com/"))).toEqual({
      id: "pw-link-1",
      url: "https://example.com/",
    });
  });
});

describe("InlineVisFrame", () => {
  let host: HTMLDivElement;
  let root: Root;

  const frame = () => host.querySelector("iframe") as HTMLIFrameElement;
  const deliver = (source: MessageEventSource | null, data: unknown) =>
    act(async () => {
      window.dispatchEvent(new MessageEvent("message", { data, source }));
    });
  const buttons = () => [...host.querySelectorAll("button")].map((b) => b.textContent);

  beforeEach(async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root.render(createElement(InlineVisFrame, { html: "<p>hello</p>", appearance: "dark" }));
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("sandboxes with allow-scripts only (never allow-same-origin)", () => {
    expect(frame().getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame().getAttribute("sandbox")).not.toContain("allow-same-origin");
    expect(frame().getAttribute("srcdoc")).toContain("Content-Security-Policy");
    expect(frame().style.height).toBe("224px");
  });

  it("applies height reports only from its own frame window", async () => {
    const size = { jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 500 } };
    await deliver(window, size);
    await deliver(null, size);
    expect(frame().style.height).toBe("224px");
    await deliver(frame().contentWindow, size);
    expect(frame().style.height).toBe("500px");
  });

  it("ignores spoofed link requests from foreign sources", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    await deliver(window, linkMessage("https://example.com/"));
    expect(buttons()).toEqual([]);
    expect(open).not.toHaveBeenCalled();
  });

  it("drops unsafe links from the frame without prompting", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    for (const bad of ["javascript:alert(1)", "data:text/html,x", "http://example.com/", "https://localhost/x"]) {
      await deliver(frame().contentWindow, linkMessage(bad));
    }
    expect(buttons()).toEqual([]);
    expect(open).not.toHaveBeenCalled();
  });

  it("opens a public https link only after explicit confirmation", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    await deliver(frame().contentWindow, linkMessage("https://example.com/docs"));
    expect(open).not.toHaveBeenCalled();
    expect(buttons()).toEqual(["Open link", "Cancel"]);
    await act(async () => {
      (host.querySelectorAll("button")[0] as HTMLButtonElement).click();
    });
    expect(open).toHaveBeenCalledWith("https://example.com/docs", "_blank", "noopener,noreferrer");
    expect(buttons()).toEqual([]);
  });

  it("does not open anything when the user cancels", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    await deliver(frame().contentWindow, linkMessage("https://example.com/docs"));
    await act(async () => {
      (host.querySelectorAll("button")[1] as HTMLButtonElement).click();
    });
    expect(open).not.toHaveBeenCalled();
    expect(buttons()).toEqual([]);
  });
});
