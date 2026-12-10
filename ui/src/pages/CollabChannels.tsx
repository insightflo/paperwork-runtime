import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CornerDownRight, MessageSquare, Pause, PhoneCall, Plus, Search, Send, X } from "lucide-react";
import { agentsApi } from "../api/agents";
import { collabChannelsApi, type CollabActionKind, type CollabCreateChannelInput, type CollabChoiceOption, type CollabCreateThreadInput, type CollabMessage, type CollabPostMessageInput, type CollabThread } from "../api/collabChannels";
import { decideExceptionHuddle, getExceptionHuddle, type ExceptionHuddleRecord } from "../api/exceptionHuddles";
import { useCompany } from "../context/CompanyContext";
import { useParams } from "@/lib/router";
import { queryKeys } from "../lib/queryKeys";
import { PageSkeleton } from "../components/PageSkeleton";
import { EmptyState } from "../components/EmptyState";
import { ExceptionHuddleCard, type ExceptionHuddle as ExceptionHuddleCardModel, type ExceptionHuddleDecisionInput } from "../components/ExceptionHuddleCard";
import { VoiceCallDrawer } from "../components/VoiceCallDrawer";
import { Button } from "@/components/ui/button";
import { readPaperworkStorageItem, removePaperworkStorageItem, writePaperworkStorageItem } from "../lib/storage-keys";
import { cn } from "../lib/utils";

const ASSIGNMENT_CAP = 8;
const HUDDLE_SCHEMA_VERSION = "workflow.exception-huddle.v1";
const draftStorageKey = (threadId: string) => `paperwork.collab.draft.${threadId}`;
const STATUS_PILL: Record<CollabThread["status"], string> = {
  open: "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:border-emerald-400/25 dark:text-emerald-300",
  waiting: "border-amber-500/25 bg-amber-500/10 text-amber-700 dark:border-amber-400/25 dark:text-amber-300",
  paused: "border-amber-500/25 bg-amber-500/10 text-amber-700 dark:border-amber-400/25 dark:text-amber-300",
  resolved: "border-border bg-muted text-muted-foreground",
};
const ACTION_BADGE: Partial<Record<CollabActionKind, string>> = { channel_assign: "위임", channel_transfer: "이관", channel_reply: "질의", channel_result: "결과", user_steer: "방향 수정" };
const CARD = "tactile-card rounded-xl";
const FIELD = "w-full rounded-lg border border-input bg-card px-2.5 py-1.5 text-sm text-foreground placeholder:text-muted-foreground outline-none transition-colors focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/35";
const PILL = "inline-flex items-center rounded-full border px-1.5 py-0.5 font-mono text-[10px] font-medium tabular-nums";
const COLUMN_HEAD = "flex items-center justify-between gap-2 border-b border-border bg-muted/50 px-3 py-2";
const PRIMARY_BTN = "h-8 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const GHOST_BTN = "h-7 rounded-lg px-2 text-xs text-muted-foreground hover:bg-accent hover:text-foreground";
interface AgentRef { id: string; name: string; }
const hasHuddleSeed = (t: CollabThread, msgs: CollabMessage[]) => t.title.startsWith("[Huddle]") || msgs.some((m) => m.metadata?.schemaVersion === HUDDLE_SCHEMA_VERSION);
function huddleCardModel(threadId: string, h: ExceptionHuddleRecord, agents: AgentRef[]): ExceptionHuddleCardModel {
  const name = (id: string) => agents.find((a) => a.id === id)?.name ?? id;
  return { id: threadId, status: h.status, currentRound: h.currentRound, maxRounds: h.maxRounds, timeoutAt: h.timeoutAt, failureSummary: h.failureSummary, workProductLinks: h.workProductLinks, participants: { ownerName: name(h.participants.ownerAgentId), producerName: name(h.participants.producerAgentId), validatorName: name(h.participants.validatorAgentId) }, decision: h.decision };
}
function StatusPill({ status }: { status: CollabThread["status"] }) { return <span data-testid="status-badge" data-status={status} className={cn(PILL, "shrink-0", STATUS_PILL[status])}>{status}</span>; }
function MessageRow({ message, author, onSelectChoice, disabled }: { message: CollabMessage; author: string; onSelectChoice?: (value: string) => void; disabled?: boolean }) {
  const badge = ACTION_BADGE[message.actionKind];
  const rawChoices = message.metadata?.choices;
  const choices = (Array.isArray(rawChoices) ? rawChoices : []).filter((c): c is CollabChoiceOption =>
    typeof c?.id === "string" && typeof c?.label === "string" && typeof c?.value === "string" && !!c.id && !!c.label && !!c.value);
  return <li data-testid="message-row" className="rounded-lg border border-border bg-card/80 px-2.5 py-2">
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="rounded-md border border-border bg-muted px-1.5 py-0.5 text-[10.5px] font-semibold text-foreground">{author}</span>
      {badge && <span data-testid="action-badge" data-action={message.actionKind} className="rounded-md border border-primary/25 bg-primary/10 px-1.5 py-0.5 text-[10px] font-semibold text-primary">{badge}</span>}
      {message.targetAgentId && <span className="text-[10px] text-muted-foreground">→ {message.targetAgentId}</span>}
      {message.expectsReply && <span className={cn(PILL, "border-amber-500/25 bg-amber-500/10 text-amber-700 dark:border-amber-400/25 dark:text-amber-300")}>답변 요망</span>}
    </div>
    <p className="mt-1 whitespace-pre-wrap text-[12.5px] leading-relaxed text-foreground">{message.body}</p>
    {choices.length > 0 && <div className="mt-1.5 flex flex-wrap gap-1.5">
      {choices.map((choice) => <button key={choice.id} type="button" data-choice-id={choice.id} disabled={disabled} onClick={() => onSelectChoice?.(choice.value)} className="rounded-full border border-border bg-background px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:border-primary/40 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50">{choice.label}</button>)}
    </div>}
  </li>;
}
function NewChannelForm({ agents, busy, onSubmit, onCancel }: { agents: AgentRef[]; busy: boolean; onSubmit: (input: CollabCreateChannelInput) => void; onCancel: () => void }) {
  const id = useId();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [memberIds, setMemberIds] = useState<string[]>([]);
  const toggleMember = (agentId: string) => setMemberIds((ids) => (ids.includes(agentId) ? ids.filter((v) => v !== agentId) : [...ids, agentId]));
  return <form className="flex flex-col gap-1.5 border-b border-border bg-muted/40 px-3 py-2.5" onSubmit={(e) => {
    e.preventDefault();
    if (!name.trim() || busy) return;
    onSubmit({ name: name.trim(), description: description.trim() || undefined, memberAgentIds: memberIds });
  }}>
    <input data-testid="channel-name-input" aria-label="채널 이름" className={FIELD} value={name} onChange={(e) => setName(e.target.value)} placeholder="채널 이름" />
    <input data-testid="channel-description-input" aria-label="채널 설명" className={FIELD} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="설명 (선택)" />
    {agents.map((agent) => <label key={agent.id} htmlFor={`${id}-${agent.id}`} className="flex items-center gap-1.5 text-xs text-foreground">
      <input id={`${id}-${agent.id}`} type="checkbox" data-channel-agent={agent.id} className="size-3.5 accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" checked={memberIds.includes(agent.id)} onChange={() => toggleMember(agent.id)} />
      {agent.name}
    </label>)}
    <div className="flex gap-1.5">
      <Button type="submit" data-testid="channel-create-submit" size="sm" className={PRIMARY_BTN} disabled={busy || !name.trim()}>만들기</Button>
      <Button type="button" size="sm" variant="ghost" className="h-8 rounded-lg px-2.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground" onClick={onCancel}>취소</Button>
    </div>
  </form>;
}
function NewThreadForm({ busy, onSubmit, onCancel }: { busy: boolean; onSubmit: (input: CollabCreateThreadInput) => void; onCancel: () => void }) {
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  return <form className="flex flex-col gap-1.5 border-b border-border bg-muted/40 px-3 py-2.5" onSubmit={(e) => {
    e.preventDefault();
    if (!title.trim() || !body.trim() || busy) return;
    onSubmit({ title: title.trim(), body: body.trim() });
  }}>
    <input data-testid="thread-title-input" aria-label="스레드 제목" className={FIELD} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="스레드 제목" />
    <textarea data-testid="thread-body-input" aria-label="첫 메시지" className={cn(FIELD, "min-h-14 resize-y")} value={body} onChange={(e) => setBody(e.target.value)} placeholder="첫 메시지" />
    <div className="flex gap-1.5">
      <Button type="submit" data-testid="thread-create-submit" size="sm" className={PRIMARY_BTN} disabled={busy || !title.trim() || !body.trim()}>만들기</Button>
      <Button type="button" size="sm" variant="ghost" className="h-8 rounded-lg px-2.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground" onClick={onCancel}>취소</Button>
    </div>
  </form>;
}
function Composer({ threadId, agents, onSend }: { threadId: string; agents: AgentRef[]; onSend: (input: CollabPostMessageInput) => void }) {
  const key = draftStorageKey(threadId);
  const [body, setBody] = useState(() => readPaperworkStorageItem(key) ?? "");
  const [targetAgentId, setTargetAgentId] = useState("");
  const inputRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (body.trim()) writePaperworkStorageItem(key, body);
    else removePaperworkStorageItem(key);
  }, [body, key]);
  const mention = (name: string) => { setBody((d) => `${d}${d && !/\s$/.test(d) ? " " : ""}@${name} `); inputRef.current?.focus(); };
  const send = (actionKind: "message" | "user_steer") => {
    const trimmed = body.trim();
    if (!trimmed) return;
    onSend({ body: trimmed, actionKind, targetAgentId: targetAgentId || null });
    removePaperworkStorageItem(key); setBody(""); setTargetAgentId("");
  };
  return <div className="border-t border-border bg-muted/40 px-3 py-2.5">
    {agents.length > 0 && <div role="group" aria-label="에이전트 빠른 멘션" className="mb-2 flex flex-wrap gap-1.5">
      {agents.map((agent) => <Button key={agent.id} type="button" size="sm" variant="outline" data-mention-agent={agent.id} className="h-7 rounded-full border-border bg-card px-2 text-[11px] text-muted-foreground shadow-none hover:bg-accent hover:text-foreground" onClick={() => mention(agent.name)}>@{agent.name}</Button>)}
    </div>}
    <textarea ref={inputRef} data-testid="composer-input" aria-label="스레드 메시지 작성" aria-keyshortcuts="Control+Enter Meta+Enter" className={cn(FIELD, "min-h-16 resize-y")} value={body} onChange={(e) => setBody(e.target.value)} onKeyDown={(e) => {
      if (e.key !== "Enter" || !(e.metaKey || e.ctrlKey) || e.nativeEvent.isComposing) return;
      e.preventDefault();
      send("message");
    }} placeholder="@멘션으로 특정 에이전트 지정 또는 방향 수정 입력…" />
    <p className="mt-1 text-[10.5px] text-muted-foreground">Cmd/Ctrl+Enter로 전송 · Enter로 줄바꿈</p>
    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
      <select data-testid="composer-target" aria-label="대상 에이전트 지정" className="h-8 rounded-lg border border-input bg-card px-2 text-xs text-foreground outline-none transition-colors focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/35" value={targetAgentId} onChange={(e) => setTargetAgentId(e.target.value)}>
        <option value="">대상 없음</option>
        {agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
      </select>
      <div className="ml-auto flex gap-1.5">
        <Button type="button" data-testid="composer-send" size="sm" className={PRIMARY_BTN} disabled={!body.trim()} onClick={() => send("message")}><Send className="size-3.5" aria-hidden="true" />전송 (메시지)</Button>
        <Button type="button" data-testid="composer-steer" size="sm" variant="outline" className="h-8 rounded-lg border-border bg-card text-foreground hover:bg-accent" disabled={!body.trim()} onClick={() => send("user_steer")}><CornerDownRight className="size-3.5" aria-hidden="true" />즉시 방향 수정 (Steer)</Button>
      </div>
    </div>
  </div>;
}

export function CollabChannels() {
  const { selectedCompanyId: companyId } = useCompany();
  const queryClient = useQueryClient();
  const { channelId: routeChannelId } = useParams<{ channelId?: string }>();
  const [selectedChannelId, setSelectedChannelId] = useState<string | null>(null);
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [messageQuery, setMessageQuery] = useState("");
  const [showChannelForm, setShowChannelForm] = useState(false);
  const [showThreadForm, setShowThreadForm] = useState(false);
  const [showVoiceDrawer, setShowVoiceDrawer] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const agentsQuery = useQuery({ queryKey: queryKeys.agents.list(companyId ?? ""), queryFn: () => agentsApi.list(companyId!), enabled: !!companyId });
  const channelsQuery = useQuery({ queryKey: ["collab-channels", companyId], queryFn: () => collabChannelsApi.listChannels(companyId!), enabled: !!companyId });
  const channels = channelsQuery.data ?? [];
  const selectedChannel = channels.find((c) => c.id === selectedChannelId) ?? null;
  const threadsQuery = useQuery({ queryKey: ["collab-threads", companyId, selectedChannel?.id ?? ""], queryFn: () => collabChannelsApi.listThreads(companyId!, selectedChannel!.id), enabled: !!companyId && !!selectedChannel });
  const threads = threadsQuery.data ?? [];
  const selectedThread = threads.find((t) => t.id === selectedThreadId) ?? null;
  const messagesQuery = useQuery({ queryKey: ["collab-messages", companyId, selectedChannel?.id ?? "", selectedThread?.id ?? ""], queryFn: () => collabChannelsApi.listMessages(companyId!, selectedChannel!.id, selectedThread!.id), enabled: !!companyId && !!selectedChannel && !!selectedThread });
  const messages = messagesQuery.data ?? [];
  const agents: AgentRef[] = useMemo(() => (agentsQuery.data ?? []).map((a) => ({ id: a.id, name: a.name })), [agentsQuery.data]);
  const agentLabel = (id: string | null) => agents.find((a) => a.id === id)?.name ?? "에이전트";
  const authorLabel = (m: CollabMessage) => m.authorType === "user" ? "사람" : m.authorType === "system" ? "시스템" : agentLabel(m.authorId);
  const isHuddleThread = !!selectedThread && hasHuddleSeed(selectedThread, messages);
  const huddleQuery = useQuery({ queryKey: ["exception-huddle", companyId, selectedThread?.id ?? ""], queryFn: () => getExceptionHuddle(companyId!, selectedThread!.id), enabled: !!companyId && !!selectedThread && isHuddleThread });

  useEffect(() => {
    if (routeChannelId) { setSelectedChannelId(routeChannelId); return; }
    if (!selectedChannelId && channels.length > 0) setSelectedChannelId(channels[0]!.id);
  }, [routeChannelId, channels, selectedChannelId]);
  useEffect(() => {
    if (threads.length === 0) { if (selectedThreadId) setSelectedThreadId(null); return; }
    if (!threads.some((t) => t.id === selectedThreadId)) setSelectedThreadId(threads[0]!.id);
  }, [threads, selectedThreadId]);
  useEffect(() => { setMessageQuery(""); setShowVoiceDrawer(false); }, [selectedThreadId]);

  const trimmedMessageQuery = messageQuery.trim().toLowerCase();
  const filteredMessages = useMemo(() => {
    const indexed = messages.map((message, index) => ({ message, index }));
    if (!trimmedMessageQuery) return indexed;
    return indexed.filter(({ message }) =>
      `${message.body} ${authorLabel(message)} ${ACTION_BADGE[message.actionKind] ?? ""} ${message.targetAgentId ?? ""}`.toLowerCase().includes(trimmedMessageQuery),
    );
  }, [messages, trimmedMessageQuery, agents]);

  const invalidateThread = () => { void queryClient.invalidateQueries({ queryKey: ["collab-threads"] }); void queryClient.invalidateQueries({ queryKey: ["collab-messages"] }); };
  const runMutation = async (action: () => Promise<unknown>) => {
    try { await action(); setActionError(null); }
    catch { setActionError("요청이 실패했습니다. 잠시 후 다시 시도해 주세요."); }
  };
  const createChannelMutation = useMutation({ mutationFn: (input: CollabCreateChannelInput) => collabChannelsApi.createChannel(companyId!, input), onSuccess: () => { setShowChannelForm(false); void queryClient.invalidateQueries({ queryKey: ["collab-channels"] }); } });
  const createThreadMutation = useMutation({ mutationFn: ({ channelId, input }: { channelId: string; input: CollabCreateThreadInput }) => collabChannelsApi.createThread(companyId!, channelId, input), onSuccess: () => { setShowThreadForm(false); void queryClient.invalidateQueries({ queryKey: ["collab-threads"] }); } });
  const postMessageMutation = useMutation({ mutationFn: ({ threadId, input }: { threadId: string; input: CollabPostMessageInput }) => collabChannelsApi.postMessage(companyId!, selectedChannel!.id, threadId, input), onSuccess: invalidateThread });
  const resumeThreadMutation = useMutation({ mutationFn: ({ channelId, threadId }: { channelId: string; threadId: string }) => collabChannelsApi.resumeThread(companyId!, channelId, threadId), onSuccess: invalidateThread });
  const interruptThreadMutation = useMutation({ mutationFn: ({ channelId, threadId }: { channelId: string; threadId: string }) => collabChannelsApi.interruptThread(companyId!, channelId, threadId), onSuccess: invalidateThread });
  const decideHuddleMutation = useMutation({
    mutationFn: ({ threadId, actorAgentId, decision }: { threadId: string; actorAgentId: string; decision: ExceptionHuddleDecisionInput }) => decideExceptionHuddle(companyId!, threadId, { actorAgentId, decision }),
    onSuccess: (_r, { threadId }) => { void queryClient.invalidateQueries({ queryKey: ["exception-huddle", companyId, threadId] }); invalidateThread(); },
  });

  if (!companyId || channelsQuery.isLoading || agentsQuery.isLoading) return <main className="p-3">
    <h1 className="sr-only">채널 협업</h1>
    {!companyId ? <p role="status" aria-live="polite">회사를 선택하면 채널 협업을 볼 수 있습니다.</p> : <div role="status" aria-label="채널 협업 불러오는 중" aria-live="polite"><PageSkeleton /></div>}
  </main>;

  return <main aria-label="채널 협업" className="flex min-h-0 flex-1 flex-col gap-3 p-3 tabular-nums">
    <h1 className="sr-only">채널 협업</h1>
    {channelsQuery.error && <p role="alert" className="text-xs text-destructive">채널을 불러오지 못했습니다.</p>}
    {agentsQuery.error && <p role="alert" className="text-xs text-destructive">에이전트를 불러오지 못했습니다.</p>}
    {actionError && <p role="alert" className="text-xs text-destructive">{actionError}</p>}
    <div className="flex min-h-0 flex-1 flex-col gap-3 lg:flex-row">
      <section aria-label="채널 목록" className={cn(CARD, "flex w-full shrink-0 flex-col overflow-hidden lg:w-60")}>
        <header className={COLUMN_HEAD}>
          <h2 className="text-[13px] font-semibold tracking-tight text-foreground">Channels</h2>
          <Button type="button" size="sm" variant="ghost" data-testid="new-channel-toggle" className={GHOST_BTN} onClick={() => { setShowChannelForm((open) => !open); setActionError(null); }}><Plus className="size-3.5" aria-hidden="true" />새 채널</Button>
        </header>
        {showChannelForm && <NewChannelForm agents={agents} busy={createChannelMutation.isPending} onSubmit={(input) => void runMutation(() => createChannelMutation.mutateAsync(input))} onCancel={() => setShowChannelForm(false)} />}
        <ul className="flex flex-col gap-0.5 overflow-y-auto p-2">
          {channels.map((channel) => <li key={channel.id}>
            <button type="button" data-channel-row={channel.id} onClick={() => { setSelectedChannelId(channel.id); setSelectedThreadId(null); setShowThreadForm(false); }} className={cn("w-full rounded-lg border px-2.5 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", channel.id === selectedChannelId ? "border-primary/40 bg-primary/10 text-foreground" : "border-transparent text-muted-foreground hover:border-border hover:bg-accent/60 hover:text-foreground")}>
              <span className="block truncate text-[12.5px] font-medium"><span className="font-mono text-[11px] text-muted-foreground">#{channel.slug}</span> {channel.name}</span>
              <span className="mt-0.5 block truncate text-[10.5px] text-muted-foreground">{channel.memberAgentIds.length}명 · {channel.description ?? "설명 없음"}</span>
            </button>
          </li>)}
        </ul>
      </section>
      <section aria-label="스레드 목록" className={cn(CARD, "flex w-full shrink-0 flex-col overflow-hidden lg:w-72")}>
        <header className={COLUMN_HEAD}>
          <h2 className="text-[13px] font-semibold tracking-tight text-foreground">Threads</h2>
          <Button type="button" size="sm" variant="ghost" data-testid="new-thread-toggle" className={GHOST_BTN} disabled={!selectedChannel} onClick={() => { setShowThreadForm((open) => !open); setActionError(null); }}><Plus className="size-3.5" aria-hidden="true" />새 스레드</Button>
        </header>
        {showThreadForm && selectedChannel && <NewThreadForm busy={createThreadMutation.isPending} onSubmit={(input) => void runMutation(() => createThreadMutation.mutateAsync({ channelId: selectedChannel.id, input }))} onCancel={() => setShowThreadForm(false)} />}
        {threadsQuery.error ? <p role="alert" className="px-3 py-2 text-xs text-destructive">스레드를 불러오지 못했습니다.</p> : <ul className="flex flex-col gap-1 overflow-y-auto p-2">
          {threads.map((thread) => <li key={thread.id}>
            <button type="button" data-thread-row={thread.id} onClick={() => setSelectedThreadId(thread.id)} className={cn("w-full rounded-lg border px-2.5 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", thread.id === selectedThreadId ? "border-primary/40 bg-primary/10 text-foreground" : "border-border/70 bg-card/60 text-foreground hover:border-border hover:bg-accent/60")}>
              <span className="flex items-center gap-1.5">
                <StatusPill status={thread.status} />
                <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium">{thread.title}</span>
                <span data-testid="assignment-count" title={`할당 ${thread.assignmentCount}/${ASSIGNMENT_CAP}`} className={cn(PILL, thread.assignmentCount >= ASSIGNMENT_CAP ? "border-amber-500/25 bg-amber-500/10 text-amber-700 dark:border-amber-400/25 dark:text-amber-300" : "border-border bg-muted text-muted-foreground")}>{thread.assignmentCount}/{ASSIGNMENT_CAP}</span>
              </span>
              <span className="mt-1 block text-[10.5px] text-muted-foreground">답변 {thread.replyCount} · {thread.createdByActorType === "user" ? "사람 생성" : "에이전트 생성"}</span>
            </button>
          </li>)}
        </ul>}
      </section>
      <section aria-label="스레드 타임라인" className={cn(CARD, "flex min-w-0 flex-1 flex-col overflow-hidden")}>
        {channels.length === 0 && !channelsQuery.error ? <div className="flex flex-1 items-center justify-center p-8">
          <div className="max-w-md rounded-xl border border-border bg-muted/40 p-7 text-center">
            <MessageSquare aria-hidden="true" className="mx-auto mb-3 size-8 text-muted-foreground" />
            <h2 className="text-lg font-semibold tracking-tight text-foreground">Paperwork에서 팀 대화를 시작하세요</h2>
            <p className="mt-2 text-sm leading-relaxed text-muted-foreground">팀이나 에이전트와 대화할 채널을 만들어 보세요. 채널 이름을 정하고 함께할 에이전트를 선택하면 됩니다.</p>
            <p className="mt-2 text-sm leading-relaxed text-muted-foreground">채널 안에서 새 스레드(대화)를 열고, @멘션으로 에이전트에게 말을 걸어 보세요.</p>
            <Button type="button" className={cn("mt-5", PRIMARY_BTN)} data-testid="onboarding-create-channel" onClick={() => { setShowChannelForm(true); setActionError(null); }}><Plus className="size-4" aria-hidden="true" />첫 채널 만들기</Button>
          </div>
        </div> : !selectedThread ? <div className="flex flex-1 items-center justify-center p-8"><EmptyState icon={MessageSquare} message="왼쪽에서 스레드를 선택하면 타임라인이 열립니다." /></div> : <>
          <header className={cn(COLUMN_HEAD, "flex-wrap")}>
            <div className="flex min-w-0 items-center gap-2"><h2 className="min-w-0 truncate text-[13px] font-semibold tracking-tight text-foreground">{selectedThread.title}</h2><StatusPill status={selectedThread.status} /></div>
            <span className="flex items-center gap-2">
              <span className="text-[10.5px] text-muted-foreground">담당 {selectedThread.ownerAgentId ? agentLabel(selectedThread.ownerAgentId) : "미지정"} · 할당 {selectedThread.assignmentCount}/{ASSIGNMENT_CAP}</span>
              <Button type="button" data-testid="open-voice-call" size="sm" variant="outline" className="h-7 rounded-lg px-2 text-xs" onClick={() => setShowVoiceDrawer(true)}><PhoneCall className="size-3.5" aria-hidden="true" />음성 통화</Button>
              {(selectedThread.status === "open" || selectedThread.status === "waiting") && <Button type="button" data-testid="interrupt-thread" size="sm" variant="outline" className="h-7 rounded-lg px-2 text-xs" disabled={interruptThreadMutation.isPending} title="대기 중인 호출을 취소하고 스레드를 일시 중지합니다 (실행 중 작업은 유지)" onClick={() => void runMutation(() => interruptThreadMutation.mutateAsync({ channelId: selectedChannel!.id, threadId: selectedThread.id }))}>중단</Button>}
            </span>
          </header>
          {selectedThread.status === "paused" && <div data-testid="paused-banner" aria-live="polite" className="flex flex-wrap items-center gap-2 border-b border-amber-500/25 bg-amber-500/[0.08] px-3 py-2 dark:border-amber-400/25">
            <Pause className="size-3.5 shrink-0 text-amber-600 dark:text-amber-300" aria-hidden="true" />
            <span className="min-w-0 flex-1 text-xs text-amber-700 dark:text-amber-200">{selectedThread.assignmentCount >= ASSIGNMENT_CAP ? `할당 한도(${ASSIGNMENT_CAP})에 도달해 일시 중지되었습니다. 승인 후 계속 진행할 수 있습니다.` : "스레드가 일시 중지되었습니다(대기 중인 호출 취소됨, 실행 중 작업은 유지). 승인 후 계속 진행할 수 있습니다."}</span>
            <Button type="button" data-testid="resume-continue" size="sm" disabled={resumeThreadMutation.isPending} onClick={() => void runMutation(() => resumeThreadMutation.mutateAsync({ channelId: selectedChannel!.id, threadId: selectedThread.id }))}>승인 후 계속 (Continue)</Button>
          </div>}
          {isHuddleThread && <div className="border-b border-border bg-muted/30 px-2.5 py-2">
            {huddleQuery.isLoading ? <p role="status" aria-live="polite" className="text-xs text-muted-foreground">예외 허들 정보를 불러오는 중입니다.</p> : huddleQuery.error ? <p role="alert" className="text-xs text-destructive">예외 허들 정보를 불러오지 못했습니다.</p> : huddleQuery.data ? <ExceptionHuddleCard huddle={huddleCardModel(selectedThread.id, huddleQuery.data.huddle, agents)} canDecide isSubmitting={decideHuddleMutation.isPending} onDecide={(decision) => decideHuddleMutation.mutateAsync({ threadId: selectedThread.id, actorAgentId: huddleQuery.data.huddle.participants.ownerAgentId, decision }).then(() => undefined)} /> : null}
          </div>}
          <div className="flex items-center gap-2 border-b border-border bg-muted/25 px-3 py-1.5">
            <div className="relative flex-1">
              <Search aria-hidden="true" className="pointer-events-none absolute inset-y-0 left-2 my-auto size-3.5 text-muted-foreground" />
              <input type="search" data-testid="thread-message-search" aria-label="스레드 메시지 검색" value={messageQuery} onChange={(e) => setMessageQuery(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape" && !e.nativeEvent.isComposing && messageQuery) { e.preventDefault(); setMessageQuery(""); } }} placeholder="스레드 메시지 검색…" className="h-7 w-full rounded-md border border-input bg-background pl-7 pr-7 text-xs text-foreground placeholder:text-muted-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/35" />
              {messageQuery && <button type="button" data-testid="thread-message-search-clear" aria-label="검색어 지우기" onClick={() => setMessageQuery("")} className="absolute inset-y-0 right-1.5 my-auto flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"><X className="size-3" aria-hidden="true" /></button>}
            </div>
            {trimmedMessageQuery && <span role="status" aria-live="polite" data-testid="thread-message-match-count" className="font-mono text-[11px] tabular-nums text-muted-foreground">{filteredMessages.length}/{messages.length}</span>}
          </div>
          {messagesQuery.error && <p role="alert" className="px-3 py-2 text-xs text-destructive">메시지를 불러오지 못했습니다.</p>}
          <ul className="flex flex-1 flex-col gap-2 overflow-y-auto p-3">
            {trimmedMessageQuery && filteredMessages.length === 0 ? <li className="flex items-center justify-between gap-2 rounded-lg border border-border bg-card/80 px-3 py-2.5 text-xs text-muted-foreground">
              <span>일치하는 메시지가 없습니다.</span>
              <button type="button" data-testid="thread-message-empty-clear" onClick={() => setMessageQuery("")} className="rounded-md border border-border bg-background px-2 py-1 text-xs font-medium text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">검색 초기화</button>
            </li> : filteredMessages.map(({ message, index }) => {
              const answered = messages.slice(index + 1).some((m) => m.authorType === "user");
              return <MessageRow key={message.id} message={message} author={authorLabel(message)} onSelectChoice={(value) => void runMutation(() => postMessageMutation.mutateAsync({ threadId: selectedThread.id, input: { body: value, actionKind: "user_steer" } }))} disabled={postMessageMutation.isPending || selectedThread.status === "resolved" || selectedThread.status === "paused" || answered} />;
            })}
          </ul>
          <Composer key={selectedThread.id} threadId={selectedThread.id} agents={agents} onSend={(input) => void runMutation(() => postMessageMutation.mutateAsync({ threadId: selectedThread.id, input }))} />
        </>}
      </section>
    </div>
    {selectedChannel && selectedThread && <VoiceCallDrawer open={showVoiceDrawer} onOpenChange={setShowVoiceDrawer} companyId={companyId} channelId={selectedChannel.id} threadId={selectedThread.id} agentId={selectedThread.ownerAgentId} threadTitle={selectedThread.title} onSessionCompleted={invalidateThread} />}
  </main>;
}

export default CollabChannels;
