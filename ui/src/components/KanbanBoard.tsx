import { useCallback, useMemo, useState } from "react";
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { sortableKeyboardCoordinates } from "@dnd-kit/sortable";
import type { Issue } from "@paperwork/shared";
import { useCompany } from "../context/CompanyContext";
import * as DialogContextModule from "../context/DialogContext";
import { KanbanCard, KanbanColumn } from "./KanbanColumnCard";

const boardStatuses = [
  "backlog",
  "todo",
  "in_progress",
  "in_review",
  "blocked",
  "done",
  "cancelled",
];

function isLegacyHeartbeatStatus(status: string): boolean {
  return status === "backlog" || status === "in_review";
}

function useKanbanCanWrite(): boolean {
  try {
    const company = useCompany();
    return company?.canWrite !== false;
  } catch {
    return true;
  }
}

function useKanbanDialog() {
  const optionalHook = Object.prototype.hasOwnProperty.call(
    DialogContextModule,
    "useOptionalDialog",
  )
    ? DialogContextModule.useOptionalDialog
    : null;
  if (optionalHook) {
    return optionalHook();
  }
  try {
    return DialogContextModule.useDialog();
  } catch {
    return null;
  }
}

interface Agent {
  id: string;
  name: string;
}

export interface KanbanBoardProps {
  issues: Issue[];
  agents?: Agent[];
  liveIssueIds?: Set<string>;
  projectId?: string;
  onUpdateIssue: (id: string, data: Record<string, unknown>) => void;
}

export function KanbanBoard({
  issues,
  agents,
  liveIssueIds,
  projectId,
  onUpdateIssue,
}: KanbanBoardProps) {
  const [activeId, setActiveId] = useState<string | null>(null);
  const canWrite = useKanbanCanWrite();
  const dialog = useKanbanDialog();

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const agentNameById = useMemo(() => {
    const byId = new Map<string, string>();
    for (const agent of agents ?? []) {
      if (!byId.has(agent.id)) byId.set(agent.id, agent.name);
    }
    return byId;
  }, [agents]);

  const columnIssues = useMemo(() => {
    const grouped: Record<string, Issue[]> = {};
    for (const status of boardStatuses) {
      grouped[status] = [];
    }
    for (const issue of issues) {
      if (grouped[issue.status]) {
        grouped[issue.status].push(issue);
      }
    }
    return grouped;
  }, [issues]);

  const visibleBoardStatuses = boardStatuses.filter(
    (status) => !isLegacyHeartbeatStatus(status) || (columnIssues[status]?.length ?? 0) > 0,
  );

  const activeIssue = useMemo(
    () => (activeId ? issues.find((i) => i.id === activeId) : null),
    [activeId, issues],
  );

  const handleQuickAdd = useCallback(
    (status: string) => {
      if (!canWrite) return;
      dialog?.openNewIssue(projectId ? { status, projectId } : { status });
    },
    [canWrite, dialog, projectId],
  );

  function handleDragStart(event: DragStartEvent) {
    if (!canWrite) return;
    setActiveId(event.active.id as string);
  }

  function handleDragEnd(event: DragEndEvent) {
    setActiveId(null);
    if (!canWrite) return;
    const { active, over } = event;
    if (!over) return;

    const issueId = active.id as string;
    const issue = issues.find((i) => i.id === issueId);
    if (!issue) return;

    let targetStatus: string | null = null;
    if (boardStatuses.includes(over.id as string)) {
      targetStatus = over.id as string;
    } else {
      const targetIssue = issues.find((i) => i.id === over.id);
      if (targetIssue) {
        targetStatus = targetIssue.status;
      }
    }

    if (targetStatus && targetStatus !== issue.status) {
      onUpdateIssue(issueId, { status: targetStatus });
    }
  }

  function handleDragOver(_event: DragOverEvent) {
    // Visual feedback is driven by column droppable isOver state.
  }

  return (
    <DndContext
      sensors={sensors}
      onDragStart={handleDragStart}
      onDragOver={handleDragOver}
      onDragEnd={handleDragEnd}
    >
      <div
        role="region"
        aria-label="Kanban board"
        className="-mx-2 flex snap-x snap-mandatory gap-3 overflow-x-auto scroll-px-2 px-2 pb-4 tabular-nums md:snap-none"
      >
        {visibleBoardStatuses.map((status) => (
          <KanbanColumn
            key={status}
            status={status}
            issues={columnIssues[status] ?? []}
            agentNameById={agentNameById}
            liveIssueIds={liveIssueIds}
            canWrite={canWrite}
            onUpdateIssue={onUpdateIssue}
            onQuickAdd={canWrite ? handleQuickAdd : undefined}
          />
        ))}
      </div>
      <DragOverlay>
        {activeIssue ? (
          <KanbanCard
            issue={activeIssue}
            agentNameById={agentNameById}
            isOverlay
            canWrite={false}
          />
        ) : null}
      </DragOverlay>
    </DndContext>
  );
}
