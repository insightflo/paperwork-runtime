// server/src/services/workflow/qa-review-intensity.ts
//
// [파일 목적] QA-REVIEW-INTENSITY — 스텝의 `reviewIntensity`(light/standard/strict)를
//   해석하고 QA 리뷰 범위/차단 기준 정책 섹션을 렌더하는 유일한 공통 원본.
//   qa-rubric.ts(루브릭)과 workflow-validation-recheck.ts(재검수 코멘트)가 같은 텍스트를
//   각자 복사하지 않고 이 모듈만 읽는다(정책 텍스트 단일 소스 계약).
// [Rework 1] 항상 차단 목록은 "Always blocking" 이름으로 모든 강도 섹션에 항상 전체로
//   한 번 출력되고 다른 문구는 그 이름으로만 참조한다(standard/strict 리뷰어도 목록을
//   본다). 항상 전수 리뷰 스텝은 축소 first review/re-review 문구 없이 전수 문구만 렌더한다.
// [Rework 2] 항상 전수 리뷰 스텝은 제목도 실제 리뷰("full review")로 표기하고 Blocking 줄까지
//   configured 강도가 아니라 strict 스코프를 그대로 쓴다(축소 차단 문구 모순 제거).
//   light 의 Blocking 줄은 Evidence floor 를 차단 목록에 명시해 모순을 없앤다.
// [규칙 8] 이 텍스트는 리뷰어 지침(표시용)이며 실행 권위가 아니다. 스텝 이름/설명 파싱
//   없이 구조화 필드(reviewIntensity/qaType/deliveryRole/deliveryVerification)만 읽는다.

import { isDeliveryReadbackStep } from "./delivery-verification-gate.js";

export type QaReviewIntensity = "light" | "standard" | "strict";

const QA_REVIEW_INTENSITIES: readonly QaReviewIntensity[] = ["light", "standard", "strict"];

export type QaReviewIntensityStep = {
  readonly id?: string;
  readonly qaType?: string;
  readonly deliveryRole?: "publication-verify";
  readonly deliveryVerification?: string;
  readonly reviewIntensity?: unknown;
};

/** 저장값이 알 수 없으면 "standard"로 해석한다(스키마는 저장 시점에 이미 거부). */
export function resolveQaReviewIntensity(step: QaReviewIntensityStep | null | undefined): QaReviewIntensity {
  const value = step?.reviewIntensity;
  return typeof value === "string" && (QA_REVIEW_INTENSITIES as readonly string[]).includes(value)
    ? (value as QaReviewIntensity)
    : "standard";
}

/**
 * 항상 전수 리뷰 스텝: delivery readback(qaType/deliveryRole/tool 선택) 또는
 * deliveryVerification "required". 이 스텝들은 reviewIntensity 로 범위가 좁혀지지 않는다.
 */
export function isAlwaysFullReviewQaStep(step: QaReviewIntensityStep | null | undefined): boolean {
  if (!step) return false;
  if (step.deliveryVerification === "required") return true;
  // isDeliveryReadbackStep 은 id 를 읽지 않는다 — 구조 타입만 맞춰 위임한다(도구 목록은
  // 이 호출 지점에 없으므로 artifact-role 판정은 qaType/deliveryRole 만 적용된다).
  return isDeliveryReadbackStep({
    id: step.id ?? "qa-review-intensity-probe",
    qaType: step.qaType,
    deliveryRole: step.deliveryRole,
  });
}

type IntensityScope = {
  readonly firstReview: string;
  readonly reReview: string;
  readonly blocking: string;
};

// [Rework 1] 다른 강도를 가리키는 이름("light blocking list")으로는 참조하지 않는다.
//   이 목록은 모든 강도 섹션에서 "Always blocking" 줄로 한 번 출력된다.
const ALWAYS_BLOCKING_LIST =
  "fabricated or contradicted facts or numbers (fabricated includes a claim unsupported by its declared sources), missing required items (omissions), wrong links, and internal path or secret exposure";

// 항상 전수 리뷰 스텝(delivery readback/deliveryVerification)에 적용하는 전수 문구.
//   이 스텝에는 축소 first review/re-review 문구를 렌더하지 않는다(모순 제거).
const FULL_FIRST_REVIEW = "run a full review of all criteria.";
const FULL_RE_REVIEW = "run the full review again — the full checklist, not a narrower scope.";

const INTENSITY_SCOPE: Record<QaReviewIntensity, IntensityScope> = {
  light: {
    firstReview: "cover key claims, numbers, omissions, links, and path or secret exposure.",
    reReview: "re-check the prior findings plus the parts the fix changed, judged against the Always blocking list.",
    // [Rework 2] "nothing else" 가 Evidence floor 를 배제하지 않도록 floor 를 명시한다.
    blocking: "only the Always blocking list and the Evidence floor below — nothing else blocks at light intensity.",
  },
  standard: {
    firstReview: "cover all criteria of this rubric for this step.",
    reReview: "re-check the prior findings plus the parts the fix touched.",
    blocking: "the Always blocking list plus any defect that prevents safe or useful use of the deliverable.",
  },
  strict: {
    firstReview: FULL_FIRST_REVIEW,
    reReview: FULL_RE_REVIEW,
    blocking: "any defect that prevents safe or useful use of the deliverable; ambiguous evidence for a required claim in scope also blocks.",
  },
};

/**
 * [정책 단일 원본] 모든 QA 스텝의 루브릭에 무조건(미션 goal 유무·검증 마커 유무와
 *   무관하게) 주입되는 리뷰 강도 정책 섹션. 다른 제네릭 문구(Outcome review standard,
 *   Verification Before Completion, Delivery Verification)보다 이 섹션이 우선한다.
 */
export function renderQaReviewIntensityPolicySection(step: QaReviewIntensityStep | null | undefined): string[] {
  const intensity = resolveQaReviewIntensity(step);
  const alwaysFull = isAlwaysFullReviewQaStep(step);
  // [Rework 2] 항상 전수 리뷰 스텝의 유효 스코프는 강도와 무관하게 strict(전수 리뷰 + strict
  //   차단 기준)이다. 제목은 configured 값이 아니라 실제 리뷰("full review")로 표기한다.
  const scope = INTENSITY_SCOPE[alwaysFull ? "strict" : intensity];
  return [
    `## QA review intensity: ${alwaysFull ? "full review" : intensity}`,
    "",
    "This section is the single common source for this step's review scope and severity. It governs over other generic wording in this rubric (for example the Outcome review standard, the Verification Before Completion section, and Delivery Verification text).",
    "A mission final gate or Delivery Verification criteria are always reviewed in full.",
    ...(alwaysFull
      ? [
          "This step is a delivery readback or delivery-verification step (`qaType: \"delivery\"`, `deliveryRole: \"publication-verify\"`, or `deliveryVerification: \"required\"`): it is reviewed in full every time — this overrides the step's reviewIntensity, so the First review and Re-review below are both full reviews and the Blocking line is the strict one.",
        ]
      : []),
    "",
    `- First review: ${scope.firstReview}`,
    `- Re-review: ${scope.reReview}`,
    `- Always blocking: ${ALWAYS_BLOCKING_LIST}.`,
    `- Blocking: ${scope.blocking}`,
    "- Report every finding from the first review at once; do not hold findings back for a later round.",
    "- A PASS verdict may note remaining nonblocking observations in `reason`; blocking defects belong in `findings`.",
    "- Read each file under review once, in sections. Within a single review (one first review or one re-review), do not re-read unchanged files or repeat identical probes; this limit does not carry over to a later re-review, which re-reads what the Re-review line above requires.",
    "- A newly seen defect outside the re-review scope is raised only if it is on the Always blocking list. Fabricated facts, omissions, and safety or exposure defects always block.",
    "",
    "Evidence floor: every required claim or delivery readback in this review's scope needs evidence; missing or unverifiable evidence blocks at every intensity. Strict additionally blocks on ambiguous evidence for a required claim in scope.",
    "How the generic gate text applies: The generic Verification Before Completion section alone does not require a full review. In that section, \"fresh evidence\" and \"every required claim\" refer to the claims in this review's scope; on a re-review, parts outside the scope rely on the previous review.",
    "",
  ];
}

/**
 * [재검수 코멘트/브리프용] 직전 REQUEST_CHANGES findings 이후의 이어지는 한 문장 범위
 *   지시. 정책 본문을 두 번째 복사하지 않는다 — 전체 정책은 루브릭 섹션이 원본이다.
 */
export function renderQaRecheckScopeDirective(step: QaReviewIntensityStep | null | undefined): string {
  if (isAlwaysFullReviewQaStep(step)) {
    return "then continue the full checklist (this step is always reviewed in full)";
  }
  switch (resolveQaReviewIntensity(step)) {
    case "light":
      // [Rework 2] 새로 발견한 Always blocking 결함은 재검수 범위 밖이어도 반드시 제기한다.
      return "then re-check only those findings and the parts the fix changed, judged against the QA rubric's Always blocking list; a newly seen defect on that list must still be raised";
    case "strict":
      return "then continue the full checklist";
    default:
      return "then re-check those findings plus the parts the fix touched; a newly seen defect on the QA rubric's Always blocking list must still be raised";
  }
}
