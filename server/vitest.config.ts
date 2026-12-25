import { configDefaults, defineConfig } from "vitest/config";

// [ci-serial-split] 중량 통합 스위트 5종(동시 4-fork embedded-PG + Python 락 경합, 그리고
//   샤드 구성에 민감한 타이밍 취약 스위트)은 전용 직렬 잡 verify-tests-serial 이
//   --no-file-parallelism 으로 독점 실행한다. 병렬 샤드 (verify-tests 1~3)에서는
//   PAPERCLIP_CI_EXCLUDE_SERIAL_SUITES=1 일 때만 이 파일들을 추가 제외해
//   중복 실행·경합을 원천 차단한다. configDefaults.exclude 와 합집합으로
//   배제해 기본 제외 목록(node_modules, dist 등)을 100% 보존하며, 미설정 시 기존대로 포함한다.
// [delegate-fix 직렬 이유 2026-11-14] mission-owner-delegate-fix.integration 은 샤드 구성에
//   따라 CI에서만 실패하는 타이밍 취약성이 입증됨(프로브 PR #732: 코드 변경 0 + 테스트 파일
//   1개 추가만으로 샤드3 편성이 바뀌어 [①GREEN] 'failed'≠'completed' 재현, run 43600551430).
const serialOnlySuites = process.env.PAPERCLIP_CI_EXCLUDE_SERIAL_SUITES === "1"
  ? [
      "src/__tests__/heartbeat-c5-public-activation.test.ts",
      "src/__tests__/qa-remediation-admission-root.test.ts",
      "src/__tests__/mission-owner-authority-flow.integration.test.ts",
      "src/__tests__/mission-owner-delegate-fix.integration.test.ts",
      "src/__tests__/plugin-runtime-drain.test.ts",
    ]
  : [];

export default defineConfig({
  test: {
    environment: "node",
    isolate: true,
    // [loopback S1-40/S1-41] supertest의 요청별 서버가 부르는 인자 하나 listen(0)만
    //   테스트 프로세스에서 127.0.0.1로 동기 바인딩한다. 무호스트 listen(0)은 '::'
    //   와일드카드에 바인딩되고 macOS는 127.0.0.1에서 이미 점유 중인 와일드카드 포트를
    //   배정해 다른 로컬 프로그램이 응답할 수 있다(실측 9/1000). 제품 코드는
    //   listen(port, host, cb)을 쓰므로 영향이 없다.
    //   상세: src/__tests__/helpers/loopback-listen-setup.ts
    // [home S1-45] test-home-per-file-setup는 각 테스트 파일 import 전에 실행되어
    //   PAPERCLIP_HOME을 실행당 1회 만든 임시 루트(test-home-root-global-setup,
    //   PAPERWORK_TEST_HOME_ROOT) 아래 파일별 폴더로 지정한다. 호출자가
    //   PAPERWORK_HOME/PAPERCLIP_HOME을 명시하면 건드리지 않고, 두 변수를 스스로
    //   바꾸는 기존 테스트도 그대로 동작한다. 상세: helpers/test-home-per-file-setup.ts
    setupFiles: [
      "./src/__tests__/helpers/test-home-per-file-setup.ts",
      "./src/__tests__/helpers/loopback-listen-setup.ts",
    ],
    // [목적] 파일별 child process 분리 → process.env / globalThis 변이가 다른
    //   테스트 파일로 누출되지 않게 한다. 여러 server 테스트가 process.env
    //   (HOME, PAPERCLIP_HOME, CODEX_HOME, ... )를 바꾸는데, 기본 threads 풀에선
    //   같은 worker의 뒤따른 파일로 새어나가 순서 의존적 flake를 일으킨다.
    //   forks 풀이 파일별 프로세스를 보장해 cross-file leak을 원천 차단한다.
    //   (env-mutating 테스트들의 afterAll restore는 threads에서도 안전하게 하는
    //   defense-in-depth로 유지.)
    pool: "forks",
    testTimeout: 10_000,
    // [hook-budget] embedded-PG teardown($client.end + tempDb.cleanup)는 shard 부하에서
    //   10s 기본 hook 예산을 넘는다(run 43170498991 plugin-runtime-drain "Hook timed out
    //   in 10000ms"). 테스트 본문 예산은 10s로 유지하고 정리 훅만 60s 헤드룸을 준다.
    hookTimeout: 60_000,
    // [home S1-45] 실행당 임시 루트를 mkdtempSync(os.tmpdir()/paperwork-tests-*)로
    //   만들고 teardown에서 그 경로만 제거한다. process.prependListener("exit")
    //   동기 정리(vitest 자체 exit 핸들러보다 먼저)로 Ctrl-C도 청소한다.
    //   첫 번째 등록 → teardown 역순으로 PG 종료 뒤에 루트가 삭제된다.
    //   상세: helpers/test-home-root-global-setup.ts
    globalSetup: [
      "./src/__tests__/helpers/test-home-root-global-setup.ts",
      "./src/__tests__/helpers/embedded-postgres-global-setup.ts",
    ],
    exclude: [...configDefaults.exclude, ...serialOnlySuites],
  },
});
