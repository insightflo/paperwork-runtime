import { Fragment } from "react";
import { Keyboard } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

interface ShortcutItem {
  label: string;
  keys: readonly string[];
  joiner?: "then" | "/";
}

interface ShortcutGroup {
  id: string;
  title: string;
  twoColumn?: boolean;
  items: readonly ShortcutItem[];
}

const SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
  {
    id: "global",
    title: "Global",
    twoColumn: true,
    items: [
      { label: "Command Palette", keys: ["⌘K", "Ctrl+K"], joiner: "/" },
      { label: "Keyboard Shortcuts", keys: ["?"] },
      { label: "Create Issue", keys: ["C"] },
      { label: "Toggle Sidebar", keys: ["["] },
      { label: "Toggle Inspector", keys: ["]"] },
      { label: "Quick Workspace Switch", keys: ["1–5"] },
    ],
  },
  {
    id: "navigation",
    title: "Navigation (G then key)",
    twoColumn: true,
    items: [
      { label: "Dashboard", keys: ["G", "D"], joiner: "then" },
      { label: "Missions", keys: ["G", "M"], joiner: "then" },
      { label: "Work / Issues", keys: ["G", "I"], joiner: "then" },
      { label: "Inbox", keys: ["G", "N"], joiner: "then" },
      { label: "Human Operator", keys: ["G", "H"], joiner: "then" },
      { label: "Agents", keys: ["G", "A"], joiner: "then" },
      { label: "Workflows", keys: ["G", "W"], joiner: "then" },
      { label: "Threads", keys: ["G", "T"], joiner: "then" },
      { label: "Company Settings", keys: ["G", "S"], joiner: "then" },
    ],
  },
  {
    id: "lists-triage",
    title: "Lists & Triage",
    twoColumn: true,
    items: [
      { label: "Focus Search", keys: ["/"] },
      { label: "Clear selection / close detail", keys: ["Esc"] },
      { label: "Move Up / Down", keys: ["J", "K"], joiner: "/" },
      { label: "Open", keys: ["Enter", "O"], joiner: "/" },
      { label: "Filter tabs / pick decision option", keys: ["1–4"] },
      { label: "Change status on active row", keys: ["S"] },
      { label: "Change priority on active row", keys: ["P"] },
      { label: "Assign active row", keys: ["A"] },
      { label: "Toggle row selection", keys: ["X"] },
      { label: "Archive in Inbox (with Undo)", keys: ["X"] },
      { label: "Retry failed run in Inbox", keys: ["R"] },
      { label: "Submit Comment / Decision", keys: ["⌘↵"] },
    ],
  },
];

function KeyChord({ keys, joiner }: Pick<ShortcutItem, "keys" | "joiner">) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1">
      {keys.map((key, index) => (
        <Fragment key={`${key}-${index}`}>
          {index > 0 && joiner && (
            <span className="text-[11px] text-muted-foreground" aria-hidden="true">
              {joiner}
            </span>
          )}
          <kbd className="inline-flex min-w-5 items-center justify-center rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-[11px] font-medium leading-none text-foreground shadow-xs tabular-nums">
            {key}
          </kbd>
        </Fragment>
      ))}
    </span>
  );
}

export interface KeyboardShortcutsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function KeyboardShortcutsDialog({ open, onOpenChange }: KeyboardShortcutsDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-shortcuts-dialog="true"
        className="max-h-[82dvh] gap-5 overflow-y-auto sm:max-w-2xl"
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-balance">
            <Keyboard className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            Keyboard Shortcuts
          </DialogTitle>
          <DialogDescription className="text-pretty">
            Navigate Paperwork faster with single keys and two-key go-to chords. Single-key shortcuts pause while typing or when a dialog is open.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-5">
          {SHORTCUT_GROUPS.map((group) => (
            <section key={group.id} aria-labelledby={`shortcuts-group-${group.id}`} className="space-y-2">
              <h3
                id={`shortcuts-group-${group.id}`}
                className="border-b border-border pb-1 text-xs font-semibold text-muted-foreground"
              >
                {group.title}
              </h3>
              <ul
                className={
                  group.twoColumn
                    ? "grid grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-2"
                    : "space-y-2"
                }
              >
                {group.items.map((item) => (
                  <li
                    key={item.label}
                    className="flex items-center justify-between gap-3 py-0.5 text-sm"
                  >
                    <span className="truncate text-foreground">{item.label}</span>
                    <KeyChord keys={item.keys} joiner={item.joiner} />
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}
