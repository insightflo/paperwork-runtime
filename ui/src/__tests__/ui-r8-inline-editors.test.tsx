// @vitest-environment jsdom
import { act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InlineEditor } from "../components/InlineEditor";
import { InlineEntitySelector } from "../components/InlineEntitySelector";
import { ApprovalComments } from "../components/ApprovalComments";
import { CompanyLanguageProvider } from "../lib/companyLanguage";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

vi.mock("../components/MarkdownEditor", () => ({
  MarkdownEditor: ({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder?: string }) => (
    <textarea data-testid="md-editor" aria-label={placeholder ?? "editor"} value={value} onChange={(e) => onChange(e.target.value)} />
  ),
}));
vi.mock("../lib/router", () => ({
  Link: ({ to, children, ...props }: { to: string; children: ReactNode }) => <a href={to} {...props}>{children}</a>,
}));
vi.mock("../context/ThemeContext", () => ({ useTheme: () => ({ theme: "light" }) }));

let host: HTMLDivElement;
let root: Root;

beforeEach(() => { localStorage.clear(); host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); localStorage.clear(); vi.restoreAllMocks(); });

const render = (node: ReactNode) => act(async () => { root.render(node); });
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const setInputValue = async (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const fireKey = (el: Element, key: string, init?: KeyboardEventInit) =>
  act(async () => { el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init })); });

describe("InlineEditor multiline ergonomics (issue 1368)", () => {
  it("supports IME-safe Cmd/Ctrl+Enter save and Escape cancel", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    await render(<InlineEditor multiline value="Initial body" onSave={onSave} />);
    const editor = host.querySelector<HTMLTextAreaElement>('[data-testid="md-editor"]')!;
    await setInputValue(editor, "Updated body");
    await fireKey(editor, "Enter", { metaKey: true, isComposing: true });
    await fireKey(editor, "Enter", { ctrlKey: true, keyCode: 229 });
    expect(onSave).not.toHaveBeenCalled();

    await fireKey(editor, "Enter", { metaKey: true });
    await settle();
    expect(onSave).toHaveBeenCalledExactlyOnceWith("Updated body");

    await setInputValue(editor, "Discard me");
    await fireKey(editor, "Escape");
    expect(editor.value).toBe("Initial body");
  });

  it("preserves draft and shows role=alert error banner with Retry when onSave rejects", async () => {
    const onSave = vi.fn().mockRejectedValueOnce(new Error("Network timeout")).mockResolvedValueOnce(undefined);
    await render(<InlineEditor multiline value="Initial" onSave={onSave} />);
    const editor = host.querySelector<HTMLTextAreaElement>('[data-testid="md-editor"]')!;
    await act(async () => { editor.focus(); });
    await setInputValue(editor, "Important unsaved text");
    await fireKey(editor, "Enter", { ctrlKey: true });
    await settle();

    expect(editor.value).toBe("Important unsaved text");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Network timeout");
    await act(async () => { editor.blur(); });
    expect(editor.value).toBe("Important unsaved text");

    const retryBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("Retry"))!;
    expect(retryBtn.getAttribute("type")).toBe("button");
    await act(async () => { retryBtn.click(); });
    await settle();
    expect(onSave).toHaveBeenCalledTimes(2);
    expect(onSave).toHaveBeenLastCalledWith("Important unsaved text");
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });
});

describe("InlineEntitySelector keyboard listbox navigation & clear (issue 1369)", () => {
  const options = [{ id: "a1", label: "Alpha" }, { id: "a2", label: "Beta" }, { id: "a3", label: "Gamma" }];

  it("exposes listbox ARIA and navigates with ArrowDown, ArrowUp, End, Home, Enter, Escape", async () => {
    const onChange = vi.fn();
    await render(
      <InlineEntitySelector disablePortal value="a1" options={options} placeholder="Assignee"
        noneLabel="No assignee" searchPlaceholder="Search assignees..." emptyMessage="No assignees" onChange={onChange} />,
    );
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')!;
    await act(async () => { trigger.click(); });
    const combobox = host.querySelector<HTMLInputElement>('input[role="combobox"]')!;
    const listbox = host.querySelector('[role="listbox"]')!;
    expect(combobox.getAttribute("aria-controls")).toBe(listbox.id);
    const optionEls = Array.from(host.querySelectorAll('[role="option"]'));
    expect(optionEls.map((o) => o.getAttribute("aria-selected"))).toEqual(["false", "true", "false", "false"]);
    expect(combobox.getAttribute("aria-activedescendant")).toBe(optionEls[1]!.id);

    await fireKey(combobox, "End");
    expect(combobox.getAttribute("aria-activedescendant")).toBe(optionEls[3]!.id);
    await fireKey(combobox, "Home");
    expect(combobox.getAttribute("aria-activedescendant")).toBe(optionEls[0]!.id);
    await fireKey(combobox, "ArrowDown");
    await fireKey(combobox, "ArrowDown");
    expect(combobox.getAttribute("aria-activedescendant")).toBe(optionEls[2]!.id);
    await fireKey(combobox, "ArrowUp");
    expect(combobox.getAttribute("aria-activedescendant")).toBe(optionEls[1]!.id);
    await fireKey(combobox, "ArrowDown");
    await fireKey(combobox, "Enter", { isComposing: true });
    expect(onChange).not.toHaveBeenCalled();
    await fireKey(combobox, "Enter");
    expect(onChange).toHaveBeenCalledExactlyOnceWith("a2");

    await act(async () => { trigger.click(); });
    expect(host.querySelector('[role="listbox"]')).not.toBeNull();
    await fireKey(host.querySelector('input[role="combobox"]')!, "Escape");
    expect(host.querySelector('[role="listbox"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("renders accessible clear button only when clearable and non-empty", async () => {
    const onChange = vi.fn();
    await render(
      <InlineEntitySelector disablePortal value="a1" options={options} placeholder="Assignee"
        noneLabel="No assignee" searchPlaceholder="Search..." emptyMessage="None" onChange={onChange} />,
    );
    const clearBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Clear Assignee"]')!;
    expect(clearBtn.getAttribute("type")).toBe("button");
    await act(async () => { clearBtn.click(); });
    expect(onChange).toHaveBeenCalledExactlyOnceWith("");

    await render(
      <InlineEntitySelector disablePortal clearable={false} value="a1" options={options} placeholder="Assignee"
        noneLabel="No assignee" searchPlaceholder="Search..." emptyMessage="None" onChange={onChange} />,
    );
    expect(host.querySelector('button[aria-label="Clear Assignee"]')).toBeNull();
  });
});

describe("ApprovalComments draft, char count & Cmd+Enter (issue 1370)", () => {
  it("persists per-approval draft, restores on remount, shows tabular-nums count + kbd hint, and clears on Cmd+Enter", async () => {
    const onPost = vi.fn();
    function Harness({ approvalId }: { approvalId: string }) {
      const [body, setBody] = useState("");
      return (
        <CompanyLanguageProvider language="en">
          <ApprovalComments approvalId={approvalId} comments={[]} agentNameById={new Map()} commentBody={body} setCommentBody={setBody} isPending={false} onPost={() => { onPost(body); setBody(""); }} />
        </CompanyLanguageProvider>
      );
    }
    await render(<Harness approvalId="appr-42" />);
    const textarea = host.querySelector("textarea")!;
    await setInputValue(textarea, "Check logs");
    expect(localStorage.getItem("paperwork:approval-comment-draft:appr-42")).toBe("Check logs");
    expect(host.querySelector(".tabular-nums")?.textContent).toBeTruthy();
    expect(host.textContent).toContain("10 chars");
    expect(host.querySelector("kbd")?.textContent).toContain("Enter");

    await act(async () => root.unmount());
    root = createRoot(host);
    await render(<Harness approvalId="appr-42" />);
    const restored = host.querySelector("textarea")!;
    expect(restored.value).toBe("Check logs");
    await fireKey(restored, "Enter", { metaKey: true, isComposing: true });
    expect(onPost).not.toHaveBeenCalled();
    await fireKey(restored, "Enter", { metaKey: true });
    expect(onPost).toHaveBeenCalledExactlyOnceWith("Check logs");
    expect(localStorage.getItem("paperwork:approval-comment-draft:appr-42")).toBeNull();
  });
});
