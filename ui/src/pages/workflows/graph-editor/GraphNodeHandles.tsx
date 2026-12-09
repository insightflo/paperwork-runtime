import { useState, type CSSProperties, type JSX, type MouseEvent, type PointerEvent } from "react";
import type { PendingWorkflowConnection } from "../workflow-control-nodes.js";
import { graphNodeInputHandleStyle, graphNodeOutputHandleStyle } from "./graphStyles.js";

type HandleStep = { id: string; type?: string };

function hitShellStyle(side: "left" | "right", top: string): CSSProperties {
  return {
    position: "absolute", top, [side]: "-12px", width: "24px", height: "24px",
    transform: "translateY(-50%)", display: "inline-flex", alignItems: "center", justifyContent: "center",
    background: "transparent", cursor: "crosshair", zIndex: 4,
  };
}

function anchorDotStyle(
  base: CSSProperties,
  emphasized: boolean,
  toneVar: string,
  overrideBg?: string,
): CSSProperties {
  const size = emphasized ? "13px" : "10px";
  return {
    ...base,
    position: "static", top: undefined, left: undefined, right: undefined, transform: "none",
    display: "block", pointerEvents: "none", width: size, height: size,
    background: overrideBg ?? base.background,
    boxShadow: emphasized ? `0 0 0 4px color-mix(in srgb, ${toneVar} 28%, transparent)` : base.boxShadow,
    transition: "width 120ms ease, height 120ms ease, box-shadow 120ms ease",
  };
}

function stopPointerEvent(event: PointerEvent<HTMLElement> | MouseEvent<HTMLElement>): void {
  event.preventDefault();
  event.stopPropagation();
}

export function GraphNodeHandles({
  step,
  pendingConnection,
  beginEdgeConnection,
  completeEdgeConnection,
}: {
  step: HandleStep;
  pendingConnection: PendingWorkflowConnection | null;
  beginEdgeConnection: (event: PointerEvent<HTMLElement>, connection: PendingWorkflowConnection) => void;
  completeEdgeConnection: (event: PointerEvent<HTMLElement> | MouseEvent<HTMLElement>, targetId: string) => void;
}): JSX.Element {
  const [hoveredHandle, setHoveredHandle] = useState<string | null>(null);
  const canReceive = Boolean(pendingConnection && pendingConnection.sourceStepId !== step.id);
  const inputEmphasized = canReceive || hoveredHandle === "input";
  const clearHover = (key: string) => setHoveredHandle((current) => (current === key ? null : current));

  const output = (when: PendingWorkflowConnection["when"], label: string, top = "50%") => {
    const key = `output:${when}`;
    const isActiveSource = pendingConnection?.sourceStepId === step.id && pendingConnection.when === when;
    const emphasized = isActiveSource || hoveredHandle === key;
    const overrideBg = when === "condition_false" ? "var(--pw-token-warning)"
      : when === "condition_true" ? "var(--pw-token-success)" : undefined;
    const toneVar = when === "condition_false" ? "var(--pw-token-warning)"
      : when === "condition_true" || isActiveSource ? "var(--pw-token-success)" : "var(--pw-token-accent)";

    return (
      <span key={when}>
        <span
          data-graph-handle="true"
          data-graph-handle-kind="output"
          data-graph-handle-id={when}
          data-step-id={step.id}
          aria-label={`Start ${label} from ${step.id}`}
          title={`Start ${label} from ${step.id}`}
          style={hitShellStyle("right", top)}
          onPointerEnter={() => setHoveredHandle(key)}
          onPointerLeave={() => clearHover(key)}
          onPointerDown={(event) => beginEdgeConnection(event, { sourceStepId: step.id, when })}
          onPointerUp={stopPointerEvent}
          onClick={stopPointerEvent}
        >
          <span
            aria-hidden="true"
            style={anchorDotStyle(graphNodeOutputHandleStyle(isActiveSource), emphasized, toneVar, overrideBg)}
          />
        </span>
        {step.type === "if" ? (
          <span
            aria-hidden="true"
            style={{
              position: "absolute", right: "10px", top, transform: "translateY(-50%)",
              color: when === "condition_true" ? "var(--pw-token-success)" : "var(--pw-token-warning)",
              fontSize: "9px", fontWeight: 800, textTransform: "uppercase", pointerEvents: "none",
            }}
          >
            {label}
          </span>
        ) : null}
      </span>
    );
  };

  return (
    <>
      <span
        data-graph-handle="true"
        data-graph-handle-kind="input"
        data-graph-handle-id="input"
        data-step-id={step.id}
        aria-label={pendingConnection ? `Connect to ${step.id}` : `Input for ${step.id}`}
        title={pendingConnection ? `Connect to ${step.id}` : `Input: ${step.id}`}
        style={hitShellStyle("left", "50%")}
        onPointerEnter={() => setHoveredHandle("input")}
        onPointerLeave={() => clearHover("input")}
        onPointerDown={stopPointerEvent}
        onPointerUp={(event) => completeEdgeConnection(event, step.id)}
        onClick={(event) => completeEdgeConnection(event, step.id)}
      >
        <span
          aria-hidden="true"
          style={anchorDotStyle(graphNodeInputHandleStyle(inputEmphasized), inputEmphasized, "var(--pw-token-success)")}
        />
      </span>
      {step.type === "complete" ? null : step.type === "if" ? (
        <>
          {output("condition_true", "true branch", "32%")}
          {output("condition_false", "false branch", "70%")}
        </>
      ) : output("success", "relationship")}
    </>
  );
}
