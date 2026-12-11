import { describe, expect, it } from "vitest";
import {
  BOT_APPROVAL_LABELS, BOT_CTA, BOT_DATA_SCOPE_LABELS, BOT_EMPTY_COPY, BOT_KIND_LABELS,
  BOT_SCOPE_LABELS, CAPABILITY_CATALOG, CAPABILITY_PRESETS, FOLDER_MODE_LABELS,
  LOCAL_TASK_PRESETS, formatCountLabel, formatOwnerSummary,
} from "./bot-copy";

const FORBIDDEN_DISPLAY_TOKENS = [
  "bot_channel_owner_approval", "tokenMintOk", "device.guide", "self_only",
  "(Rust 네이티브)", "Owner:", "approvals", "caps",
] as const;

function collectDisplayStrings(): string[] {
  return [
    ...Object.values(BOT_SCOPE_LABELS),
    ...Object.values(BOT_DATA_SCOPE_LABELS),
    ...Object.values(BOT_APPROVAL_LABELS),
    ...Object.values(FOLDER_MODE_LABELS),
    ...Object.values(BOT_KIND_LABELS),
    ...Object.values(CAPABILITY_PRESETS).flatMap((p) => [p.label, p.description]),
    ...CAPABILITY_CATALOG.flatMap((c) => [c.label, c.description]),
    ...Object.values(LOCAL_TASK_PRESETS).flatMap((p) => [p.label, p.description]),
    ...Object.values(BOT_CTA),
    ...Object.values(BOT_EMPTY_COPY),
    formatCountLabel(1, "승인"),
    formatCountLabel(3, "기능"),
    formatOwnerSummary("Maya", 2, "기능"),
    formatOwnerSummary(null, 0, "승인"),
  ];
}

describe("bot-copy canonical Korean vocabulary", () => {
  it("exports canonical scope, approval, folder mode, and kind label maps", () => {
    expect(BOT_SCOPE_LABELS).toEqual({ self_only: "내 작업만", team: "팀 전체", company: "회사 전체" });
    expect(BOT_APPROVAL_LABELS).toEqual({ required: "실행 전 승인 필요", auto: "자동 실행" });
    expect(FOLDER_MODE_LABELS).toEqual({ ro: "읽기 전용", rw: "읽기·쓰기 (주의)" });
    expect(BOT_KIND_LABELS.personal_terminal).toBe("개인 단말");
    expect(BOT_KIND_LABELS.worker_node).toBe("공용 실행 노드");
    expect(BOT_KIND_LABELS.telegram).toBe("텔레그램");
  });

  it("provides 3 capability presets, catalog entries, local task presets, and active-voice CTAs", () => {
    expect(Object.keys(CAPABILITY_PRESETS)).toEqual(["read_only", "team_collab", "approval_exec"]);
    expect(CAPABILITY_PRESETS.read_only.label).toBe("읽기 전용");
    expect(CAPABILITY_PRESETS.team_collab.label).toBe("팀 협업");
    expect(CAPABILITY_PRESETS.approval_exec.label).toBe("승인 기반 실행");
    expect(CAPABILITY_PRESETS.approval_exec.approvalRequired).toBe(true);
    expect(CAPABILITY_CATALOG.length).toBeGreaterThanOrEqual(6);
    for (const item of CAPABILITY_CATALOG) {
      expect(item.label.length).toBeGreaterThan(0);
      expect(item.description.length).toBeGreaterThan(0);
      expect(BOT_DATA_SCOPE_LABELS[item.dataScope]).toBeTruthy();
    }
    expect(LOCAL_TASK_PRESETS.list_dir.label).toBe("폴더 살펴보기");
    expect(LOCAL_TASK_PRESETS.read_file.label).toBe("파일 읽기");
    expect(LOCAL_TASK_PRESETS.shell_exec.label).toBe("명령 실행");
    expect(BOT_CTA).toMatchObject({
      saveChanges: "변경 저장", connectDevice: "기기 연결", disconnectDevice: "연결 해제",
      approve: "승인", reject: "거절", revokeBot: "봇 폐기",
    });
  });

  it("formats owner summaries and counts in natural Korean without raw English fragments", () => {
    expect(formatCountLabel(1, "승인")).toBe("승인 1건");
    expect(formatCountLabel(2, "기능")).toBe("기능 2개");
    expect(formatCountLabel(3, "단말")).toBe("단말 3대");
    expect(formatCountLabel(-4, "요청")).toBe("요청 0건");
    expect(formatOwnerSummary("Maya", 2, "기능")).toBe("담당 Maya · 기능 2개");
    expect(formatOwnerSummary("Ops")).toBe("담당 Ops");
    expect(formatOwnerSummary(null, 1, "승인")).toBe("담당자 미지정 · 승인 1건");
  });

  it("emits zero forbidden raw tokens across all display values", () => {
    const allDisplay = collectDisplayStrings().join("\n");
    for (const token of FORBIDDEN_DISPLAY_TOKENS) expect(allDisplay).not.toContain(token);
  });
});
