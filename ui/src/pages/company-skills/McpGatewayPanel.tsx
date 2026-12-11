import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, KeyRound, Plug, RotateCw, Trash2, Upload, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { mcpGatewayApi, type McpGatewayConnection, type McpGatewayIssuedToken, type McpGatewayToken } from "../../api/mcpGateway";
import { PageSkeleton } from "../../components/PageSkeleton";
import { useCompany } from "../../context/CompanyContext";
import { useToast } from "../../context/ToastContext";
import { McpImportDialog } from "./McpImportDialog";

type Issued = { name: string; token: string; action: "발급" | "교체" };
const keys = (companyId: string) => ({
  connections: ["mcp-gateway", companyId, "connections"] as const,
  tokens: ["mcp-gateway", companyId, "tokens"] as const,
});
const errorMessage = (error: unknown, fallback: string) => (error instanceof Error ? error.message : fallback);
const formatDate = (value: string | null) => (value ? new Date(value).toLocaleString("ko-KR") : "—");
function tokenStatus(token: McpGatewayToken): { label: string; variant: "secondary" | "outline" | "destructive" } {
  if (token.revokedAt) return { label: "폐기됨", variant: "destructive" };
  if (token.expiresAt && new Date(token.expiresAt).getTime() <= Date.now()) return { label: "만료", variant: "outline" };
  return { label: "활성", variant: "secondary" };
}

function ConnectionRow({ connection, canAdmin, busy, onToggle, onDelete }: {
  connection: McpGatewayConnection; canAdmin: boolean; busy: boolean; onToggle: () => void; onDelete: () => void;
}) {
  return (
    <li className="flex items-center justify-between gap-3 border-b border-border px-4 py-3 last:border-b-0">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <span className="truncate text-sm font-medium text-foreground">{connection.displayName}</span>
          <Badge variant="outline">{connection.transport}</Badge>
          <Badge variant={connection.enabled ? "secondary" : "outline"}>{connection.enabled ? "사용 중" : "꺼짐"}</Badge>
        </div>
        <p className="mt-1 truncate font-mono text-xs text-muted-foreground">
          {connection.slug}__* · {connection.endpointUrl ?? connection.command ?? "—"}
        </p>
      </div>
      {canAdmin ? (
        <div className="flex shrink-0 items-center gap-1">
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onToggle}>
            {connection.enabled ? "끄기" : "켜기"}
          </Button>
          <Button type="button" size="icon-sm" variant="ghost" disabled={busy} onClick={onDelete} aria-label={`${connection.displayName} 삭제`}>
            <Trash2 className="h-4 w-4" />
          </Button>
        </div>
      ) : null}
    </li>
  );
}

export default function McpGatewayPanel({ companyId }: { companyId: string }) {
  const queryClient = useQueryClient();
  const { pushToast } = useToast();
  const { canAdmin } = useCompany();
  const [importOpen, setImportOpen] = useState(false);
  const [tokenName, setTokenName] = useState("");
  const [issued, setIssued] = useState<Issued | null>(null); // raw token lives only here; never cached or re-shown
  const queryKey = keys(companyId);

  const connections = useQuery({ queryKey: queryKey.connections, queryFn: () => mcpGatewayApi.listConnections(companyId) });
  const tokens = useQuery({ queryKey: queryKey.tokens, queryFn: () => mcpGatewayApi.listTokens(companyId) });
  const refresh = (key: readonly unknown[]) => queryClient.invalidateQueries({ queryKey: key });
  const fail = (title: string) => (error: unknown) => pushToast({ tone: "error", title, body: errorMessage(error, title) });

  const toggle = useMutation({
    mutationFn: (connection: McpGatewayConnection) => mcpGatewayApi.setEnabled(companyId, connection.id, !connection.enabled),
    onSuccess: () => refresh(queryKey.connections), onError: fail("연결 변경 실패"),
  });
  const remove = useMutation({
    mutationFn: (id: string) => mcpGatewayApi.deleteConnection(companyId, id),
    onSuccess: () => refresh(queryKey.connections), onError: fail("연결 삭제 실패"),
  });
  const onIssued = (name: string, action: Issued["action"]) => (result: McpGatewayIssuedToken) => {
    setIssued({ name, token: result.token, action });
    setTokenName("");
    void refresh(queryKey.tokens);
  };
  const create = useMutation({
    mutationFn: (name: string) => mcpGatewayApi.createToken(companyId, name),
    onSuccess: (result, name) => onIssued(name, "발급")(result), onError: fail("토큰 발급 실패"),
  });
  const rotate = useMutation({
    mutationFn: (token: McpGatewayToken) => mcpGatewayApi.rotateToken(companyId, token.id),
    onSuccess: (result, token) => onIssued(token.name, "교체")(result), onError: fail("토큰 교체 실패"),
  });
  const revoke = useMutation({
    mutationFn: (id: string) => mcpGatewayApi.revokeToken(companyId, id),
    onSuccess: () => refresh(queryKey.tokens), onError: fail("토큰 폐기 실패"),
  });

  async function copyIssued() {
    if (!issued) return;
    try {
      await navigator.clipboard.writeText(`${window.location.origin}/api/mcp/gateway/${issued.token}`);
      pushToast({ tone: "success", title: "게이트웨이 주소를 복사했습니다" });
    } catch { pushToast({ tone: "error", title: "복사 실패", body: "브라우저가 클립보드 접근을 막았습니다." }); }
  }

  const connectionList = connections.data ?? [];
  const tokenList = tokens.data ?? [];
  const mutating = toggle.isPending || remove.isPending;
  return (
    <div className="space-y-6 p-4">
      <section aria-labelledby="mcp-connections" className="rounded-lg border border-border bg-card">
        <header className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div>
            <h2 id="mcp-connections" className="flex items-center gap-2 text-base font-semibold text-foreground"><Plug className="h-4 w-4" />MCP 연결</h2>
            <p className="text-xs text-muted-foreground">에이전트는 중앙 게이트웨이를 통해 <code>슬러그__도구</code> 이름으로 호출합니다.</p>
          </div>
          {canAdmin ? <Button type="button" size="sm" onClick={() => setImportOpen(true)}><Upload className="h-4 w-4" />가져오기</Button> : null}
        </header>
        {connections.isLoading ? <PageSkeleton variant="list" /> : connections.error ? (
          <div role="alert" className="px-4 py-6 text-sm text-destructive">{connections.error.message}</div>
        ) : connectionList.length === 0 ? (
          <p role="status" className="px-4 py-6 text-sm text-muted-foreground">등록된 MCP 연결이 없습니다. CLI 설정에서 가져오세요.</p>
        ) : (
          <ul>
            {connectionList.map((connection) => (
              <ConnectionRow key={connection.id} connection={connection} canAdmin={canAdmin} busy={mutating}
                onToggle={() => toggle.mutate(connection)}
                onDelete={() => { if (window.confirm(`${connection.displayName} 연결을 삭제할까요?`)) remove.mutate(connection.id); }} />
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="mcp-tokens" className="rounded-lg border border-border bg-card">
        <header className="border-b border-border px-4 py-3">
          <h2 id="mcp-tokens" className="flex items-center gap-2 text-base font-semibold text-foreground"><KeyRound className="h-4 w-4" />게이트웨이 토큰</h2>
          <p className="text-xs text-muted-foreground">토큰 원문은 발급·교체 직후 한 번만 보여 드립니다. 이후에는 다시 볼 수 없습니다.</p>
        </header>
        {issued ? (
          <div role="status" className="border-b border-border bg-accent/40 px-4 py-3 text-sm">
            <div className="flex items-start justify-between gap-2">
              <p className="font-medium text-foreground">‘{issued.name}’ 토큰을 {issued.action}했습니다. 지금 복사해 안전한 곳에 보관하세요.</p>
              <Button type="button" size="icon-sm" variant="ghost" onClick={() => setIssued(null)} aria-label="닫기"><X className="h-4 w-4" /></Button>
            </div>
            <code className="mt-2 block break-all rounded-md border border-border bg-card px-2 py-1 font-mono text-xs text-foreground">{issued.token}</code>
            <Button type="button" size="sm" variant="outline" className="mt-2" onClick={() => void copyIssued()}><Copy className="h-4 w-4" />게이트웨이 주소 복사</Button>
          </div>
        ) : null}
        {canAdmin ? (
          <form className="flex items-center gap-2 border-b border-border px-4 py-3"
            onSubmit={(event) => { event.preventDefault(); if (tokenName.trim()) create.mutate(tokenName.trim()); }}>
            <Input value={tokenName} onChange={(event) => setTokenName(event.target.value)} placeholder="토큰 이름" aria-label="토큰 이름" className="max-w-xs" />
            <Button type="submit" size="sm" disabled={create.isPending || tokenName.trim().length === 0}>토큰 발급</Button>
          </form>
        ) : null}
        {tokens.isLoading ? <PageSkeleton variant="list" /> : tokens.error ? (
          <div role="alert" className="px-4 py-6 text-sm text-destructive">{tokens.error.message}</div>
        ) : tokenList.length === 0 ? (
          <p role="status" className="px-4 py-6 text-sm text-muted-foreground">발급된 토큰이 없습니다.</p>
        ) : (
          <ul>
            {tokenList.map((token) => {
              const status = tokenStatus(token);
              return (
                <li key={token.id} className="flex items-center justify-between gap-3 border-b border-border px-4 py-3 last:border-b-0">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2"><span className="truncate text-sm font-medium text-foreground">{token.name}</span><Badge variant={status.variant}>{status.label}</Badge></div>
                    <p className="mt-1 text-xs text-muted-foreground">발급 {formatDate(token.createdAt)} · 마지막 사용 {formatDate(token.lastUsedAt)}</p>
                  </div>
                  {canAdmin && !token.revokedAt ? (
                    <div className="flex shrink-0 items-center gap-1">
                      <Button type="button" size="sm" variant="outline" disabled={rotate.isPending} onClick={() => rotate.mutate(token)}><RotateCw className="h-4 w-4" />교체</Button>
                      <Button type="button" size="sm" variant="ghost" disabled={revoke.isPending}
                        onClick={() => { if (window.confirm(`${token.name} 토큰을 폐기할까요? 이 토큰을 쓰는 클라이언트는 즉시 차단됩니다.`)) revoke.mutate(token.id); }}>폐기</Button>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </section>
      <McpImportDialog companyId={companyId} open={importOpen} onOpenChange={setImportOpen} onImported={() => void refresh(queryKey.connections)} />
    </div>
  );
}
