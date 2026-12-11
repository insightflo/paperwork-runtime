// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AnnotationOverlay from "./AnnotationOverlay";
import {
  buildElementSelector,
  formatAnnotationsAsMarkdown,
  readReactFiberComponentName,
  type PinnedAnnotationPayload,
} from "./annotation-model";

const pin = (overrides: Partial<PinnedAnnotationPayload>): PinnedAnnotationPayload => ({
  id: "pin-1",
  number: 1,
  selector: "main > button",
  componentName: "SaveButton",
  sourceHint: null,
  comment: "Make this clearer",
  rect: { x: 1.4, y: 2.6, width: 100, height: 40 },
  ...overrides,
});

function ProbeCard() {
  return createElement("section", { id: "probe-card" }, createElement("button", { className: "save primary" }, "Save"));
}

describe("annotation model", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root.render(createElement(ProbeCard)));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it("builds id-anchored and positional selectors", () => {
    const button = host.querySelector("button")!;
    expect(buildElementSelector(button)).toBe("#probe-card > button.save.primary");
    const list = document.createElement("ul");
    list.innerHTML = "<li></li><li></li>";
    host.append(list);
    expect(buildElementSelector(list.children[1]!)).toBe("body > div > ul > li:nth-of-type(2)");
    expect(buildElementSelector(list.children[1]!).split(">").length).toBeLessThanOrEqual(6);
  });

  it("reads the nearest named React component without mutating the node", () => {
    const section = host.querySelector("section")!;
    const keysBefore = Object.keys(section);
    expect(readReactFiberComponentName(host.querySelector("button")!)).toBe("ProbeCard");
    expect(Object.keys(section)).toEqual(keysBefore);
    expect(readReactFiberComponentName(document.createElement("div"))).toBeNull();
  });

  it("formats deterministic, escaped Markdown", () => {
    const pins = [
      pin({ id: "b", number: 2, comment: "second <script>alert(1)</script>\n- *bold* [x](y)", componentName: null }),
      pin({ id: "a", number: 1, selector: "a`b", sourceHint: "src/Save.tsx:12" }),
    ];
    const markdown = formatAnnotationsAsMarkdown(pins, { title: "Review #7" });
    expect(markdown).toBe(formatAnnotationsAsMarkdown([...pins].reverse(), { title: "Review #7" }));
    expect(markdown).toContain("## Review \\#7");
    expect(markdown.indexOf("### 1. `SaveButton`")).toBeLessThan(markdown.indexOf("### 2. Element"));
    expect(markdown).toContain("- Selector: ``a`b``");
    expect(markdown).toContain("- Source: `src/Save.tsx:12`");
    expect(markdown).toContain("- Bounds: 1,3 100×40");
    expect(markdown).toContain("> second \\<script\\>alert(1)\\</script\\>");
    expect(markdown).toContain("> - \\*bold\\* \\[x\\](y)");
    expect(formatAnnotationsAsMarkdown([])).toBe("");
  });
});

describe("AnnotationOverlay", () => {
  let host: HTMLDivElement;
  let target: HTMLDivElement;
  let root: Root;
  const onClose = vi.fn();
  const onSubmit = vi.fn();

  const render = (active: boolean) =>
    act(async () => {
      root.render(
        createElement(AnnotationOverlay, { container: target, active, onClose, onSubmitAnnotations: onSubmit }),
      );
    });
  const byText = (text: string) =>
    [...document.body.querySelectorAll("button")].find((button) => button.textContent === text) as HTMLButtonElement;
  const click = (element: Element) =>
    act(async () => {
      element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
  const type = (value: string) =>
    act(async () => {
      const area = document.body.querySelector("textarea")!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, value);
      area.dispatchEvent(new Event("input", { bubbles: true }));
    });

  beforeEach(async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    onClose.mockReset();
    onSubmit.mockReset();
    target = document.createElement("div");
    target.innerHTML = '<p id="intro">Hello</p>';
    host = document.createElement("div");
    document.body.append(target, host);
    root = createRoot(host);
    await render(true);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    target.remove();
    host.remove();
    vi.unstubAllGlobals();
  });

  it("places a numbered pin on a clicked element and submits Markdown plus payloads", async () => {
    await click(target.querySelector("#intro")!);
    expect(document.body.querySelector("[role=dialog]")).not.toBeNull();
    expect(byText("Add pin").disabled).toBe(true);
    await type("Tighten this copy");
    await click(byText("Add pin"));
    expect(document.body.querySelector('button[aria-label="Pin 1: Tighten this copy"]')).not.toBeNull();
    await click(byText("Submit feedback"));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    const [markdown, pins] = onSubmit.mock.calls[0]!;
    expect(pins).toHaveLength(1);
    expect(pins[0]).toMatchObject({ number: 1, selector: "#intro", comment: "Tighten this copy" });
    expect(markdown).toContain("- Selector: `#intro`");
    expect(markdown).toContain("> Tighten this copy");
    expect(document.body.querySelector('button[aria-label^="Pin 1"]')).toBeNull();
  });

  it("ignores clicks outside the container and cancels a draft with Escape before closing", async () => {
    await click(host);
    expect(document.body.querySelector("[role=dialog]")).toBeNull();
    await click(target.querySelector("#intro")!);
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.body.querySelector("[role=dialog]")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("renders nothing and drops pins when inactive", async () => {
    await render(false);
    expect(document.body.querySelector("section[aria-label=Annotations]")).toBeNull();
  });
});
