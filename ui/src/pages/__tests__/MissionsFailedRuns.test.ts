import { describe, expect, it } from "vitest";
import type { MissionListItem, MissionStatus } from "../../api/missions";
import {
  BUCKET_LABELS,
  RADAR_CHIPS,
  RADAR_PRIORITY,
  getMissionRadarBucket,
} from "../../components/missions/MissionFleetRadar";

function mission(id: string, status: MissionStatus): MissionListItem {
  return {
    id,
    companyId: "company-1",
    ownerAgentId: "agent-1",
    title: `Mission ${id}`,
    description: null,
    status,
    goalId: null,
    project: null,
    startedAt: null,
    completedAt: null,
    createdAt: new Date("2026-12-07T09:00:00.000Z"),
    updatedAt: new Date("2026-12-07T09:30:00.000Z"),
  };
}

describe("mission radar bucket contract", () => {
  it("separates cancelled missions from completed missions", () => {
    const noAttention = new Set<string>();

    expect(getMissionRadarBucket(mission("completed-mission", "completed"), noAttention)).toBe("done");
    expect(getMissionRadarBucket(mission("cancelled-mission", "cancelled"), noAttention)).toBe("cancelled");
  });

  it("preserves attention precedence and active/wait bucket mapping", () => {
    const attention = new Set(["cancelled-mission"]);

    expect(getMissionRadarBucket(mission("cancelled-mission", "cancelled"), attention)).toBe("need");
    expect(getMissionRadarBucket(mission("active-mission", "active"), new Set<string>())).toBe("run");
    expect(getMissionRadarBucket(mission("planning-mission", "planning"), new Set<string>())).toBe("wait");
    expect(getMissionRadarBucket(mission("paused-mission", "paused"), new Set<string>())).toBe("wait");
  });

  it("exposes the six-chip contract including 취소됨", () => {
    expect(RADAR_CHIPS.map((chip) => chip.key)).toEqual(["all", "need", "run", "wait", "done", "cancelled"]);
    expect(RADAR_CHIPS.find((chip) => chip.key === "cancelled")?.label).toBe("취소됨");
    expect(RADAR_PRIORITY).toEqual({ need: 0, run: 1, wait: 2, done: 3, cancelled: 4 });
    expect(BUCKET_LABELS.cancelled).toBe("취소됨");
  });

  it("uses semantic status palette classes without primary or raw hex on status chips", () => {
    const byKey = new Map(RADAR_CHIPS.map((chip) => [chip.key, chip]));

    expect(byKey.get("need")?.dotClass).toContain("bg-red-500");
    expect(byKey.get("run")?.dotClass).toContain("bg-cyan-500");
    expect(byKey.get("wait")?.dotClass).toContain("bg-amber-500");
    expect(byKey.get("done")?.dotClass).toContain("bg-emerald-500");
    expect(byKey.get("cancelled")?.dotClass).toContain("bg-muted-foreground");
    expect(byKey.get("cancelled")?.activeChipClass).toContain("border-border");

    for (const chip of RADAR_CHIPS.filter((item) => item.key !== "all")) {
      expect(chip.dotClass).not.toContain("bg-primary");
      expect(chip.activeChipClass).not.toContain("bg-primary");
      expect(chip.activeChipClass).not.toContain("text-primary");
      expect(chip.dotClass).not.toContain("#");
      expect(chip.activeChipClass).not.toContain("#");
    }
  });
});
