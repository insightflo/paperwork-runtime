import { forwardRef, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, X } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "../lib/utils";

export interface InlineEntityOption {
  id: string;
  label: string;
  searchText?: string;
}

interface InlineEntitySelectorProps {
  value: string;
  options: InlineEntityOption[];
  placeholder: string;
  noneLabel: string;
  searchPlaceholder: string;
  emptyMessage: string;
  onChange: (id: string) => void;
  onConfirm?: () => void;
  className?: string;
  renderTriggerValue?: (option: InlineEntityOption | null) => ReactNode;
  renderOption?: (option: InlineEntityOption, isSelected: boolean) => ReactNode;
  /** Skip the Portal so the popover stays in the DOM tree (fixes scroll inside Dialogs). */
  disablePortal?: boolean;
  /** Whether the current selection can be cleared back to empty. Defaults to true. */
  clearable?: boolean;
}

export const InlineEntitySelector = forwardRef<HTMLButtonElement, InlineEntitySelectorProps>(
  function InlineEntitySelector(
    { value, options, placeholder, noneLabel, searchPlaceholder, emptyMessage, onChange, onConfirm, className, renderTriggerValue, renderOption, disablePortal, clearable = true },
    ref,
  ) {
    const [open, setOpen] = useState(false);
    const [query, setQuery] = useState("");
    const [highlightedIndex, setHighlightedIndex] = useState(0);
    const inputRef = useRef<HTMLInputElement>(null);
    const triggerElRef = useRef<HTMLButtonElement | null>(null);
    const shouldPreventCloseAutoFocusRef = useRef(false);
    const suppressNextFocusOpenRef = useRef(false);
    const isPointerDownRef = useRef(false);
    const setTriggerRef = (node: HTMLButtonElement | null) => {
      triggerElRef.current = node;
      if (typeof ref === "function") ref(node);
      else if (ref) ref.current = node;
    };
    const baseId = useId();
    const listboxId = `${baseId}-listbox`;
    const optionId = (index: number) => `${baseId}-option-${index}`;

    const allOptions = useMemo<InlineEntityOption[]>(
      () => (clearable ? [{ id: "", label: noneLabel, searchText: noneLabel }, ...options] : options),
      [clearable, noneLabel, options],
    );

    const filteredOptions = useMemo(() => {
      const term = query.trim().toLowerCase();
      if (!term) return allOptions;
      return allOptions.filter((option) => {
        const haystack = `${option.label} ${option.searchText ?? ""}`.toLowerCase();
        return haystack.includes(term);
      });
    }, [allOptions, query]);

    const currentOption = options.find((option) => option.id === value) ?? null;
    const safeHighlightedIndex = filteredOptions.length > 0 ? Math.min(Math.max(highlightedIndex, 0), filteredOptions.length - 1) : -1;
    const activeOptionId = open && safeHighlightedIndex >= 0 ? optionId(safeHighlightedIndex) : undefined;

    useEffect(() => {
      if (!open) return;
      const selectedIndex = filteredOptions.findIndex((option) => option.id === value);
      setHighlightedIndex(selectedIndex >= 0 ? selectedIndex : 0);
    }, [filteredOptions, open, value]);

    useEffect(() => {
      if (!activeOptionId) return;
      document.getElementById(activeOptionId)?.scrollIntoView?.({ block: "nearest" });
    }, [activeOptionId]);

    const commitSelection = (index: number, moveNext: boolean) => {
      const option = filteredOptions[index] ?? filteredOptions[0];
      if (option) onChange(option.id);
      shouldPreventCloseAutoFocusRef.current = moveNext;
      setOpen(false);
      setQuery("");
      if (moveNext && onConfirm) {
        requestAnimationFrame(() => onConfirm());
      }
    };

    const handleClear = (event: React.MouseEvent<HTMLButtonElement>) => {
      event.stopPropagation();
      onChange("");
      setOpen(false);
      setQuery("");
    };

    return (
      <div className="inline-flex min-w-0 items-center gap-0.5">
        <Popover
          open={open}
          onOpenChange={(next) => {
            setOpen(next);
            if (!next) setQuery("");
          }}
        >
          <PopoverTrigger asChild>
            <button
              ref={setTriggerRef}
              type="button"
              aria-haspopup="listbox"
              aria-expanded={open}
              aria-controls={open ? listboxId : undefined}
              className={cn(
                "inline-flex min-w-0 items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-1 text-sm font-medium text-foreground transition-colors hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                className,
              )}
              onPointerDown={() => { isPointerDownRef.current = true; }}
              onFocus={() => {
                if (suppressNextFocusOpenRef.current) {
                  suppressNextFocusOpenRef.current = false;
                  return;
                }
                if (!isPointerDownRef.current) setOpen(true);
                isPointerDownRef.current = false;
              }}
              onKeyDown={(event) => {
                if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                  event.preventDefault();
                  setOpen(true);
                }
              }}
            >
              {renderTriggerValue
                ? renderTriggerValue(currentOption)
                : (currentOption?.label ?? <span className="text-muted-foreground">{placeholder}</span>)}
            </button>
          </PopoverTrigger>
          <PopoverContent
            align="start"
            side="bottom"
            collisionPadding={16}
            className="w-[min(20rem,calc(100vw-2rem))] p-1"
            disablePortal={disablePortal}
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              const isTouch = typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;
              if (!isTouch) inputRef.current?.focus();
            }}
            onCloseAutoFocus={(event) => {
              if (shouldPreventCloseAutoFocusRef.current) {
                event.preventDefault();
                shouldPreventCloseAutoFocusRef.current = false;
                return;
              }
              suppressNextFocusOpenRef.current = true;
            }}
          >
            <input
              ref={inputRef}
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={open}
              aria-controls={listboxId}
              aria-activedescendant={activeOptionId}
              aria-label={searchPlaceholder}
              className="w-full rounded-sm border-b border-border bg-transparent px-2 py-1.5 text-sm outline-none placeholder:text-muted-foreground/60 focus-visible:ring-2 focus-visible:ring-ring"
              placeholder={searchPlaceholder}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  setHighlightedIndex((c) => (filteredOptions.length === 0 ? 0 : (c + 1) % filteredOptions.length));
                } else if (event.key === "ArrowUp") {
                  event.preventDefault();
                  setHighlightedIndex((c) => (filteredOptions.length === 0 ? 0 : c <= 0 ? filteredOptions.length - 1 : c - 1));
                } else if (event.key === "Home") {
                  event.preventDefault();
                  setHighlightedIndex(0);
                } else if (event.key === "End") {
                  event.preventDefault();
                  setHighlightedIndex(Math.max(0, filteredOptions.length - 1));
                } else if (event.key === "Enter") {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  event.preventDefault();
                  if (safeHighlightedIndex >= 0) commitSelection(safeHighlightedIndex, true);
                } else if (event.key === "Tab" && !event.shiftKey) {
                  event.preventDefault();
                  if (safeHighlightedIndex >= 0) commitSelection(safeHighlightedIndex, true);
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  shouldPreventCloseAutoFocusRef.current = true;
                  suppressNextFocusOpenRef.current = true;
                  setOpen(false);
                  triggerElRef.current?.focus();
                }
              }}
            />
            <div
              id={listboxId}
              role="listbox"
              aria-label={placeholder}
              className="max-h-56 overflow-y-auto overscroll-contain py-1 touch-pan-y"
            >
              {filteredOptions.length === 0 ? (
                <p className="px-2 py-2 text-xs text-muted-foreground">{emptyMessage}</p>
              ) : (
                filteredOptions.map((option, index) => {
                  const isSelected = option.id === value;
                  const isHighlighted = index === safeHighlightedIndex;
                  return (
                    <button
                      key={option.id || "__none__"}
                      id={optionId(index)}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      data-highlighted={isHighlighted ? "true" : undefined}
                      className={cn(
                        "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm touch-manipulation focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        isHighlighted && "bg-accent",
                      )}
                      onMouseEnter={() => setHighlightedIndex(index)}
                      onClick={() => commitSelection(index, true)}
                    >
                      {renderOption ? renderOption(option, isSelected) : <span className="truncate">{option.label}</span>}
                      <Check aria-hidden="true" className={cn("ml-auto h-3.5 w-3.5 text-muted-foreground", isSelected ? "opacity-100" : "opacity-0")} />
                    </button>
                  );
                })
              )}
            </div>
          </PopoverContent>
        </Popover>
        {clearable && Boolean(value) && (
          <button
            type="button"
            aria-label={`Clear ${placeholder}`}
            title={`Clear ${placeholder}`}
            onClick={handleClear}
            className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        )}
      </div>
    );
  },
);
