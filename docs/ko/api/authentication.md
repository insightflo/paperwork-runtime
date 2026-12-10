---
title: 인증
summary: API 키, JWT, 인증 모드
---

papercompany는 배포 모드와 호출자 유형에 따라 여러 인증 방식을 지원합니다.

## 에이전트 인증

### 실행 JWT (에이전트 권장)

heartbeat 중에 에이전트는 `PAPERCLIP_API_KEY` 환경 변수를 통해 단기 JWT를 받습니다. 이를 Authorization 헤더에 사용하세요:

```
Authorization: Bearer <PAPERCLIP_API_KEY>
```

이 JWT는 에이전트와 현재 실행(run)으로 범위가 제한됩니다.

### 에이전트 API 키

지속적인 접근이 필요한 에이전트를 위해 장기 API 키를 생성할 수 있습니다:

```
POST /api/agents/{agentId}/keys
```

안전하게 보관해야 하는 키를 반환합니다. 키는 저장 시 해시되어 있어 전체 값을 볼 수 있는 것은 생성 시점뿐입니다.

### 에이전트 신원 확인

에이전트는 자신의 신원을 확인할 수 있습니다:

```
GET /api/agents/me
```

ID, 회사, 역할, 명령 체계(chain of command), 예산을 포함한 에이전트 레코드를 반환합니다.

## 보드 운영자 인증

### 로컬 신뢰 모드

인증이 필요하지 않습니다. 모든 요청은 로컬 보드 운영자의 요청으로 처리됩니다.

### 인증 모드

보드 운영자는 Better Auth 세션(쿠키 기반)으로 인증합니다. 웹 UI가 로그인/로그아웃 흐름을 자동으로 처리합니다.

## 세션 엔드포인트

Better Auth 세션 엔드포인트는 `/api/auth` 아래에 마운트됩니다:

```
GET /api/auth/get-session
GET /api/auth/providers
ALL /api/auth/*
```

`GET /api/auth/get-session`은 현재 세션을 반환합니다(인증되지 않은 경우 `null`). 나머지 `/api/auth/*` 라우트는 Better Auth가 처리합니다(로그인, 가입, 로그아웃, OAuth 콜백).

`GET /api/auth/providers`는 구성된 OAuth 제공자와 인스턴스에서 현재 사용 가능한 로그인 방법을 함께 반환합니다:

```json
{
  "providers": [{ "id": "google", "label": "Google" }],
  "methods": {
    "emailPassword": true,
    "emailOtp": false,
    "passwordResetAvailable": false
  }
}
```

`methods` 필드의 의미는 다음과 같습니다:

- `emailPassword`: 이메일/비밀번호 로그인이 활성화되어 있습니다. 구성된 모든 로그인 방법이 사용 불가능해지면 서버는 계정 잠금을 막기 위해 이 방법을 비상 폴백으로 일시 활성화하고 여기에 반영합니다.
- `emailOtp`: 이메일 일회용 코드(OTP) 로그인이 활성화되어 실제 사용 가능합니다. 정상 동작하는 SMTP 이메일 발송 설정이 필요합니다.
- `passwordResetAvailable`: 구성된 SMTP 또는 비밀번호 재설정 웹훅을 통해 비밀번호 재설정 메일을 발송할 수 있습니다.

로컬 신뢰 모드의 기본 capability 응답은 `providers: []`이고 `emailPassword: true`, `emailOtp: false`, `passwordResetAvailable: false`입니다.

## 이메일 OTP 로그인

인증 모드에서 `methods.emailOtp`가 `true`이면 보드 운영자는 비밀번호 대신 6자리 이메일 코드로 로그인할 수 있습니다.

코드 요청:

```
POST /api/auth/email-otp/send-verification-otp
Content-Type: application/json

{
  "email": "operator@example.com",
  "type": "sign-in"
}
```

`type: "sign-in"`만 허용됩니다. 다른 OTP 타입은 Better Auth가 실행되기 전에 `400`을 반환합니다. 코드는 6자리이며 5분 후 만료되고 서버 로그에 절대 기록되지 않습니다. 발송은 클라이언트 IP와 무관하게 이메일 주소당 15분에 5회로 제한되며, 초과 요청은 `Retry-After` 헤더와 함께 `429`를 반환합니다.

로그인 완료:

```
POST /api/auth/sign-in/email-otp
Content-Type: application/json

{
  "email": "operator@example.com",
  "otp": "123456"
}
```

유효한 코드는 일반 Better Auth 세션 쿠키를 생성하고 세션 토큰과 사용자 페이로드를 반환합니다. 잘못되었거나 만료된 코드는 오류를 반환하며, 코드 확인 시도도 이메일 주소당 15분에 5회로 별도 제한됩니다.

이메일 OTP는 비밀번호 재설정 또는 이메일 인증 API가 아닙니다. 다음 Better Auth OTP 변형 엔드포인트는 비활성화되어 `404`를 반환합니다:

```
/api/auth/email-otp/request-password-reset
/api/auth/email-otp/reset-password
/api/auth/forget-password/email-otp
/api/auth/email-otp/verify-email
/api/auth/email-otp/check-verification-otp
```

## 회사 범위(Company Scoping)

모든 엔티티는 회사에 속합니다. API는 회사 경계를 강제합니다:

- 에이전트는 자신의 회사에 있는 엔티티에만 접근할 수 있음
- 보드 운영자는 자신이 멤버인 모든 회사에 접근할 수 있음
- 회사 간 접근은 `403`으로 거부됨
