---
title: 어댑터 개요
summary: 어댑터가 무엇이며, 에이전트를 papercompany에 연결하는 방식
---

어댑터는 papercompany의 오케스트레이션 계층과 에이전트 런타임 사이의 다리 역할을 합니다. 각 어댑터는 특정 유형의 AI 에이전트를 호출하고 그 결과를 캡처하는 방법을 알고 있습니다.

## 어댑터의 동작 방식

하트비트가 발생하면 papercompany는:

1. 에이전트의 `adapterType`과 `adapterConfig`를 조회합니다.
2. `server/src/adapters/registry.ts`에서 타입을 해석합니다.
3. 실행 컨텍스트와 함께 어댑터의 `execute()` 함수를 호출합니다.
4. 어댑터가 에이전트 런타임을 실행(spawn)하거나 호출합니다.
5. 어댑터가 stdout을 캡처하고 사용량/비용 데이터를 파싱한 뒤 구조화된 결과를 반환합니다.

서버 레지스트리가 권위 있는 실행 표면입니다. UI 라벨, 레거시 상수, 오래된 문서 페이지만으로는 어댑터가 실행 가능하다고 판단할 수 없습니다.

## 활성 기본 제공 어댑터

다음 어댑터 타입은 현재 서버 레지스트리의 활성 기본 제공 어댑터입니다:

| 어댑터 | 타입 키 | 설명 |
|---------|----------|-------------|
| [Claude Local](/ko/adapters/claude-local) | `claude_local` | Claude Code CLI를 로컬에서 실행 |
| [Codex Local](/ko/adapters/codex-local) | `codex_local` | OpenAI Codex CLI를 로컬에서 실행 |
| [Pi Local](/ko/adapters/pi-local) | `pi_local` | Pi CLI를 로컬에서 실행 |
| [Command Code Local](/ko/adapters/commandcode-local) | `commandcode_local` | Command Code CLI를 로컬에서 실행 |
| Devin Local | `devin_local` | Devin CLI를 비대화형 print 모드로 로컬 실행 |
| [Process](/ko/adapters/process) | `process` | 임의의 셸 명령 실행 |
| [HTTP](/ko/adapters/http) | `http` | 외부 에이전트로 webhook 전송 |

## 폐기된 호환 어댑터

다음 타입 키는 기존 에이전트가 정의되지 않은 동작 대신 명시적인 마이그레이션 오류를 반환하도록, fail-closed tombstone으로만 등록되어 있습니다. 새 에이전트에는 사용하지 마세요:

| 타입 키 | 현재 동작 | 마이그레이션 방향 |
|----------|------------------|---------------------|
| `acpx_local` | 실행과 환경 테스트가 `acpx_local_retired`로 실패 | `adapterConfig.engine="acp"`와 함께 `claude_local` 또는 `codex_local` 사용 |
| `hermes_local` | 실행과 환경 테스트가 `hermes_local_retired`로 실패 | Paperwork 런타임 또는 `codex_local`, `claude_local`, `pi_local`, `commandcode_local` 사용 |

## 업스트림 전용 또는 제거된 어댑터 페이지

다음 이름은 과거 문서, 공유 호환 상수, 테스트 또는 업스트림에서 유래한 자료에는 남아 있지만, 현재 레지스트리의 **활성 서버 기본 제공 어댑터가 아닙니다**. 새 에이전트에서 선택 가능한 어댑터처럼 안내해서는 안 됩니다:

- `gemini_local`
- `cursor`
- `antigravity_local`
- `opencode_local`
- `openclaw_gateway`

이 문서 페이지들은 과거/업스트림 참고 자료로만 보존됩니다. 새 로컬 코딩 에이전트는 위의 활성 기본 제공 어댑터 중 하나를 선택하고, 업무를 할당하기 전에 **Test environment**로 확인하세요.

## 어댑터 아키텍처

Claude, Codex, Pi, Command Code 같은 완전한 로컬 어댑터 패키지는 다음 패키지 구조를 공유합니다:

```
packages/adapters/<name>/
  src/
    index.ts            # Shared metadata (type, label, models)
    server/
      execute.ts        # Core execution logic
      parse.ts          # Output parsing
      test.ts           # Environment diagnostics
    ui/
      parse-stdout.ts   # Stdout -> transcript entries for run viewer
      build-config.ts   # Form values -> adapterConfig JSON
    cli/
      format-event.ts   # Terminal output for heartbeat-run log streaming
```

`process`, `http`, `devin_local`은 `server/src/adapters/` 아래의 서버 기본 제공 어댑터이므로 같은 패키지 경로를 반드시 사용하지는 않지만, 동일한 서버 어댑터 계약을 구현합니다.

어댑터 기능을 소비하는 레지스트리는 세 가지입니다:

| 레지스트리 | 역할 |
|----------|-------------|
| **서버(Server)** | 에이전트 실행, 결과 캡처, 환경 검사 |
| **UI** | 런 트랜스크립트 렌더링, 어댑터 설정 폼 제공 |
| **CLI** | 실시간 heartbeat-run 로그의 터미널 출력 포맷 |

## 어댑터 선택하기

- **코딩 에이전트가 필요한가요?** `claude_local`, `codex_local`, `pi_local`, `commandcode_local`, `devin_local`을 사용하세요.
- **스크립트나 명령을 실행해야 하나요?** `process`를 사용하세요.
- **외부 서비스를 호출해야 하나요?** `http`를 사용하세요.
- **커스텀이 필요한가요?** [자체 어댑터 만들기](/ko/adapters/creating-an-adapter) 문서를 참고하세요.
