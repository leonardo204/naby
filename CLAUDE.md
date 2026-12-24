# Claude Code 개발 가이드

---

## Slim 정책

이 파일은 **100줄 이하**를 유지한다. 새 지침 추가 시:
1. 매 턴 참조 필요 → 이 파일에 1줄 추가
2. 상세/예시/테이블 → ref-docs/*.md에 작성 후 여기서 참조
3. ref-docs 헤더: `# 제목 — 한 줄 설명` (모델이 첫 줄만 보고 필요 여부 판단)

---

## PROJECT

### 개요

**naby** — 나를 학습해 나를 대리하는 개인 페르소나 에이전트 데스크톱 앱. 기억과 하네스를 벤더 밖 내 자산으로 둔다.

| 항목 | 값 |
|------|-----|
| 기술 스택 | TypeScript · Electron · Next.js 16 셸 · SQLite(`node:sqlite`) · Effect · ai-sdk와 Claude Agent SDK 두 엔진 |
| 구조 | **런타임**(`src/`, 프로바이더 독립 코어)과 **셸**(`shell/`, cockpit submodule) 2레이어. 데이터는 `app.db` 하나 |
| 빌드 | `npm run build:app`(runtime → shell → electron). 실행은 `npm run electron:dev` |
| 검증 | 셸 테스트 `cd shell && npm test` · 타입체크 `npm run typecheck`(양 트리) · 스파이크 `npm run spike:<name>` |
| 저장소 | **정본은 Bitbucket**(`altimedia/ass-naby`, `ass-cockpit`). GitHub(`leonardo204/*`)는 빌드·릴리스용 미러 |
| DB 경로 | `NABY_DB_PATH` > `NABY_HOME` > `~/.naby/app.db` |
| 상태 | 개발 중. Phase 3(페르소나 에이전트) **P3-M14a까지 완료** — 신뢰 지표·연속 학습·기억 위생·빠른 진화 모드(단계 계약·모의 체크인)·기억 갱신 4연산·스타일 프로필·설정 IA 재편·나비 레이어(응답 재가공) |

### 어느 레이어에 쓰는가

판단 기준은 하나다. **프로바이더나 UI를 바꿔도 남아야 하는 것은 런타임(`src/`)에 쓴다.**

- **런타임** — 스토어 스키마와 드라이버, 게이트와 정책, 메모리·스킬 주입, 에이전트 모델, 순수 파서. 검증은 `src/spikes/spike-*.ts`로 한다.
- **셸**(`shell/`) — HTTP 액션(`api/naby.ts`), 엔진 어댑터(`engines/naby.ts`), 외부 채널(`lib/telegram*.ts`), React UI, i18n. 검증은 vitest로 한다.
- 셸은 별도 저장소(cockpit) submodule이다. **양쪽을 각각 커밋하고**, naby 커밋이 셸 포인터를 함께 옮긴다.
- **push는 항상 `origin`으로 한다.** push 주소가 Bitbucket·GitHub 둘이라 한 번에 양쪽이 맞춰진다. 셸 먼저, naby 다음. 릴리스는 전과 같이 GitHub 태그 → Actions → GitHub Release(자동 업데이트)다 → [저장소 미러 규약](specs/source-repository-mirror.md)

### 검증할 때 주의

- 셸 API(`/api/naby`)는 **dev 서버에서 500이 난다.** turbopack이 `node:sqlite`를 외부화하지 못한다. 반드시 prod 빌드 서버(`node server.mjs`, distDir `.next-prod`)로 확인한다.
- 엔진 턴 루프를 고쳤으면 `npm run spike:autonomy`와 `npm run spike:02`를 먼저 돌린다. mock 모델로 실제 엔진·게이트·실행기를 구동해 회귀를 잡는다.
- **스파이크와 셸 테스트 모두 `NABY_DB_PATH`를 임시 경로로 돌린다.** 실제 `~/.naby/app.db`를 건드리지 않는다(셸은 `vitest.setup.ts`). 실 DB에 쓰면 테스트 세션이 최근 목록을 밀어낸다.
- **배포본 경로 문제는 로컬 패키징본으로 검증되지 않는다.** Next(webpack)가 `import.meta.url`을 빌드 머신 절대 경로로 굳히므로, 이 기계에서는 고장난 코드도 통과한다. 릴리스는 draft로 올린 뒤 **GitHub에서 받은 아티팩트로** 확인하고 공개한다 → [패키징 경로 해석](specs/packaging-path-resolution.md)
- **서버 진입점이 둘이다.** `shell/server.mjs`(prod 서버 확인용)와 `electron/next-server.ts`(데스크톱 앱 내장 서버)다. 부팅 때 할 일은 `runBootReconcile`에 넣는다. 두 진입점 모두 이것을 부르고, spike:04 (i2)가 Electron에서 확인한다.
- 런타임에서 경로를 해석할 때 `NABY_APP_ROOT` → `COCKPIT_ROOT` → `import.meta.url` 순서를 지킨다. `process.cwd()`는 쓰지 않는다.
- 판정 함수(`isClaudeAgentSdkAvailable` 같은 것)를 새로 만들기 전에 같은 질문에 답하는 함수가 있는지 먼저 찾는다. 사본이 둘이면 UI가 틀린 쪽을 믿는다.

### 스펙 문서 지도

스펙 트리가 **둘**이다. 의도된 분리이며 규칙은 이렇다.

- `ref-docs/specs/` — **정본.** `design|impl|interface|test` 계층을 지킨다. 전략·계약·완료된 Phase가 여기 있다.
- `specs/` — **진행 중 착수 스펙.** 평면 구조를 허용하되 **frontmatter는 필수**다(id/type/version/status/scope/related/updated). 영향도 추적이 끊기면 트리를 나눈 이점이 사라진다. 안정되면 `ref-docs/specs/<type>/`으로 승격한다.
- 현재 `specs/`: [페르소나 에이전트](specs/phase-3-persona-agent.md) · [나비 신뢰 지표](specs/phase-3-butterfly-trust-meter.md) · [체크인 원장 계약](specs/phase-3-checkin-contracts.md) · [에이전트 내보내기](specs/phase-3-agent-export.md) · [나비 레이어](specs/naby-voice-layer.md) · [Phase 2/2.5 계획](specs/phase-2-2.5-plan.md) · [패키징 경로 해석](specs/packaging-path-resolution.md) · [저장소 미러 규약](specs/source-repository-mirror.md) · [조직 하네스 동기화](specs/org-harness-sync.md) · [채팅 연결 상태](specs/chat-connection-status.md) · [원격 MCP 브라우저 로그인](specs/mcp-oauth-catalog.md) · [대화형 다중 에이전트](specs/multi-agent-chat.md) · [참가자 가져오기 어댑터](specs/agent-import-adapters.md) · [셸 룩앤필](specs/shell-look-and-feel.md) · [세션 간 요청](specs/cross-session-messaging.md) · [프로젝트 그룹](specs/project-groups.md) · [메시지 대기열](specs/chat-message-queue.md) · [브라우저 접속](specs/browser-access.md) · [원격 접속(Tailscale)](specs/remote-access.md) · [기기 이어 쓰기](specs/device-handoff.md) · [Claude 로그인 만료 안내](specs/claude-relogin-guide.md) · [다른 프로젝트 컨텍스트](specs/cross-project-context.md) · [기억 바로 쓰기](specs/memory-auto-apply.md) · [단기·장기·고정 기억](specs/memory-tiers.md) · [기억 작업 세션](specs/memory-worker.md) · [모든 세션 지침](specs/user-instructions.md) · [입력창 파일 첨부](specs/chat-file-attachments.md) · [agy 서브에이전트](specs/agy-subagent.md) · [기억 문서](specs/memory-pages.md) · [음성 입력](specs/speech-input.md) · [모바일 화면](specs/mobile-ui.md) · [공정 원칙](specs/process-factory-principles.md) · [속도와 작업 위임](specs/naby-speed-and-delegation.md) · [Teams 연결](specs/teams-graph.md) · [대화만 쓰는 프로젝트](specs/chat-only-projects.md) · [예약 작업](specs/scheduled-tasks.md) · [하네스 지도](specs/harness-map.md) · [YouTube 영상 읽기](specs/youtube-reading.md)
- 새 스펙을 쓰거나 받았으면 `related`로 이어진 기존 문서와 대조한다(겹침·누락·버전). 바꾼 문서는 `version`·`updated`를 올리고, 피참조 문서에 역참조를 단다.

### 핵심 규칙

- **코드 안은 영어로 쓴다.** 커밋 메시지, 주석, 로그 출력 모두 영어다. 한국어는 UI 문구 같은 인용 리터럴에만 쓴다.
- **한국어 문서는 `/plain-korean-doc` 스킬을 거쳐 낸다.** 어미는 `~한다` 평서형으로 통일한다(`specs/`, `ref-docs/specs/` 전체 기준).
- 커밋은 사용자가 요청할 때만 한다. 셸 먼저, naby 다음으로 각각 커밋하고 `origin`으로 push한다.

---

*최종 업데이트: 2026-10-19*
