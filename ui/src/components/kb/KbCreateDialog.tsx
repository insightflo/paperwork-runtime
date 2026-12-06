import { useEffect, useId, useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ApiError } from "@/api/client";
import { knowledgeBasesApi, type KbTreeItemDto, type KbType } from "@/api/knowledgeBases";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { L, useCompanyLanguage } from "@/lib/companyLanguage";

const KB_TYPES: KbType[] = ["static", "rag", "ontology"];
const SELECT_CLASS = "border-input bg-transparent dark:bg-input/30 flex h-9 w-full rounded-md border px-3 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px]";
const ERROR_CLASS = "rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive";

interface KbCreateDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  companyId: string;
  onCreated?: (kb: KbTreeItemDto) => void;
}

function apiErrorText(error: unknown, lang: "en" | "ko"): string {
  const detail = error instanceof Error ? error.message : String(error);
  if (error instanceof ApiError) {
    if (error.status === 409) return `${L(lang, { en: "A knowledge base with this name already exists", ko: "같은 이름의 KB가 이미 있습니다" })}: ${detail}`;
    if (error.status === 400) return `${L(lang, { en: "The KB input is invalid", ko: "KB 입력값이 올바르지 않습니다" })}: ${detail}`;
    if (error.status === 404) return `${L(lang, { en: "The company or KB was not found", ko: "회사 또는 KB를 찾을 수 없습니다" })}: ${detail}`;
  }
  return detail;
}

export function KbCreateDialog({ open, onOpenChange, companyId, onCreated }: KbCreateDialogProps) {
  const lang = useCompanyLanguage();
  const queryClient = useQueryClient();
  const baseId = useId();
  const [name, setName] = useState("");
  const [type, setType] = useState<KbType>("ontology");
  const [description, setDescription] = useState("");
  const [grantAllActiveAgents, setGrantAllActiveAgents] = useState(true);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setName("");
    setType("ontology");
    setDescription("");
    setGrantAllActiveAgents(true);
    setErrorText(null);
  }, [open]);

  const createMutation = useMutation({
    mutationFn: () => knowledgeBasesApi.createKb(companyId, {
      name: name.trim(),
      type,
      description: description.trim() || null,
      grantAllActiveAgents,
    }),
    onSuccess: (created) => {
      void queryClient.invalidateQueries({ queryKey: ["kb-tree", companyId] });
      void queryClient.invalidateQueries({ queryKey: ["kb-search", companyId] });
      onCreated?.(created);
      onOpenChange(false);
    },
    onError: (error) => setErrorText(apiErrorText(error, lang)),
  });

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!name.trim()) {
      setErrorText(L(lang, { en: "Name is required.", ko: "이름은 필수입니다." }));
      return;
    }
    setErrorText(null);
    createMutation.mutate();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85dvh] overflow-y-auto overscroll-contain border-border bg-card text-card-foreground sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{L(lang, { en: "Create knowledge base", ko: "지식베이스 만들기" })}</DialogTitle>
          <DialogDescription>
            {L(lang, { en: "Create a company-scoped KB container for curated tree nodes.", ko: "큐레이션된 트리 노드를 담을 회사 범위 KB를 만듭니다." })}
          </DialogDescription>
        </DialogHeader>
        <form className="space-y-4" onSubmit={submit}>
          <div className="space-y-2">
            <Label htmlFor={`${baseId}-name`}>{L(lang, { en: "Name", ko: "이름" })}</Label>
            <Input id={`${baseId}-name`} value={name} onChange={(e) => setName(e.target.value)} required maxLength={200} autoFocus />
          </div>
          <div className="space-y-2">
            <Label htmlFor={`${baseId}-type`}>{L(lang, { en: "Type", ko: "유형" })}</Label>
            <select id={`${baseId}-type`} aria-label={L(lang, { en: "KB type", ko: "KB 유형" })} className={SELECT_CLASS} value={type} onChange={(e) => setType(e.target.value as KbType)}>
              {KB_TYPES.map((value) => <option key={value} value={value}>{value}</option>)}
            </select>
          </div>
          <div className="space-y-2">
            <Label htmlFor={`${baseId}-description`}>{L(lang, { en: "Description", ko: "설명" })}</Label>
            <Textarea id={`${baseId}-description`} value={description} onChange={(e) => setDescription(e.target.value)} rows={3} maxLength={2000} />
          </div>
          <div className="flex items-center gap-2">
            <Checkbox id={`${baseId}-grant`} aria-label={L(lang, { en: "Grant all active agents", ko: "활성 에이전트 전체에 권한 부여" })} checked={grantAllActiveAgents} onCheckedChange={(checked) => setGrantAllActiveAgents(checked === true)} />
            <Label htmlFor={`${baseId}-grant`} className="text-sm font-normal">
              {L(lang, { en: "Grant all active agents access", ko: "활성 에이전트 전체에 접근 권한 부여" })}
            </Label>
          </div>
          {errorText && <p role="alert" className={ERROR_CLASS}>{errorText}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={createMutation.isPending}>
              {L(lang, { en: "Cancel", ko: "취소" })}
            </Button>
            <Button type="submit" disabled={createMutation.isPending || !name.trim()}>
              {createMutation.isPending ? L(lang, { en: "Creating…", ko: "생성 중…" }) : L(lang, { en: "Create KB", ko: "KB 생성" })}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
