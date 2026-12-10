# Personal Endpoint Bot — 설치와 운영 / Install & Operations

`paperwork-bot`은 Paperwork 서버와 개인 Mac/Windows/Linux PC를 연결하는 Rust 네이티브 endpoint입니다.
한 번의 `setup`으로 페어링, 통합 설정 저장, 로컬 진단, OS 서비스 설치까지 수행합니다.
A lightweight native endpoint that pairs a personal machine with Paperwork and runs folder-scoped local work.

## 1. GitHub Releases 설치 / Install from GitHub Releases

`bot/v*` 릴리스는 5개 미리 빌드된 바이너리, `SHA256SUMS.txt`, 그리고 두 installer를 제공합니다.

| Platform | Archive |
| --- | --- |
| macOS Apple Silicon | `paperwork-bot-aarch64-apple-darwin.tar.gz` |
| macOS Intel | `paperwork-bot-x86_64-apple-darwin.tar.gz` |
| Windows x64 | `paperwork-bot-x86_64-pc-windows-msvc.zip` |
| Windows ARM64 | `paperwork-bot-aarch64-pc-windows-msvc.zip` |
| Linux x64 | `paperwork-bot-x86_64-unknown-linux-gnu.tar.gz` |

두 installer는 항상 `SHA256SUMS.txt`를 다운로드하고, 대상 파일 항목이 없거나 해시가 다르면 **압축 해제와 설치 전에 종료**합니다.
The checksum is mandatory, not optional: a missing entry or mismatch fails closed before extraction.

### macOS / Linux (POSIX sh)

```sh
curl -fsSL https://github.com/insightflo/paperwork-runtime/releases/latest/download/install-paperwork-bot.sh |
  sh -s -- --server https://paperwork.example.com --code ABC234 --name my-mac --folder ~/Projects:ro
```

- 순수 POSIX `sh` 스크립트이므로 macOS `sh`와 Debian/Ubuntu `dash`에서 pipe 설치가 동작합니다.
- 기본 설치 위치는 `$HOME/.local/bin/paperwork-bot`입니다.
- `--server`와 `--code`가 함께 있으면 설치 직후 `paperwork-bot setup`을 자동 실행합니다.
- 둘 중 하나가 없으면 바이너리만 설치하고 실행해야 할 정확한 `setup` 명령을 출력합니다.

지원 옵션:

```text
--server URL        Paperwork server URL (or PAPERWORK_SERVER_URL)
--name NAME         endpoint name (or PAPERWORK_BOT_NAME)
--folder PATH       repeatable folder grant, optional :ro or :rw suffix
                    (single-folder env fallback: PAPERWORK_BOT_FOLDER)
--code CODE         6-character pairing code (or PAPERWORK_PAIR_CODE)
--pair-code CODE    legacy alias for --code
--version TAG       download releases/download/TAG instead of latest
--base-url URL      alternate artifact base URL
--bin-dir DIR       install directory (default: $HOME/.local/bin)
--no-service        configure without installing an OS service
--no-load           write the service file but do not load/register it
```

### Windows PowerShell 5.1 / 7+

PowerShell pipe 실행에는 인자를 직접 붙이기 어려우므로 환경 변수를 먼저 설정할 수 있습니다.

```powershell
$env:PAPERWORK_SERVER_URL = 'https://paperwork.example.com'
$env:PAPERWORK_PAIR_CODE = 'ABC234'
$env:PAPERWORK_BOT_NAME = 'my-windows-pc'
$env:PAPERWORK_BOT_FOLDER = "$HOME\Projects:ro"
irm https://github.com/insightflo/paperwork-runtime/releases/latest/download/install-paperwork-bot.ps1 | iex
```

또는 파일로 저장해 인자를 전달합니다.

```powershell
.\install-paperwork-bot.ps1 -Server https://paperwork.example.com -Code ABC234 -Name my-windows-pc -Folder "$HOME\Projects:ro"
```

- 기본 설치 위치는 `%LOCALAPPDATA%\Paperwork\bin\paperwork-bot.exe`입니다.
- 설치 디렉터리가 user `PATH`에 없으면 추가합니다.
- `-Version`, `-BaseUrl`, `-BinDir`, `-NoService`, `-NoLoad`와 `PAPERWORK_BOT_VERSION`, `PAPERWORK_BOT_BASE_URL`, `PAPERWORK_BOT_BIN_DIR` fallback을 지원합니다.

## 2. 한 번에 설정 / One-command setup

```sh
paperwork-bot setup \
  --server https://paperwork.example.com \
  --code ABC234 \
  --name my-mac \
  --folder ~/Projects:ro \
  --folder ~/Documents/paperwork:rw
```

`setup`은 순서대로 다음을 수행합니다.

1. 서버 URL을 검사합니다. 원격지는 `https://`만 허용하고, plain HTTP는 `127.0.0.1`/`localhost` 개발용만 허용합니다.
2. 6자리 pairing code를 정규화·검증합니다. 잘못된 코드 형식이면 파일을 만들기 전에 종료합니다.
3. `~`와 `%USERPROFILE%`를 확장하고 folder grant를 검증합니다. `ro`는 읽기 전용, `rw`는 읽기·쓰기·셸 실행 권한입니다.
4. 통합 endpoint 설정을 쓰고 `POST /api/endpoints/pair`로 페어링합니다.
5. 자격증명과 raw device token을 owner-only 파일로 분리 저장합니다.
6. 네트워크 없이 로컬 readiness doctor를 실행합니다.
7. 기본적으로 현재 OS용 서비스 파일을 설치하고 load/register합니다.

선택 옵션: `--config`, `--cred`, `--token-file`, `--os macos|linux|windows`, `--service-dir`, `--no-service`, `--no-load`.
`--service-dir`를 지정하면 서비스 파일을 그 디렉터리에만 쓰고 OS 등록은 건너뜁니다.

## 3. 통합 설정 파일 / Unified endpoint files

기본 위치는 모두 `~/.paperwork/`입니다.

| File | Purpose |
| --- | --- |
| `endpoint.json` | `server_url`, `endpoint_name`, `allowed_folders`를 담는 통합 endpoint 설정 (`0600`) |
| `credentials.json` | device identity, company id, token SHA-256 hash, expiry, folder grants (`0600`) |
| `device.token` | endpoint-run 인증에 사용하는 raw device token (`0600`) |
| `audit.jsonl` | endpoint-run 실행 감사 로그 (기본 위치, 옵션으로 변경 가능) |

Raw device token은 stdout/stderr에 출력하지 않습니다. `credentials.json`에는 raw token 대신 해시만 저장합니다.
이전 위치의 개인 endpoint 설정은 자동으로 신뢰하지 않습니다. 새로 `setup`을 실행하세요.

## 4. 개별 명령 / Individual commands

### `endpoint-pair`

낮은 수준의 페어링만 수행합니다. 보통은 `setup`을 사용하세요.

```sh
paperwork-bot endpoint-pair \
  --server https://paperwork.example.com \
  --code ABC234 \
  --folder ~/Projects:ro \
  --cred ~/.paperwork/credentials.json \
  --token-file ~/.paperwork/device.token
```

성공하면 device id, bot name, company id, token preview만 JSON으로 출력합니다.

### `endpoint-doctor`

```sh
paperwork-bot endpoint-doctor
paperwork-bot endpoint-doctor --json
paperwork-bot endpoint-doctor --config /path/to/endpoint.json
```

설정 파일 권한, 서버 URL 형태, folder grant, outbox 기록 가능 여부, 로컬 CLI 탐지 상태를 검사합니다.
네트워크 호출은 하지 않습니다. 준비되면 종료 코드 0, 실패 항목이 있으면 1입니다.

### `endpoint-run`

```sh
paperwork-bot endpoint-run \
  --config ~/.paperwork/endpoint.json \
  --cred ~/.paperwork/credentials.json \
  --token-file ~/.paperwork/device.token \
  --audit-log ~/.paperwork/audit.jsonl
```

저장된 설정·자격증명·token 해시를 검증한 뒤 heartbeat/poll/execute/ack 루프를 실행합니다.
`--poll-ms`, `--heartbeat-ms`, `--max-ticks`, `--transport auto|http|wss` 옵션이 있습니다.
서비스 파일은 `paperwork-bot endpoint-run --config <path>` 형태로 이 명령을 시작합니다.

### `install-service`

```sh
paperwork-bot install-service \
  --os macos \
  --server https://paperwork.example.com \
  --name my-mac \
  --config ~/.paperwork/endpoint.json
```

- macOS: `si.insightflo.paperwork-bot.plist` LaunchAgent
- Linux: `paperwork-bot.service` systemd user unit
- Windows: `install-paperwork-bot-task.ps1` Scheduled Task registration script

`--binary`로 실행 파일 경로를 지정할 수 있습니다. `--service-dir`는 파일만 쓰고 등록을 건너뛰며, `--no-load`는 등록/로드를 비활성화합니다.
공백이 있는 Windows 경로는 service script 안에서 `endpoint-run --config "C:\path with spaces\endpoint.json"`처럼 인용됩니다.

### 기타 조회 명령

```sh
paperwork-bot detect-clis
paperwork-bot endpoint-scan --folder ~/Projects --max-files 500 --max-depth 3
paperwork-bot endpoint-audit --log ~/.paperwork/audit.jsonl --limit 20
paperwork-bot render-service --os linux --server https://paperwork.example.com --name my-linux
```

`init`은 오래된 저수준 config writer로 남아 있지만 페어링 onboarding에는 사용하지 마세요. 새 설치는 `setup`이 기준입니다.

## 5. 보안 경계 / Security boundary

- Folder grant는 OS 샌드박스가 아니라 bot이 스스로 enforce하는 경로 제한입니다.
- `ro`는 읽기/목록만 허용하고, `rw`는 쓰기와 해당 작업 디렉터리에서의 셸 실행을 허용합니다.
- Unix는 `sh -c`, Windows는 `cmd /C`로 실행하며 명령은 현재 사용자 권한으로 동작합니다.
- 설치·자격증명 디렉터리는 Unix에서 `0700`, 민감 파일은 `0600`입니다.
- pairing 응답의 raw token은 파일에만 저장하고 출력에서는 숨깁니다.
- installer는 checksum 검증 없이 실행 파일을 추출하거나 설치하지 않습니다.

## 구현 근거 / Source reference

- [POSIX installer](../scripts/install-paperwork-bot.sh), [PowerShell installer](../scripts/install-paperwork-bot.ps1)
- [Release workflow](../.github/workflows/release-bot.yml), [CLI](../crates/bot-runtime/src/main.rs)
- [Setup](../crates/bot-runtime/src/endpoint_setup.rs), [Service generation](../crates/bot-runtime/src/service_install.rs)
- [Doctor](../crates/bot-runtime/src/endpoint_doctor.rs), [Runner](../crates/bot-runtime/src/endpoint_runner.rs)
