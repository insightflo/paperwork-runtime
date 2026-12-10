---
title: 설치 문제 해결
summary: 흔한 설치·온보딩 차단 문제를 해결하는 방법
---

이 가이드는 첫 papercompany 실행을 막는 가장 흔한 설치·온보딩 차단 문제 8가지를 다룹니다. 아래에서는 공개 CLI 형태를 사용합니다. 클론한 저장소 안에서는 `npx @paperwork/cli`를 `pnpm paperwork`로 바꾸세요.

## 1. Node.js가 24보다 오래됨

**증상:** CLI가 `Unsupported Node.js`와 함께 종료되거나 Node.js 24.x가 필요하다고 표시합니다.

**해결:**

```sh
nvm install 24
nvm use 24
node --version
```

`npx @paperwork/cli`와 저장소 개발 모두에 Node.js 24.x를 사용하세요. 그다음 다시 실행합니다:

```sh
npx @paperwork/cli onboard --yes
```

`nvm`을 사용하지 않는다면 플랫폼 패키지 관리자로 Node.js 24.x를 설치하고 새 셸을 연 뒤 다시 시도하세요.

## 2. 오래된 `.env`의 `DATABASE_URL`이 임베디드 Postgres를 우회함

**증상:** 로컬 시작이 외부 PostgreSQL 데이터베이스를 요구하거나, 연결에 실패하거나, 별도 설정이 필요 없는 임베디드 데이터베이스를 무시합니다.

**원인:** 저장소 또는 배포 `.env`에 비어 있지 않은 `DATABASE_URL`이 있습니다. 이 변수가 설정되면 papercompany는 의도적으로 임베디드 Postgres 대신 외부 Postgres를 사용합니다.

**해결:** 파일을 백업한 뒤 임베디드 모드에서는 변수를 비우거나, 외부 모드에서는 올바른 값으로 고치세요:

```sh
cp .env .env.backup
# .env를 편집해 DATABASE_URL을 주석 처리하거나 올바른 외부 Postgres URL로 설정합니다.
```

별도 설정이 없는 로컬 경로에서는 `DATABASE_URL`을 비워 두거나 아예 없애세요. 소스 체크아웃이 있다면 preflight를 다시 실행합니다:

```sh
node scripts/quickstart-preflight.mjs
```

## 3. 3100 포트가 이미 사용 중임

**증상:** 온보딩 또는 시작 과정에서 서버 포트가 사용 중이라고 보고됩니다.

**해결:** 어떤 프로세스가 포트를 사용하는지 확인합니다:

```sh
lsof -i :3100
```

오래된 papercompany 서버라면 해당 프로세스를 종료하세요. 그렇지 않다면 다른 포트를 선택하고 브라우저 URL도 같은 값에 맞춥니다:

```sh
PORT=3101 npx @paperwork/cli onboard --yes
```

Docker Compose에서는 `.env`에 두 값을 함께 설정하세요:

```sh
PAPERWORK_PORT=3101
PAPERWORK_PUBLIC_URL=http://localhost:3101
```

컨테이너 내부 포트는 `3100`으로 유지되고, 호스트 포트만 바뀝니다.

## 4. `BETTER_AUTH_SECRET`이 없음

**증상:** Compose가 fail-closed로 시작하지 않거나, authenticated 모드에서 `BETTER_AUTH_SECRET`이 필요하다고 보고합니다.

**소스 체크아웃에서의 해결:** 새 시크릿이 들어 있는 mode-600 `.env`를 생성합니다:

```sh
node scripts/generate-env.mjs --yes
```

**수동 배포에서의 해결:** 32바이트 hex 시크릿을 만들어 서비스 환경에 설정합니다:

```sh
openssl rand -hex 32
```

생성된 값을 `BETTER_AUTH_SECRET`으로 설정하세요. `.env` 파일을 커밋하거나 시크릿을 공유 로그에 출력하지 마세요.

## 5. 리버스 프록시 URL과 `PAPERWORK_PUBLIC_URL`이 다름

**증상:** 로그인 링크, 초대 링크 또는 OAuth 콜백이 `localhost`, 잘못된 포트 또는 plain HTTP를 가리키는데, 사용자는 다른 URL로 서버에 접속합니다.

**해결:** 사용자가 실제로 여는 외부 origin을 스킴과 필요한 포트까지 포함해 `PAPERWORK_PUBLIC_URL`에 정확히 설정합니다:

```sh
PAPERWORK_PUBLIC_URL=https://paperwork.example.com
```

CLI가 관리하는 authenticated 배포에서는 `paperwork configure --section server`를 실행하고 같은 public base URL을 입력하세요. 값을 바꾼 뒤 서버를 다시 시작합니다. 프로바이더 콜백도 같은 origin 아래에 등록하세요(예: `${PAPERWORK_PUBLIC_URL}/api/auth/callback/google`).

## 6. 호스트 AI CLI가 없거나 로그인되어 있지 않음

**증상:** 로컬 어댑터의 **Test environment**가 실패하거나, 첫 에이전트 실행에서 명령 또는 로그인이 없다고 보고합니다.

**해결:** 선택한 어댑터에 맞는 호스트 CLI를 설치하고 인증한 뒤 **Test environment**를 다시 실행하세요:

| 어댑터 | 설치 | 로그인 / 확인 |
|---------|---------|----------------|
| Claude (`claude_local`) | `curl -fsSL https://claude.ai/install.sh \| bash` | `claude auth login`(이전 버전에서는 `claude login`) |
| Codex (`codex_local`) | `npm install -g @openai/codex` | `codex login` |
| Pi (`pi_local`) | `curl -fsSL https://pi.dev/install.sh \| sh` | `pi auth login <provider>` 후 `pi auth check --provider <provider>` |
| Devin (`devin_local`) | `curl -fsSL https://cli.devin.ai/install.sh \| bash` | `devin auth login` 후 `devin doctor` |

papercompany는 벤더 계정을 함께 제공하지 않습니다. 서버 호스트는 설정된 어댑터 사용자와 같은 비대화형 CLI를 실행할 수 있어야 합니다.

## 7. 비밀번호 재설정 메일이 오지 않음

**증상:** 비밀번호 재설정은 접수된 것처럼 보이지만 메일이 도착하지 않습니다.

**해결:** 필수 값 두 개를 함께 설정해 SMTP를 구성하고 서버를 다시 시작합니다:

```sh
PAPERWORK_SMTP_HOST=smtp.example.com
PAPERWORK_SMTP_FROM=reset@example.com
```

프로바이더가 요구하면 선택 값도 추가하세요:

```sh
PAPERWORK_SMTP_PORT=587
PAPERWORK_SMTP_SECURE=false
PAPERWORK_SMTP_USER=<smtp-user>
PAPERWORK_SMTP_PASS=<smtp-password>
```

SMTP 비밀은 배포 시크릿 저장소나 `.env`에만 두고 git에는 넣지 마세요. SMTP를 의도적으로 사용하지 않는다면 대체 전달 경로로 `PAPERWORK_AUTH_RESET_WEBHOOK_URL`을 설정하세요.

## 8. 기계 판독용 진단 묶음이 필요함

**증상:** 실패 원인이 불분명하거나, 설정을 바꾸기 전에 간결한 보고서가 필요합니다.

**해결:** doctor를 JSON 모드로 실행해 `checks`와 `remediationHints`를 확인합니다:

```sh
npx @paperwork/cli doctor --json
```

doctor가 지원하는 복구를 시도하게 하려면 repair 모드를 사용하세요:

```sh
npx @paperwork/cli doctor --repair --yes
npx @paperwork/cli doctor --fix --yes
```

`--fix`는 `--repair`와 정확히 같은 별칭입니다. 소스 체크아웃에서는 부작용이 없는 preflight도 함께 실행하세요:

```sh
node scripts/quickstart-preflight.mjs --json
```

이슈 보고에 시크릿, 토큰 또는 `.env`의 실제 값을 붙여 넣지 마세요. JSON 보고서는 비밀값 없이 검사 이름, 상태, 메시지, 복구 힌트를 보여 주도록 설계되어 있습니다.
