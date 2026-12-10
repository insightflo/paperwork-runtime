---
title: 설정 명령
summary: Onboard, run, doctor, configure
---

인스턴스 설정 및 진단 명령입니다.

예시는 저장소 로컬 `pnpm paperwork` 형태를 사용합니다. 공개 CLI를 사용할 때는 `pnpm paperwork`를 `npx @paperwork/cli`로 바꾸세요.

## `paperwork run`

원커맨드 부트스트랩 및 시작:

```sh
pnpm paperwork run
```

수행하는 작업:

1. 필요하면 로컬 인스턴스 디렉터리 생성
2. 설정이 없고 터미널이 대화형이면 온보딩 시작. 비대화형 터미널에서는 중단하고 먼저 `paperwork onboard`를 실행하라고 안내
3. 자동 복구가 활성화된 상태로 `paperwork doctor` 실행
4. 실패한 doctor 검사가 없으면 서버 시작

특정 인스턴스 선택:

```sh
pnpm paperwork run --instance dev
```

복구 제어:

```sh
pnpm paperwork run --repair     # 기본값: 시작 전 자동 복구를 포함한 doctor 실행
pnpm paperwork run --no-repair  # 복구 생략
```

설정 및 data-dir 플래그(설정 명령은 클라이언트 옵션 대신 `-c/--config`, `-d/--data-dir` 사용):

```sh
pnpm paperwork run -c ./config.json -d ./data
```

## `paperwork onboard`

대화형 최초 설정:

```sh
pnpm paperwork onboard
```

첫 번째 프롬프트:

1. `Quickstart`(권장): 로컬 기본값(임베디드 데이터베이스, LLM 제공자 없음, 로컬 디스크 스토리지, 기본 시크릿)
2. `Advanced setup`: 전체 대화형 설정

온보딩 직후 시작:

```sh
pnpm paperwork onboard --run
```

비대화형 기본값 + 즉시 시작(서버 리슨 시 브라우저 열림):

```sh
pnpm paperwork onboard --yes
```

`--yes`는 `--run`보다 강력합니다. Quickstart 기본값을 비대화형으로 수락한 뒤 Paperwork를 시작합니다. `--yes`가 없으면 마법사가 설정 질문을 계속할 수 있고, `--run`이 없으면 대화형 터미널에서는 시작 여부를 묻습니다.

커스텀 설정 및 데이터 디렉터리:

```sh
pnpm paperwork onboard --config ./config.json --data-dir ./data
```

## `paperwork doctor`

선택적 자동 복구가 포함된 상태 확인:

```sh
pnpm paperwork doctor
pnpm paperwork doctor --repair
pnpm paperwork doctor --fix       # --repair의 별칭
pnpm paperwork doctor -y --repair # 비대화형 복구
pnpm paperwork doctor --json
pnpm paperwork doctor --config ./config.json --data-dir ./data
```

복구 동작:

- `--repair`는 복구를 지원하는 검사에 대해 복구 프롬프트를 활성화합니다.
- `--fix`는 정확히 `--repair`의 별칭입니다. 둘을 함께 써도 해롭지는 않지만 필요하지는 않습니다.
- `-y/--yes`는 복구 프롬프트에 yes로 답합니다. 이 플래그만으로 복구가 켜지지는 않습니다.
- `--json`은 `ok`, `checks`, `remediationHints`를 포함하는 기계 판독용 보고서를 출력합니다. JSON 모드는 프롬프트를 표시하지 않으므로, 비대화형 복구가 필요하면 `-y --repair --json`을 사용하세요.

검증 항목:

- 호스트 런타임(Node.js 24+, pnpm 9.15+, 쓰기 가능한 데이터 디렉터리, 여유 디스크)
- 서버 설정 파일
- 배포/인증 모드
- 에이전트 JWT 시크릿 설정
- 시크릿 어댑터 설정
- 스토리지 설정
- 데이터베이스 연결
- LLM 제공자 설정
- 로그 디렉터리
- 설정된 서버 포트

## Quickstart preflight

현재 CLI에는 전용 `paperwork preflight` 하위 명령이 **아직 등록되어 있지 않습니다**(`paperwork --help`에도 아직 표시되지 않음). 배포된 preflight 구현은 부작용이 없는 저장소 스크립트입니다:

```sh
node scripts/quickstart-preflight.mjs
node scripts/quickstart-preflight.mjs --json
node scripts/quickstart-preflight.mjs --docker
node scripts/quickstart-preflight.mjs --cwd /path/to/repo
```

플래그:

| 플래그 | 설명 |
|------|-------------|
| `--json` | 기계 판독용 보고서 출력 |
| `--docker` | Docker 데몬과 Compose 플러그인도 확인 |
| `--cwd <path>` | 특정 저장소 체크아웃에서 `.env` 데이터베이스 함정 검사 |

이 스크립트는 파일을 바꾸거나 서비스를 시작하지 않고 Node.js 24.x, pnpm 9.15+, `3100`/`3200` 포트, 로컬 `.env`의 `DATABASE_URL` 함정을 확인합니다.

## `paperwork configure`

설정 섹션 업데이트:

```sh
pnpm paperwork configure --section server
pnpm paperwork configure --section secrets
pnpm paperwork configure --section storage
pnpm paperwork configure --section llm
pnpm paperwork configure --section database
pnpm paperwork configure --section logging
```

사용 가능한 섹션: `llm`, `database`, `logging`, `server`, `storage`, `secrets`. `--section`을 생략하면 대화형 섹션 선택기가 열립니다.

## `paperwork env`

해석된 환경 설정 표시:

```sh
pnpm paperwork env
```

## `paperwork allowed-hostname`

인증/사설 모드에서 사설 호스트 이름 허용:

```sh
pnpm paperwork allowed-hostname my-tailscale-host
```

## `paperwork db:backup`

데이터베이스 백업 생성:

```sh
pnpm paperwork db:backup
```

옵션:

| 플래그 | 설명 |
|------|-------------|
| `--dir <path>` | 백업 출력 디렉터리 |
| `--retention-days <n>` | 보존 기간(일) |
| `--filename-prefix <prefix>` | 백업 파일 이름 접두사 |
| `--json` | JSON으로 출력 |

## 로컬 스토리지 경로

| 데이터 | 기본 경로 |
|------|-------------|
| 설정 | `~/.paperclip/instances/default/config.json` |
| 데이터베이스 | `~/.paperclip/instances/default/db` |
| 로그 | `~/.paperclip/instances/default/logs` |
| 스토리지 | `~/.paperclip/instances/default/data/storage` |
| 시크릿 키 | `~/.paperclip/instances/default/secrets/master.key` |

이 기본값은 레거시 `.paperclip` 호환 위치를 유지합니다. 표준 재정의에는 `PAPERWORK_HOME`을 사용하고, 오래된 스크립트를 유지할 때는 레거시 `PAPERCLIP_HOME` fallback을 사용할 수 있습니다:

```sh
PAPERWORK_HOME=/custom/home PAPERWORK_INSTANCE_ID=dev pnpm paperwork run
```

또는 아무 명령에 `--data-dir`을 직접 전달:

```sh
pnpm paperwork run --data-dir ./tmp/paperwork-dev
pnpm paperwork doctor --data-dir ./tmp/paperwork-dev
```
