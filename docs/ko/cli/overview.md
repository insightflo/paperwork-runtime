---
title: CLI 개요
summary: CLI 설치 및 설정
---

papercompany CLI는 인스턴스 설정, 진단, 컨트롤 플레인 운영을 처리합니다.

## 설치 및 실행 모드(Installation & Execution Modes)

### 공개 CLI — 호스트 인스턴스 실행

저장소를 클론하지 않고 Paperwork를 설치하거나 운영하려면 공개 패키지를 사용하세요:

```sh
npx @paperwork/cli onboard --yes
npx @paperwork/cli run
npx @paperwork/cli doctor --json
```

- **Node.js 24.x 이상**이 필요합니다.
- `@paperwork/cli`는 표준 `paperwork` 명령을 제공하며, `paperclipai`는 레거시 호환 별칭으로 남아 있습니다.
- Quickstart 온보딩은 `PORT`나 저장된 설정이 없는 한 기본적으로 `3100` 포트를 사용합니다.

### 저장소 로컬 CLI — 소스 체크아웃에서 개발

저장소 로컬 형태는 클론한 `paperwork-runtime` 저장소 안에서만 사용하세요:

```sh
pnpm install
pnpm paperwork --help
pnpm paperwork run
```

- **Node.js 24.x 이상**과 **pnpm 9.15+**가 필요합니다.
- 공개 패키지가 아니라 체크아웃한 소스 트리에서 CLI를 실행합니다.
- 저장소 개발 서버는 `PORT`가 설정되지 않으면 보통 `3200` 포트를 사용합니다.

아래 예시는 저장소 로컬 `pnpm paperwork` 형태를 사용합니다. 공개 CLI를 사용할 때는 `pnpm paperwork`를 `npx @paperwork/cli`로 바꾸세요.

## 사용법

```sh
pnpm paperwork --help
```

## 클라이언트 옵션

컨트롤 플레인(클라이언트) 명령 — issues, agents, approvals, activity, dashboard, company, plugin, auth — 은 다음 옵션을 지원합니다:

| 플래그 | 설명 |
|------|-------------|
| `-C, --company-id <id>` | 회사 ID(회사 범위 명령에 필수) |
| `--api-base <url>` | API base URL |
| `--api-key <token>` | API 인증 토큰 |
| `--context <path>` | 컨텍스트 파일 경로 |
| `--profile <name>` | 컨텍스트 프로필 이름 |
| `--json` | JSON으로 출력 |

설정 명령(`onboard`, `doctor`, `env`, `configure`, `run`, `db:backup`)은 **이 옵션들을 지원하지 않습니다** — 대신 `-c/--config`와 `-d/--data-dir`을 사용합니다.

깨끗한 로컬 인스턴스를 원한다면 실행하는 명령에 `--data-dir`을 전달하세요:

```sh
pnpm paperwork run --data-dir ./tmp/paperwork-dev
```

## 컨텍스트 프로필

플래그를 반복하지 않도록 기본값을 저장하세요:

```sh
# Set defaults
pnpm paperwork context set --api-base http://localhost:3200 --company-id <id>

# View current context
pnpm paperwork context show

# List profiles
pnpm paperwork context list

# Switch profile
pnpm paperwork context use default

# Set a profile
pnpm paperwork context set --profile ops --api-base http://localhost:3200

# JSON output
pnpm paperwork context list --json
```

컨텍스트에 시크릿을 저장하지 않으려면 env var 참조를 사용하세요:

```sh
pnpm paperwork context set --api-key-env-var-name PAPERCLIP_API_KEY
export PAPERCLIP_API_KEY=...
```

컨텍스트는 기본적으로 `~/.paperclip/context.json`에 저장됩니다. 표준 재정의 변수는 `PAPERWORK_HOME`이며, 레거시 `PAPERCLIP_HOME` fallback도 호환을 위해 계속 허용됩니다.

## 명령 범주

CLI에는 두 가지 범주가 있습니다:

1. **[설정 명령](/ko/cli/setup-commands)** — 인스턴스 부트스트랩, 진단, 설정
2. **[컨트롤 플레인 명령](/ko/cli/control-plane-commands)** — issues, agents, approvals, activity
