import { useEffect, useId, useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Pencil, Plus, Star, Trash2 } from "lucide-react";
import { ApiError } from "@/api/client";
import {
  knowledgeBasesApi,
  type DeleteKbNodeResult,
  type KbNodeDetailDto,
  type KbTreeNodeDto,
} from "@/api/knowledgeBases";
import { Button } from "@/components/ui/button";
import { L, useCompanyLanguage } from "@/lib/companyLanguage";
import { cn } from "@/lib/utils";

const ERROR_CLASS = "rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive";
const TAG_CLASS = "rounded-full border border-border bg-muted px-2 py-0.5 text-[11px] text-muted-foreground";

interface KbNodeDetailPaneProps {
  companyId: string;
  node: KbNodeDetailDto;
  kbNodes: KbTreeNodeDto[];
  onEdit: (node: KbNodeDetailDto) => void;
  onAddChild: (node: KbNodeDetailDto) => void;
  onSelectNode?: (nodeId: string) => void;
  onDeleted?: (result: DeleteKbNodeResult) => void;
}

function descendantIds(nodes: KbTreeNodeDto[], rootId: string): Set<string> {
  const byParent = new Map<string, string[]>();
  for (const node of nodes) {
    if (!node.parentId) continue;
    byParent.set(node.parentId, [...(byParent.get(node.parentId) ?? []), node.id]);
  }
  const result = new Set<string>([rootId]);
  const stack = [rootId];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const child of byParent.get(current) ?? []) {
      if (!result.has(child)) {
        result.add(child);
        stack.push(child);
      }
    }
  }
  return result;
}

function apiErrorText(error: unknown, lang: "en" | "ko"): string {
  const detail = error instanceof Error ? error.message : String(error);
  if (error instanceof ApiError) {
    if (error.status === 409) return `${L(lang, { en: "Certified-node force confirmation is required", ko: "공인 노드 force 확인이 필요합니다" })}: ${detail}`;
    if (error.status === 400) return `${L(lang, { en: "The delete request is invalid", ko: "삭제 요청이 올바르지 않습니다" })}: ${detail}`;
    if (error.status === 404) return `${L(lang, { en: "The node was not found", ko: "노드를 찾을 수 없습니다" })}: ${detail}`;
  }
  return detail;
}

export function KbNodeDetailPane(props: KbNodeDetailPaneProps) {
  const { companyId, node, kbNodes, onEdit, onAddChild, onSelectNode, onDeleted } = props;
  const lang = useCompanyLanguage();
  const queryClient = useQueryClient();
  const deleteControlId = useId();
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [childrenMode, setChildrenMode] = useState<"reparent" | "cascade">("reparent");
  const [forceConfirmed, setForceConfirmed] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    setConfirmingDelete(false);
    setChildrenMode("reparent");
    setForceConfirmed(false);
    setErrorText(null);
  }, [node.id]);

  const descendants = useMemo(() => descendantIds(kbNodes, node.id), [kbNodes, node.id]);
  const subtreeHasCertified = node.certified || kbNodes.some((candidate) => descendants.has(candidate.id) && candidate.certified);
  const forceRequired = childrenMode === "reparent" ? node.certified : subtreeHasCertified;

  const invalidateNodeQueries = (nodeIds: string[] = [node.id]) => {
    void queryClient.invalidateQueries({ queryKey: ["kb-tree", companyId] });
    nodeIds.forEach((nodeId) => void queryClient.invalidateQueries({ queryKey: ["kb-node", companyId, nodeId] }));
    void queryClient.invalidateQueries({ queryKey: ["kb-search", companyId] });
  };

  const certifyMutation = useMutation({
    mutationFn: (certified: boolean) => knowledgeBasesApi.setCertified(companyId, node.id, certified),
    onSuccess: () => invalidateNodeQueries(),
    onError: (error) => setErrorText(apiErrorText(error, lang)),
  });

  const deleteMutation = useMutation({
    mutationFn: () => knowledgeBasesApi.deleteNode(companyId, node.id, {
      childrenMode,
      force: forceRequired && forceConfirmed,
    }),
    onSuccess: (result) => {
      invalidateNodeQueries(result.deletedIds);
      onDeleted?.(result);
    },
    onError: (error) => setErrorText(apiErrorText(error, lang)),
  });

  const canDelete = !forceRequired || forceConfirmed;
  const childCount = node.children.length;

  return (
    <section className="min-w-0 space-y-3 rounded-xl border border-border bg-card p-3 text-card-foreground" aria-label={L(lang, { en: "KB node detail", ko: "KB 노드 상세" })}>
      <div className="flex min-w-0 flex-wrap items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <h3 className="min-w-0 truncate text-sm font-semibold">{node.title}</h3>
            {node.certified && <Star className="h-3.5 w-3.5 shrink-0 fill-amber-400 text-amber-500" aria-label={L(lang, { en: "Certified", ko: "공인" })} />}
          </div>
          <p className="mt-1 truncate font-mono text-xs text-muted-foreground">{node.kbName} · {node.slug} · {node.nodeType}</p>
          {node.summary && <p className="mt-2 text-sm text-muted-foreground">{node.summary}</p>}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button type="button" size="sm" variant="outline" onClick={() => onEdit(node)}>{<Pencil className="h-3.5 w-3.5" />}{L(lang, { en: "Edit", ko: "편집" })}</Button>
          <Button type="button" size="sm" variant="outline" onClick={() => onAddChild(node)}>{<Plus className="h-3.5 w-3.5" />}{L(lang, { en: "Add child", ko: "하위 노드 추가" })}</Button>
          <Button type="button" size="sm" variant="outline" onClick={() => certifyMutation.mutate(!node.certified)} disabled={certifyMutation.isPending}>
            <Star className={cn("h-3.5 w-3.5", node.certified && "fill-current")} />
            {node.certified ? L(lang, { en: "Uncertify", ko: "공인 해제" }) : L(lang, { en: "Certify", ko: "공인 지정" })}
          </Button>
          <Button type="button" size="sm" variant="destructive" onClick={() => setConfirmingDelete((value) => !value)}>{<Trash2 className="h-3.5 w-3.5" />}{L(lang, { en: "Delete", ko: "삭제" })}</Button>
        </div>
      </div>
      {node.tags.length > 0 && <div className="flex flex-wrap gap-1">{node.tags.map((tag) => <span key={tag} className={TAG_CLASS}>{tag}</span>)}</div>}
      {confirmingDelete && (
        <div className="space-y-3 rounded-lg border border-destructive/40 bg-destructive/10 p-3" role="group" aria-label={L(lang, { en: "Delete confirmation", ko: "삭제 확인" })}>
          <p className="text-sm font-medium text-destructive">
            {L(lang, { en: `Delete this node? It has ${childCount} direct child node(s).`, ko: `이 노드를 삭제할까요? 직접 하위 노드 ${childCount}개가 있습니다.` })}
          </p>
          <div className="grid gap-2 text-sm">
            <label className="flex items-center gap-2" htmlFor={`${deleteControlId}-reparent`}>
              <input id={`${deleteControlId}-reparent`} type="radio" name={`${deleteControlId}-children-mode`} checked={childrenMode === "reparent"} onChange={() => { setChildrenMode("reparent"); setForceConfirmed(false); }} />
              {L(lang, { en: "Reparent children to this node's parent (default)", ko: "하위 노드를 이 노드의 상위로 이동(기본)" })}
            </label>
            <label className="flex items-center gap-2" htmlFor={`${deleteControlId}-cascade`}>
              <input id={`${deleteControlId}-cascade`} type="radio" name={`${deleteControlId}-children-mode`} checked={childrenMode === "cascade"} onChange={() => { setChildrenMode("cascade"); setForceConfirmed(false); }} />
              {L(lang, { en: "Cascade-delete the whole subtree", ko: "하위 트리 전체를 함께 삭제" })}
            </label>
            {forceRequired && (
              <label className="flex items-center gap-2 font-medium text-destructive" htmlFor={`${deleteControlId}-force`}>
                <input id={`${deleteControlId}-force`} type="checkbox" checked={forceConfirmed} onChange={(event) => setForceConfirmed(event.target.checked)} />
                {L(lang, { en: "I confirm deletion of certified node content", ko: "공인 노드 내용 삭제를 확인했습니다" })}
              </label>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="destructive" disabled={!canDelete || deleteMutation.isPending} onClick={() => deleteMutation.mutate()}>
              {deleteMutation.isPending ? L(lang, { en: "Deleting…", ko: "삭제 중…" }) : L(lang, { en: "Confirm delete", ko: "삭제 확인" })}
            </Button>
            <Button type="button" size="sm" variant="outline" onClick={() => setConfirmingDelete(false)}>{L(lang, { en: "Cancel", ko: "취소" })}</Button>
          </div>
        </div>
      )}
      {errorText && <p role="alert" className={ERROR_CLASS}>{errorText}</p>}
      <pre className="max-h-96 overflow-auto whitespace-pre-wrap rounded-lg border border-border bg-muted/40 p-3 font-mono text-xs leading-5">{node.content || L(lang, { en: "(no content)", ko: "(내용 없음)" })}</pre>
      {node.children.length > 0 && (
        <div className="space-y-1">
          <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{L(lang, { en: "Children", ko: "하위 노드" })}</h4>
          {node.children.map((child) => (
            <button key={child.id} type="button" className="block w-full truncate rounded-md px-2 py-1 text-left text-sm hover:bg-accent" onClick={() => onSelectNode?.(child.id)}>
              {child.title}
            </button>
          ))}
        </div>
      )}
      {node.linkedNodes.length > 0 && (
        <div className="space-y-1">
          <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{L(lang, { en: "Linked nodes", ko: "연결 노드" })}</h4>
          {node.linkedNodes.map((linked) => (
            <button key={linked.id} type="button" className="block w-full truncate rounded-md px-2 py-1 text-left text-sm hover:bg-accent" onClick={() => onSelectNode?.(linked.id)}>
              {linked.title}
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
