import { useEffect, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { mcpGatewayApi, type McpImportEntry, type McpImportPreview, type McpImportSource, type McpPolicyStatus } from "../../api/mcpGateway";
import { useToast } from "../../context/ToastContext";
import { cn } from "../../lib/utils";

const CLI_FORMATS: Array<{ id: "claude" | "codex" | "gemini" | "opencode"; label: string; source: McpImportSource; hint: string }> = [
  { id: "claude", label: "Claude", source: "claude-user", hint: "~/.claude.json 의 mcpServers (JSON)" },
  { id: "codex", label: "Codex", source: "codex-config", hint: "~/.codex/config.toml 의 [mcp_servers.*] (TOML)" },
  { id: "gemini", label: "Gemini", source: "gemini", hint: "~/.gemini/settings.json 의 mcpServers (JSON)" },
  { id: "opencode", label: "OpenCode", source: "opencode", hint: "opencode.json / opencode.jsonc 의 mcp (JSONC)" },
];
const POLICY_BADGE: Record<McpPolicyStatus, { label: string; variant: "secondary" | "outline" | "destructive" }> = {
  allowed: { label: "허용", variant: "secondary" },
  requires_stdio_opt_in: { label: "stdio 관리자 허용 필요", variant: "outline" },
  blocked: { label: "차단", variant: "destructive" },
};

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}
const selectable = (entry: McpImportEntry, allowStdio: boolean): boolean =>
  !entry.malformed && (entry.policyStatus === "allowed" || (entry.policyStatus === "requires_stdio_opt_in" && allowStdio));

export function McpImportDialog({ companyId, open, onOpenChange, onImported }: {
  companyId: string; open: boolean; onOpenChange: (open: boolean) => void; onImported: () => void;
}) {
  const { pushToast } = useToast();
  const [cliId, setCliId] = useState<(typeof CLI_FORMATS)[number]["id"]>("claude");
  const [text, setText] = useState("");
  const [preview, setPreview] = useState<McpImportPreview | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [allowStdio, setAllowStdio] = useState(false);
  const cli = CLI_FORMATS.find((format) => format.id === cliId)!;

  useEffect(() => { // pasted config text is dropped whenever the dialog closes
    if (!open) { setText(""); setPreview(null); setSelected(new Set()); setAllowStdio(false); }
  }, [open]);

  const previewMutation = useMutation({
    mutationFn: () => mcpGatewayApi.previewImport(companyId, cli.source, text),
    onSuccess: (result) => {
      setPreview(result);
      setSelected(new Set(result.entries.filter((entry) => selectable(entry, false)).map((entry) => entry.name)));
    },
    onError: (error) => pushToast({ tone: "error", title: "미리보기 실패", body: errorMessage(error, "설정을 해석하지 못했습니다.") }),
  });
  const applyMutation = useMutation({
    mutationFn: () => mcpGatewayApi.applyImport(companyId, cli.source, text, [...selected], allowStdio),
    onSuccess: (result) => {
      const skipped = result.skipped.length ? ` · 건너뜀 ${result.skipped.length}개` : "";
      pushToast({ tone: "success", title: "가져오기 완료", body: `연결 ${result.created.length}개 추가${skipped}` });
      onImported();
      onOpenChange(false);
    },
    onError: (error) => pushToast({ tone: "error", title: "가져오기 실패", body: errorMessage(error, "가져오기에 실패했습니다.") }),
  });

  function toggle(entry: McpImportEntry, checked: boolean) {
    setSelected((current) => { const next = new Set(current); if (checked) next.add(entry.name); else next.delete(entry.name); return next; });
  }
  function toggleStdio(checked: boolean) {
    setAllowStdio(checked);
    setSelected((current) => { // opting out drops any stdio entries that were selected under the opt-in
      if (checked || !preview) return current;
      return new Set([...current].filter((name) => preview.entries.find((e) => e.name === name)?.policyStatus !== "requires_stdio_opt_in"));
    });
  }

  const busy = previewMutation.isPending || applyMutation.isPending;
  const needsStdio = preview?.entries.some((entry) => entry.policyStatus === "requires_stdio_opt_in") ?? false;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>MCP 서버 가져오기</DialogTitle>
          <DialogDescription>
            CLI 설정을 붙여넣으면 서버 목록만 가져옵니다. 헤더·환경변수 값(비밀값)은 저장하지 않으며 이름만 표시됩니다.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div role="radiogroup" aria-label="CLI 형식" className="flex flex-wrap gap-2">
            {CLI_FORMATS.map((format) => (
              <Button key={format.id} type="button" size="sm" role="radio" aria-checked={format.id === cliId}
                variant={format.id === cliId ? "default" : "outline"} disabled={busy}
                onClick={() => { setCliId(format.id); setPreview(null); setSelected(new Set()); }}>
                {format.label}
              </Button>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">{cli.hint}</p>
          <Textarea value={text} onChange={(event) => { setText(event.target.value); setPreview(null); }} rows={8} spellCheck={false}
            aria-label="설정 붙여넣기" placeholder="여기에 설정 파일 내용을 붙여넣으세요" className="font-mono text-xs" />
          {preview ? (
            <div className="rounded-md border border-border bg-card text-sm">
              {preview.entries.length === 0 ? (
                <p className="px-3 py-3 text-muted-foreground">가져올 MCP 서버를 찾지 못했습니다.</p>
              ) : preview.entries.map((entry) => (
                <label key={entry.name} className={cn("flex items-start gap-3 border-b border-border px-3 py-2 last:border-b-0", !selectable(entry, allowStdio) && "opacity-70")}>
                  <Checkbox checked={selected.has(entry.name)} disabled={!selectable(entry, allowStdio)}
                    onCheckedChange={(checked) => toggle(entry, checked === true)} aria-label={`${entry.name} 선택`} />
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-foreground">{entry.name}</span>
                      <Badge variant="outline">{entry.transport}</Badge>
                      <Badge variant={POLICY_BADGE[entry.policyStatus].variant}>{POLICY_BADGE[entry.policyStatus].label}</Badge>
                    </span>
                    <span className="mt-1 block truncate font-mono text-xs text-muted-foreground">{entry.url ?? entry.command ?? "—"}</span>
                    {entry.headerNames.length + entry.envVarNames.length > 0 ? (
                      <span className="block truncate text-xs text-muted-foreground">
                        비밀값 이름(값 미저장): {[...entry.headerNames, ...entry.envVarNames].join(", ")}
                      </span>
                    ) : null}
                    {entry.policyReason ? <span className="block text-xs text-muted-foreground">사유: {entry.policyReason}</span> : null}
                  </span>
                </label>
              ))}
            </div>
          ) : null}
          {needsStdio ? (
            <label className="flex items-center gap-2 text-sm text-foreground">
              <Checkbox checked={allowStdio} onCheckedChange={(checked) => toggleStdio(checked === true)} aria-label="stdio 실행 허용" />
              관리자 권한으로 로컬 stdio 서버 실행을 허용합니다
            </label>
          ) : null}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>취소</Button>
          <Button type="button" variant="secondary" onClick={() => previewMutation.mutate()} disabled={busy || text.trim().length === 0}>
            {previewMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : null}미리보기
          </Button>
          <Button type="button" onClick={() => applyMutation.mutate()} disabled={busy || !preview || selected.size === 0}>
            {applyMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : null}선택 항목 가져오기 ({selected.size})
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
