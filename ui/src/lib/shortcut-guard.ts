export const OPEN_MODAL_SELECTOR =
  '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], [aria-modal="true"]';

export const PAGE_NUMBER_SHORTCUT_SCOPE_SELECTOR = '[data-pw-number-shortcuts="page"]';

const EDITABLE_TARGET_SELECTOR =
  'input, textarea, select, [contenteditable="true"], [contenteditable=""], [role="textbox"], [role="combobox"]';

const EDITABLE_TAG_RE = /^(INPUT|TEXTAREA|SELECT)$/i;

export interface ShortcutGuardOptions {
  allowInOpenModal?: boolean;
  allowModified?: boolean;
}

type QueryableDocument = Pick<Document, "querySelector">;

function resolveDocument(doc?: QueryableDocument | null): QueryableDocument | null {
  if (doc !== undefined) return doc;
  return typeof document === "undefined" ? null : document;
}

/** True when any open modal dialog, alertdialog, or aria-modal overlay is present. */
export function hasOpenModal(doc?: QueryableDocument | null): boolean {
  const root = resolveDocument(doc);
  return Boolean(root?.querySelector(OPEN_MODAL_SELECTOR));
}

/** True when the active page claims 1-4 number shortcuts (e.g. Inbox, HumanOperator). */
export function hasPageNumberShortcutScope(doc?: QueryableDocument | null): boolean {
  const root = resolveDocument(doc);
  return Boolean(root?.querySelector(PAGE_NUMBER_SHORTCUT_SCOPE_SELECTOR));
}

/** True when the event target is an input, textarea, select, contenteditable, textbox, or combobox. */
export function isEditableShortcutTarget(target: EventTarget | null): boolean {
  if (!target) return false;
  const candidate =
    typeof Element !== "undefined" && target instanceof Element
      ? target
      : typeof Node !== "undefined" && target instanceof Node
        ? target.parentElement
        : (target as Partial<HTMLElement>);
  if (!candidate) return false;

  const contentEditableProp = (candidate as Partial<HTMLElement>).contentEditable;
  if (
    (candidate as Partial<HTMLElement>).isContentEditable ||
    contentEditableProp === "true" ||
    contentEditableProp === "plaintext-only"
  ) {
    return true;
  }

  const tagName = (candidate as Partial<HTMLElement>).tagName;
  if (typeof tagName === "string" && EDITABLE_TAG_RE.test(tagName)) {
    return true;
  }

  const getAttr = (candidate as Partial<Element>).getAttribute;
  if (typeof getAttr === "function") {
    const contentEditable = getAttr.call(candidate, "contenteditable");
    if (contentEditable === "true" || contentEditable === "") return true;
    const role = getAttr.call(candidate, "role");
    if (role === "textbox" || role === "combobox") return true;
  }

  const closest = (candidate as Partial<Element>).closest;
  if (typeof closest === "function" && closest.call(candidate, EDITABLE_TARGET_SELECTOR) !== null) {
    return true;
  }

  return false;
}

/** Unified guard for global and page-level keyboard shortcuts. */
export function isShortcutBlocked(event: KeyboardEvent, opts: ShortcutGuardOptions = {}): boolean {
  if (event.defaultPrevented || event.isComposing) return true;
  if (!opts.allowModified && (event.metaKey || event.ctrlKey || event.altKey)) return true;
  if (isEditableShortcutTarget(event.target)) return true;
  if (!opts.allowInOpenModal && hasOpenModal()) return true;
  return false;
}
