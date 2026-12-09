import { useEffect, useRef, useState, type RefObject } from "react";
import type { QueryClient, QueryKey } from "@tanstack/react-query";
import type { Approval, ApprovalStatus } from "@paperwork/shared";
import { approvalHumanReview } from "./humanReview";
import { queryKeys } from "./queryKeys";

export type ApprovalDecisionTarget = string | Pick<Approval, "id" | "companyId" | "type">;
export type OptimisticApprovalSnapshot = { entries: Array<[QueryKey, unknown]> };

const OPEN_OVERLAY_SELECTOR =
  '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], [aria-modal="true"], [data-slot="popover-content"][data-state="open"]';
const INTERACTIVE_TARGET_SELECTOR =
  'button, a[href], [role="button"], [role="checkbox"], [role="menuitem"], [role="option"], [role="tab"], summary';

export const isApprovalActionable = (approval: Pick<Approval, "status">): boolean =>
  approval.status === "pending" || approval.status === "revision_requested";

export const canRejectApproval = (approval: Pick<Approval, "type" | "status">): boolean =>
  approval.type !== "budget_override_required" && isApprovalActionable(approval);

export function canApproveApproval(approval: Approval): boolean {
  if (!canRejectApproval(approval)) return false;
  if (approval.type === "workflow_replacement" && approval.status !== "pending") return false;
  return Boolean(approvalHumanReview(approval));
}

export function resolveApprovalDecisionTarget(
  targetOrId: ApprovalDecisionTarget | null | undefined,
  ...sources: Array<readonly Approval[] | null | undefined>
): ApprovalDecisionTarget {
  if (targetOrId && typeof targetOrId !== "string") {
    if (!targetOrId.id) throw new Error("Approval target is missing an id.");
    return targetOrId;
  }
  const id = typeof targetOrId === "string" ? targetOrId.trim() : "";
  if (!id) throw new Error("Approval target is unavailable.");
  for (const list of sources) {
    const match = list?.find((item) => item.id === id);
    if (match) return match;
  }
  return id;
}

export async function applyOptimisticApprovalStatus(
  queryClient: QueryClient,
  { companyId, approvalId, nextStatus }: { companyId?: string | null; approvalId: string; nextStatus: ApprovalStatus },
): Promise<OptimisticApprovalSnapshot> {
  const detailKey = queryKeys.approvals.detail(approvalId);
  if (companyId) await queryClient.cancelQueries({ queryKey: ["approvals", companyId] });
  await queryClient.cancelQueries({ queryKey: detailKey });

  const entries: Array<[QueryKey, unknown]> = [];
  const decidedAt = nextStatus === "approved" || nextStatus === "rejected" ? new Date() : null;
  const patch = (item: Approval): Approval => ({ ...item, status: nextStatus, decidedAt: decidedAt ?? item.decidedAt });

  if (companyId) {
    for (const [key, prev] of queryClient.getQueriesData<Approval[]>({ queryKey: ["approvals", companyId] })) {
      if (!Array.isArray(prev)) continue;
      entries.push([key, prev]);
      const scope = typeof key[2] === "string" ? key[2] : undefined;
      queryClient.setQueryData(
        key,
        scope && scope !== nextStatus
          ? prev.filter((item) => item.id !== approvalId)
          : prev.map((item) => (item.id === approvalId ? patch(item) : item)),
      );
    }
  }
  const prevDetail = queryClient.getQueryData<Approval>(detailKey);
  if (prevDetail) {
    entries.push([detailKey, prevDetail]);
    queryClient.setQueryData(detailKey, patch(prevDetail));
  }
  return { entries };
}

export function rollbackOptimisticApproval(queryClient: QueryClient, snapshot?: OptimisticApprovalSnapshot): void {
  if (!snapshot) return;
  for (const [key, data] of snapshot.entries) queryClient.setQueryData(key, data);
}
export interface ApprovalDecisionMutationConfig<TArg> {
  queryClient: QueryClient; companyId?: string | null; nextStatus: ApprovalStatus;
  getId: (arg: TArg) => string | undefined; resolveTarget: (arg: TArg) => ApprovalDecisionTarget;
  run: (target: ApprovalDecisionTarget) => Promise<Approval>;
  errorFallback: string; errorTitle?: string; successTitle: string;
  onErrorState: (message: string | null) => void;
  pushToast?: (input: { title: string; body?: string; tone?: "success" | "error" }) => unknown;
  onDone: (approval: Approval, arg: TArg) => void;
}
export function approvalDecisionMutationOptions<TArg = void>(cfg: ApprovalDecisionMutationConfig<TArg>) {
  return {
    mutationFn: (arg: TArg) => cfg.run(cfg.resolveTarget(arg)),
    onMutate: async (arg: TArg): Promise<OptimisticApprovalSnapshot> => {
      const approvalId = cfg.getId(arg);
      return approvalId
        ? applyOptimisticApprovalStatus(cfg.queryClient, { companyId: cfg.companyId, approvalId, nextStatus: cfg.nextStatus })
        : { entries: [] };
    },
    onSuccess: (result: Approval, arg: TArg) => {
      cfg.onErrorState(null); cfg.pushToast?.({ title: cfg.successTitle, tone: "success" }); cfg.onDone(result, arg);
    },
    onError: (err: unknown, _arg: TArg, context: OptimisticApprovalSnapshot | undefined) => {
      rollbackOptimisticApproval(cfg.queryClient, context);
      const body = err instanceof Error ? err.message : cfg.errorFallback;
      cfg.onErrorState(body); cfg.pushToast?.({ title: cfg.errorTitle ?? cfg.errorFallback, body, tone: "error" });
    },
  };
}

export const isEditableEventTarget = (target: EventTarget | null): boolean =>
  (target instanceof HTMLElement && (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable)) ||
  (target instanceof Element && target.closest('[contenteditable="true"], [contenteditable=""]') !== null);

export const hasOpenApprovalModal = (): boolean =>
  typeof document !== "undefined" && document.querySelector(OPEN_OVERLAY_SELECTOR) !== null;

export interface UseApprovalKeyboardTriageOptions {
  approvals: readonly Approval[]; listRef: RefObject<HTMLElement | null>;
  canWrite: boolean; isBusy: boolean; resetKey: string;
  onOpen: (approval: Approval) => void; onApprove: (approval: Approval) => void; onReject: (approval: Approval) => void;
}

export function useApprovalKeyboardTriage(options: UseApprovalKeyboardTriageOptions) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedIdRef = useRef<string | null>(null);
  const optsRef = useRef(options);
  optsRef.current = options;

  useEffect(() => { selectedIdRef.current = null; setSelectedId(null); }, [options.resetKey]);
  useEffect(() => {
    if (selectedId && !options.approvals.some((item) => item.id === selectedId)) { selectedIdRef.current = null; setSelectedId(null); }
  }, [options.approvals, selectedId]);
  useEffect(() => {
    let gTimer: ReturnType<typeof setTimeout> | null = null;
    const clearG = () => { if (gTimer !== null) { clearTimeout(gTimer); gTimer = null; } };
    const select = (nextId: string | null, shouldScroll: boolean) => {
      selectedIdRef.current = nextId; setSelectedId(nextId);
      if (shouldScroll && nextId) {
        const rows = Array.from(optsRef.current.listRef.current?.querySelectorAll<HTMLElement>("[data-approval-row]") ?? []);
        rows.find((el) => el.dataset.approvalRow === nextId)?.scrollIntoView?.({ block: "nearest" });
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      const { approvals, canWrite, isBusy, onOpen, onApprove, onReject } = optsRef.current;
      if (event.isComposing) return;
      if (isEditableEventTarget(event.target) || hasOpenApprovalModal() || event.defaultPrevented || gTimer !== null) { clearG(); return; }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === "g" && !event.shiftKey && !event.repeat) { gTimer = setTimeout(clearG, 1000); return; }
      if (event.key === "Escape") { if (selectedIdRef.current !== null) { event.preventDefault(); select(null, false); } return; }
      if (event.shiftKey || approvals.length === 0) return;
      if (event.key === "j" || event.key === "k") {
        event.preventDefault();
        const idx = selectedIdRef.current ? approvals.findIndex((item) => item.id === selectedIdRef.current) : -1;
        const nextIdx = idx === -1 ? (event.key === "j" ? 0 : approvals.length - 1) : Math.min(approvals.length - 1, Math.max(0, idx + (event.key === "j" ? 1 : -1)));
        const nextId = approvals[nextIdx]?.id ?? null;
        select(nextId, nextId !== selectedIdRef.current);
        return;
      }
      const active = selectedIdRef.current ? approvals.find((item) => item.id === selectedIdRef.current) : undefined;
      if (!active) return;
      if (event.key === "Enter") {
        if (event.target instanceof Element && event.target.closest(INTERACTIVE_TARGET_SELECTOR)) return;
        event.preventDefault(); onOpen(active); return;
      }
      if (!canWrite || isBusy) return;
      if (event.key === "a" && canApproveApproval(active)) { event.preventDefault(); onApprove(active); }
      else if (event.key === "x" && canRejectApproval(active)) { event.preventDefault(); onReject(active); }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => { clearG(); window.removeEventListener("keydown", onKeyDown); };
  }, []);

  return { selectedId };
}
