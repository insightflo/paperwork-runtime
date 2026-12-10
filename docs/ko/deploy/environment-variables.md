---
title: 환경 변수
summary: 전체 환경 변수 참조
---

papercompany가 서버 설정에 사용하는 모든 환경 변수입니다.

## 표준 `PAPERWORK_*`와 레거시 `PAPERCLIP_*`

Paperwork는 설정을 표준 `PAPERWORK_*` 이름으로 이전하고 있습니다. 호환성 resolver를 사용하는 서버 설정은 다음 순서로 읽습니다:

1. 비어 있지 않은 `PAPERWORK_*` 값
2. 비어 있지 않은 레거시 `PAPERCLIP_*` fallback
3. 설정 파일/기본값

빈 표준 값은 설정되지 않은 것으로 처리되어 fallback이 정상적으로 적용됩니다. 두 이름을 모두 설정하면 표준 `PAPERWORK_*` 값이 우선하므로 서로 다른 값으로 설정하지 마세요. CLI와 오래된 운영 예시에는 여전히 `PAPERCLIP_*`가 보일 수 있습니다. 이 이름들은 호환 입력으로 계속 사용할 수 있습니다.

| 표준 | 레거시 fallback | 용도 |
|-----------|-----------------|---------|
| `PAPERWORK_HOME` | `PAPERCLIP_HOME` | 애플리케이션 데이터의 기본 디렉터리 |
| `PAPERWORK_INSTANCE_ID` | `PAPERCLIP_INSTANCE_ID` | 인스턴스 식별자 |
| `PAPERWORK_CONFIG` | `PAPERCLIP_CONFIG` | 설정 파일 경로 |
| `PAPERWORK_DEPLOYMENT_MODE` | `PAPERCLIP_DEPLOYMENT_MODE` | 런타임 배포 모드 |
| `PAPERWORK_DEPLOYMENT_EXPOSURE` | `PAPERCLIP_DEPLOYMENT_EXPOSURE` | `private` 또는 `public` 노출 |
| `PAPERWORK_PUBLIC_URL` | `PAPERCLIP_PUBLIC_URL` | 인증 링크/콜백에 사용하는 외부 origin |
| `PAPERWORK_ALLOWED_HOSTNAMES` | `PAPERCLIP_ALLOWED_HOSTNAMES` | 추가 사설 네트워크 호스트 이름 |
| `PAPERWORK_AUTH_PUBLIC_BASE_URL` | `PAPERCLIP_AUTH_PUBLIC_BASE_URL` | 명시적 공개 인증 base URL |
| `PAPERWORK_AUTH_DISABLE_SIGN_UP` | `PAPERCLIP_AUTH_DISABLE_SIGN_UP` | 공개 회원가입 비활성화 |
| `PAPERWORK_AUTH_GOOGLE_CLIENT_ID` | `PAPERCLIP_AUTH_GOOGLE_CLIENT_ID` | Google OAuth 클라이언트 ID |
| `PAPERWORK_AUTH_GOOGLE_CLIENT_SECRET` | `PAPERCLIP_AUTH_GOOGLE_CLIENT_SECRET` | Google OAuth 클라이언트 시크릿 |
| `PAPERWORK_AGENT_JWT_SECRET` | `PAPERCLIP_AGENT_JWT_SECRET` | 에이전트 JWT/세션 시크릿 fallback |
| `PAPERWORK_SECRETS_MASTER_KEY` | `PAPERCLIP_SECRETS_MASTER_KEY` | 로컬 시크릿 암호화 키 material |
| `PAPERWORK_SECRETS_MASTER_KEY_FILE` | `PAPERCLIP_SECRETS_MASTER_KEY_FILE` | 로컬 시크릿 키 파일 경로 |
| `PAPERWORK_STORAGE_PROVIDER` | `PAPERCLIP_STORAGE_PROVIDER` | 스토리지 제공자 선택 |
| `PAPERWORK_DB_BACKUP_ENABLED` | `PAPERCLIP_DB_BACKUP_ENABLED` | 예약 백업 활성화 |
| `PAPERWORK_LOG_DIR` | `PAPERCLIP_LOG_DIR` | 서버 로그 디렉터리(`server.log` 및 로테이션 파일) |
| `PAPERWORK_RUN_LOG_BASE_PATH` | `PAPERCLIP_RUN_LOG_BASE_PATH` / `RUN_LOG_BASE_PATH` | 하트비트 런 로그 기본 디렉터리 |
| `PAPERWORK_RUN_OUTPUT_RETENTION_DAYS` | `PAPERCLIP_RUN_OUTPUT_RETENTION_DAYS` | 하트비트 실행 출력 절단 보존 기간 |

아래 상세 참조는 레거시 이름이 아직 허용되므로 레거시 이름을 유지합니다. 새 Docker와 서버 배포에는 표준 형태를 우선 사용하세요. 마이그레이션은 아직 전체에 적용되지 않았습니다. `PAPERCLIP_CONTEXT` 같은 CLI 전용 재정의와 `PAPERCLIP_LISTEN_HOST`/`PAPERCLIP_LISTEN_PORT` 같은 런타임 listener 내부 값은 해당 섹션에 표준 대체가 명시되지 않는 한 레거시 전용으로 남아 있습니다.

## Docker Compose 요구 사항

`docker-compose.yml`과 `docker-compose.quickstart.yml`은 모두 fail-closed입니다. shell 환경 또는 저장소 루트 `.env`에 `BETTER_AUTH_SECRET`이 없으면 시작하지 않습니다. 다음 명령으로 생성하세요:

```sh
node scripts/generate-env.mjs --yes
```

생성된 값은 32바이트를 64자 hex로 인코딩한 값입니다. `BETTER_AUTH_SECRET`은 Better Auth가 직접 읽으므로 의도적으로 접두사가 없습니다. Compose가 아닌 authenticated 배포에서는 `PAPERWORK_AGENT_JWT_SECRET`(또는 레거시 `PAPERCLIP_AGENT_JWT_SECRET`)도 서버 시크릿 검사를 만족할 수 있지만, Compose는 구체적으로 `BETTER_AUTH_SECRET`을 요구합니다.

Compose 전용 변수:

| 변수 | 의미 |
|----------|---------|
| `PAPERWORK_PORT` | `docker-compose.quickstart.yml`의 호스트 포트. 컨테이너 포트는 `3100`으로 유지 |
| `PAPERWORK_DATA_DIR` | quickstart 데이터의 호스트 bind-mount 디렉터리 |
| `PAPERWORK_PUBLIC_URL` | 사용자가 여는 외부 origin. 로컬이 아닌 인증 링크를 올바르게 만드는 데 필요 |
| `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB` | 전체 Compose PostgreSQL 컨테이너 자격 증명과 데이터베이스 이름 |

`docker-compose.yml`은 서버에 내부 PostgreSQL `DATABASE_URL`을 주입합니다. 외부 PostgreSQL 인스턴스를 의도적으로 사용하는 경우가 아니면 `.env`의 `DATABASE_URL`은 비워 두세요. 로컬 `pnpm dev`는 URL이 없을 때 임베디드 PostgreSQL을 사용합니다.

## 비밀번호 재설정 SMTP

비밀번호 재설정 메일은 표준 전용 SMTP 변수를 사용합니다. 현재 `PAPERCLIP_SMTP_*` fallback은 없습니다.

| 변수 | 기본값 | 설명 |
|----------|---------|-------------|
| `PAPERWORK_SMTP_HOST` | — | SMTP 서버 호스트 이름. SMTP를 활성화하려면 `PAPERWORK_SMTP_FROM`과 함께 필요 |
| `PAPERWORK_SMTP_PORT` | `587`(secure이면 `465`) | SMTP 서버 포트 |
| `PAPERWORK_SMTP_SECURE` | `false` | `true`/`1`이면 implicit TLS 사용. 아니면 STARTTLS 필요 |
| `PAPERWORK_SMTP_FROM` | — | 발신자 주소. SMTP를 활성화하려면 `PAPERWORK_SMTP_HOST`와 함께 필요 |
| `PAPERWORK_SMTP_USER` | — | 선택적 SMTP 인증 사용자 이름 |
| `PAPERWORK_SMTP_PASS` | — | 선택적 SMTP 인증 비밀번호 |

`PAPERWORK_AUTH_RESET_WEBHOOK_URL`(레거시 fallback `PAPERCLIP_AUTH_RESET_WEBHOOK_URL`)은 SMTP가 설정되지 않았을 때 사용할 수 있는 대체 webhook 전달 경로입니다.

## 서버 설정

| 변수 | 기본값 | 설명 |
|----------|---------|-------------|
| `PORT` | `3200` | 서버 포트(Docker 이미지는 `3100`으로 고정 — Docker 섹션 참고) |
| `HOST` | `127.0.0.1` | 서버 호스트 바인딩 |
| `DATABASE_URL` | (임베디드) | PostgreSQL 연결 문자열 |
| `PAPERCLIP_HOME` | `~/.paperclip` | 모든 Paperclip 데이터의 기본 디렉터리 |
| `PAPERCLIP_INSTANCE_ID` | `default` | 인스턴스 식별자(여러 로컬 인스턴스용) |
| `PAPERCLIP_DEPLOYMENT_MODE` | `local_trusted` | 런타임 모드 재정의 |
| `PAPERCLIP_DEPLOYMENT_EXPOSURE` | `private` | 배포 노출: `private` 또는 `public` |
| `PAPERCLIP_ALLOWED_HOSTNAMES` | — | 인증/사설 모드에서 허용되는 쉼표로 구분된 호스트 이름 목록 |
| `PAPERCLIP_LISTEN_HOST` | `127.0.0.1` | 명시적 리슨 호스트 재정의 |
| `PAPERCLIP_LISTEN_PORT` | `3200` | 명시적 리슨 포트 재정의(`PORT`의 별칭) |
| `PAPERCLIP_ENABLE_COMPANY_DELETION` | `false` | API를 통한 회사 삭제 허용 |
| `SERVE_UI` | `true` | 서버에서 웹 UI 제공 |
| `PAPERCLIP_OPEN_ON_LISTEN` | `true` | 서버 시작 시 브라우저 열기 |
| `PAPERCLIP_UI_DEV_MIDDLEWARE` | `false` | UI에 Vite dev 미들웨어 사용 |
| `PAPERCLIP_LOG_DIR` | `~/.paperclip/.../logs` | 로그 출력 디렉터리 |
| `PAPERCLIP_CONFIG` | `~/.paperclip/.../config.json` | 설정 파일 경로 |
| `PAPERCLIP_CONTEXT` | `~/.paperclip/context.json` | CLI 컨텍스트 파일 경로 |

## 인증 및 JWT

| 변수 | 기본값 | 설명 |
|----------|---------|-------------|
| `PAPERCLIP_AGENT_JWT_SECRET` | (자동 생성) | 에이전트 런 JWT용 시크릿 |
| `PAPERCLIP_AGENT_JWT_TTL_SECONDS` | `3600` | 에이전트 JWT 유효 시간(time-to-live) |
| `PAPERCLIP_AGENT_JWT_ISSUER` | — | 에이전트 JWT 발급자(issuer) 클레임 |
| `PAPERCLIP_AGENT_JWT_AUDIENCE` | — | 에이전트 JWT 수신자(audience) 클레임 |
| `BETTER_AUTH_SECRET` | (로컬에서는 자동 생성, Compose에서는 필수) | Better Auth 세션 시크릿 |
| `BETTER_AUTH_URL` | — | Better Auth base URL |
| `BETTER_AUTH_BASE_URL` | — | `BETTER_AUTH_URL`의 별칭 |
| `BETTER_AUTH_TRUSTED_ORIGINS` | — | 인증용 쉼표로 구분된 신뢰 오리진 목록 |
| `PAPERCLIP_PUBLIC_URL` | — | 인스턴스의 공개 URL(인증 링크에 사용) |
| `PAPERCLIP_AUTH_PUBLIC_BASE_URL` | — | 공개 인증 base URL |
| `PAPERCLIP_AUTH_BASE_URL_MODE` | `auto` | 인증 base URL 해석 모드 |
| `PAPERCLIP_AUTH_DISABLE_SIGN_UP` | `false` | 공개 회원가입 비활성화 |
| `PAPERCLIP_AUTH_GOOGLE_CLIENT_ID` | — | Google OAuth 클라이언트 ID |
| `PAPERCLIP_AUTH_GOOGLE_CLIENT_SECRET` | — | Google OAuth 클라이언트 시크릿 |
| `PAPERCLIP_AUTH_KAKAO_CLIENT_ID` | — | Kakao OAuth 클라이언트 ID |
| `PAPERCLIP_AUTH_KAKAO_CLIENT_SECRET` | — | Kakao OAuth 클라이언트 시크릿 |
| `PAPERCLIP_AUTH_NAVER_CLIENT_ID` | — | Naver OAuth 클라이언트 ID |
| `PAPERCLIP_AUTH_NAVER_CLIENT_SECRET` | — | Naver OAuth 클라이언트 시크릿 |

## 데이터베이스

| 변수 | 기본값 | 설명 |
|----------|---------|-------------|
| `PAPERCLIP_MIGRATION_PROMPT` | `true` | 마이그레이션 적용 전 프롬프트 표시 |
| `PAPERCLIP_MIGRATION_AUTO_APPLY` | `false` | 프롬프트 없이 마이그레이션 자동 적용 |
| `PAPERCLIP_EMBEDDED_POSTGRES_VERBOSE` | `false` | 임베디드 PostgreSQL 상세 로깅 |

## 시크릿

| 변수 | 기본값 | 설명 |
|----------|---------|-------------|
| `PAPERCLIP_SECRETS_MASTER_KEY` | (파일에서) | 32바이트 암호화 키(base64/hex/raw) |
| `PAPERCLIP_SECRETS_MASTER_KEY_FILE` | `~/.paperclip/.../secrets/master.key` | 키 파일 경로 |
| `PAPERCLIP_SECRETS_STRICT_MODE` | `false` | 민감한 env 변수에 시크릿 참조 요구 |
| `PAPERCLIP_SECRETS_PROVIDER` | `local_encrypted` | 시크릿 제공자: `local_encrypted` 또는 외부 볼트 |

## 스토리지

| 변수 | 기본값 | 설명 |
|----------|---------|-------------|
| `PAPERCLIP_STORAGE_PROVIDER` | `local_disk` | 스토리지 제공자: `local_disk` 또는 `s3` |
| `PAPERCLIP_STORAGE_LOCAL_DIR` | `~/.paperclip/.../storage` | 로컬 스토리지 디렉터리 |
| `PAPERCLIP_STORAGE_S3_BUCKET` | — | S3 버킷 이름 |
| `PAPERCLIP_STORAGE_S3_REGION` | — | S3 리전 |
| `PAPERCLIP_STORAGE_S3_ENDPOINT` | — | S3 호환 엔드포인트 URL |
| `PAPERCLIP_STORAGE_S3_PREFIX` | — | 버킷 내 키 접두사 |
| `PAPERCLIP_STORAGE_S3_FORCE_PATH_STYLE` | `false` | 경로 스타일 S3 주소 지정 강제 |

## 데이터베이스 백업

| 변수 | 기본값 | 설명 |
|----------|---------|-------------|
| `PAPERCLIP_DB_BACKUP_ENABLED` | `true` | 예약 DB 백업 활성화 |
| `PAPERCLIP_DB_BACKUP_INTERVAL_MINUTES` | `1440` | 백업 간격 (24시간) |
| `PAPERCLIP_DB_BACKUP_RETENTION_DAYS` | `3` | 백업 보존 기간 |
| `PAPERCLIP_DB_BACKUP_DIR` | — | 백업 출력 디렉터리 |

## 하트비트 실행 출력 보존

보존 기간을 넘은 종결 실행의 `result_json` stdout/stderr 를 저장 계약(신규 행과 동일한 절단 표식을 붙인 앞/뒀 32KB)으로 절단한다. 진행 중(queued/running/미정산) 실행은 절대 건드리지 않고, DB 백업 실행 중에는 작업을 건너뛴다. 절단은 비가역이며 원문은 run-log 파일에만 남는다.

| 변수 | 기본값 | 설명 |
|----------|---------|-------------|
| `PAPERWORK_RUN_OUTPUT_RETENTION_DAYS` | `7` | 종결 실행 출력을 절단하기까지의 보존 일수(레거시 fallback: `PAPERCLIP_RUN_OUTPUT_RETENTION_DAYS`). `0`, `off`, `false`이면 비활성화. 숫자가 아니거나 1 미만(0 제외)이면 경고와 함께 기본값으로 돌아간다. |
| `PAPERWORK_RUN_OUTPUT_RETENTION_INTERVAL_MS` | `86400000` (24시간) | 실행 출력 절단 작업 주기(`60000`..`2592000000`, 즉 1분..30일 범위로 클램핑). |
| `PAPERWORK_RUN_OUTPUT_RETENTION_INITIAL_DELAY_MS` | `300000` (5분) | 기동 후 첫 절단 작업까지의 초기 지연(`0`..`86400000`, 즉 0..24시간 범위로 클램핑). |

## 하트비트 스케줄러

| 변수 | 기본값 | 설명 |
|----------|---------|-------------|
| `HEARTBEAT_SCHEDULER_ENABLED` | `true` | 하트비트 스케줄러 활성화 |
| `HEARTBEAT_SCHEDULER_INTERVAL_MS` | — | 스케줄러 틱 간격 |

## 첨부 파일

| 변수 | 기본값 | 설명 |
|----------|---------|-------------|
| `PAPERCLIP_ALLOWED_ATTACHMENT_TYPES` | — | 쉼표로 구분된 허용 MIME 타입 목록 |
| `PAPERCLIP_ATTACHMENT_MAX_BYTES` | — | 최대 첨부 파일 크기(바이트) |

## 어댑터

| 변수 | 기본값 | 설명 |
|----------|---------|-------------|
| `PAPERCLIP_CODEX_COMMAND` | `codex` | Codex CLI 명령 재정의 |
| `PAPERCLIP_CLAUDE_COMMAND` | `claude` | Claude Code CLI 명령 재정의 |
| `PAPERCLIP_GEMINI_COMMAND` | `gemini` | Gemini CLI 명령 재정의 |
| `HERMES_HOME` | — | Hermes 어댑터 홈 디렉터리 |
| `CLAUDE_HOME` | — | Claude Code 홈 디렉터리 |
| `CLAUDE_CONFIG_DIR` | — | Claude Code 설정 디렉터리 |
| `CODEX_HOME` | — | Codex 홈 디렉터리 |

## 로깅 및 로그 아카이브

모든 로그 아카이브 스위치는 **옵트인(기본값 `false`)** 이며 **fail-closed** 로 동작합니다. 아카이브 파일은 원자적으로 기록되며(`0600` 권한, `fsync` + rename, `.sha256` 체크섬 사이드카 포함), 아카이브 쓰기에 실패하면 원본 레코드나 로그 파일을 삭제·격리하지 않고 보존합니다. 도메인별 `PAPERWORK_<DOMAIN>_ARCHIVE_*` 변수는 통합 `PAPERWORK_LOG_ARCHIVE_*` 기본값을 재정의합니다. 이미 압축된 `.ndjson.gz` 런 로그는 이중 gzip 없이 무손실로 아카이브됩니다.

### 로그 레벨 및 디렉터리

| 변수 | 기본값 | 설명 |
|----------|---------|-------------|
| `PAPERWORK_LOG_LEVEL` | `debug` | 루트 Pino 로그 레벨(`fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent`; fallback: `LOG_LEVEL`). 설정 시 별도 재정의가 없으면 콘솔·파일 출력 모두의 기본 레벨로 적용됩니다. |
| `PAPERWORK_LOG_CONSOLE_LEVEL` | `info` (또는 `PAPERWORK_LOG_LEVEL`) | 콘솔 출력 Pino 로그 레벨. |
| `PAPERWORK_LOG_FILE_LEVEL` | `debug` (또는 `PAPERWORK_LOG_LEVEL`) | 파일(`server.log`) Pino 로그 레벨. |
| `PAPERWORK_LOG_DIR` | `<instanceRoot>/logs` | 로그 출력 디렉터리(레거시 fallback: `PAPERCLIP_LOG_DIR`, 이후 설정 파일 `logging.logDir`). |
| `PAPERWORK_RUN_LOG_BASE_PATH` | `<instanceRoot>/data/run-logs` | 하트비트 런 로그의 기본 경로(레거시 fallback: `PAPERCLIP_RUN_LOG_BASE_PATH`, `RUN_LOG_BASE_PATH`). |
| `WORKSPACE_OPERATION_LOG_BASE_PATH` | — | 워크스페이스 운영 로그의 기본 경로. |

### 통합 아카이브 기본 설정

| 변수 | 기본값 | 설명 |
|----------|---------|-------------|
| `PAPERWORK_LOG_ARCHIVE_ENABLED` | `false` | 감사·하트비트·서비스 로그·런 로그 도메인 전반의 마스터 옵트인 아카이브 스위치. |
| `PAPERWORK_LOG_ARCHIVE_DIR` | `<instanceRoot>/data/archives` | 아카이브 기본 디렉터리. 각 도메인은 기본적으로 `<dir>/<domain>`(`audit-logs`, `heartbeat-runs`, `service-logs`, `run-logs`) 하위를 사용합니다. |
| `PAPERWORK_LOG_ARCHIVE_COMPRESS` | `true` | 새로 작성하는 아카이브 파일을 gzip 압축(`.ndjson.gz` / `.log.gz` + `.sha256`). |
| `PAPERWORK_LOG_ARCHIVE_RETENTION_DAYS` | `0` | 만료된 아카이브 파일을 정리하기까지의 보존 일수(`0` = 영구 보존, `0..3650` 클램핑). |

### 하트비트 런 아카이브

| 변수 | 기본값 | 설명 |
|----------|---------|-------------|
| `PAPERWORK_HEARTBEAT_ARCHIVE_ENABLED` | `PAPERWORK_LOG_ARCHIVE_ENABLED` 상속 (`false`) | 보존 기간을 넘은 종결 `heartbeat_runs` 를 삭제 전 아카이브하는 옵트인 스위치(DB 백업 중에는 건너뜀). |
| `PAPERWORK_HEARTBEAT_ARCHIVE_DIR` | `<archiveDir>/heartbeat-runs` | 하트비트 런 아카이브 출력 디렉터리 재정의. |
| `PAPERWORK_HEARTBEAT_ARCHIVE_COMPRESS` | `PAPERWORK_LOG_ARCHIVE_COMPRESS` 상속 (`true`) | 하트비트 런 아카이브 gzip 압축 여부. |
| `PAPERWORK_HEARTBEAT_ARCHIVE_RETENTION_DAYS` | `PAPERWORK_LOG_ARCHIVE_RETENTION_DAYS` 상속 (`0`) | 만료된 하트비트 런 아카이브 정리 일수(`0` = 영구 보존, 최대 `3650`). |
| `PAPERWORK_HEARTBEAT_ARCHIVE_DAYS` | `90` | 종결 하트비트 런을 아카이브 후 삭제할 기준 일수(최소 `30`). |
| `PAPERWORK_HEARTBEAT_ARCHIVE_BATCH_SIZE` | `100` | 배치당 아카이브할 실행 수(`1..500`). |
| `PAPERWORK_HEARTBEAT_ARCHIVE_MAX_BATCHES` | `10` | 사이클당 최대 배치 수(`1..100`). |
| `PAPERWORK_HEARTBEAT_ARCHIVE_INTERVAL_MS` | `21600000` (6시간) | 아카이브 사이클 실행 간격(`1m..7d` 클램핑). |
| `PAPERWORK_HEARTBEAT_ARCHIVE_INITIAL_DELAY_MS` | `600000` (10분) | 기동 후 첫 아카이브 사이클까지의 초기 지연(`0..24h` 클램핑). |

### 감사 로그 정리 및 아카이브

| 변수 | 기본값 | 설명 |
|----------|---------|-------------|
| `PAPERWORK_AUDIT_LOG_CLEANUP_ENABLED` | `true` | 감사 로그 테이블의 주기적 TTL 정리 활성화. |
| `PAPERWORK_AUDIT_LOG_CLEANUP_INTERVAL_MS` | `3600000` (1시간) | 감사 로그 정리 실행 간격(`1m..7d` 클램핑). |
| `PAPERWORK_AUDIT_LOG_WORKTREE_TTL_DAYS` | `90` | `worktree_audit_log` 보존 일수(`1..3650`). |
| `PAPERWORK_AUDIT_LOG_TOOL_TTL_DAYS` | `90` | `tool_audit_log` 보존 일수(`1..3650`). |
| `PAPERWORK_AUDIT_LOG_SRB_TTL_DAYS` | `30` | `srb_delivery_log` 보존 일수(`1..3650`). |
| `PAPERWORK_AUDIT_LOG_ARCHIVE_ENABLED` | `PAPERWORK_LOG_ARCHIVE_ENABLED` 상속 (`false`) | 만료된 감사 로그 행을 삭제 전 NDJSON으로 아카이브하는 옵트인 스위치(쓰기 실패 시 fail-closed). |
| `PAPERWORK_AUDIT_LOG_ARCHIVE_DIR` | `<archiveDir>/audit-logs` | 감사 로그 아카이브 출력 디렉터리 재정의. |
| `PAPERWORK_AUDIT_LOG_ARCHIVE_COMPRESS` | `PAPERWORK_LOG_ARCHIVE_COMPRESS` 상속 (`true`) | 감사 로그 아카이브 gzip 압축 여부. |
| `PAPERWORK_AUDIT_LOG_ARCHIVE_RETENTION_DAYS` | `PAPERWORK_LOG_ARCHIVE_RETENTION_DAYS` 상속 (`0`) | 만료된 감사 로그 아카이브 정리 일수(`0` = 영구 보존, 최대 `3650`). |

### 서비스 로그·런 로그 및 디스크 보존 제어

| 변수 | 기본값 | 설명 |
|----------|---------|-------------|
| `PAPERWORK_SERVICE_LOG_ARCHIVE_ENABLED` | `PAPERWORK_LOG_ARCHIVE_ENABLED` 상속 (`false`) | 만료된 로테이션 `server.log.*` 파일을 격리·삭제 전 원자적으로 아카이브하는 옵트인 스위치(쓰기 실패 시 fail-closed). |
| `PAPERWORK_SERVICE_LOG_ARCHIVE_DIR` | `<archiveDir>/service-logs` | 서비스 로그 아카이브 출력 디렉터리 재정의. |
| `PAPERWORK_SERVICE_LOG_ARCHIVE_COMPRESS` | `PAPERWORK_LOG_ARCHIVE_COMPRESS` 상속 (`true`) | 서비스 로그 아카이브를 `.log.gz` 로 압축. |
| `PAPERWORK_SERVICE_LOG_ARCHIVE_RETENTION_DAYS` | `PAPERWORK_LOG_ARCHIVE_RETENTION_DAYS` 상속 (`0`) | 만료된 서비스 로그 아카이브 정리 일수(`0` = 영구 보존, 최대 `3650`). |
| `PAPERWORK_RUN_LOG_ARCHIVE_ENABLED` | `PAPERWORK_LOG_ARCHIVE_ENABLED` 상속 (`false`) | 만료된 `.ndjson` / `.ndjson.gz` 런 로그를 삭제 전 원자적으로 아카이브하는 옵트인 스위치(`.gz` 이중 압축 금지, 쓰기 실패 시 fail-closed). |
| `PAPERWORK_RUN_LOG_ARCHIVE_DIR` | `<archiveDir>/run-logs` | 런 로그 아카이브 출력 디렉터리 재정의. |
| `PAPERWORK_RUN_LOG_ARCHIVE_COMPRESS` | `PAPERWORK_LOG_ARCHIVE_COMPRESS` 상속 (`true`) | `.ndjson` 런 로그 아카이브 gzip 압축 여부(`.ndjson.gz` 파일은 원본 그대로 + `.sha256` 기록). |
| `PAPERWORK_RUN_LOG_ARCHIVE_RETENTION_DAYS` | `PAPERWORK_LOG_ARCHIVE_RETENTION_DAYS` 상속 (`0`) | 만료된 런 로그 아카이브 정리 일수(`0` = 영구 보존, 최대 `3650`). |
| `PAPERWORK_DISK_RETENTION_ENABLED` | `true` | 예약 디스크 보존 스윕 활성화(레거시 fallback: `PAPERCLIP_DISK_RETENTION_ENABLED`). |
| `PAPERWORK_DISK_RETENTION_INTERVAL_MS` | `86400000` (24시간) | 예약 디스크 보존 스윕 간격(`1m..30d` 클램핑). |
| `PAPERWORK_DISK_RETENTION_INITIAL_DELAY_MS` | `600000` (10분) | 기동 후 첫 디스크 보존 스윕까지의 초기 지연(`0..24h` 클램핑). |
| `PAPERWORK_DISK_RETENTION_SERVICE_LOG_DAYS` | `14` | 로테이션 `server.log.*` 보존 일수(`0`이면 비활성화; 레거시: `PAPERCLIP_DISK_RETENTION_SERVICE_LOG_DAYS`). |
| `PAPERWORK_DISK_RETENTION_SERVICE_LOG_MAX_MB` | `256` | 활성 `server.log` 로테이션 임계 크기 MiB(`0`이면 비활성화; 레거시: `PAPERCLIP_DISK_RETENTION_SERVICE_LOG_MAX_MB`). |
| `PAPERWORK_DISK_RETENTION_QUARANTINE_GRACE_DAYS` | `7` | 영구 삭제 전 격리 유예 일수(`0..90`; 레거시: `PAPERCLIP_DISK_RETENTION_QUARANTINE_GRACE_DAYS`). |

## 워크트리

| 변수 | 기본값 | 설명 |
|----------|---------|-------------|
| `PAPERCLIP_WORKTREES_DIR` | — | 워크트리의 기본 디렉터리 |
| `PAPERCLIP_WORKTREE_START_POINT` | — | 기본 워크트리 시작점 |
| `PAPERCLIP_WORKTREE_NAME` | — | 워크트리 이름 재정의 |
| `PAPERCLIP_IN_WORKTREE` | — | paperclip 워크트리 내부에서 실행 중일 때 설정됨 |

## CLI 클라이언트

| 변수 | 기본값 | 설명 |
|----------|---------|-------------|
| `PAPERCLIP_SERVER_HOST` | — | CLI 클라이언트 명령용 서버 호스트 |
| `PAPERCLIP_SERVER_PORT` | — | CLI 클라이언트 명령용 서버 포트 |
| `PAPERCLIP_AUTH_STORE` | — | CLI 인증 세션 저장 경로 |

## 에이전트 런타임(에이전트 프로세스에 주입됨)

이 변수들은 에이전트를 호출할 때 서버가 자동으로 설정합니다:

| 변수 | 설명 |
|----------|-------------|
| `PAPERCLIP_AGENT_ID` | 에이전트의 고유 ID |
| `PAPERCLIP_COMPANY_ID` | 회사 ID |
| `PAPERCLIP_API_URL` | Paperclip API base URL(런타임 오리진, `/api` 제외) |
| `PAPERCLIP_API_BASE_URL` | `/api`를 포함한 API base URL(플러그인 도구 호출에 사용) |
| `PAPERCLIP_API_KEY` | API 인증용 단기 JWT |
| `PAPERCLIP_RUN_ID` | 현재 하트비트 런 ID |
| `PAPERCLIP_TASK_ID` | 이번 wake를 트리거한 이슈 |
| `PAPERCLIP_WAKE_REASON` | wake 트리거 사유 |
| `PAPERCLIP_WAKE_COMMENT_ID` | 이번 wake를 트리거한 댓글 |
| `PAPERCLIP_APPROVAL_ID` | 해결된 승인 ID |
| `PAPERCLIP_APPROVAL_STATUS` | 승인 결정 |
| `PAPERCLIP_LINKED_ISSUE_IDS` | 쉼표로 구분된 연결된 이슈 ID 목록 |

## LLM 제공자 키(어댑터용)

| 변수 | 설명 |
|----------|-------------|
| `ANTHROPIC_API_KEY` | Anthropic API 키(Claude Local 어댑터용) |
| `OPENAI_API_KEY` | OpenAI API 키(Codex Local 어댑터용) |

## Cloudflare(미션 계획)

| 변수 | 설명 |
|----------|-------------|
| `CLOUDFLARE_API_TOKEN` | 미션 소유자 계획 컨텍스트에서 사용되는 Cloudflare API 토큰 |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare 계정 ID |
| `MANUAL_ONBOARDING_SITE_ROOT` | 수동 온보딩 사이트의 루트 URL |
