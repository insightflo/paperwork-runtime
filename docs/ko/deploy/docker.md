---
title: Docker
summary: Docker Compose 퀵스타트
---

애플리케이션 의존성을 로컬에 직접 설치하지 않고 Docker에서 papercompany를 실행하세요.

## 1. Compose `.env` 만들기

두 Compose 파일은 `BETTER_AUTH_SECRET`이 없으면 시작하지 않도록 fail-closed로 동작합니다. 가장 안전한 방법은 저장소에 포함된 생성기를 사용하는 것입니다. 이 생성기는 64자 hex 시크릿이 들어 있는 mode-600 `.env`를 만듭니다:

```sh
node scripts/generate-env.mjs --yes
```

생성기는 `--print-secret`을 명시적으로 전달하지 않는 한 전체 시크릿을 출력하지 않습니다. 로컬에 Node가 없다면 `.env.example`을 `.env`로 복사한 뒤 32바이트 hex `BETTER_AUTH_SECRET`을 직접 채우세요. `.env`는 절대 커밋하지 마세요.

## Docker Compose(권장)

`docker-compose.yml`은 PostgreSQL 17과 papercompany 서버를 함께 실행합니다. 서버는 호스트 포트 `3100`을 컨테이너 포트 `3100`에 연결하고, 데이터베이스 healthcheck를 기다린 뒤 같은 포트에서 UI를 제공합니다.

```sh
docker compose up --build
```

데이터베이스 healthcheck가 통과하고 서버가 시작되면 [http://localhost:3100/get-started](http://localhost:3100/get-started)를 여세요.

리버스 프록시, TLS 종단점 또는 로컬이 아닌 호스트 이름을 사용한다면 Compose를 시작하기 전에 외부 origin을 설정하세요:

```sh
PAPERWORK_PUBLIC_URL=https://paperwork.example.com docker compose up --build
```

`.env`에 `PAPERWORK_PUBLIC_URL`을 설정해도 됩니다. 사용자가 브라우저에서 실제로 여는 URL을 사용하세요. 인증 콜백과 초대 링크가 이 값에서 파생됩니다.

## 퀵스타트 Compose(단일 컨테이너)

`docker-compose.quickstart.yml`은 임베디드 PostgreSQL과 바인드 마운트 데이터 디렉터리를 사용하는 단일 컨테이너를 실행합니다:

```sh
docker compose -f docker-compose.quickstart.yml up --build
```

[http://localhost:3100](http://localhost:3100)을 여세요.

기본값:

- 호스트 포트: `3100`(컨테이너 포트는 항상 `3100`)
- 데이터 디렉터리: `./data/docker-paperclip`
- 공개 URL: `http://localhost:3100`

환경 변수로 재정의할 때는 공개 URL을 호스트 포트와 맞추세요:

```sh
PAPERWORK_PORT=3300 \
PAPERWORK_PUBLIC_URL=http://localhost:3300 \
PAPERWORK_DATA_DIR=./data/pc \
  docker compose -f docker-compose.quickstart.yml up --build
```

## 수동 Docker 빌드

`Dockerfile` 이미지는 `PORT=3100`으로 고정되며, 기본 authenticated 모드에서는 인증 시크릿이 필요합니다:

```sh
docker build -t paperwork-local .
docker run --name paperwork \
  -p 3100:3100 \
  -e HOST=0.0.0.0 \
  -e PAPERWORK_HOME=/paperclip \
  -e BETTER_AUTH_SECRET=<64-hex-secret> \
  -v "$(pwd)/data/docker-paperclip:/paperclip" \
  paperwork-local
```

[http://localhost:3100](http://localhost:3100)을 여세요.

## 데이터 영속화

모든 데이터는 바인드 마운트 또는 named volume 아래에 저장됩니다:

- 퀵스타트/수동 모드의 임베디드 PostgreSQL 데이터
- 업로드된 에셋
- 로컬 시크릿 키
- 에이전트 워크스페이스 데이터

퀵스타트 예시는 `./data/docker-paperclip`을 사용합니다. 전체 Compose 파일은 named volume인 `pgdata`(외부 PostgreSQL)와 `paperclip-data`(애플리케이션 데이터)를 사용합니다.

## Docker의 Claude 및 Codex 어댑터

Docker 이미지에는 다음이 사전 설치되어 있습니다:

- `claude` (Anthropic Claude Code CLI)
- `codex` (OpenAI Codex CLI)

컨테이너 내부에서 로컬 어댑터 런을 활성화하려면 API 키를 전달하세요:

```sh
docker run --name paperwork \
  -p 3100:3100 \
  -e HOST=0.0.0.0 \
  -e PAPERWORK_HOME=/paperclip \
  -e BETTER_AUTH_SECRET=<64-hex-secret> \
  -e OPENAI_API_KEY=sk-... \
  -e ANTHROPIC_API_KEY=sk-... \
  -v "$(pwd)/data/docker-paperclip:/paperclip" \
  paperwork-local
```

API 키가 없어도 앱은 정상적으로 실행됩니다. 어댑터 환경 검사에서 누락된 사전 요구 사항을 표시해 줄 것입니다.
