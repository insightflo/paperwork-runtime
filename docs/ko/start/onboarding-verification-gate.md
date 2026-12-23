---
title: 온보딩 검증 게이트
summary: 설치·온보딩 변경을 위한 무영향 격리 및 readiness 계약
---

온보딩 검증 게이트는 설치·온보딩 작업의 무영향(zero-impact) 경계입니다. 문서, CLI 진단, 읽기 전용 readiness 표면이 데이터베이스, control-plane 실행 엔진 또는 전역 UI 기반을 몰래 바꾸지 않고 발전할 수 있게 합니다.

이 페이지는 계약 문서입니다. 격리 스크립트가 저장소에서 강제하는 게이트입니다. HTTP readiness 엔드포인트와 `onboardingHints` health 필드는 구현과 리뷰가 같은 계약을 검증할 수 있도록 여기에 명시되어 있으며, 이 문서 자체가 API를 구현하지는 않습니다.

## 무영향 격리 게이트

다음 두 형태 중 하나로 게이트를 실행하세요:

```sh
pnpm check:onboarding-isolation
node scripts/check-onboarding-isolation-gate.mjs --mode onboarding --repo <worktree> --base origin/main
```

검사기 자체를 변경할 때는 `--self-test`를 사용하세요:

```sh
node scripts/check-onboarding-isolation-gate.mjs --self-test
```

게이트는 선택한 base를 현재 브랜치와 비교하고, 대상 워크트리의 staged·unstaged·untracked 파일도 함께 검사합니다. 온보딩 작업을 인계하기 전에는 통과 결과에 위반 0건이 보고되어야 합니다.

## 금지된 표면

`--mode onboarding`에서는 프로그램이 별도 배치로 명시 승인하지 않는 한 다음 표면이 금지됩니다:

| 표면 | 게이트가 막는 예시 |
|---------|------------------------------|
| 데이터베이스와 스키마 | `packages/db/src/migrations/**`, `packages/db/src/schema/**`, `packages/db/drizzle/**` |
| control plane / 실행 엔진 | workflow, heartbeat, mission, operator-decision, execution, agent-runtime 서비스 및 workflow/issue/mission/operator-decision/agent 라우트 |
| 전역 CSS | `ui/src/index.css` |
| Wave 10A/10B 소유권 중첩 | auth, instance settings, RBAC/access, metrics-health 문서, shell/navigation 및 해당 전용 테스트 파일 |
| 코드 줄 수 상한 회귀 | 새 파일 또는 1000줄 이하 `.ts`, `.tsx`, `.js`, `.mjs`, `.cjs` 파일이 1000줄을 초과하는 경우; 이미 1000줄을 초과한 레거시 파일은 더 커지면 안 됨 |

Markdown, JSON, YAML, `.env.example`, 셸 설치 스크립트는 문서화된 프로그램 승인 예외로서 코드 줄 수 상한 규칙의 적용 대상이 아닙니다. 이 예외가 금지 경로 수정을 허용하지는 않습니다.

게이트는 제품 동작을 증명하는 검사가 아니라 부정적 영향을 막는 검사입니다. 변경 내용에 맞는 targeted test, typecheck, public repository hygiene, runtime/API 검증과 함께 사용하세요.

## Readiness 엔드포인트 계약

`GET /api/health/onboarding-readiness`는 읽기 전용 인스턴스 진단 엔드포인트입니다. GET 요청에서 상태를 변경하거나, 자식 프로세스를 실행하거나, 호스트 CLI를 probing하거나, 시크릿을 노출해서는 안 됩니다.

권한 부여는 정확히 다음 actor 조건을 사용해야 합니다:

```ts
req.actor?.type === "board" && req.actor.isInstanceAdmin
```

이 조건을 raw `deploymentMode` 또는 `local_trusted` 검사로 바꾸지 마세요. 배포 모드는 환경 컨텍스트일 뿐 actor 권한의 증거가 아닙니다.

필수 상태 동작:

| 호출자 | 필수 결과 |
|--------|-----------------|
| 익명 호출자 | `401` |
| instance-admin 권한이 없는 board member, viewer 또는 pending 사용자 | `403` |
| agent API key 또는 agent JWT 호출자 | `local_trusted`에서도 `403` |
| instance-admin 권한이 있는 board actor | `200` |

키가 없는 로컬 board actor(`source === "local_implicit"`)는 별도 우회 경로가 아닙니다. 현재 auth middleware에서는 instance-admin 권한이 있는 board actor로 정규화되므로 같은 조건을 통해서만 통과합니다. agent 자격 증명은 `local_trusted`에서도 계속 금지됩니다.

응답에는 시크릿이 아닌 boolean, count, enum 형태 상태, origin 비교, 실행 가능한 복구 힌트가 포함될 수 있습니다. API key, 초대 토큰, raw SMTP 자격 증명, 세션 시크릿 또는 데이터베이스 연결 문자열은 포함해서는 안 됩니다. 개수와 힌트는 허용되지만 비밀값은 허용되지 않습니다.

## `GET /api/health` 온보딩 힌트

`GET /api/health`는 공개 health 엔드포인트로 유지됩니다. 온보딩 추가 항목은 하위 호환되는 additive 필드입니다:

```json
{
  "status": "ok",
  "onboardingHints": {
    "hasEmailDelivery": true,
    "hasSocialAuth": false
  }
}
```

계약 규칙:

- `onboardingHints.hasEmailDelivery`는 비밀번호 재설정 전달 경로가 구성되어 있는지 나타내는 boolean입니다. 외부 메일 프로바이더가 메시지를 실제로 수락했다는 증거는 아닙니다.
- `onboardingHints.hasSocialAuth`는 소셜 인증이 구성되어 있는지 나타내는 boolean입니다. 프로바이더 로그인이 성공한다는 증거는 아닙니다.
- 두 값은 모두 boolean이며, 비밀 자료가 아니라 구성 존재 여부만 공개하므로 안전하게 노출할 수 있습니다.
- 클라이언트는 이전 서버에서 필드가 없는 경우를 허용해야 합니다.
- 이 필드는 기존 `status`, `version`, deployment, compatibility 또는 다른 health payload 동작을 바꾸면 안 됩니다.

## 리뷰 체크리스트

온보딩 배치가 완료됐다고 보고하기 전에 다음을 검증하고 기록하세요:

1. `node scripts/check-onboarding-isolation-gate.mjs --mode onboarding --repo <worktree> --base origin/main`가 위반 0건으로 종료 코드 0을 반환합니다.
2. `node scripts/check-public-repo-hygiene.mjs`가 종료 코드 0을 반환합니다.
3. 대상 install/docs parity 테스트가 통과합니다.
4. CLI typecheck가 통과합니다.
5. readiness API가 변경 범위에 포함된다면 401/403/200 매트릭스와 시크릿이 없는 응답을 직접 테스트합니다.
6. `git diff --check`가 깨끗합니다.

격리 게이트가 초록색이라는 사실만으로는 제품 완성을 뜻하지 않습니다. 이 게이트는 배치가 승인된 무영향 경계 안에 머물렀다는 것만 증명합니다.
