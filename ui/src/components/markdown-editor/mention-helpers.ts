import type { CSSProperties } from "react";
import { buildProjectMentionHref, parseProjectMentionHref } from "@paperclipai/shared";
import { hexToRgb, pickTextColorForPillBg } from "../../lib/color-contrast";

export interface MentionOption {
  id: string;
  name: string;
  kind?: "agent" | "project";
  projectId?: string;
  projectColor?: string | null;
}

export interface MentionState {
  query: string;
  top: number;
  left: number;
  textNode: Text;
  atPos: number;
  endPos: number;
}

export function detectMention(container: HTMLElement): MentionState | null {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return null;

  const range = sel.getRangeAt(0);
  const textNode = range.startContainer;
  if (textNode.nodeType !== Node.TEXT_NODE) return null;
  if (!container.contains(textNode)) return null;

  const text = textNode.textContent ?? "";
  const offset = range.startOffset;

  let atPos = -1;
  for (let i = offset - 1; i >= 0; i--) {
    const ch = text[i];
    if (ch === "@") {
      if (i === 0 || /\s/.test(text[i - 1])) {
        atPos = i;
      }
      break;
    }
    if (/\s/.test(ch)) break;
  }

  if (atPos === -1) return null;

  const query = text.slice(atPos + 1, offset);
  const tempRange = document.createRange();
  tempRange.setStart(textNode, atPos);
  tempRange.setEnd(textNode, atPos + 1);
  const rect = tempRange.getBoundingClientRect();
  const containerRect = container.getBoundingClientRect();

  return {
    query,
    top: rect.bottom - containerRect.top,
    left: rect.left - containerRect.left,
    textNode: textNode as Text,
    atPos,
    endPos: offset,
  };
}

export function mentionMarkdown(option: MentionOption): string {
  if (option.kind === "project" && option.projectId) {
    return `[@${option.name}](${buildProjectMentionHref(option.projectId, option.projectColor ?? null)}) `;
  }
  return `@${option.name} `;
}

/** Replace `@<query>` in the markdown string with the selected mention token. */
export function applyMention(markdown: string, query: string, option: MentionOption): string {
  const search = `@${query}`;
  const replacement = mentionMarkdown(option);
  const idx = markdown.lastIndexOf(search);
  if (idx === -1) return markdown;
  return markdown.slice(0, idx) + replacement + markdown.slice(idx + search.length);
}

export function mentionChipStyle(color: string | null): CSSProperties | undefined {
  if (!color || !hexToRgb(color)) return undefined;
  const rgb = hexToRgb(color)!;
  return {
    borderColor: color,
    backgroundColor: `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 0.22)`,
    color: pickTextColorForPillBg(color),
  };
}

/** Apply project mention pill styling to matching links inside the editor DOM. */
export function decorateProjectMentions(
  container: HTMLElement | null,
  projectColorById: Map<string, string | null>,
): void {
  const editable = container?.querySelector('[contenteditable="true"]');
  if (!editable) return;
  const links = editable.querySelectorAll("a");
  for (const node of links) {
    const link = node as HTMLAnchorElement;
    const parsed = parseProjectMentionHref(link.getAttribute("href") ?? "");
    if (!parsed) {
      if (link.dataset.projectMention === "true") {
        link.dataset.projectMention = "false";
        link.classList.remove("paperwork-project-mention-chip");
        link.removeAttribute("contenteditable");
        link.style.removeProperty("border-color");
        link.style.removeProperty("background-color");
        link.style.removeProperty("color");
      }
      continue;
    }

    const color = parsed.color ?? projectColorById.get(parsed.projectId) ?? null;
    link.dataset.projectMention = "true";
    link.classList.add("paperwork-project-mention-chip");
    link.setAttribute("contenteditable", "false");
    const style = mentionChipStyle(color);
    if (style) {
      link.style.borderColor = style.borderColor ?? "";
      link.style.backgroundColor = style.backgroundColor ?? "";
      link.style.color = style.color ?? "";
    }
  }
}
