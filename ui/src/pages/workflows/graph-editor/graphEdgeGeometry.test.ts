import { describe, expect, it } from "vitest";
import type { WorkflowGraphEdge, WorkflowGraphModel, WorkflowGraphNode } from "../workflow-graph.js";
import {
  computeGraphEdgeLayouts,
  NODE_MIN_HEIGHT,
  NODE_WIDTH,
  resolveNodeHeight,
} from "./graphEdgeGeometry.js";

function makeNode(id: string, x: number, y: number, kind = "agent"): WorkflowGraphNode {
  return {
    id, label: id, kind, layer: 0, order: 0, x, y,
    step: { id, title: id, type: kind } as WorkflowGraphNode["step"],
    runStatus: { status: "idle", runtimeBadges: [] },
    advanced: { badges: [] }, testing: { badges: [] }, execution: { badges: [] },
    dataFlow: { badges: [] }, resources: { resourceRefs: [], secretRefs: [], badges: [] },
  } as unknown as WorkflowGraphNode;
}

function makeEdge(source: string, target: string, overrides: Partial<WorkflowGraphEdge> = {}): WorkflowGraphEdge {
  const whenSuffix = overrides.when ? `:${overrides.when}` : "";
  return {
    id: overrides.id ?? `${source}->${target}${whenSuffix}`,
    source, target,
    kind: overrides.kind ?? "normal",
    label: overrides.label ?? "",
    condition: overrides.condition ?? "",
    ...(overrides.when ? { when: overrides.when } : {}),
  };
}

function graphOf(nodes: WorkflowGraphNode[], edges: WorkflowGraphEdge[]): Pick<WorkflowGraphModel, "nodes" | "edges"> {
  return { nodes, edges };
}

describe("resolveNodeHeight", () => {
  it("uses measured height only when > 0 and falls back to 76 for 0, negative, or missing", () => {
    expect(resolveNodeHeight("a", { a: 120 })).toBe(120);
    expect(resolveNodeHeight("a", { a: 0 })).toBe(NODE_MIN_HEIGHT);
    expect(resolveNodeHeight("a", { a: -10 })).toBe(NODE_MIN_HEIGHT);
    expect(resolveNodeHeight("a", { a: Number.NaN })).toBe(NODE_MIN_HEIGHT);
    expect(resolveNodeHeight("missing", { a: 120 })).toBe(NODE_MIN_HEIGHT);
    expect(resolveNodeHeight("a")).toBe(NODE_MIN_HEIGHT);
  });
});

describe("computeGraphEdgeLayouts", () => {
  it("gives a single edge exact offset 0 centered at 0.5*h and sets forward removeX/removeY to midpoint", () => {
    const a = makeNode("a", 40, 100);
    const b = makeNode("b", 320, 200);
    const e = makeEdge("a", "b");
    const layouts = computeGraphEdgeLayouts(graphOf([a, b], [e]));
    const layout = layouts.get(e.id)!;

    expect(layout.isLoopback).toBe(false);
    expect(layout.startX).toBe(40 + NODE_WIDTH);
    expect(layout.startY).toBe(100 + 0.5 * NODE_MIN_HEIGHT);
    expect(layout.endX).toBe(320 - 8);
    expect(layout.endY).toBe(200 + 0.5 * NODE_MIN_HEIGHT);
    expect(layout.removeX).toBe((layout.startX + layout.endX) / 2);
    expect(layout.removeY).toBe((layout.startY + layout.endY) / 2);
  });

  it("spreads multi-out and multi-in ports ordered by opposite-node center Y", () => {
    const src = makeNode("src", 40, 140);
    const top = makeNode("top", 320, 20);
    const mid = makeNode("mid", 320, 140);
    const bot = makeNode("bot", 320, 260);
    const sink = makeNode("sink", 600, 140);
    const edges = [
      makeEdge("src", "bot"),
      makeEdge("src", "top"),
      makeEdge("src", "mid"),
      makeEdge("bot", "sink"),
      makeEdge("top", "sink"),
      makeEdge("mid", "sink"),
    ];
    const layouts = computeGraphEdgeLayouts(graphOf([src, top, mid, bot, sink], edges));

    const outTop = layouts.get("src->top")!;
    const outMid = layouts.get("src->mid")!;
    const outBot = layouts.get("src->bot")!;
    expect(outTop.startY).toBeLessThan(outMid.startY);
    expect(outMid.startY).toBeLessThan(outBot.startY);
    expect(outMid.startY).toBe(140 + 0.5 * NODE_MIN_HEIGHT);

    const inTop = layouts.get("top->sink")!;
    const inMid = layouts.get("mid->sink")!;
    const inBot = layouts.get("bot->sink")!;
    expect(inTop.endY).toBeLessThan(inMid.endY);
    expect(inMid.endY).toBeLessThan(inBot.endY);
    expect(inMid.endY).toBe(140 + 0.5 * NODE_MIN_HEIGHT);
  });

  it("keeps IF condition_true and condition_false port bands non-overlapping", () => {
    const gate = makeNode("gate", 40, 100, "if");
    const targets = [0, 1, 2, 3, 4, 5].map((i) => makeNode(`t${i}`, 320, i * 60));
    const edges = [
      ...targets.slice(0, 3).map((t) => makeEdge("gate", t.id, { kind: "conditional", when: "condition_true" })),
      ...targets.slice(3).map((t) => makeEdge("gate", t.id, { kind: "conditional", when: "condition_false" })),
    ];
    const layouts = computeGraphEdgeLayouts(graphOf([gate, ...targets], edges), {
      measuredHeights: { gate: 100 },
    });
    const trueYs = edges.slice(0, 3).map((e) => layouts.get(e.id)!.startY);
    const falseYs = edges.slice(3).map((e) => layouts.get(e.id)!.startY);

    expect(Math.max(...trueYs)).toBeLessThan(Math.min(...falseYs));
    expect(trueYs[1]).toBeCloseTo(100 + 0.32 * 100, 3);
    expect(falseYs[1]).toBeCloseTo(100 + 0.70 * 100, 3);
  });

  it("aligns ports to dynamic measuredHeights and ignores 0 (jsdom fallback)", () => {
    const a = makeNode("a", 40, 50);
    const b = makeNode("b", 320, 50);
    const e = makeEdge("a", "b");
    const dynamic = computeGraphEdgeLayouts(graphOf([a, b], [e]), {
      measuredHeights: { a: 140, b: 0 },
    }).get(e.id)!;

    expect(dynamic.startY).toBe(50 + 70);
    expect(dynamic.endY).toBe(50 + NODE_MIN_HEIGHT / 2);
  });

  it("generates rounded elbow (Q) by default and tangent bezier (C) when routeStyle is bezier", () => {
    const a = makeNode("a", 40, 40);
    const b = makeNode("b", 320, 180);
    const e = makeEdge("a", "b");
    const elbow = computeGraphEdgeLayouts(graphOf([a, b], [e]), { routeStyle: "elbow" }).get(e.id)!;
    const bezier = computeGraphEdgeLayouts(graphOf([a, b], [e]), { routeStyle: "bezier" }).get(e.id)!;

    expect(elbow.path).toContain(" Q ");
    expect(elbow.path).not.toContain(" C ");
    expect(bezier.path).toContain(" C ");
    expect(bezier.path).not.toContain(" Q ");
  });

  it("routes backward and early-stop edges via staggered loopback lanes with ceiling >= 12 and remove at label", () => {
    const a = makeNode("a", 40, 10);
    const b = makeNode("b", 320, 10);
    const c = makeNode("c", 560, 10);
    const back = makeEdge("b", "a");
    const earlyStop = makeEdge("a", "c", { kind: "early-stop", label: "rework" });
    const layouts = computeGraphEdgeLayouts(graphOf([a, b, c], [back, earlyStop]));

    for (const edge of [back, earlyStop]) {
      const layout = layouts.get(edge.id)!;
      expect(layout.isLoopback).toBe(true);
      expect(layout.path).toContain(" C ");
      expect(layout.removeX).toBe(layout.labelX);
      expect(layout.removeY).toBe(layout.labelY);
      expect(layout.labelY).toBeGreaterThanOrEqual(12);
      const controlYs = [...layout.path.matchAll(/C [-\d.]+,([-\d.]+) [-\d.]+,([-\d.]+)/g)]
        .flatMap((m) => [Number(m[1]), Number(m[2])]);
      expect(controlYs.length).toBe(2);
      for (const y of controlYs) expect(y).toBeGreaterThanOrEqual(12);
    }

    const lowA = makeNode("la", 40, 240);
    const lowB = makeNode("lb", 320, 240);
    const low1 = makeEdge("lb", "la", { id: "lb->la:1" });
    const low2 = makeEdge("lb", "la", { id: "lb->la:2" });
    const staggered = computeGraphEdgeLayouts(graphOf([lowA, lowB], [low1, low2]));
    expect(staggered.get(low2.id)!.labelY).toBeLessThan(staggered.get(low1.id)!.labelY);
  });
});
