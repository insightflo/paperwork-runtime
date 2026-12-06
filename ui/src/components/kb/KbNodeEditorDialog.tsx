import { useEffect, useId, useMemo, useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ApiError } from "@/api/client";
import { knowledgeBasesApi, type KbNodeRowDto, type KbNodeType, type KbTreeNodeDto, type UpsertKbNodePayload } from "@/api/knowledgeBases";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { L, useCompanyLanguage } from "@/lib/companyLanguage";

const NODE_TYPES: KbNodeType[] = ["concept", "entity", "glossary", "fact", "index", "policy"];
const SELECT_CLASS = "border-input bg-transparent dark:bg-input/30 flex h-9 w-full rounded-md border px-3 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px]";
const ERROR_CLASS = "rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive";

export interface KbNodeEditorNode {
  id: string;
  parentId: string | null;
  slug: string;
  title: string;
  summary: string;
  content?: string;
  nodeType: string;
  certified: boolean;
  tags: string[];
}

interface KbNodeEditorDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  companyId: string;
  kbId: string;
  mode: "create" | "edit";
  nodes: KbTreeNodeDto[];
  node?: KbNodeEditorNode | null;
  defaultParentId?: string | null;
  onSaved?: (node: KbNodeRowDto) => void;
}

export function normalizeKbSlugInput(input: string): string {
  return input.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
}

function parseTags(input: string): string[] {
  return [...new Set(input.split(",").map((tag) => tag.trim()).filter(Boolean))];
}

function asNodeType(value: string | undefined): KbNodeType {
  return NODE_TYPES.includes(value as KbNodeType) ? (value as KbNodeType) : "concept";
}

function descendantIds(nodes: KbTreeNodeDto[], rootId: string): Set<string> {
  const byParent = new Map<string, string[]>();
  for (const node of nodes) {
    if (node.parentId) byParent.set(node.parentId, [...(byParent.get(node.parentId) ?? []), node.id]);
  }
  const result = new Set<string>([rootId]);
  const stack = [rootId];
  while (stack.length > 0) {
    for (const child of byParent.get(stack.pop()!) ?? []) {
      if (result.has(child)) continue;
      result.add(child);
      stack.push(child);
    }
  }
  return result;
}

function apiErrorText(error: unknown, lang: "en" | "ko"): string {
  const detail = error instanceof Error ? error.message : String(error);
  if (error instanceof ApiError) {
    if (error.status === 409) return `${L(lang, { en: "Slug or certified-node conflict", ko: "슬러그 또는 공인 노드 충돌" })}: ${detail}`;
    if (error.status === 400) return `${L(lang, { en: "Invalid input, parent, or hierarchy cycle", ko: "입력값·상위 노드·순환 구조가 올바르지 않습니다" })}: ${detail}`;
    if (error.status === 404) return `${L(lang, { en: "The KB or node was not found", ko: "KB 또는 노드를 찾을 수 없습니다" })}: ${detail}`;
  }
  return detail;
}

export function KbNodeEditorDialog(props: KbNodeEditorDialogProps) {
  const { open, onOpenChange, companyId, kbId, mode, nodes, node, defaultParentId, onSaved } = props;
  const lang = useCompanyLanguage();
  const queryClient = useQueryClient();
  const baseId = useId();
  const [title, setTitle] = useState("");
  const [slug, setSlug] = useState("");
  const [slugEdited, setSlugEdited] = useState(false);
  const [parentId, setParentId] = useState("");
  const [nodeType, setNodeType] = useState<KbNodeType>("concept");
  const [summary, setSummary] = useState("");
  const [content, setContent] = useState("");
  const [tagsText, setTagsText] = useState("");
  const [certified, setCertified] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const editing = mode === "edit";

  useEffect(() => {
    if (!open) return;
    setTitle(editing ? node?.title ?? "" : "");
    setSlug(editing ? node?.slug ?? "" : "");
    setSlugEdited(editing);
    setParentId(editing ? node?.parentId ?? "" : defaultParentId ?? "");
    setNodeType(asNodeType(editing ? node?.nodeType : undefined));
    setSummary(editing ? node?.summary ?? "" : "");
    setContent(editing ? node?.content ?? "" : "");
    setTagsText(editing ? (node?.tags ?? []).join(", ") : "");
    setCertified(editing && node?.certified === true);
    setErrorText(null);
  }, [open, editing, node, defaultParentId]);

  const parentOptions = useMemo(() => {
    const blocked = editing && node ? descendantIds(nodes, node.id) : new Set<string>();
    return nodes
      .filter((candidate) => candidate.kbId === kbId && candidate.status === "active" && !blocked.has(candidate.id))
      .sort((a, b) => a.title.localeCompare(b.title));
  }, [nodes, kbId, editing, node]);

  const normalizedSlug = normalizeKbSlugInput(slug);
  const slugCollision = normalizedSlug.length > 0 && nodes.some((candidate) => (
    candidate.kbId === kbId && candidate.id !== node?.id && normalizeKbSlugInput(candidate.slug) === normalizedSlug
  ));

  const saveMutation = useMutation({
    mutationFn: (payload: UpsertKbNodePayload) => mode === "create"
      ? knowledgeBasesApi.upsertNode(companyId, kbId, payload)
      : knowledgeBasesApi.updateNode(companyId, node!.id, payload),
    onSuccess: (saved) => {
      void queryClient.invalidateQueries({ queryKey: ["kb-tree", companyId] });
      void queryClient.invalidateQueries({ queryKey: ["kb-node", companyId, saved.id] });
      void queryClient.invalidateQueries({ queryKey: ["kb-search", companyId] });
      onSaved?.(saved);
      onOpenChange(false);
    },
    onError: (error) => setErrorText(apiErrorText(error, lang)),
  });

  const changeTitle = (value: string) => {
    setTitle(value);
    if (mode === "create" && !slugEdited) setSlug(normalizeKbSlugInput(value));
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!title.trim() || !normalizedSlug) {
      setErrorText(L(lang, { en: "Title and a valid slug are required.", ko: "제목과 유효한 슬러그가 필요합니다." }));
      return;
    }
    if (slugCollision) {
      setErrorText(L(lang, { en: "Another node already uses this slug after normalization.", ko: "정규화 후 같은 슬러그를 쓰는 노드가 이미 있습니다." }));
      return;
    }
    if (editing && !node) {
      setErrorText(L(lang, { en: "The node is not loaded yet.", ko: "노드를 아직 불러오지 못했습니다." }));
      return;
    }
    setErrorText(null);
    saveMutation.mutate({
      slug: normalizedSlug,
      title: title.trim(),
      summary: summary.trim(),
      content,
      parentId: parentId || null,
      nodeType,
      certified,
      tags: parseTags(tagsText),
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85dvh] overflow-y-auto overscroll-contain border-border bg-card text-card-foreground sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{editing ? L(lang, { en: "Edit KB node", ko: "KB 노드 편집" }) : L(lang, { en: "Create KB node", ko: "KB 노드 만들기" })}</DialogTitle>
          <DialogDescription>{L(lang, { en: "Edit title, hierarchy, metadata, and Markdown content.", ko: "제목·계층·메타데이터·Markdown 본문을 편집합니다." })}</DialogDescription>
        </DialogHeader>
        <form className="grid gap-4" onSubmit={submit}>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor={`${baseId}-title`}>{L(lang, { en: "Title", ko: "제목" })}</Label>
              <Input id={`${baseId}-title`} value={title} onChange={(e) => changeTitle(e.target.value)} required maxLength={300} />
            </div>
            <div className="space-y-2">
              <Label htmlFor={`${baseId}-slug`}>{L(lang, { en: "Slug", ko: "슬러그" })}</Label>
              <Input id={`${baseId}-slug`} value={slug} onChange={(e) => { setSlug(e.target.value); setSlugEdited(true); }} required aria-invalid={slugCollision} />
              {slugCollision && <p className="text-xs text-destructive">{L(lang, { en: "Slug collision detected.", ko: "슬러그 충돌이 감지되었습니다." })}</p>}
            </div>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor={`${baseId}-parent`}>{L(lang, { en: "Parent", ko: "상위 노드" })}</Label>
              <select id={`${baseId}-parent`} aria-label={L(lang, { en: "Parent node", ko: "상위 노드" })} className={SELECT_CLASS} value={parentId} onChange={(e) => setParentId(e.target.value)}>
                <option value="">{L(lang, { en: "Root", ko: "루트" })}</option>
                {parentOptions.map((candidate) => <option key={candidate.id} value={candidate.id}>{candidate.title} ({candidate.slug})</option>)}
              </select>
            </div>
            <div className="space-y-2">
              <Label htmlFor={`${baseId}-type`}>{L(lang, { en: "Node type", ko: "노드 유형" })}</Label>
              <select id={`${baseId}-type`} aria-label={L(lang, { en: "Node type", ko: "노드 유형" })} className={SELECT_CLASS} value={nodeType} onChange={(e) => setNodeType(e.target.value as KbNodeType)}>
                {NODE_TYPES.map((value) => <option key={value} value={value}>{value}</option>)}
              </select>
            </div>
          </div>
          <div className="space-y-2">
            <Label htmlFor={`${baseId}-summary`}>{L(lang, { en: "Summary", ko: "요약" })}</Label>
            <Input id={`${baseId}-summary`} value={summary} onChange={(e) => setSummary(e.target.value)} maxLength={2000} />
          </div>
          <div className="space-y-2">
            <Label htmlFor={`${baseId}-content`}>{L(lang, { en: "Markdown content", ko: "Markdown 본문" })}</Label>
            <Textarea id={`${baseId}-content`} value={content} onChange={(e) => setContent(e.target.value)} rows={8} />
          </div>
          <div className="space-y-2">
            <Label htmlFor={`${baseId}-tags`}>{L(lang, { en: "Tags (comma-separated)", ko: "태그(쉼표 구분)" })}</Label>
            <Input id={`${baseId}-tags`} value={tagsText} onChange={(e) => setTagsText(e.target.value)} />
          </div>
          <div className="flex items-center gap-2">
            <Checkbox id={`${baseId}-certified`} aria-label={L(lang, { en: "Certified node", ko: "공인 노드" })} checked={certified} onCheckedChange={(checked) => setCertified(checked === true)} />
            <Label htmlFor={`${baseId}-certified`} className="text-sm font-normal">{L(lang, { en: "Certified canonical node", ko: "공인 정본 노드" })}</Label>
          </div>
          {errorText && <p role="alert" className={ERROR_CLASS}>{errorText}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={saveMutation.isPending}>{L(lang, { en: "Cancel", ko: "취소" })}</Button>
            <Button type="submit" disabled={saveMutation.isPending || slugCollision}>
              {saveMutation.isPending ? L(lang, { en: "Saving…", ko: "저장 중…" }) : L(lang, { en: "Save node", ko: "노드 저장" })}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
