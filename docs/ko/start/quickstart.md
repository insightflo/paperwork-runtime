---
title: 빠른 시작(Quickstart)
summary: 몇 분 안에 papercompany 실행하기
---

papercompany를 5분 안에 로컬에서 실행해 보세요.

## 사전 요구 사항

- **Node.js 24.x** — CLI와 서버 런타임에 필요합니다
- **pnpm 9.15+** — 클론한 저장소에서 설치하거나 개발할 때 필요합니다
- **Docker** — Compose 배포 경로를 사용할 때만 필요합니다([Docker 배포](/ko/deploy/docker) 참고)

클론한 저장소가 있다면 설치 전에 부작용이 없는 preflight 검사를 실행하세요:

```sh
node scripts/quickstart-preflight.mjs
```

preflight는 Node와 pnpm 버전, `3100`/`3200` 포트, 흔한 `.env` 데이터베이스 함정을 확인합니다. Docker 데몬도 확인하려면 `--docker`를 추가하세요.

> **흔한 문제:** Node 22나 오래된 pnpm은 너무 낮고, 포트가 사용 중이면 첫 실행이 막히며, `.env`에 `DATABASE_URL`이 있으면 로컬 개발이 임베디드 PostgreSQL을 우회합니다. 보고된 항목을 고친 뒤 preflight를 다시 실행하세요.

## 빠른 시작(권장)

```sh
npx @paperwork/cli onboard --yes
```

이 명령은 Quickstart 기본값을 사용하고, 로컬 인스턴스 설정을 저장하고, papercompany를 바로 시작합니다. 온보딩된 서버의 기본 주소는 [http://localhost:3100](http://localhost:3100)입니다.

나중에 papercompany를 다시 시작하려면:

```sh
npx @paperwork/cli run
```

> **참고:** 설정에 `npx`를 사용했다면, 호스트 명령에도 계속 `npx @paperwork/cli`를 사용하세요. `pnpm paperwork` 형태는 papercompany 저장소를 클론한 복사본 안에서만 동작합니다(아래 "로컬 개발" 참고).

## 첫 워크스페이스 -> 호스트 CLI & 어댑터 확인

첫 미션을 할당하기 전에 사용할 호스트 에이전트 CLI를 설치하고 로그인하세요. papercompany는 이 CLI들을 로컬 어댑터로 실행할 뿐, 각 벤더 계정을 함께 제공하지는 않습니다.

| 어댑터 | 호스트 CLI 설치 | 로그인 / 확인 |
|---------|----------------------|------------------|
| Claude (`claude_local`) | `curl -fsSL https://claude.ai/install.sh \| bash` | `claude auth login`(이전 버전에서는 `claude login`) |
| Codex (`codex_local`) | `npm install -g @openai/codex` | `codex login` |
| Pi (`pi_local`) | `curl -fsSL https://pi.dev/install.sh \| sh` | `pi auth login <provider>` 후 `pi auth check --provider <provider>` |
| Devin (`devin_local`) | `curl -fsSL https://cli.devin.ai/install.sh \| bash` | `devin auth login` 후 `devin doctor` |

그다음 보드에서 에이전트를 만들거나 수정하면서 맞는 어댑터 타입을 고르고, 작업 디렉터리와 모델을 설정한 뒤 첫 미션 전에 **Test environment**를 클릭하세요. 이 검사는 선택한 어댑터 설정으로 실행되어 명령 누락, 잘못된 작업 디렉터리, 인증 문제, 비대화형 모드 문제를 아직 고치기 쉬운 단계에서 보여 줍니다.

수동 디버깅에는 런타임이 필요로 하는 같은 비대화형 명령 계열을 사용하세요:

```sh
claude --print - --output-format stream-json --verbose
codex exec --json -
pi -p "Respond with hello." --mode json
devin -p "Respond with hello."
```

## 로컬 개발(Local Development)

papercompany 자체를 개발하는 기여자를 위한 방법입니다. 사전 요구 사항: Node.js 24.x 및 pnpm 9.15+.

저장소를 클론한 다음:

```sh
pnpm install
pnpm dev
```

이렇게 하면 API 서버와 UI가 [http://localhost:3200](http://localhost:3200)에서 시작됩니다.

`DATABASE_URL`이 설정되어 있지 않으면 외부 데이터베이스는 필요 없습니다 — papercompany는 기본적으로 임베디드 PostgreSQL 인스턴스를 사용합니다.

클론한 저장소에서 작업할 때는 다음도 사용할 수 있습니다:

```sh
pnpm paperwork run
```

이 명령은 설정이 없으면 자동 온보딩(onboarding)을 수행하고, 자동 복구가 포함된 헬스 체크를 실행한 뒤 서버를 시작합니다.

## 다음 단계(What's Next)

papercompany가 실행되면:

1. 웹 UI에서 첫 번째 컴퍼니를 만듭니다
2. 미션과 운영 목표를 정의합니다
3. CEO 에이전트를 만들고 실행 방식을 구성합니다
4. **Test environment**로 호스트 CLI를 검증합니다
5. 더 많은 에이전트와 책임으로 조직도를 구축합니다
6. 예산, 승인, 초기 업무를 설정합니다
7. 시작(go)을 누르세요 — 에이전트가 하트비트를 시작하고 컴퍼니가 운영을 시작합니다

<Card title="핵심 개념(Core Concepts)" href="/ko/start/core-concepts">
  papercompany의 핵심 개념 알아보기
</Card>
