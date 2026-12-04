---
id: org-harness-sync
title: 조직 하네스 동기화 — altimedia-harness를 naby 기본 하네스로 따라간다
type: design
version: 0.11.3
status: active
scope: Skill Hub의 altimedia-harness 플러그인을 naby의 조직 하네스로 받아 와 자동 갱신하고, 스킬·훅·집계·인증 차단을 두 엔진에서 같은 동작으로 실행한다. 기존 사용자가 앱을 업그레이드할 때 끊김 없이 넘어오는 이전 계획을 포함한다. 플러그인 형식 일반 지원(임의 마켓플레이스)은 범위 밖이다.
related: [skill-hub-builtin, harness-standalone, phase-1_6-harness-contracts, phase-1_6-harness-ownership, packaging-path-resolution, chat-connection-status, phase-1-contracts, mcp-oauth-catalog, memory-pages]
updated: 2026-12-04
---

# 조직 하네스 동기화 — altimedia-harness를 naby 기본 하네스로 따라간다

사내 공통 AI 하네스(altimedia-harness)를 naby에서도 쓴다. Claude Code에 플러그인으로 설치한 것과 같은 스킬·훅·집계가 naby의 두 엔진(Claude Agent SDK, ai-sdk)에서 같은 동작으로 돈다. Skill Hub에서 새 버전이 나오면 naby도 따라간다.

## 1. 결정 사항 (사용자 결정, 2026-10-07)

| 항목 | 결정 |
|---|---|
| 갱신 | Skill Hub 버전이 바뀌면 naby 하네스도 자동으로 갱신한다 |
| 집계 | naby 사용분도 사내 적용률(H1~H4)에 잡힌다 |
| 인증 차단 | Atlassian 인증 전에는 naby에서도 프롬프트를 막는다 |
| 스킬 훅 | task·ctx의 훅을 naby에서 실행한다 |
| 세션 종료 | 탭 닫기와 앱 종료를 세션 종료로 본다 |
| 인증 유예 | 기존 사용자는 업그레이드 후 7일 동안 막지 않는다 |
| 같은 이름 사본 | 자동으로 끄지 않는다. 알림을 띄우고 사용자가 고른다 |
| naby 사용분 구분 | 집계에서 naby를 따로 센다. Skill Hub 0.8.0이 받아 준다(§3.7, 부록 A) |
| Atlassian | 공식 원격 MCP의 브라우저 OAuth **하나로 통일**한다. API 토큰 방식(`mcp-atlassian`)은 없앤다(§3.8, §4.4) |
| 새 버전 알림 | 새 버전은 묻지 않고 설치한다. 설치한 뒤 버전마다 한 번 팝업으로 알린다(§3.1, 2026-10-08) |
| 허용 목록 밖의 새 훅 | 패키지와 함께 설치해 두고, 실행은 그 훅을 허용 목록에 넣은 naby 업데이트 뒤로 미룬다. 팝업에 몇 개가 기다리는지 적는다(§3.5, 2026-10-08) |
| 필수로 취급 | 조직 하네스는 필수로 취급해 상태 줄에 늘 표시하고, 연결이 안 되면 빨강으로 알린다. 사용을 막지는 않는다 — 차단은 §4.6의 Atlassian 규칙뿐이다(사용자 결정, 2026-10-08) |
| 연결 상태 표시 | 채팅 입력창 아래에 Atlassian과 Skill Hub 상태를 한 줄로 보여 준다. 설계는 [chat-connection-status](chat-connection-status.md)에 있다(§3.9, 2026-10-08) |
| 끄는 설정 없음 | 조직 하네스는 필수라 사용자가 끄는 설정을 두지 않는다. 예전 체크박스로 꺼 둔 사용자도 업데이트하면 켜진다. 막는 범위는 그대로 §4.6뿐이다(§4.8, 사용자 결정, 2026-10-12) |

## 2. 지금 naby와의 차이

altimedia-harness 0.7.1을 직접 열어 확인한 내용이다(`~/.claude/plugins/cache/altimedia-skills/altimedia-harness/0.7.1`). M4에서 Skill Hub의 0.8.1도 받아 열어 봤다. 아래 표는 0.8.1에서도 같다. 달라진 점은 7.8에 적었다.

| 플러그인 구성 | naby 현황 | 차이 |
|---|---|---|
| MCP `skill-hub`·`cic` | 시스템 MCP 프리셋에 같은 주소로 있다(skill-hub-builtin §2.1, §2.7) | 없음 |
| MCP `atlassian` | 플러그인은 공식 원격 MCP(`https://mcp.atlassian.com/v1/mcp`, 브라우저 OAuth)다. naby 프리셋은 `mcp-atlassian` stdio(API 토큰)다 | 서버 종류와 도구 이름이 다르다. pdoc 0.12.0은 공식 MCP의 도구(`getConfluencePage`, `searchConfluenceUsingCql`, `createConfluencePage`)를 기본으로 부른다. naby의 `atlassian` 프리셋을 OAuth로 바꾼다(§3.8) |
| 스킬 task·pdoc·ctx | 없다 | 크기와 파일 구성이 naby 스킬 모델과 맞지 않는다(아래) |
| 훅 7종 | 훅 개념이 없다. 가져오기는 훅을 세기만 하고 실행하지 않는다(phase-1_6 계약 §4) | 실행기가 필요하다 |
| 버전 따라가기 | 내장 번들은 없을 때만 만들고 본문을 덮어쓰지 않는다(skill-hub-builtin §2.7) | 갱신 경로가 필요하다 |

**스킬 크기.** `SKILL.md`만 pdoc 84KB, ctx 33KB, task 24KB다. naby는 스킬 본문을 턴마다 시스템 프롬프트에 넣고 그 상한이 3000토큰이다(`skill-inject.ts`). 셋 중 어느 것도 들어가지 않는다. Claude Code는 이름과 설명만 늘 보여 주고 본문은 부를 때 읽는다. naby에도 이 방식이 필요하다(§3.3).

**파일 묶음.** 세 스킬은 파일을 10~68개 가진다. Python 스크립트, 참고 문서, 템플릿이고, 본문이 상대 경로로 가리킨다. naby 스킬은 파일이 아니라 `harness_items`의 행이라 이 경로가 존재하지 않는다. 패키지를 디스크에 풀어 두어야 한다(§3.1).

**Claude Code 전제.** 본문과 훅이 `Bash`·`Write`·`Edit` 도구 이름, `${CLAUDE_PLUGIN_ROOT}`·`${CLAUDE_SKILL_DIR}`·`CLAUDE_PROJECT_DIR` 환경 변수, `.claude/` 경로를 쓴다. 0.8.x 본문은 스크립트를 `${CLAUDE_SKILL_DIR}`(스킬 폴더) 기준으로 부르고, `${CLAUDE_PLUGIN_ROOT}`는 주로 훅이 쓴다. 자동 갱신되는 본문은 naby가 손으로 고칠 수 없다(내장 번들과 다른 점). 고치는 대신 호환 계층을 둔다(§3.4).

## 3. 설계

### 3.1 패키지를 받아 온다

출처는 Skill Hub 마켓플레이스 하나다.

- 목록: `GET https://skills.altimedia.com/api/v1/marketplace.json`에서 `plugins[name=altimedia-harness]`의 `version`, `source.url`, `source.sha256`을 읽는다.
- 본체: `source.url`(`/api/v1/plugins/altimedia-harness/download`)에서 zip을 받는다. 인증 없이 받아진다(사내망에서 확인, 200, 473,035바이트).
- **sha256이 마켓플레이스 값과 다르면 버린다.** 받은 것을 쓰지 않고, 이전 버전을 그대로 둔다.
- 이 확인은 **서명이 아니라 무결성 확인**이다. 목록과 zip이 같은 서버에서 오므로, 전송 중 손상과 반쯤 받은 파일은 막지만 서버 자체가 뚫린 경우는 막지 못한다. 신뢰의 기준은 `skills.altimedia.com`(HTTPS, 사내망)이다. Claude Code에 같은 플러그인을 설치할 때와 같은 수준이다. 서명은 Skill Hub가 서명 키를 내놓으면 더한다(§6).
- 푸는 곳은 `~/.naby/org/altimedia-harness/<version>/`이다. 다 풀린 뒤에 `current` 표시를 새 버전으로 옮긴다. 도중에 끊겨도 이전 버전이 계속 쓰인다. 직전 버전 하나는 남기고 그보다 오래된 것은 지운다. 다만 아직 돌고 있는 턴이나 훅이 쓰는 폴더는 그 턴이나 훅이 끝날 때까지 지우지 않는다(§4.7).
- 확인 시점은 앱 시작과 그 뒤 6시간마다다. Skill Hub는 스킬이 바뀌면 5분 안에 다시 조립하므로, 하루 안에는 반영된다.
- 6시간 간격은 매번 앞뒤 15분 안에서 무작위로 바꾼다. 같은 시각에 앱을 켠 PC들이 한꺼번에 요청하지 않게 하려는 것이다. 다음 확인은 앞 확인이 끝난 뒤에 잡으므로 겹치지 않는다. 앱 시작 확인, 6시간 확인, 설정 화면의 "지금 확인"은 한 번에 하나만 돈다.
- 조직 하네스가 개발·시험용 `NABY_ORG_HARNESS=0`으로 꺼져 있으면 그 회차의 확인을 건너뛰고 네트워크 요청을 하지 않는다(§4.8). 사용자가 끄는 설정은 없다. `NABY_ORG_HARNESS_SYNC=0`이면 시작 확인도 6시간 확인도 돌지 않는다. 확인하는 동안에도 턴은 기다리지 않는다. 확인이 실패하면 이미 받은 버전을 그대로 쓴다.
- 사내망 밖이거나 서버가 응답하지 않으면 조용히 다음 확인을 기다린다. 이미 받은 버전은 계속 동작한다. 받은 버전이 하나도 없는 첫 실행이면 조직 하네스 없이 동작하고, 설정 화면에 "사내망에 연결되면 받는다"를 표시한다. 인증 차단(§3.6)도 패키지가 없으면 걸지 않는다.
- 런타임에서 경로를 찾을 때는 `NABY_HOME` 기준으로 정한다. 앱 번들 안 경로를 쓰지 않으므로 packaging-path-resolution의 `import.meta.url` 문제와 무관하다.

**설치는 조용히, 알림은 버전마다 한 번.** 새 버전은 묻지 않고 받아서 설치한다. 앱 시작 확인, 6시간 확인, 설정 화면의 "지금 확인" 모두 같다. `current`가 새 버전으로 바뀐 직후에 알림 하나를 남기고, 사용자는 그 뒤에 팝업으로 안다.

- 팝업 문구는 "조직 하네스가 업데이트됐습니다"와 "v이전 → v새 버전"이다. 새 버전에 허용 목록 밖의 새 훅이 있으면 "새 훅 N개(이름)를 설치했습니다. naby가 업데이트된 뒤부터 실행됩니다"를 한 줄 더한다(§3.5).
- 알림은 `settings`의 `harness.org.updateNotice` 하나에 `{version, previous, newHooks, detectedAt, notifiedAt}`로 둔다. 기록은 늘 하나다. 팝업은 `notifiedAt`이 없을 때만 뜬다. 창이 여럿이어도, 앱을 다시 켜도 같은 기록을 읽으므로 한 버전에 한 번만 뜬다.
- **처음 설치할 때는 알리지 않는다.** 이전 버전이 없으면 "업데이트"가 아니다. 버전과 실행하지 않는 훅은 설정 카드가 이미 보여 준다.
- 팝업을 보기 전에 새 버전이 또 오면 하나로 합친다. 기록의 `version`은 새 버전으로 바뀌고, `previous`는 앞 알림의 것을 그대로 둔다. 새 훅에는 이번에 새로 생긴 것과, 앞 알림의 새 훅 중 새 버전에도 남아 기다리는 것을 함께 적는다. 이미 본 알림의 훅은 다시 적지 않는다.
- **닫기는 합친 알림 전체에 적용된다.** 닫기나 "자세히"를 누르면 그 기록 하나에 `notifiedAt`을 적는다. 합쳐진 앞 버전들도 함께 본 것으로 처리된다. 닫기 요청은 기록의 `version`(가장 새 버전)을 가리켜야 한다. 다른 버전을 가리키면, 합쳐지기 전의 앞 버전이라도 무시한다. 오래된 창이 새 버전의 팝업을 지우지 못하게 하려는 것이다. 그 창은 다음 알림 전달 때 합친 팝업을 받는다.
- 최근 버전 변경 10개를 `harness.org.updateLog`에 남긴다. 설정 카드는 그중 새 훅을 더한 버전만 "버전별 새 훅"으로 보여 준다.
- 팝업은 닫을 때까지 남는다. 버전마다 한 번 뜨는 알림이 자리를 비운 사이 저절로 사라지면 아무도 못 본다.
- 전달은 `/ws/global-state`로 한다. 이 채널은 저장소에 쓰기가 있을 때마다 다시 보내므로, 알림을 적을 때와 어느 창에서 닫을 때 모든 창이 곧바로 같은 상태를 받는다. 팝업은 맨 위 창(작업 공간)에 하나만 뜬다. 프로젝트 탭(iframe)마다 뜨지 않는다.

### 3.2 행으로 반영한다

받은 스킬을 `harness_items`에 넣는다.

- 범위(scope)는 `org`, 출처(origin)는 `org:altimedia-harness@<version>`이다. 신뢰 등급(`TrustTier`: user·artifact·external)에는 새 값을 더하지 않는다. 그 타입은 기억과 함께 쓰므로, 조직 항목은 범위 `org`와 검증된 출처로 구분한다.
- **조직 하네스는 켜진 채로 들어온다.** sha256 확인을 거친 Skill Hub 패키지만 해당한다. phase-1_6 계약 §7의 미결 질문("서명된 조직 세트가 켜진 채 도착할 수 있나")에 대한 답이다.
- **사용자가 끈 것은 다시 켜지 않는다.** 내장 번들의 `autoStatus` 규칙(skill-hub-builtin §2.7)을 그대로 쓴다. 키는 `harness.org.<name>.autoStatus`다.
- 행의 `payload.skill`에는 본문을 넣지 않는다. `instructions`는 description 한 단락, `toolRefs`는 `["naby_skill_load", "run_command"]`, 새 필드 `loadMode: "on-demand"`와 `packageRef: "altimedia-harness"`를 둔다. 본문은 패키지 파일에서 읽는다. 이 모양이면 이 기능을 모르는 이전 버전 앱은 `naby_skill_load` 도구가 없어 이 행을 주입하지 않고 `excludedForTools`로 세기만 한다(§4.7).
- 갱신하면 본문과 파일을 새 버전으로 바꾼다. 조직 스킬은 UI에서 읽기 전용이다. 고치고 싶으면 user 범위로 복제해서 고친다. 이름이 같으면 기존 범위 순위(project > user > org, `skill-inject.ts`의 `SCOPE_RANK`)대로 복제본이 조직 것을 가린다.
- 새 버전에서 빠진 스킬은 행을 `removed`로 바꾸고 출처에 `org-withdrawn`을 남긴다. 사용자가 지운 묘비와 구분해서, 다시 들어오면 되살아날 수 있게 한다.

### 3.3 스킬을 필요할 때 불러온다

조직 스킬은 `load: on-demand` 모드로 둔다. 기존 내장 스킬의 주입 방식은 바꾸지 않는다.

- 턴마다 시스템 프롬프트에는 **이름과 description만** 넣는다. 세 스킬의 description 합이 약 770자(약 700토큰)라 기존 예산 안에 들어간다. 이 목록은 본문 예산과 따로 센다.
- 모델은 도구 `naby_skill_load(name)`로 본문을 받는다. 결과는 본문, §3.4의 호환 안내, 스킬 폴더의 절대 경로다.
- 사용자가 `/task start`처럼 스킬 이름을 직접 쓰면(`explicitNames`) 그 턴에 본문을 미리 불러 둔다.
- 스킬 폴더 안의 참고 파일은 기존 `read_file`로 읽는다. 게이트는 `~/.naby/org/` 아래 읽기를 허용한다. 쓰기는 허용하지 않는다.
- 세 스킬은 Python 스크립트를 실행하므로 `run_command`를 요구한다. 셸이 없는 턴(프로젝트를 열지 않은 세션)에서는 목록에서 빼고 `excludedForTools`로 센다. 기존 규칙과 같다.

### 3.4 Claude Code 호환 계층

본문을 고치지 않고, 불러올 때와 실행할 때 차이를 메운다.

**본문을 불러올 때.** `naby_skill_load` 결과 앞에 고정 안내문을 붙인다.

| 본문 표기 | naby에서 쓰는 것 |
|---|---|
| `Bash` | `run_command` |
| `Read` / `Write` / `Edit` | `read_file` / `write_file` / `edit_file` |
| `AskUserQuestion` | 답변 본문으로 묻는다. 되돌리기 어려운 선택은 `naby_checkin`으로 묻는다 |
| `${CLAUDE_PLUGIN_ROOT}` | 이 패키지의 절대 경로(불러올 때 문자열로 바꿔 넣는다) |
| `${CLAUDE_SKILL_DIR}` | 그 스킬 폴더의 절대 경로(불러올 때 문자열로 바꿔 넣는다) |
| `.claude/` | 프로젝트 저장소 안의 파일이면 그대로 쓴다. `~/.claude/` 사용자 설정은 건드리지 않는다 |

**명령을 실행할 때.** 스킬 폴더 아래 스크립트를 실행하는 `run_command`에는 `CLAUDE_PLUGIN_ROOT`, `CLAUDE_SKILL_DIR`, `CLAUDE_PROJECT_DIR`(열린 프로젝트), `HARNESS_CLIENT=naby`, cic 토큰(설정된 경우)을 넣는다. cic 토큰은 `CLAUDE_PLUGIN_OPTION_CIC_TOKEN`과 `CIC_API_TOKEN` 두 이름으로 같은 값을 넣는다. 앞의 것은 플러그인 옵션 이름이고, 뒤의 것은 pdoc의 `template_source.py`가 실제로 읽는 이름이다(사용자 결정, 2026-10-08). 훅에도 같은 두 이름으로 넣는다(§3.5). skill-hub API 키는 넣지 않는다. 스크립트가 쓰지 않는 값이다.

Claude 엔진이 SDK 내장 `Bash`·`Write`·`Edit`를 쓰는 경우에도 이름 표는 같다. 항등 변환이 될 뿐이다. 다만 SDK에는 명령마다 환경을 줄 자리가 없다(7.5). 그래서 Claude 엔진에서는 아래 값을 그 턴의 CLI 프로세스 환경(`query`의 `env`)에 넣는다(사용자 결정, 2026-10-12). 턴을 시작할 때 한 번 읽고(자율 실행이면 단계마다 한 번, 7.11), 어디에도 저장하거나 로그에 남기지 않는다.

| 변수 | 값 |
|---|---|
| `HARNESS_CLIENT` | `naby` |
| `CLAUDE_PROJECT_DIR` | 열린 프로젝트(없으면 넣지 않는다) |
| `CLAUDE_PLUGIN_OPTION_CIC_TOKEN`, `CIC_API_TOKEN` | cic 프리셋의 토큰(설정된 경우만) |
| `CLAUDE_PLUGIN_OPTION_SHUB_API_KEY`, `SHUB_API_KEY` | 지운다 |

조직 하네스가 턴 시작 때 켜져 있고, 패키지가 있고, CLI를 띄우는 순간에도 켜져 있을 때만 넣는다. 토큰을 지우거나 조직 하네스가 꺼지면(§4.8) 다음 턴부터 빠진다. `CLAUDE_SKILL_DIR`은 넣지 않는다. 스킬마다 다른 값이라 프로세스 하나에 한 값으로 두면 두 번째로 불러온 스킬에서 틀린다. `CLAUDE_PLUGIN_ROOT`도 넣지 않는다. 불러온 본문에 이미 절대 경로가 들어가 있어 스크립트가 쓸 일이 없고, CLI 프로세스에서는 Claude Code가 플러그인 훅과 플러그인 MCP 서버에 직접 매기는 이름이다. 집계 토큰은 훅 실행기만 쓴다(§3.7).

두 엔진은 토큰이 닿는 범위가 다르다. AI-SDK 엔진은 스킬 폴더를 가리키는 `run_command`에만 토큰을 넣는다. Claude 엔진은 그 턴의 모든 `Bash` 명령과 하위 에이전트가 토큰을 볼 수 있다. 토큰은 사용자가 naby에 직접 넣은 값이고, 사용자가 이 차이를 받아들였다(2026-10-12, 7.11).

### 3.5 훅 실행기

런타임(`src/`)에 Claude Code 훅 규격과 호환되는 실행기를 둔다. 두 엔진이 같은 실행기를 부른다.

**실행하는 훅과 실행하지 않는 훅.** 패키지의 `hooks/hooks.json`을 읽되, 명령 대상 스크립트가 **허용 목록**에 있는 것만 실행한다.

| 스크립트 | 처리 | 이유 |
|---|---|---|
| `scripts/run-skill-hook.js` (task·ctx 훅) | 실행한다 | 프로젝트 파일만 다룬다 |
| `scripts/metrics-emit.js` (H1~H4) | 실행한다 | 이벤트만 보낸다. 단계 판정 규칙을 Skill Hub가 계속 소유한다 |
| `scripts/activate.js` | 실행하지 않고 naby가 구현한다(§3.6) | `~/.claude/settings.json`의 `enabledPlugins`와 훅을 직접 고친다 |
| `scripts/gate.js` | 실행하지 않고 naby가 구현한다(§3.6) | Claude Code 자격 증명 저장소를 읽는다 |
| `scripts/deps-check.js` | 실행하지 않고 naby가 구현한다(§3.6) | 안내를 Claude Code 화면 형식으로 낸다 |
| 그 밖의 새 스크립트 | 패키지와 함께 설치하되 실행하지 않는다. 설정 화면에 "naby가 아직 지원하지 않는 훅"으로 표시한다. 그 훅이 처음 들어온 버전이면 갱신 팝업과 설정 카드의 "버전별 새 훅"에 이름을 적는다(§3.1) | 새 훅은 naby 릴리스에서 검토한 뒤 허용 목록에 넣는다. 그 naby로 업데이트하면 이미 설치된 훅이 바로 돈다 |

**새 훅을 세는 방법.** 버전이 바뀔 때 새 버전과 이전 버전의 `hooks/hooks.json`이 부르는 스크립트를 비교한다. 허용 목록(`run-skill-hook.js`, `metrics-emit.js`)에도, naby가 대신하는 셋(`activate.js`, `gate.js`, `deps-check.js`)에도 없는 스크립트가 "기다리는 훅"이다. 이전 버전에 없던 것만 "새 훅"으로 센다. 이름과 그 훅이 걸린 이벤트를 앱 로그에 남긴다. 화면에 보여 줄 때는 지금 앱의 허용 목록으로 다시 거른다. naby 업데이트로 허용된 훅은 더 이상 "기다림"으로 보이지 않는다.

훅은 **sha256을 확인한 조직 패키지에서만** 실행한다. 명령은 `node <패키지>/scripts/<이름>.js` 꼴이어야 하고 스크립트가 그 패키지의 `scripts/` 안에 있어야 한다. `node`가 아닌 명령과 naby 시점이 없는 이벤트(`Notification` 등)도 "지원하지 않음"이다. 사용자가 `~/.claude`에서 가져온 훅이나 하네스 세트에 든 훅은 지금처럼 세기만 한다(phase-1_6 계약 §4).

**시점 대응.** 모든 자리가 엔진과 무관하다. 그래서 두 엔진에서 같은 이벤트가 난다.

| Claude Code 이벤트 | naby 시점 |
|---|---|
| `SessionStart` | 이 프로세스에서 처음 보는 세션의 첫 턴, 시스템 프롬프트를 만들기 직전. 새로 만든 세션은 `source: "startup"`, 앱을 다시 시작한 뒤 이어받은 세션은 `source: "resume"`(§4.7)이다. 접은(compact) 뒤에는 `source: "compact"`로 한 번 더 부른다 |
| `UserPromptSubmit` | 사용자 메시지를 받고 엔진에 넘기기 전. 사용자가 쓴 그대로의 글을 넘긴다 |
| `PreToolUse` | 정책 게이트가 도구 호출을 판정하기 직전. 두 엔진 모두 모든 도구(SDK 내장 도구 포함) 앞에서 같은 게이트 함수를 부른다. 순서는 훅 실행 → 정책 판정 → 승인 창이다. 훅이 `deny`면 정책까지 가지 않고 거부한다. 훅의 `ask`는 정책 판정이 끝날 때까지 맡겨 두므로, 정책이 거부하면 훅 창을 띄우지 않는다(7.10) |
| `PostToolUse` | 실행된 도구의 결과가 나온 뒤. 거부된 호출에는 오지 않는다. 기다리지 않는다 |
| `Stop` | 자율 실행의 모든 단계를 포함한 실행 전체가 끝났을 때 한 번. 기다리지 않는다 |
| `PreCompact` | 엔진이 접기 직전. AI-SDK 엔진은 새로 접을 때, Claude 엔진은 SDK의 `PreCompact` 훅에서 부른다 |
| `SessionEnd` | 탭 닫기(세션을 지우기 직전)와 앱 종료. 이 프로세스에서 `SessionStart`를 거친 세션이 대상이다 |

**matcher.** 비었거나 `*`면 모든 대상에 걸린다. `Write|Edit`처럼 영문자·숫자·`_`·`|`만 있으면 그중 하나와 정확히 같을 때 걸린다. 그 밖에는 **정규식**으로 검사한다(Claude Code와 같은 규칙). 0.8.0부터 `^mcp__.*__(confluence_(create\|update)_page\|(create\|update)ConfluencePage)$` 같은 식이 들어 있다. 비교 대상은 도구 이벤트면 아래 입력 절의 변환을 마친 Claude Code 철자의 도구 이름, `SessionStart`는 `source`, `PreCompact`는 `trigger`, `SessionEnd`는 `reason`이다. 정규식이 잘못됐으면 그 훅 항목만 건너뛰고 로그에 남긴다.

**입력.** 표준 입력에 JSON을 준다. 모든 이벤트에 `session_id`, `cwd`(열린 프로젝트), `hook_event_name`, `transcript_path`가 있고, 서브에이전트 안이면 `agent_id`가 붙는다. 이벤트마다 `source`(`SessionStart`), `prompt`(`UserPromptSubmit`), `tool_name`·`tool_input`(도구 이벤트), `tool_response`(`PostToolUse`), `trigger`(`PreCompact`), `reason`(`SessionEnd`)을 더한다.

- `tool_name`과 `tool_input`은 Claude Code 형식으로 바꾼다. `run_command` → `Bash`(`command`), `write_file` → `Write`(`file_path`, 절대 경로), `edit_file` → `Edit`(`file_path`·`old_string`·`new_string`), `read_file` → `Read`(`file_path`)다. MCP 도구는 `mcp__<server>__<tool>` 철자로 넘긴다. SDK 내장 도구와 naby 런타임 도구는 그대로 넘긴다. 이 변환이 빠지면 훅이 오류 없이 아무것도 하지 않으므로, 스파이크가 표 전체를 검사한다.
- `naby_delegate`의 중첩 턴 안 호출에는 `agent_id`(`naby-delegate-<이름>`)를 붙인다.
- `transcript_path`는 그 세션을 Claude Code 형식 JSONL로 내보낸 파일 경로다(`<NABY_HOME>/transcripts/<session>.jsonl`). `PreCompact`와 `SessionEnd` 때 새로 쓴다.

**실행.** `node`로 시작하는 명령은 앱 자신의 실행 파일(`NABY_APP_EXECUTABLE`, 없으면 `process.execPath`)을 `ELECTRON_RUN_AS_NODE=1`로 띄워 실행한다. 사용자 PC에 Node.js가 없어도 된다. Python은 사용자 PC의 것을 쓴다(`run-skill-hook.js`가 찾는다). 훅은 열린 프로젝트 폴더에서 돈다. 훅의 환경 변수는 앱의 환경에 아래를 더하고 뺀 것이다.

| 변수 | 값 |
|---|---|
| `CLAUDE_PLUGIN_ROOT` | 턴이 고정한 패키지 폴더 |
| `CLAUDE_PROJECT_DIR` | 열린 프로젝트(없으면 넣지 않는다) |
| `HARNESS_CLIENT` | `naby` |
| `CLAUDE_PLUGIN_OPTION_CIC_TOKEN`, `CIC_API_TOKEN` | cic 토큰(설정된 경우만) |
| `HARNESS_METRICS_TOKEN` | 활성화(§3.6)로 받은 집계 토큰. 없으면 대신 `HARNESS_METRICS_DISABLED=1`을 넣는다 |
| `HARNESS_TEAM` | 열린 프로젝트의 `.claude/settings.local.json`이나 `.claude/settings.json`에 있는 `env.HARNESS_TEAM`(§3.7). 없으면 앱 환경의 값을 그대로 둔다 |
| `ELECTRON_RUN_AS_NODE` | `1` |
| `CLAUDE_PLUGIN_OPTION_SHUB_API_KEY`, `SHUB_API_KEY` | 지운다. Skill Hub 키는 훅에 가지 않는다 |

**출력 처리.**

| 출력 | 처리 |
|---|---|
| `hookSpecificOutput.additionalContext` | 그 턴의 시스템 프롬프트에 붙인다. `SessionStart`·`UserPromptSubmit`과 compact 뒤의 `SessionStart`가 대상이다. 도구 이벤트·`Stop`·`PreCompact`의 것은 이미 보낸 프롬프트에 붙일 수 없어 훅 로그에만 남긴다(7.6) |
| `permissionDecision: "ask"` | naby 승인 UI로 보낸다. 사유 문구를 그대로 보여 준다. 정책 규칙도 같은 호출을 물으면 승인 창 하나로 합친다(7.10) |
| `permissionDecision: "deny"` | 게이트가 거부한다 |
| `permissionDecision: "allow"` | 의견 없음으로 본다. 게이트가 그대로 판정한다. 훅은 게이트를 조이기만 하고 풀지 못한다. `updatedInput`이 함께 오면 정책이 바뀐 입력을 다시 판정한다(다음 행). 이때도 `allow`가 정책의 `ask`나 `deny`를 풀지 못한다 |
| `hookSpecificOutput.updatedInput` (`ask`·`allow`와 함께) | 정책 게이트가 바뀐 입력으로 판정하고, 허용되면 바뀐 입력으로 실행한다. 훅은 Claude Code 표기로 답하므로 변환 표의 naby 도구는 naby 입력으로 되돌린다. `deny`와 함께 오면 버린다(7.10) |
| `async: true` | 기다리지 않는다 |
| 시간 초과, 실행 실패, 0이 아닌 종료 코드 | 무시하고 턴을 계속한다. 훅 로그에만 남긴다 |

탭이 여러 개면 훅도 세션마다 따로 돈다. ctx 재색인처럼 같은 프로젝트 파일을 쓰는 훅이 겹치지 않도록, 실행기는 `PreCompact`·`SessionEnd` 훅을 프로젝트(`cwd`)마다 한 번에 하나씩만 돌린다. 나머지 훅은 읽기 위주라 동시에 돌린다.

Windows에서는 Python을 `py -3`까지 찾고(`run-skill-hook.js`가 이미 그렇게 한다), `ELECTRON_RUN_AS_NODE`로 띄우는 경로를 Windows 패키징본에서 따로 확인한다.

`SessionEnd`는 앱 종료를 오래 막지 않도록 모든 훅을 동시에 띄우고 전체 5초까지만 기다린다. ctx 훅은 표시 파일을 먼저 쓰도록 짜여 있어, 재색인이 잘려도 다음 `ctx load`가 따라잡는다.

### 3.6 naby가 직접 구현하는 세 가지

**활성화 (`activate.js` 대체).** skill-hub 프리셋에 저장된 API 키로 `GET /api/v1/harness/bootstrap`을 부른다.

- 성공하면 응답의 `env.HARNESS_METRICS_TOKEN`을 받아 naby 설정에 저장하고, 집계 훅에 `HARNESS_METRICS_TOKEN`으로 넘긴다. Claude Code의 `~/.cache/altimedia-harness/activation.json`은 읽지도 쓰지도 않는다.
- 확인은 하루(KST)에 한 번이다. 키를 바꾸면 바로 다시 확인한다. Skill Hub는 이 확인으로 그날 사용자를 센다. 6시간 확인(§3.1)이 매번 이 확인을 거치므로, 앱을 며칠 켜 둔 채로 써도 날짜가 바뀐 뒤 첫 확인에서 키를 다시 확인한다. 같은 날 안에서는 네트워크 요청을 하지 않는다.
- 401이면 조직 하네스를 끄고 설정 화면과 세션 시작에 "Skill Hub 키를 다시 넣어 주세요"를 띄운다. 네트워크 실패는 실패로 보지 않는다.
- skill-hub 프리셋이 없으면 조직 하네스를 받지 않는다. 온보딩의 skill-hub 단계가 곧 설치 단계가 된다.

**인증 차단 (`gate.js` 대체).** 조직 하네스가 켜져 있고 Atlassian OAuth가 준비되지 않았으면 프롬프트를 막고 설정 화면으로 안내한다.

- "준비됨"은 `atlassian` 프리셋(§3.8)에 등록 정보와 OAuth 토큰이 있고, 상태가 "다시 로그인 필요"가 아닌 상태다. "다시 로그인 필요"는 갱신이 그 계열 오류로 끝났을 때와, 연결했는데 도구 목록에 `getConfluencePage`가 없을 때 걸린다(§3.8). 이전 방식(API 토큰)이 남아 있는 상태는 "준비됨"이 아니다(§4.4).
- 한 번 확인되면 하루 동안 다시 보지 않는다.
- 설정 화면은 막지 않는다. `/`로 시작하는 줄 중 naby 명령은 막지 않고, 조직 스킬을 부르는 줄(`/task` 등)은 막는다. 막힌 동안에도 인증할 수 있어야 한다.
- 막힌 프롬프트는 모델에 가지 않고 새 세션도 만들지 않는다. 알림(`atlassian-required`)과 오류 결과만 낸다.
- 끄는 방법은 `HARNESS_GATE=0` 환경 변수 하나다. 플러그인과 같다.

**의존성 점검 (`deps-check.js` 대체).** 세션 시작 때 Python 3과 PyYAML이 있는지 본다. 없으면 설정 화면의 조직 하네스 카드에 설치 방법을 띄운다. 프롬프트는 막지 않는다.

### 3.7 집계

H1~H4는 패키지의 `metrics-emit.js`를 §3.5 실행기로 그대로 돌린다. 어느 이벤트를 어느 단계(입력·맥락·실행·검수·기록)로 볼지와 페이로드 필드는 Skill Hub가 정하고, 바뀌면 자동 갱신으로 따라온다.

| naby 시점(§3.5) | 단계 |
|---|---|
| `SessionStart`(`startup`) | 입력 |
| `UserPromptSubmit` | 맥락 |
| `PostToolUse`, 도구가 `Write`·`Edit`·`Bash`(naby의 `write_file`·`edit_file`·`run_command`)[^matcher] | 실행 |
| `PostToolUse`, 도구가 `^mcp__.*__(confluence_(create\|update)_page\|(create\|update)ConfluencePage)$` | 기록 |
| `Stop` | 검수 |

[^matcher]: `hooks.json`의 matcher `Write|Edit|Bash|^mcp__…$`는 식 전체가 하나의 정규식이고, 앞의 세 낱말은 앞뒤가 묶여 있지 않다. 그래서 Claude 엔진에서는 `MultiEdit`, `NotebookEdit`, `TodoWrite`도 "실행"으로 잡힌다(7.8).

- 보내는 필드는 `session_id`, `team`, `repo`, `event`, `stage`, `harness_version`, `client`, `ts` 여덟 개다. 프롬프트 본문, 파일 경로, 명령은 보내지 않는다.
- `team`은 훅 환경의 `HARNESS_TEAM`이다. naby는 열린 프로젝트의 `.claude/settings.local.json`, `.claude/settings.json` 순서로 `env.HARNESS_TEAM` 하나만 읽어 넣는다. 두 파일에 없으면 앱 환경의 `HARNESS_TEAM`을 쓰고, 그것도 없으면 넣지 않는다. 그러면 스크립트가 `unassigned`로 보낸다. 파일은 턴마다(`SessionEnd`는 그때) 세션의 프로젝트 폴더에서 읽는다. 파일이 없거나 JSON이 깨졌으면 조용히 다음 순서로 넘어가고, 파일에 쓰지는 않는다(사용자 결정, 2026-10-08). Claude Code에서 팀 저장소가 팀 코드를 정하는 자리와 같은 파일이다.
- `repo`는 열린 프로젝트의 `git remote get-url origin`에서 `소유자/이름`만 뽑은 값이다. 리모트가 없으면 폴더 이름이다. `harness_version`은 그 턴이 고정한 패키지 폴더의 `plugin.json`에서 읽는다.
- 서브에이전트 안의 이벤트(`agent_id`가 있는 것)는 세지 않는다. 스크립트가 걸러 낸다. 두 엔진 모두 서브에이전트의 도구 호출에 `agent_id`를 붙여 넘긴다. Claude 엔진은 SDK가 준 값을, AI-SDK 엔진은 `naby-delegate-<이름>`을 쓴다.
- 접은 뒤의 `SessionStart`(`compact`)는 스크립트가 거른다. 이어받은 세션의 `SessionStart`(`resume`)에는 naby가 이 스크립트를 띄우지 않는다(§4.7). 둘 다 새 세션으로 세지 않는다.
- **naby 사용분을 따로 센다.** naby는 훅을 띄울 때 `HARNESS_CLIENT=naby`를 넣고, 활성화 확인(§3.6) 요청에 `X-Harness-Client: naby` 헤더를 붙인다. Skill Hub 0.8.0부터 `metrics-emit.js`가 이 값을 `client` 필드로 보내고, 서버는 설치자·주간 활성 사용자·단계별 이벤트를 도구별로 나눠 센다(부록 A, 반영됨).
- **집계 토큰은 활성화 응답으로 받은 값 하나만 쓴다.** 훅에는 활성화(§3.6) 응답의 `env.HARNESS_METRICS_TOKEN`을 `HARNESS_METRICS_TOKEN`으로 넣는다. 토큰이 없으면 `HARNESS_METRICS_DISABLED=1`을 넣으므로 아무것도 보내지 않는다. `~/.cache/altimedia-harness/activation.json`은 읽지 않는다.
- 공식 OAuth MCP의 쓰기 도구는 "기록"으로 잡힌다. naby는 MCP 도구 이름을 `mcp__atlassian__createConfluencePage` 꼴로 넘기고(§3.5), 0.8.0의 판정 규칙은 이 꼴과 플러그인 쪽 이름을 모두 잡는다.

### 3.8 Atlassian은 OAuth 하나로 간다

> Atlassian 밖의 원격 MCP(바로 연결 목록, URL 자동 감지)에 같은 OAuth 코드를 쓰는 규칙은 [mcp-oauth-catalog](mcp-oauth-catalog.md)가 정한다. 토큰 저장·갱신·재로그인은 이 절을 그대로 따른다.

시스템 MCP 프리셋 `atlassian`을 **공식 원격 MCP + 브라우저 OAuth**로 바꾼다. API 토큰을 받아 `mcp-atlassian`(uvx stdio)을 띄우던 방식은 없앤다. 조직 하네스를 쓰지 않는 사용자에게도 같다. Atlassian 연결 방식은 이것 하나다.

| 항목 | 값 |
|---|---|
| 서버 이름 | `atlassian` 그대로. 플러그인의 서버 이름과도 같다 |
| 전송 | `http`. 주소는 조직 패키지 `.mcp.json`이 정한 값이고, 없으면 `https://mcp.atlassian.com/v1/mcp`다(§3.10) |
| 입력 필드 | 없다. "연결" 버튼 하나다. Confluence 주소·계정·API 토큰 입력란과 uvx 확인을 없앤다 |
| 도구 이름 | `atlassian__getConfluencePage` 꼴로 바뀐다(이전 `atlassian__confluence_get_page`). ctx·pdoc 본문은 뒷부분(`getConfluencePage`)으로 찾으라고 안내한다. Jira 도구도 함께 온다 |

**OAuth 흐름.** `@ai-sdk/mcp` 2.0.15의 `authProvider`(`OAuthClientProvider`)를 구현해 `mcp.ts`의 http 연결에 넘긴다. 구현은 런타임(`src/runtime/mcp-oauth.ts`)에 둔다. 브라우저를 여는 일만 셸이 한다.

1. Atlassian 인증 서버 정보를 받아 동적 클라이언트 등록을 한다(공개 클라이언트, `token_endpoint_auth_method: none`). 브라우저 로그인은 할 때마다 새로 등록한다. 저장한 등록은 그 로그인에서 받은 토큰을 갱신할 때만 쓴다. 저장한 `client_id`를 인증 서버가 지웠거나 만료시키면 서버는 자기 인증 화면에만 "failed to retrieve client"를 띄우고 돌아오는 주소로 오지 않는다. 그래서 naby는 등록이 죽은 줄 알 수 없고, 다시 쓰면 "다시 로그인"이 계속 같은 화면에서 막힌다(1.48.22에서 고쳤다).
2. PKCE(S256)로 인증 주소를 만들고, `127.0.0.1`의 임시 포트로 돌아오는 주소를 둔다. 시스템 브라우저로 연다.
3. 돌아온 코드를 토큰으로 바꾼다.
4. 턴마다 MCP에 연결할 때 `authProvider`가 토큰을 준다. 만료 60초 전부터 미리 갱신한다.

**저장하는 곳.** 클라이언트 등록 정보(`client_id`, 돌아오는 주소), 인증 서버 정보, 액세스 토큰·갱신 토큰, 상태("연결됨"·"다시 로그인 필요")를 app.db의 `settings`에 서버별 JSON 하나(`mcp.oauth.<server>`, Atlassian은 `mcp.oauth.atlassian`)로 둔다. 기존 MCP 비밀값(`mcp_servers` 행의 헤더·환경 변수)과 같은 데이터베이스, 같은 보호 수준이다. 행 안에 두지 않은 까닭은 §4.4가 로그인을 마친 뒤에야 행을 바꾸기 때문이다. 로그인 시점에는 아직 API 토큰 행이 있고, 토큰은 그 전에 있어야 한다. 두 엔진이 이 값 하나만 읽는다. 이 값은 어떤 화면 응답에도 나가지 않는다.

**갱신에서 지킬 것.** ChatGPT OAuth(`src/providers/chatgpt-oauth.ts`)에서 겪은 문제를 그대로 막는다.

- 갱신 토큰이 바뀌면(rotation) 새 값을 **먼저 저장하고** 쓴다. 저장 전에 죽으면 다음 갱신이 `refresh_token_reused`로 실패한다.
- 탭 여러 개가 동시에 갱신하지 않도록 한 번에 하나만 갱신한다(single-flight). 나머지는 그 결과를 기다린다.
- 갱신이 "다시 로그인 필요" 계열 오류로 끝나면 토큰을 지우고 상태를 "다시 로그인 필요"로 바꾼다. 인증 차단(§3.6)이 이 상태를 본다. 네트워크 오류는 다시 로그인으로 보지 않는다.

**"다시 로그인 필요"가 되는 경우.** 상태는 하나이고, 인증 차단·설정 카드의 로그인 버튼·세션 시작 알림이 모두 이 상태를 따른다.

| 신호 | 토큰과 등록 정보 |
|---|---|
| 갱신이 `invalid_grant`·`invalid_client`·`unauthorized_client`(와 `refresh_token_reused` 등)로 끝났다 | 토큰을 지운다. `invalid_client` 계열이면 등록 정보도 지우고, 다음 로그인 때 새로 등록한다 |
| 연결은 됐는데 도구 목록에 `getConfluencePage`가 없다 | 둘 다 그대로 둔다. 다시 로그인할 때 저장된 등록을 그대로 쓴다 |

두 번째는 Atlassian이 죽은 토큰에 401 대신 200과 공개 도구 몇 개만 주기 때문에 둔 규칙이다(7.5, 사용자 결정 2026-10-08). 이때 그 연결은 실패로 처리해 줄어든 도구로 턴을 돌리지 않는다. 갱신을 다시 시도하지 않고, 다음 연결부터는 네트워크 없이 바로 "다시 로그인 필요"로 거절한다. 턴 안의 연결은 어느 경우에도 브라우저를 열지 않고 동적 등록도 하지 않는다.

**내장 `confluence-upload` 스킬을 거둔다.** 이 스킬은 API 토큰을 셸 환경 변수로 받는 CLI를 부르고, `atlassian` 프리셋(API 토큰)을 켜짐 신호로 썼다(skill-hub-builtin §2.7.1). OAuth로 통일하면 둘 다 성립하지 않는다. Confluence 발행은 조직 스킬 pdoc이 OAuth MCP로 맡는다. 거두는 방법은 §4.4에 있다.

**확인했다(2026-10-08).** Atlassian 조직 관리자가 원격 MCP 사용을 막아 두었으면 연결이 실패한다. naby의 동적 등록 클라이언트로 사내 계정 로그인과 동의가 끝까지 되었고 조직 정책에 막히지 않았다(`spike:mcp-oauth-live`, 7.5). §4.4의 전환은 그대로 진행한다.

### 3.9 채팅 입력창 아래 연결 상태

채팅 입력창 아래에 Atlassian과 Skill Hub의 연결 상태를 점과 이름으로 늘 보여 준다. 설계(색 표, 문장, 누르면 하는 일, `status.connections`, 점과 색 변수)는 [chat-connection-status](chat-connection-status.md)에 있다. 이 문서와 맞물리는 규칙은 하나다. **상태 줄은 표시만 한다.** 키가 없으면 Skill Hub가 빨강이지만 naby는 조직 하네스 없이 그대로 돈다(§4.3). 사용자가 끄는 설정은 없다(§4.8). 개발·시험용 `NABY_ORG_HARNESS=0`으로 끄면 빨강이고 끈 상태는 그대로 지켜진다. Atlassian은 유예 중에도 빨강이지만 막는 시점은 §4.6 그대로다.

### 3.10 패키지의 MCP 주소를 따라간다

패키지에는 Claude Code 형식의 `.mcp.json`이 들어 있고, 스킬이 부르는 서버(`atlassian`, `skill-hub`, `cic`)의 주소가 적혀 있다. naby는 이 파일을 MCP 설정으로 불러오지 않는다. 서버는 System MCP 프리셋이고 인증도 naby 방식이다(§3.8). 그래도 **주소는 조직이 정하는 값**이라 따라간다. 0.11.1에서 Atlassian 주소가 `/v1/mcp`에서 `/v2/mcp?tools=all`로 바뀌었는데, naby는 주소를 코드에 상수로 두고 이 파일을 읽지 않아 계속 v1에 붙어 있었다.

규칙은 아래와 같다. 행을 반영하는 자리(§3.2: 턴 경계, 받기를 마친 직후)에서 같이 돌고, 패키지 지문(버전·sha256)이 바뀌었을 때만 일한다.

- `.mcp.json`의 `http` 서버 가운데 `https` 주소만 본다. 파일이 없거나 깨졌으면 서버가 없는 것으로 본다.
- 패키지가 정한 주소를 서버별로 기억한다(`harness.org.mcp.<name>.url`). 나중에 프리셋을 저장하거나 Atlassian 로그인 뒤 행을 만들 때 이 주소를 쓴다. 우선순위는 사용자가 넣은 주소, 패키지 주소, naby 상수 순이다. Atlassian의 옛 설정 키(`atlassian.confluenceUrl`)는 Confluence 사이트 주소였으므로 MCP 주소로 읽지 않는다.
- 패키지 주소가 **지난번 반영한 값에서 바뀌었을 때만** 같은 이름의 naby 행 주소를 고친다. 헤더·인증 방식·상태는 그대로 둔다. 그래서 사용자가 행 주소를 직접 고쳤으면, 조직이 주소를 다시 바꿀 때까지 그 값이 남는다.
- OAuth 행의 주소가 바뀌면 "다시 로그인 필요"로 바꾼다(`reloginReason: server-url-changed`). 토큰은 이전 주소에 대해 받은 것이라 새 주소로 보내지 않는다. 등록한 클라이언트 정보는 남긴다.
- 고치지 않는 행: 에이전트가 제안한 행(`proposed`, 사람이 승인한다), stdio 행(§4.4의 API 토큰 행. 로그인 뒤 바꿀 때 기억한 주소로 만든다).
- 조직 하네스가 꺼져 있거나 받은 패키지가 없으면 아무것도 하지 않는다.

v2로 옮기며 두 가지가 더 바뀌었다(1.48.21, 실제 계정에서 연결 테스트가 "다시 로그인 필요"로 실패해 찾았다).

- **도구 이름.** v2는 페이지 읽기 도구가 `getConfluencePage`가 아니라 `getConfluenceContent`다(쓰기는 `createConfluenceContent`·`updateConfluenceContent`, 검색은 `searchConfluence`). 로그인 확인(§7.4의 줄어든 도구 목록 판정)은 둘 중 하나가 있으면 로그인된 것으로 본다. 둘 다 죽은 토큰에 오는 공개 도구 목록에는 없다.
- **목록이 여러 페이지다.** `?tools=all`은 `tools/list`를 페이지로 나눠 `nextCursor`를 준다. `@ai-sdk/mcp`의 `listTools()`는 한 페이지만 읽으므로, naby가 커서를 따라 끝까지 읽는다(서버 하나에 최대 50페이지, 같은 커서가 다시 오면 멈춘다). 첫 페이지만 읽으면 도구 대부분이 빠지고 로그인 확인도 실패한다.

- **이전 이름 경고.** 설정의 Atlassian 카드는 규칙과 하네스 항목이 지금 서버에 없는 도구 이름을 가리키면 경고한다. 전에는 API 토큰에서 브라우저 로그인으로 넘어갈 때 mcp-atlassian 이름(`confluence_get_page` 꼴)만 한 번 세었다. 그래서 v1에서 v2로 옮긴 뒤에는 v1 이름이 남아 있어도 경고가 없었고, 문구는 v1 이름을 새 이름 예로 들었다. 1.48.22부터 화면을 열 때마다 `atlassian` 행의 주소로 다시 센다(`currentLegacyAtlassianToolRefs`). 주소가 `/v2/`이면 v2에 없는 v1 Confluence 도구 12개(`ATLASSIAN_V1_ONLY_TOOLS`)도 이전 이름으로 본다. 다만 같은 글에 v2 이름이 함께 있으면 두 서버에 맞춰 쓴 것으로 보고 세지 않는다. Atlassian v2 도구 페이지에서 일대일로 바뀐 네 개(`getConfluencePage`→`getConfluenceContent`, `searchConfluenceUsingCql`→`searchConfluence`, `createConfluencePage`→`createConfluenceContent`, `updateConfluencePage`→`updateConfluenceContent`)만 새 이름을 함께 보여 준다. 댓글·하위 페이지·스페이스 도구는 인자 모양이 달라 새 이름을 짐작해 적지 않는다. Jira 이름은 v2에서 바뀌지 않았다.
- **호출 이름은 바꿔 주지 않는다.** 이 대응표는 설정 화면의 안내다. 모델이 v1 이름으로 부른 호출을 v2 이름으로 바꿔 보내지 않는다. 인자 모양이 다르고, 모델은 서버가 준 v2 도구 목록을 그대로 본다. 로그인 확인의 `getConfluencePage`·`getConfluenceContent` 짝(`MCP_OAUTH_REQUIRED_TOOLS`)도 "둘 중 하나가 있으면 로그인됨"이라는 판정일 뿐 이름 변환이 아니다.

구현은 런타임 `org-harness-mcp.ts`, `mcp.ts`의 `listAllTools`, `atlassian-migration.ts`의 `currentLegacyAtlassianToolRefs`다. `spike:org-harness-mcp`(32개)가 주소 규칙과 이전 이름 경고를, `spike:mcp-oauth`(34개)가 v2 이름, 여러 페이지 목록, 로그인마다 새로 하는 클라이언트 등록을 가짜 서버로 확인한다. 실제 Atlassian v2 계정 로그인과 도구 목록은 사람이 확인한다.

## 4. 기존 사용자 이전 — 업그레이드하면 끊김 없이 넘어온다

기존 사용자는 electron-updater로 새 버전을 받는다. 앱을 다시 시작하면 바로 이전이 시작된다. 목표는 셋이다. **업그레이드 직후에도 하던 일을 그대로 이어서 하고, 사용자가 손으로 해 둔 설정은 하나도 잃지 않고, 문제가 생기면 이전 상태로 되돌릴 수 있어야 한다.**

### 4.1 데이터베이스는 바꾸지 않는다

`SCHEMA_VERSION`은 13 그대로다. 조직 항목의 추가 정보는 `harness_items.payload` JSON 안의 새 필드(`loadMode`, `packageRef`)와 `settings`의 새 키(`harness.org.*`)에만 넣는다. 테이블과 열을 추가하지 않는다.

이렇게 하면 업그레이드 때 마이그레이션 단계가 없고, 이전 버전 앱으로 돌아가도 같은 DB를 그대로 연다. 나중에 열이 꼭 필요해지면 기존 방식(열이 없을 때만 `ALTER TABLE ... ADD COLUMN`, `sqlite-store.ts`)을 따른다.

### 4.2 시작을 기다리게 하지 않는다

부팅 순서는 지금과 같다. 조직 하네스 동기화는 창이 뜬 뒤 백그라운드에서 돈다.

1. 앱이 뜨고 이전 세션이 그대로 열린다. 이 시점에 조직 하네스는 아직 없다.
2. 백그라운드에서 패키지를 받고 확인하고 푼다(§3.1).
3. 다 끝나면 행을 반영한다(§3.2). 반영은 턴과 턴 사이에만 한다. 진행 중인 턴에는 끼어들지 않는다.
4. 다음 턴부터 스킬 목록과 훅이 적용된다.

네트워크가 없거나 느려도 1번은 지금과 똑같이 동작한다.

### 4.3 누구에게 켜지는가

토큰 저장을 옵트인으로 보는 기존 원칙(skill-hub-builtin §2.7)을 그대로 쓴다.

| 기존 사용자 상태 | 업그레이드 후 |
|---|---|
| skill-hub 프리셋을 설정했다 | 활성화(§3.6)가 성공하면 조직 하네스가 켜진다 |
| skill-hub 프리셋이 없다 | 동작은 아무것도 바뀌지 않는다. 설정 화면의 조직 하네스 카드에 "Skill Hub 키를 넣으면 사내 하네스가 켜진다"가 보이고, 채팅 상태 줄의 Skill Hub가 빨강이다(§3.9) |
| 키가 거부된다(401) | 조직 하네스를 켜지 않고 키를 다시 넣으라고 안내한다. 다른 기능은 그대로 쓴다 |
| 기존 `atlassian`(API 토큰) 프리셋을 쓴다 | OAuth로 옮길 때까지 그대로 동작한다(§4.4) |

### 4.4 API 토큰에서 OAuth로 옮긴다

기존 `atlassian` 프리셋(API 토큰, `mcp-atlassian`)을 쓰던 사용자가 대상이다. 업그레이드하자마자 끊기지 않도록, **사용자가 브라우저 로그인을 마칠 때까지 이전 방식을 그대로 돌린다.**

1. 업그레이드 뒤 첫 부팅에서 `mcp_servers`의 `atlassian` 행이 stdio(`mcp-atlassian`)면 "OAuth 전환 대기"로 표시한다. 행은 그대로 두고 지금처럼 쓴다.
2. 설정 화면의 Atlassian 카드와 세션 시작 알림으로 "브라우저로 한 번 로그인해 주세요"를 띄운다. 조직 하네스의 인증 유예(§4.6) 7일과 같은 기간을 쓴다.
3. 사용자가 로그인을 마치면 **같은 이름의 행을 그 자리에서 바꾼다.** 전송을 http로, 주소를 공식 MCP로 바꾸고, 저장해 둔 Confluence 주소·계정·API 토큰을 지운다. 바꾸는 일은 턴 사이에만 한다.
4. 바꾼 뒤에는 도구 이름이 달라진다(`atlassian__confluence_get_page` → `atlassian__getConfluencePage`). 사용자 하네스나 권한 규칙 중 옛 도구 이름을 가리키는 것이 있으면 개수와 목록을 설정 화면에 보여 준다. 자동으로 고치지는 않는다.
5. 로그인에 실패하거나 사용자가 미루면 1번 상태가 계속된다. 유예가 끝나면 조직 하네스의 인증 차단만 걸리고, 이전 방식의 MCP는 계속 돈다.

**내장 `confluence-upload` 거두기.** 3번 전환이 끝나는 순간 함께 처리한다.

- `autoStatus` 기록과 현재 상태가 같으면(사용자가 손대지 않았으면) 행을 `removed`로 바꾸고 출처에 `builtin-withdrawn`을 남긴다. 사용자가 지운 묘비와 구분한다.
- 사용자가 손댄 행(켜고 끈 적이 있거나 본문을 고친 행)은 사용자 소유라 그대로 둔다. 설정 화면에 "이 스킬은 더 이상 기본 제공되지 않는다, Confluence 발행은 pdoc을 쓴다"를 띄운다.
- 앱에 함께 묶던 원문(`src/runtime/harness-assets/skills/confluence-upload/`)과 `atlassian` 번들 항목은 이 버전에서 지운다. 새로 설치한 사용자에게는 처음부터 들어가지 않는다.

**이전 버전 앱으로 돌아가면.** 전환 전이면 아무 차이가 없다. 전환 뒤면 이전 버전은 http `atlassian` 행을 OAuth 없이 연결하려다 401을 받는다. 기존 오류 처리대로 그 턴에 "연결 실패" 경고만 남고 턴은 계속된다. 이전 버전에서 Atlassian을 다시 쓰려면 프리셋을 다시 설정해야 한다. 되돌릴 일이 생기면 이 점을 안내한다.

### 4.5 이미 설치한 같은 이름의 스킬

task·pdoc·ctx는 Skill Hub에 개별 스킬로도 올라와 있다. 기존 사용자가 그것을 `~/.naby/skills/`에 설치했을 수 있다. 그 사본은 user 범위라 순위상 조직 버전을 가리고, 자동 갱신을 받지 못한다.

**naby는 사본을 스스로 끄지 않는다.** 사용자가 고른다. 고르기 전까지는 지금처럼 사본이 쓰이고, 그 스킬만 조직 버전의 자동 갱신을 받지 못한다. 업그레이드 직후 동작이 바뀌지 않는 쪽을 택한 것이다.

| 기존 사본 | 처리 |
|---|---|
| 켜져 있다 | 그대로 둔다. 알림을 띄운다(아래) |
| 꺼져 있다 | 그대로 둔다. 가리지 않으므로 알림도 없다 |
| 사용자가 이미 지웠다(묘비) | 건드리지 않는다. 조직 버전은 범위가 달라 따로 들어온다 |

알림은 세션 시작 때 한 번, 설정 화면의 조직 하네스 카드에는 고를 때까지 계속 뜬다. 선택지는 둘이다.

- **조직 버전 쓰기.** 사본을 끄고 `supersededBy: org:altimedia-harness`를 남긴다. 파일은 지우지 않는다. 설정에서 사본을 다시 켜면 원래대로 돌아간다.
- **내 사본 유지.** 아무것도 바꾸지 않고 `harness.org.<name>.keepUserCopy`를 남긴다. 이후 알림을 띄우지 않는다. 설정 카드에서 언제든 다시 고를 수 있다.

알림 문구에는 사본이 고친 것인지 함께 보여 준다. 본문이 Skill Hub에 올라온 어느 버전과 같으면 "고치지 않은 사본", 다르면 "직접 고친 사본"이다. 판단은 사용자가 하고, naby는 근거만 준다.

같은 이름의 Claude Code 플러그인이 `~/.claude`에 설치돼 있는 것은 상관없다. naby는 그 폴더를 읽지 않는다(harness-standalone).

### 4.6 인증 차단은 바로 걸지 않는다

업그레이드한 다음 날 갑자기 프롬프트가 막히면 그것이 곧 중단이다. 그래서 기존 사용자에게는 단계를 둔다.

- 업그레이드 후 **7일**은 막지 않는다. 그 동안은 세션 시작마다 "Atlassian 설정이 필요하다, N일 뒤부터 막힌다"를 띄운다.
- 7일이 지나도 **이미 진행 중인 세션은 막지 않는다.** 새로 시작하는 세션부터 막는다.
- 새로 설치한 사용자는 패키지를 받은 뒤 바로 막는다.
- 유예 시작일은 `harness.org.gateGraceStartedAt`에 남긴다. 유예 기간 7일은 설정값이다.
- 유예 동안 채팅 상태 줄의 Atlassian은 빨강이고, 마우스를 올리면 남은 날수를 보여 준다(§3.9). 색은 알림일 뿐이고 막는 시점을 바꾸지 않는다.

### 4.7 진행 중인 세션과 패키지 교체

- 다시 시작한 뒤 이어지는 세션에는 `SessionStart`를 `source: "resume"`으로 한 번 보낸다. 집계는 새 세션으로 세지 않는다.
- 패키지 교체는 턴 사이에만 일어난다. 턴은 시작할 때의 패키지 경로를 고정해 쓴다. 직전 버전 폴더를 하나 남기므로(§3.1), 교체 직후에도 이미 시작한 턴과 훅은 옛 경로에서 끝까지 돈다.
- 한 턴 동안 새 버전이 두 번 와도 같다. 턴은 고정한 폴더를 끝날 때까지 **사용 중으로 표시**하고, 훅 프로세스도 도는 동안 같은 표시를 한다. 오래된 버전을 지울 때 사용 중인 폴더는 건너뛰고, 마지막 표시가 풀릴 때 지운다. 그 뒤에는 다시 현재 버전과 직전 버전 하나만 남는다. 표시한 지 24시간이 지나면 그 표시는 무시한다. 턴이 비정상으로 끝나 표시를 풀지 못해도 폴더가 계속 남지 않게 하려는 것이다.
- 자율 실행 도중에 새 버전이 와도 같다. 행은 실행이 끝난 뒤 다음 턴 경계에서 반영되고, 다음 턴은 새 폴더를 고정한다.
- 세션의 `SessionEnd`는 그 세션의 마지막 턴이 쓴 폴더에서 돈다. 그 폴더가 이미 정리됐으면 현재 버전에서 돈다.
- 이전 버전 앱으로 돌아가면 조직 행은 `naby_skill_load` 도구가 없어 주입되지 않는다(§3.2). 훅과 집계도 돌지 않는다. 사용자가 만든 행과 설정은 그대로 남는다.

### 4.8 끄는 스위치는 없다

조직 하네스는 필수다. 사용자가 켜고 끄는 설정은 두지 않는다(사용자 결정, 2026-10-12). v1.40.0까지 설정 → 하네스의 조직 하네스 카드에 있던 "조직 하네스 쓰기" 체크박스를 없앴다. 막는 범위는 그대로다. 차단은 §4.6의 Atlassian 규칙뿐이다.

"필수"는 사용자가 끄는 전용 스위치가 없다는 뜻이다. Skill Hub 키가 없으면 패키지를 받을 수 없으므로 꺼지는 것은 의도한 동작이고(§4.3), 상태 줄의 Skill Hub가 빨강으로 알린다. 조직 스킬을 한 줄씩 끄는 것은 그대로 허용한다(§3.2).

- **저장된 값은 읽지 않는다.** 체크박스가 쓰던 `harness.org.enabled`를 어느 코드도 읽지 않는다. 그 값이 `false`인 사용자도 업데이트한 뒤 첫 턴 경계에서 조직 하네스가 켜진다. 반영 기록(`harness.org.applied`)이 꺼짐에서 켜짐으로 바뀌므로 조직 행을 다시 켜고, 꺼질 때 되돌려 준 사본(아래)을 다시 끈다.
- **저장된 값은 지우지 않는다.** 읽지 않으니 남아 있어도 아무 일도 하지 않는다. 지우려면 이전 단계를 따로 둬야 하는데 얻는 것이 없다. 이전 버전 앱으로 돌아가면 그 앱은 예전처럼 이 값을 읽는다.
- **바꾸는 동작도 없다.** 체크박스가 보내던 `orgHarness.set`을 없앴다. 보내면 `unknown action`으로 거절된다.

조직 하네스가 꺼지는 경우는 셋만 남는다. Skill Hub 키가 없을 때(§4.3), 키가 거부됐을 때(§3.6), 환경 변수 `NABY_ORG_HARNESS=0`일 때다. 마지막은 개발과 시험용이다. 끄는 방법을 안내하는 화면은 없고, 상태 줄은 꺼진 까닭만 보여 준다(§3.9). 백그라운드 확인만 멈추는 `NABY_ORG_HARNESS_SYNC=0`도 같다. 꺼지면 이렇게 된다.

- 조직 행을 모두 끈다. 지우지 않는다.
- §4.5에서 사용자가 "조직 버전 쓰기"를 골라 꺼진 사본을 다시 켠다(`supersededBy` 표시가 있는 것만).
- 훅과 집계를 멈추고, 인증 차단도 푼다.
- 채팅 상태 줄의 Skill Hub는 빨강으로 꺼진 까닭을 보여 준다(§3.9). 표시만 하고 다시 켜지는 않는다.

다시 켜지면(키를 넣거나, 거부가 풀리거나, 환경 변수를 지우면) 같은 상태로 돌아온다. 업그레이드 전 상태로 완전히 돌아가려면 이전 버전 앱을 설치한다. 데이터베이스를 바꾸지 않으므로(§4.1) 같은 DB를 그대로 연다(§4.7 마지막 항목).

### 4.9 이전 검증

스파이크 `spike:org-harness-migrate`가 임시 `NABY_HOME`에서 아래 경우를 돌린다. 실제 `~/.naby`는 쓰지 않는다.

1. 새로 설치한 DB
2. v13 DB, skill-hub 미설정: 업그레이드 뒤 행과 설정이 바이트 단위로 같다
3. v13 DB, skill-hub 설정, 같은 이름 사본이 없다
4. 고치지 않은 task 사본이 있다: 켜진 채로 남고 "고치지 않은 사본" 알림이 뜬다. "조직 버전 쓰기"를 고르면 꺼지고 표시가 남으며, 조직 하네스가 꺼지면(§4.8) 다시 켜지고 다시 켜지면 꺼진다
5. 고친 pdoc 사본이 있다: 켜진 채로 남고 "직접 고친 사본" 알림이 뜬다. "내 사본 유지"를 고르면 알림이 다시 뜨지 않는다
6. 첫 부팅이 사내망 밖이다: 부팅과 첫 턴이 지금과 같고, 연결되면 반영된다
7. 턴 도중에 새 버전이 도착한다: 그 턴은 옛 경로로 끝나고 다음 턴이 새 경로를 쓴다
8. 조직 행이 든 DB를 이 기능 이전의 `skill-inject`로 읽는다: 주입되지 않고 `excludedForTools`로 센다
9. 인증 유예: 7일 안에는 막지 않고, 지난 뒤에는 새 세션만 막는다
10. API 토큰 `atlassian` 행이 있는 DB: 로그인 전에는 stdio 행이 그대로 쓰이고, 로그인 뒤에는 같은 이름의 http 행으로 바뀌며 API 토큰이 남지 않는다. 옛 도구 이름을 가리키는 규칙 수가 보고된다
11. 손대지 않은 `confluence-upload`는 전환과 함께 `builtin-withdrawn`이 되고, 사용자가 끈 적이 있는 행은 그대로 남는다
12. 예전 체크박스로 조직 하네스를 꺼 둔 DB(`harness.org.enabled`가 `false`, 조직 행 꺼짐, 사본 되돌려짐): 업데이트 뒤 첫 반영에서 켜진 상태로 정확히 돌아온다. 저장된 값은 지우지 않는다

릴리스 전에는 이 맥의 실제 `~/.naby`를 **복사한** 임시 `NABY_HOME`으로, GitHub에서 받은 패키징본을 한 번 띄워 확인한다. 원본은 건드리지 않는다.

## 5. 단계와 검증

| 단계 | 내용 | 끝났다는 증거 |
|---|---|---|
| M1 | 패키지 받기·검증·풀기(§3.1), 행 반영(§3.2), 활성화(§3.6), 기존 사용자 이전(§4.1~4.3, 4.5, 4.8) | 스파이크: sha256 불일치 거부, 중단 시 이전 버전 유지, 재실행 무변화, 사용자가 끈 행 유지, 빠진 스킬 `org-withdrawn`, `spike:org-harness-migrate` 1~6·8 |
| M2 | 필요할 때 불러오기(§3.3), 호환 계층(§3.4) | 스파이크: 목록만 예산에 들어감, `naby_skill_load` 결과에 경로 치환과 안내문, `~/.naby/org` 쓰기 거부. 실제 모델로 `/task start` 한 번(사용자 확인으로 넘겼다, §7.6) |
| M3 | 훅 실행기(§3.5), Atlassian OAuth 프리셋(§3.8), 인증 차단·의존성 점검(§3.6), API 토큰에서 OAuth로 전환(§4.4), 인증 유예(§4.6), 세션 이어받기(§4.7) | 스파이크: 시점 7개 발생, 도구 이름 변환 표 전체, OAuth 갱신 single-flight·rotation 선저장·재로그인 판정(가짜 인증 서버), 실제 계정으로 `atlassian` 연결 1회(2026-10-08 완료, 7.5), `ask`가 승인 UI로 감, 허용 목록 밖 훅 미실행, 실패한 훅이 턴을 막지 않음, `SessionEnd` 5초 상한 |
| M4 | 집계(§3.7), 6시간 주기 갱신, 턴 도중 교체(§4.7) | `HARNESS_METRICS_DRYRUN=1`로 단계별 페이로드 확인, 두 엔진에서 같은 이벤트 수. `spike:org-harness-metrics`·`spike:org-harness-recheck`와 셸의 `orgHarnessRecheck.test.ts`(7.7) |
| M5 | 갱신 알림과 기다리는 훅(§3.1, §3.5), 채팅 연결 상태(§3.9) | 처음 설치는 알리지 않음, 갱신마다 알림 하나, 같은 버전 재확인은 다시 알리지 않음, 버전마다 팝업 한 번(다시 시작해도 같음), 보기 전 두 번 갱신되면 하나로 합치고 기다리는 훅을 이어 적음, 본 알림의 훅은 다시 적지 않음, 닫기가 모든 창에서 팝업을 내림, 다른 버전을 가리키는 닫기는 무시, 허용 목록 밖 새 훅을 이름·이벤트와 함께 기록하고 실행하지 않음, 상태 줄 색 표(chat-connection-status §3)의 모든 행 |
| M6 | 승인 창 합치기(§3.5 출력 처리, §7.10) | `spike:org-harness-ask` 30건(7.10 표의 일곱 경우를 두 엔진에서), 셸의 `nabyOrgHarnessM3.test.ts`·`toolApprovalCopy.test.ts`·`telegramEscalation.test.ts` |

엔진 턴 루프를 건드리므로 각 단계에서 `npm run spike:autonomy`와 `npm run spike:02`를 먼저 돌린다. 스파이크와 셸 테스트는 `NABY_DB_PATH`·`NABY_HOME`을 임시 경로로 둔다. 실제 `~/.naby`에 조직 패키지를 풀지 않는다.

릴리스 확인은 packaging-path-resolution §4대로 GitHub에서 받은 아티팩트로 한다. 특히 `ELECTRON_RUN_AS_NODE`로 훅을 띄우는 경로는 패키징본에서만 의미가 있다.

## 6. 미결정

- **다른 조직 패키지.** 마켓플레이스의 다른 플러그인도 같은 경로로 받을지. 이 문서는 altimedia-harness 하나로 한정한다.
- **패키지 서명.** Skill Hub가 서명 키를 공개하면 sha256 대신 서명 검증으로 올린다.
- **도구 이벤트의 `additionalContext`.** 구현하며 생긴 미결정으로, §7.6 "아직 정하는 중이다"에 적었다.

## 부록 A. Skill Hub에 요청한 변경 (반영됨)

다섯 가지 모두 altimedia-harness 0.8.0에 반영됐다(Skill Hub 마이그레이션 038). M4에서 Skill Hub가 내놓은 0.8.1 패키지를 받아 열어 A1·A4·A5를 확인했다(7.8). A2·A3은 서버 쪽 변경이라 naby에서는 요청을 보내는 쪽(`client` 필드, `X-Harness-Client` 헤더)까지만 확인했다.

| # | 대상 | 요청 | 이유 | 상태 |
|---|---|---|---|---|
| A1 | `scripts/metrics-emit.js` | 환경 변수 `HARNESS_CLIENT`를 읽어 페이로드에 `client` 필드로 보낸다. 값이 없으면 `"claude-code"`. 허용 값은 `claude-code`, `naby` | naby 사용분을 따로 센다. naby는 훅을 띄울 때 `HARNESS_CLIENT=naby`를 넣는다 | 0.8.0 반영 |
| A2 | `POST /api/v1/harness/events` | `client` 필드를 받아 저장한다. 없으면 `claude-code`로 본다. 적용률 화면에서 client별로 나눠 볼 수 있게 한다 | A1을 받는 쪽 | 0.8.0 반영(서버) |
| A3 | `GET /api/v1/harness/bootstrap` | 요청 헤더 `X-Harness-Client: naby`(없으면 `claude-code`)를 받아, 설치자·주간 활성 사용자도 client별로 센다 | naby는 하루 한 번 이 API로 키를 확인한다(§3.6) | 0.8.0 반영(서버) |
| A4 | `scripts/metrics-emit.js`, `hooks/hooks.json` | "기록" 단계 판정에 공식 Atlassian MCP의 쓰기 도구를 더한다. 예: `^mcp__.*__(confluence_(create\|update)_page\|(create\|update)ConfluencePage)$`. `hooks.json`의 `PostToolUse` matcher도 같이 넓힌다 | 하네스의 atlassian MCP는 공식 OAuth MCP라 쓰기 도구가 `createConfluencePage`·`updateConfluencePage`다. 이전 규칙은 `mcp-atlassian`의 이름만 잡아서, Claude Code 플러그인에서도 "기록" 단계가 잡히지 않았다 | 0.8.0 반영 |
| A5 | `hooks/hooks.json`에 새 스크립트를 넣을 때 | 변경 기록(CHANGELOG)에 "새 훅 스크립트"를 따로 적는다 | naby는 허용 목록에 있는 스크립트만 돌린다(§3.5). 새 훅은 naby 릴리스에서 검토한 뒤 허용한다 | 0.8.0 반영. CHANGELOG 머리말에 규칙이 있고 0.8.0 항목은 "없음"이다 |

참고로 naby가 넘기는 도구 이름은 `mcp__atlassian__createConfluencePage` 꼴이고, Claude Code 플러그인에서는 `mcp__plugin_altimedia-harness_atlassian__createConfluencePage` 꼴이다. A4의 정규식은 둘 다 잡아야 한다.

## 7. 구현 상태

2026-10-08 기준이다.

### 7.1 M1 (naby 40547d9, 셸 e013b9c)

패키지 받기·sha256 확인·풀기·`current` 전환(§3.1), 조직 행 반영과 `org-withdrawn`(§3.2), 활성화(§3.6의 활성화 부분), 기존 사용자 이전(§4.1~4.3, §4.5, §4.8)을 넣었다. `spike:org-harness-migrate`와 셸의 `orgHarness.test.ts`가 확인한다.

### 7.2 M2

아래를 넣었다. `spike:org-harness-load`와 셸 테스트(`nabyOrgHarnessTurn.test.ts` 외)가 확인한다.

- **필요할 때 불러오기(§3.3).** `loadMode: "on-demand"` 행은 본문 선택에 들어가지 않는다. 이름과 description 목록으로만 들어가고, 목록 예산(1500토큰)과 집계는 본문 예산과 따로 센다. 목록 머리말이 "쓰기 전에 `naby_skill_load`를 부르라"고 말한다. 같은 이름의 project·user 스킬이 켜져 있으면 그 이름은 목록에서 뺀다(§3.2의 범위 순위).
- **`naby_skill_load`.** 두 엔진이 같은 런타임 도구를 쓴다. Claude 엔진에서는 `nabytools` 서버로 보인다. 결과는 §3.4 안내문, 스킬 폴더 절대 경로, 자리표시자를 바꾼 본문이다. 셸이 있는 턴에만 준다. 셸이 있는 턴은 프로젝트가 열려 있고 변경이 허용된 턴이다. Claude 엔진에서는 SDK의 `Bash`를 `run_command`로 본다.
- **이름으로 부르면 미리 불러 둔다.** 줄 머리에 쓴 `/task start …`도 같다. `/` 팔레트에서 조직 스킬을 고르면 지금처럼 `/task `가 입력된다. 보낼 때 디스패처는 description을 펼치지 않고 그 줄을 그대로 둔다. 엔진이 그 이름을 런타임에 넘기고, 런타임이 본문을 그 턴의 시스템 프롬프트에 넣는다.
- **꺼진 상태를 주입에서도 지킨다(§4.8).** 턴 시작 때 조직 하네스가 꺼져 있으면 행 상태와 관계없이 목록과 미리 불러오기를 하지 않는다. `naby_skill_load`와 명령 환경 변수는 부를 때마다 다시 본다.
- **턴마다 패키지 경로를 고정한다(§4.7).** 턴 시작 때 한 번 정한 폴더를 목록·불러오기·환경 변수가 끝까지 쓴다. 자율 실행의 모든 단계도 같다. 턴 도중 새 버전이 와도 그 턴은 옛 폴더에서 끝난다(§4.9의 7번).
- **게이트.** `<NABY_HOME>/org/` 아래 쓰기는 `realPolicy`가 사용자 규칙보다 먼저 거부한다. naby의 `write_file`·`edit_file`과 SDK의 `Write`·`Edit`·`MultiEdit`·`NotebookEdit`가 대상이다. 읽기는 `read_file`·`list_dir`의 프로젝트 경계에 읽기 전용 루트를 더해 허용한다. 경계 판정은 `fs-tools.ts`의 `isPathInside` 하나를 같이 쓴다.
- **호환 계층(§3.4).** 불러올 때 안내문을 붙이고 `${CLAUDE_PLUGIN_ROOT}`·`${CLAUDE_SKILL_DIR}`를 절대 경로로 바꾼다. `run_command`의 명령 줄이 패키지 폴더나 두 자리표시자를 가리키면 §3.4의 환경 변수를 넣는다. Skill Hub 키 이름의 변수(`CLAUDE_PLUGIN_OPTION_SHUB_API_KEY`, `SHUB_API_KEY`)는 그 명령의 환경에서 지운다. 다른 명령의 환경은 건드리지 않는다.
- **설정 화면과 알림(§4.5, §4.8).** 설정 → 하네스 맨 위에 조직 하네스 카드를 두었다. 버전, 마지막 확인, 키 상태(확인됨·거부됨·키 없음), 조직 스킬과 켜짐 여부, 같은 이름 사본의 두 선택지("조직 버전 쓰기"·"내 사본 유지")와 사본 종류("고치지 않은 사본"·"직접 고친 사본")를 보여 준다. 새 세션의 첫 턴에는 같은 이름 사본과 키 거부를 하네스 알림으로 한 번 띄운다. 켜고 끄는 체크박스도 있었으나 0.10.0에서 없앴다(7.12).

### 7.3 구현하며 확인한 사실

- 0.8.1 본문은 스크립트를 `${CLAUDE_SKILL_DIR}` 기준으로 부른다. 그래서 §2와 §3.4 표에 이 자리표시자를 더했다.
- 0.8.1에서 `CLAUDE_PLUGIN_OPTION_CIC_TOKEN`을 읽는 스크립트는 `activate.js`뿐이다. pdoc의 `template_source.py`는 `CIC_API_TOKEN`을 읽는다. 그래서 M3부터 두 이름으로 같은 값을 넣는다(§3.4).
- 셸의 하네스 홈 스캔은 `NABY_HOME`이 아니라 `os.homedir()` 아래 `~/.naby/skills`를 읽는다. 임시 홈으로 띄운 셸도 실제 홈의 스킬을 읽는다. 쓰지는 않는다. 이 문서 범위 밖이지만 §4.9의 릴리스 전 확인 때 주의한다.

### 7.4 M3

아래를 넣었다. `spike:org-harness-hooks`, `spike:mcp-oauth`, `spike:org-harness-gate`와 셸 테스트(`nabyOrgHarnessM3.test.ts`, `api/naby.test.ts`의 Atlassian 묶음, `harnessPillAtlassian.test.ts`, `orgHarnessView.test.ts` 외)가 확인한다. 실제 계정 로그인은 사람이 돌리는 `spike:mcp-oauth-live`로 확인했다(7.5). 설계 본문(§3.5, §3.6, §3.8)에 옮긴 내용은 여기 다시 적지 않고, 구현이 정한 세부만 남긴다.

**훅 실행기(§3.5).** 런타임 `org-harness-hooks.ts`에 두었다. 설계 본문에 더해 구현이 정한 것은 아래다.

- 분류는 셋이다. "실행", "naby가 대신함"(`activate.js`·`gate.js`·`deps-check.js`), "지원하지 않음"이다. 마지막 것은 설정 카드에 목록으로 보인다.
- `hooks.json`의 명령은 `command`+`args` 꼴(0.7.1이 쓰는 꼴)과 한 줄 문자열 꼴을 모두 읽는다.
- 여러 훅은 동시에 띄운다. `PreToolUse`의 판정이 여럿이면 deny > ask > allow 순으로 고른다. 시간 초과는 SIGTERM 뒤 SIGKILL로 끝낸다. 실패·시간 초과·0이 아닌 종료는 훅 로그(메모리 기록과 활동 로그 `org_hook`)에만 남는다.

**호출 자리.** 셸 엔진(`engines/naby.ts`)이 `SessionStart`·`UserPromptSubmit`을 시스템 프롬프트를 만들기 직전에, `PreToolUse`를 게이트 함수 안에서, `PostToolUse`를 엔진의 `tool_result` 이벤트에서, `Stop`을 실행 루프가 끝난 뒤에 부른다. `PreCompact`와 compact 뒤 `SessionStart`는 새 엔진 계약 `EngineRunInput.compaction`이다. AI-SDK 엔진은 새로 접을 때, Claude 엔진은 SDK의 `PreCompact` 훅과 `source: "compact"`의 `SessionStart` 훅에서 부른다. `PreCompact` 전에 전사본을 쓴다. `SessionEnd`는 탭 닫기면 `/api/project-state`가 세션을 지우기 전에(전사본도 그 전에 쓴다), 앱 종료면 Electron의 `before-quit` 정리 단계에서 전역 키로 셸 함수를 불러 낸다. 정리 시간 한도는 5초에서 10초로 늘렸다.

**`ask`.** 훅의 `ask`는 기존 승인 프롬프트로 간다. 사유 문구를 그대로 보여 주고, `source: 'hook'`이 붙은 요청에는 "항상 허용/차단" 버튼을 내지 않는다. 그 버튼은 도구 전체에 대한 규칙을 쓰기 때문이다. 정책 규칙도 같은 호출을 물을 때의 동작은 7.10에 있다.

**Atlassian OAuth(§3.8).** 런타임 `mcp-oauth.ts`에 두었다. 설계 본문에 더해 구현이 정한 것은 아래다.

- Claude 엔진도 MCP 도구를 `nabytools`로 다시 내보내므로 SDK에 원격 MCP나 bearer 헤더를 따로 주지 않는다. 저장소 하나로 충분하다.
- 등록 때의 포트가 비어 있으면 그 포트를 다시 쓰고, 잠시 기다려도 바쁘면 다른 포트로 새로 등록한다. 브라우저는 셸의 클라이언트가 `window.open`으로 연다. Electron 창 열기 처리기가 시스템 브라우저로 넘긴다. 로그인을 취소하거나 실패하면 그 전의 토큰과 등록을 되돌려 놓는다.
- 라이브러리가 401 뒤에 하는 갱신은 전송의 `fetch`에서 가로채 naby의 한 번에 하나 갱신으로 보낸다. 이미 바뀐 갱신 토큰을 들고 온 호출은 네트워크 없이 저장된 값을 받는다.
- 턴 안의 연결에서는 동적 등록 요청을 `fetch`에서 막는다. 등록 정보 없이 토큰만 있는 기록은 "연결됨"으로 보지 않는다.
- 줄어든 도구 목록 판정은 `mcp.ts`가 도구 목록을 받은 직후에 한다. 서버별 필수 도구 표(`MCP_OAUTH_REQUIRED_TOOLS`, Atlassian은 `getConfluencePage`)에 없는 목록이면 상태를 "다시 로그인 필요"(`reloginReason: reduced-toolset`)로 바꾸고 연결을 닫는다. 토큰과 등록 정보는 그대로다. 두 엔진의 턴, 설정의 연결 확인이 모두 이 자리를 거친다.

**프리셋과 전환(§3.8, §4.4).** 셸 `systemMcp.ts`의 `atlassian` 프리셋은 입력란이 없는 `oauth` 프리셋이 되었다. `systemMcp.set`은 거절하고(`systemMcp.oauthUseLogin`), `systemMcp.remove`는 로그인 정보도 지운다. 로그인은 `atlassian.login`·`atlassian.cancelLogin` 동작으로 한다. 전환은 런타임 `atlassian-migration.ts`가 한다. 로그인이 끝났을 때 도는 턴이 없으면 바로, 있으면 다음 턴 경계에서 같은 이름의 행을 http + OAuth 행으로 바꾼다. 에이전트가 제안한(`proposed`) 행은 바꾸지 않는다. 바꿀 때 `confluence-upload`를 거두고, 옛 도구 이름(`atlassian__confluence_…`, `atlassian__jira_…`)을 가리키는 권한 규칙과 하네스 행을 세어 보고서(`atlassian.oauth.migration`)로 남긴다. `confluence-upload` 원문과 `atlassian` 번들은 이 버전에서 지웠다. 사용자가 손대지 않았는지는 자동 상태 기록, 내장 출처, 출하 본문의 sha256(1.20~1.39에 한 판만 나갔다)으로 판단한다.

**인증 차단과 유예, 의존성 점검(§3.6, §4.6).** 런타임 `org-harness-gate.ts`에 두었다. 설계 본문에 더해 구현이 정한 것은 아래다.

- 차단은 셸 엔진이 세션을 만들기 전에 판정한다.
- 유예 시작일은 차단이 처음 걸릴 때 `harness.org.gateGraceStartedAt`에 남긴다. 그때 이미 대화가 있던 설치는 업그레이드로 보고(`harness.org.gateGraceKind = upgrade`) `harness.org.gateGraceDays`(기본 7)일을 준다. 대화가 없던 설치는 새 설치로 보고 바로 막는다.
- 새 세션의 첫 턴에 `atlassian-grace:<남은 날>`, API 토큰 행이 남아 있으면 `atlassian-migrate`, 로그인이 "다시 로그인 필요"면 `atlassian-relogin` 알림을 띄운다.
- 의존성 점검은 세션마다 한 번 뒤에서 돈다. `run-skill-hook.js`와 같은 순서(`HARNESS_PYTHON`, `python3`, Windows의 `py -3`, `python`)로 Python 3을 찾고 `import yaml`을 해 본다. 통과하면 하루 동안 다시 하지 않고, 실패하면 다음 세션에 다시 한다.

**계약 개정.** "훅은 sha256을 확인한 조직 패키지의 허용 목록 스크립트만 실행한다"를 phase-1_6 계약 §4(0.3.0)와 harness-standalone(각주)에 반영했다.

**설정 화면.** 조직 하네스 카드에 Atlassian 칸(상태, 로그인·다시 로그인 버튼, 기다림·취소, 유예와 차단 안내, 전환 보고서와 옛 도구 이름 목록, 남겨 둔 `confluence-upload` 안내), 의존성 칸, 지원하지 않는 훅 목록을 더했다. System MCP 목록의 Atlassian 줄도 입력란 대신 같은 로그인 버튼을 쓴다. 문구는 영어와 한국어로 넣었다.

### 7.5 M3에서 확인한 사실

- **발견(2026-10-08, 실서버).** `/.well-known/oauth-protected-resource`(와 `/v1/mcp`를 붙인 경로)는 404이고, `/v1/mcp`의 401에는 `resource_metadata`가 없다. `@ai-sdk/mcp`는 이때 MCP 주소를 인증 서버로 보고 `/.well-known/oauth-authorization-server/v1/mcp`(404)를 거쳐 루트 `/.well-known/oauth-authorization-server`를 읽는다. 그 `issuer`가 출처(`https://mcp.atlassian.com`)라 라이브러리가 기대하는 값과 맞는다. naby 쪽 우회는 필요 없었다. `spike:mcp-oauth`의 가짜 서버가 같은 응답을 재현한다.
- **잘못된 토큰에도 200이 온다.** 인증 헤더가 없으면 401이지만, 엉터리 bearer 토큰을 보내면 `initialize`가 200으로 답하고 도구 4개(`getContentFormatGuide`, Teamwork Graph 3개)만 준다. 그래서 "401이 오면 갱신한다"에 기댈 수 없다. naby는 만료 전에 미리 갱신하는 것을 주 경로로 둔다. 실계정에서도 같았다(아래).
- **실제 계정으로 연결된다(2026-10-08, `spike:mcp-oauth-live` 통과).** naby의 동적 등록 클라이언트로 사내 계정 로그인과 동의가 끝까지 됐고 조직 정책에 막히지 않았다. 도구 32개가 보이고 pdoc이 부르는 `getConfluencePage`·`searchConfluenceUsingCql`·`createConfluencePage`가 모두 있다. 접근 토큰 수명은 약 7.9시간(28320초)이고 `scope`는 비어 온다. 강제 갱신 뒤에도 도구 32개가 그대로 보이고, 갱신 토큰은 갱신할 때마다 바뀐다(rotation). 엉터리 토큰을 넣으면 도구 4개만 오고 naby 상태는 "연결됨"으로 남았다. 사용자 결정(2026-10-08)으로 이 경우를 "다시 로그인 필요"로 보게 바꿨다(§3.8, 7.4). §3.8 마지막 문단의 확인은 이것으로 끝났다.
- **`metrics-emit.js`는 토큰이 없으면 Claude Code의 활성화 캐시를 읽는다.** `HARNESS_METRICS_TOKEN`이 없으면 `~/.cache/altimedia-harness/activation.json`으로 간다. naby는 그 파일을 읽지 않기로 했으므로(§3.6) 집계 토큰이 없을 때는 `HARNESS_METRICS_DISABLED=1`을 넣는다.
- **`metrics-emit.js`는 `SessionStart`의 `compact`만 거른다.** `resume`은 새 세션으로 센다. §4.7을 지키려고 이어받은 세션의 `SessionStart`에서는 naby가 `metrics-emit.js`만 띄우지 않는다. task 훅은 그대로 돈다.
- **Claude Agent SDK에는 명령마다 환경을 줄 자리가 없다.** `query`의 `env`는 CLI 프로세스 전체에 걸리고, `PreToolUse` 훅의 출력은 `updatedInput`뿐이다. 명령 줄을 고쳐 `export`를 끼워 넣는 방법은 cic 토큰을 전사본에 남기므로 쓰지 않는다. M3에서는 "깨끗한 자리가 없으면 기록만 한다"는 사용자 결정대로 넣지 않았다. 2026-10-12에 사용자가 CLI 프로세스 환경에 넣는 쪽을 택했다. 그 턴의 모든 `Bash`가 토큰을 볼 수 있다는 차이를 받아들인 결정이다(§3.4, 7.11).
- **0.7.1의 `hooks.json`은 명령을 `command: "node"` + `args`로 쓴다.** 한 줄 문자열이 아니다. 실행기는 둘 다 읽는다.
- **개발 중 실서버에 닿은 일.** M3 개발 중 한 번, 스파이크와 셸 테스트가 가짜 OAuth 기록 때문에 실제 `atlassian` 행을 만들어 실서버에 동적 등록 1건과 실패하는 갱신 요청을 보냈다. 동의나 로그인은 없었다. 원인은 등록 정보 없는 토큰을 "연결됨"으로 본 판정이었다. 지금은 등록 정보가 있어야 "연결됨"이고, 턴 안에서는 동적 등록을 막으며, 해당 스파이크와 테스트는 실서버에 닿지 않는다.

### 7.6 남은 일 (2026-10-12 정리)

v1.40.0 배포본에서 실제 앱으로 확인한 것과 남은 것을 사용자 결정에 따라 나눴다.

**배포본에서 확인했다.**

- **실서버 집계.** Skill Hub 관리 화면 "공통 하네스"에서 naby가 따로 집계된다(10/5 주 2명, 10/12 주 3명). 단계별 이벤트도 도구별로 나뉜다. 입력(SessionStart)은 Claude Code와 naby 모두 0이다. naby가 이어받은(`resume`) 세션의 SessionStart를 보내지 않는 것은 §4.7대로다. 새 세션(`startup`)은 입력으로 세야 하므로(§3.7, 7.7 DRYRUN의 "입력 1") 두 도구 모두 0인 까닭은 아직 모른다. 서버 집계 규칙을 확인할 항목이다. M4 개발 중 셸 테스트 첫 실행에서 가짜 키로 실서버 `bootstrap`에 GET 몇 건(401, 쓰기 없음)이 갔을 수 있고, 지금은 테스트가 요청을 막은 뒤 키를 저장한다.
- **API 토큰에서 OAuth로 이전(§4.4).** 실제 `app.db`에서 `atlassian` 행이 OAuth http 주소로 바뀌었고, 로그인 기록이 저장되었으며, `confluence-upload`가 꺼진 것을 확인했다. 채팅 상태 줄의 Atlassian과 Skill Hub가 모두 녹색이다.

**사용자가 직접 확인한다.**

- **Windows 패키징본.** `ELECTRON_RUN_AS_NODE`로 훅을 띄우는 경로와 `py -3`(§3.5 마지막 문단).
- **실제 모델로 `/task start` 한 번**(§5의 M2 증거). 같은 경로(목록, 미리 불러오기, 도구 목록)는 가짜 모델로 셸 테스트가 확인한다.

**문제가 생기면 다룬다.**

- **Claude 엔진 실턴.** 훅이 두 엔진에서 같은 자리를 거친다는 것은 구조(공용 게이트·이벤트·압축 계약)와 `buildQueryOptions` 검사로 확인했다. M4에서는 가짜 SDK로 Claude 엔진의 코드를 실제로 거치게 해 두 엔진의 훅 실행 수와 집계 이벤트 수가 같음을 확인했다(7.7). 로그인한 실제 CLI로 훅이 도는 턴은 돌리지 않았다.
- **실서버에서 새 버전 팝업.** 가짜 Skill Hub와 임시 `NABY_HOME`으로만 확인했다(7.9). 다음 버전이 나왔을 때 패키징본에서 팝업이 뜨는지 본다.

**그대로 둔다(사용자 결정, 2026-10-12).**

- **셸 명령으로 `<NABY_HOME>/org/`에 쓰는 일은 막지 않는다.** 명령 줄을 해석하지 않기로 한 2026-10-08 결정을 유지한다.
- **유예의 "기존 사용자" 판정.** 차단이 처음 걸릴 때 대화가 있었는지로 본다. 새로 설치하고 Skill Hub 키를 넣기 전에 대화를 한 사용자도 유예를 받는다.

**아직 정하는 중이다.**

- **도구 이벤트의 `additionalContext`.** `PreToolUse`·`PostToolUse`·`Stop`·`PreCompact`가 준 맥락은 이미 보낸 프롬프트에 붙일 수 없어 훅 로그에만 남긴다. 0.8.1에서 `additionalContext`를 내는 패키지 훅은 task의 `session-start.py`(SessionStart)뿐이고, 이것은 첫 턴 프롬프트에 들어간다. 도구 이벤트 훅이 맥락을 내기 시작하면 다음 자율 단계에 넘길지 정한다.

### 7.7 M4

아래를 넣었다. `spike:org-harness-metrics`(41개), `spike:org-harness-recheck`(24개)와 셸의 `orgHarnessRecheck.test.ts`(5개)가 확인한다. 설계 본문(§3.1, §3.6, §3.7, §4.7)에 옮긴 내용은 여기 다시 적지 않고, 구현에서 정한 세부만 남긴다.

**집계(§3.7).** 단계를 판정하는 코드는 naby에 없다. 패키지의 `metrics-emit.js`가 M3 실행기로 돈다. M4에서 바꾼 것은 넷이다.

- 스파이크용 시험 패키지의 `metrics-emit.js`를 0.8.1 원문으로 바꿨다. 앞에 시험 패키지 전용 머리말만 붙였고, 스파이크가 머리말 아래를 원문의 sha256과 대조한다. 머리말은 `HARNESS_METRICS_DRYRUN=1`도 `HARNESS_METRICS_URL`도 없으면 바로 끝낸다. 시험 패키지가 어떤 토큰을 받아도 실서버로 보내지 않게 하려는 것이다. `hooks.json`과 `plugin.json`도 0.8.1의 파일이다.
- 훅 기록에 훅마다 표준 오류 출력의 앞 4KB를 메모리에만 남긴다. 활동 로그에는 쓰지 않는다. DRYRUN 페이로드를 확인할 때와 훅이 실패한 까닭을 볼 때 쓴다.
- AI-SDK 엔진의 `naby_delegate` 중첩 턴 안 도구 호출에도 `PostToolUse`를 `agent_id`와 함께 보낸다. 전에는 `PreToolUse`만 보냈다. 이제 서브에이전트가 쓴 파일은 두 엔진에서 같은 훅(task의 `post-artifact.py`)을 거치고, 집계에서는 두 엔진 모두 빠진다.
- 팀 코드는 런타임 `orgProjectHarnessTeam`이 읽고, 셸이 훅 환경을 만들 때 넣는다.

**6시간 확인(§3.1, §3.6).** 주기 실행은 런타임 `startOrgHarnessRecheck`이고, 셸의 `ensureOrgHarnessSyncStarted`가 앱 시작 확인과 함께 한 번 시작한다. 매번 앱 시작 확인과 같은 `syncOrgHarnessNow`를 부르므로 "지금 확인"과 겹치면 그 결과를 같이 받는다. 실행 중인 턴이 있으면 행은 반영하지 않고 다음 턴 경계로 미룬다. 회차마다 `orgHarnessRecheckDue`로 건너뛸지 정한다. `NABY_ORG_HARNESS=0`과 `NABY_ORG_HARNESS_SYNC=0`이면 건너뛴다. 예전 체크박스가 남긴 `harness.org.enabled`는 보지 않는다(§4.8). 키가 없거나 거부된 상태는 건너뛰지 않는다. 키가 없으면 네트워크 요청 없이 행만 맞추고, 거부된 키는 날짜가 바뀌면 다시 확인한다.

**턴 도중 교체(§4.7, §4.9의 7번).** 사용 중 표시는 런타임 `leaseOrgPackageDir`이 관리한다. 표시 목록은 프로세스에 하나만 있도록 `globalThis`에 둔다. Next 서버는 런타임을 따로 묶어 넣으므로, 턴을 고정한 코드와 동기화를 돌린 코드가 서로 다른 사본이어도 같은 목록을 봐야 한다. 턴은 `pinOrgHarnessTurn`에서 표시하고, 셸이 실행의 `finally`에서 `Stop`을 띄운 다음 `release()`로 푼다. 훅 실행기는 한 번에 띄운 훅 프로세스가 모두 끝날 때까지 표시한다. 그래서 `Stop`의 `metrics-emit.js`처럼 턴보다 오래 도는 훅도 옛 폴더에서 끝난다. 세션의 다음 턴이 새 버전을 쓰면 `touchOrgSession`이 그 세션의 `SessionEnd` 폴더를 새 폴더로 바꾼다.

**검증용 옵션.** `ClaudeAgentSdkEngine`의 `sdk` 생성자 옵션과 셸의 `NabyEngineDeps.devClaudeEngine`으로 가짜 SDK(`fixtures/fake-agent-sdk.ts`)를 단 Claude 엔진 턴을 돌린다. 제품 경로에서는 쓰지 않는다.

**확인한 것.** 같은 순서의 턴(명령 실행, 쓰기, 고치기, `createConfluencePage`, `updateConfluencePage`, `getConfluencePage`)을 두 엔진에 돌리면 페이로드가 같다. 입력 1, 맥락 1, 실행 3, 기록 2, 검수 1이다. 훅 실행 수도 이벤트·스크립트별로 같다. 서브에이전트가 일한 턴과 다시 시작한 뒤 이어받은 턴도 두 엔진이 같다(맥락 1, 검수 1). 로컬 주소로 실제로 보내 보면 bearer는 활성화 응답의 토큰이고, 토큰을 지우면 두 엔진 모두 아무것도 보내지 않는다. 프로젝트의 `.claude/settings.local.json`에 둔 팀 코드는 두 엔진의 모든 페이로드에 들어간다. 한 턴 동안 새 버전이 두 번 와도 그 턴의 훅은 모두 옛 폴더(`harness_version` 0.8.1)에서 돌고, 턴과 마지막 훅이 끝나면 옛 폴더가 지워지며, 다음 턴은 새 버전으로 돈다.

### 7.8 M4에서 확인한 사실

- **0.8.1의 `metrics-emit.js`(2026-10-08, Skill Hub에서 받아 확인).** 페이로드는 여덟 필드다(`client` 추가). `HARNESS_CLIENT`는 `claude-code`·`naby`만 받고, 그 밖의 값이면 `claude-code`로 보낸다. 스크립트는 `HARNESS_METRICS_DISABLED=1`을 가장 먼저 본다. `HARNESS_METRICS_DRYRUN=1`은 토큰이 없어도 페이로드를 찍지만, naby는 토큰이 없으면 `DISABLED=1`을 넣으므로 그때는 DRYRUN도 아무것도 찍지 않는다.
- **`team`의 형식.** 스크립트는 `HARNESS_TEAM`을 소문자로 바꾸고, 케밥 표기(`a-z0-9`와 `-`, 64자 이하)가 아니면 `unassigned`로 보낸다. naby는 값을 고치지 않고 넘긴다.
- **`harness_version`으로 훅이 돈 폴더를 알 수 있다.** 스크립트가 `CLAUDE_PLUGIN_ROOT`의 `plugin.json`에서 읽기 때문이다. 스파이크는 이 값으로 턴 도중 교체 뒤에도 훅이 옛 폴더에서 돌았음을 확인한다.
- **`PostToolUse` matcher는 식 전체가 정규식이다.** `Write|Edit|Bash|^mcp__…$`에서 앞의 세 낱말은 앞뒤가 묶여 있지 않아 `MultiEdit`, `NotebookEdit`, `TodoWrite`에도 걸리고 "실행"으로 잡힌다. Claude Code에서도 같다. naby에서는 이 도구들이 Claude 엔진에만 있으므로, 같은 일을 해도 실제로는 Claude 엔진 쪽 "실행"이 더 많이 잡힐 수 있다.
- **0.8.1의 `hooks.json`은 0.7.1과 `PostToolUse` 집계 matcher 하나만 다르다.** 패키지에는 `scripts/mcp-auth.js`, `scripts/remind.js`, `scripts/deps.json`도 있지만 `hooks.json`이 부르지 않는다. `mcp-auth.js`는 `activate.js`·`gate.js`가 쓰고, `remind.js`는 `activate.js`가 `~/.cache`로 복사해 Claude Code 사용자 설정에 등록한다. naby는 셋 모두 실행하지 않는다. 설정 화면의 "지원하지 않는 훅"은 `hooks.json` 항목만 세므로 여기에도 나오지 않는다.
- **시험 패키지 스크립트는 저장소 밖에서만 CommonJS로 돈다.** naby 저장소의 `package.json`이 `"type": "module"`이라 저장소 안에서 띄우면 ES 모듈로 읽힌다. 스파이크는 임시 폴더에 풀거나 복사해서 쓴다. M3의 대역 스크립트도 같았다.

### 7.9 M5 — 갱신 알림과 채팅 연결 상태 (2026-10-08)

아래를 넣었다. `spike:org-harness-recheck`(알림 사례 14개를 더해 38개)와 셸 테스트가 확인한다. 설계 본문(§3.1, §3.5)과 chat-connection-status에 옮긴 내용은 여기 다시 적지 않는다.

- **알림을 적는 자리.** 런타임 `runOrgHarnessSync`가 패키지 결과가 `updated`일 때 `recordOrgHarnessUpdate`를 부른다. 시작 확인, 6시간 확인, "지금 확인"이 모두 이 함수를 거치므로 한 곳에서 처리된다. 패키지 결과에 직전 버전(`previous`)을 더했다.
- **허용 목록을 한 모듈로.** 허용 목록, naby가 대신하는 목록, 명령 쪼개기를 `org-harness-hook-scripts.ts`로 옮겼다. 훅 실행기가 `org-harness.ts`를 가져오므로, 동기화 쪽이 실행기를 가져오면 순환이 생긴다. 실행기는 같은 이름으로 다시 내보낸다.
- **동작과 전달.** `orgHarness.ackUpdate`(팝업 닫기)를 더했다. `/ws/global-state`가 보내는 값에 `orgUpdate`를 더했다. 저장소 감시가 보내는 값과 `/api/global-state` 뒤에 보내는 값이 같은 모양이다. 상태 줄의 `status.connections`는 chat-connection-status §5에 있다.
- **설정 창을 특정 칸으로 열기.** `OpenSettings` 주제가 `section`을 받는다. 작업 공간이 그 값을 설정 창에 넘겨 하네스 칸을 바로 연다.
- **화면 확인.** prod 빌드 서버를 임시 `NABY_HOME`·`COCKPIT_HOME`·`HOME`, 임의의 빈 포트, 임시 Electron 프로필로 띄우고 가짜 키와 가짜 패키지(0.8.2, 새 훅 `remind.js`)를 넣어 찍었다. 밝은·어두운 테마 모두 오른쪽 위에 팝업이 뜬다. "자세히"를 누르면 알림이 닫힘으로 기록되고 설정 → 하네스가 열리며 "버전별 새 훅"에 `remind.js (SessionStart)`가 보인다.

### 7.10 승인 창 합치기 (2026-10-12)

훅 `ask`와 정책 `ask`가 같은 호출을 물으면 전에는 승인 창이 두 번 연달아 떴다. 사용자 결정(2026-10-12)은 "겹치면 한 번, 따로 판단할 까닭이 있을 때만 두 번"이다. 그렇게 고쳤다.

| 훅 | 정책 | 승인 창 |
|---|---|---|
| `ask` | `ask` | 하나. 훅 이름과 사유, 정책 규칙을 함께 보여 준다. 한 번 허용하면 둘 다 풀린다 |
| `ask` | 허용 | 하나. 훅만 묻는다 |
| 의견 없음 | `ask` | 하나. 전과 같다 |
| `ask` + `updatedInput` | `ask` | 둘. 먼저 훅이 모델의 원래 입력을 묻고, 허용하면 정책이 바뀐 입력을 묻는다. 첫 창에서 거부하면 둘째 창은 뜨지 않는다 |
| `allow` + `updatedInput` | 허용 | 없음. 바뀐 입력으로 실행한다 |
| `ask` | `deny` | 없음. 거부한다 |
| `deny` | 무엇이든 | 없음. 거부한다 |

- **창마다 그 판단이 본 입력을 보여 준다.** 훅은 모델이 만든 호출을 보고, 정책은 넘겨받은 입력(훅이 바꿨으면 바뀐 것)을 본다. 두 입력이 다를 때만 판단이 둘이라 창도 둘이다. `updatedInput`이 원래 입력과 같으면 바꾼 것으로 보지 않는다.
- **"항상 허용/차단"은 정책 몫에만 쓴다.** 합친 창에도 이 버튼을 내고, 버튼 아래에 정책 규칙에만 적용된다고 적는다. 훅은 호출마다 따로 판단하므로 기억하지 않는다. "항상 허용"을 고른 다음에는 훅만 묻게 되어 창이 하나 뜬다. 훅만 묻는 창에는 전처럼 이 버튼이 없다.
- **정책 거부가 먼저다.** 순서는 훅 실행 → 정책 판정 → 승인 창이다. 훅 스크립트는 정책보다 먼저 돌고, `deny`면 그 자리에서 거부한다. 훅의 `ask`는 창을 바로 띄우지 않고 정책 판정이 끝날 때까지 맡겨 둔다. 정책이 거부하면 훅 창을 띄우지 않는다. 정책이 묻지 않고 허용하면 그때 훅 창을 띄운다(§3.5 `PreToolUse` 행). 전에는 훅 창에서 허용한 뒤에 정책이 거부했다.
- **두 엔진이 같은 길을 지난다.** 합치는 규칙은 런타임 `approval-merge.ts`의 `createApprovalMerger`에 있다. 셸 엔진의 게이트 함수가 훅의 의견을 호출 id로 잠시 맡겨 두고, `realPolicy`의 `requestApproval`을 이 모듈에 넘긴다. AI-SDK 엔진과 Claude 엔진은 이 게이트 함수를 같이 쓰고, 바뀐 입력은 `GateDecision.input`으로 실행기와 SDK `updatedInput`에 간다.
- **텔레그램도 한 건이다.** 창 하나가 승인 요청 하나이므로 텔레그램에도 한 건이 간다. 메시지에 "Why:" 줄로 훅 사유와 정책 규칙을 함께 적는다.
- **훅 이름.** 승인 창과 거부 사유에는 실행기 이름(`run-skill-hook.js`) 대신 스킬과 훅 파일(`task/pre-commit.py`)을 적는다(`orgHookLabel`). 훅 로그의 이름은 그대로다.
- **확인.** `spike:org-harness-ask`(30개)가 해석·입력 되돌리기·합치기 규칙과 위 표의 일곱 경우를 두 엔진에서 돌려 창의 수, 묻는 쪽, 보이는 입력, 실행된 입력이 같음을 확인한다. 셸의 `nabyOrgHarnessM3.test.ts`(AI-SDK 엔진 8건), `toolApprovalCopy.test.ts`(창 문구와 버튼), `telegramEscalation.test.ts`(메시지 사유 줄)가 더 있다. 텔레그램 실발송은 확인하지 않았다.

### 7.11 Claude 엔진의 프로세스 환경 (2026-10-12)

pdoc의 템플릿 받기(`template_source.py`)는 cic 토큰을 `CIC_API_TOKEN`에서 읽고, 없으면 `~/.claude/secrets/cic.env`를 본다. naby는 `~/.claude`에 쓰지 않으므로 Claude 엔진에서는 토큰 없이 돌고 REST 경로로 넘어갔다. 사용자 결정(2026-10-12)으로 토큰은 지금처럼 사용자가 System MCP의 `cic` 프리셋에 넣고 naby가 내준다. Skill Hub가 내주는 안은 쓰지 않는다. 동작은 §3.4에 적었다.

- **넣는 자리.** 셸이 Claude 엔진 턴에 `EngineRunInput.backendEnv`로 런타임의 `orgProcessEnv`를 넘긴다. 엔진은 턴을 시작할 때(자율 실행이면 단계마다) 이것을 한 번 부르고, `buildQueryOptions`가 상속한 환경 위에 얹는다. 값이 `undefined`인 이름은 지운다. 계정 규칙(`CLAUDE_CONFIG_DIR`)과 세션 상태 플래그는 그 뒤에 적용되므로 덮이지 않는다. `process.env`는 바꾸지 않는다. AI-SDK 엔진은 이 값을 쓰지 않고 지금처럼 명령마다 넣는다.
- **로그.** 턴이 실패했을 때 남기는 CLI stderr와 오류 문구, 사용자에게 보이는 오류에서 토큰 값을 `[redacted]`로 바꾼다. 옵션을 찍어야 하면 `queryOptionsForLog`를 거친다. 환경은 이름만 남고 값은 모두 가려진다.
- **남는 노출.** 모델이 `env`나 `printenv`를 실행하면 결과에 토큰이 나오고 모델과 전사본에 남는다. §3.4에 적은 차이에 포함되는 일이다.
- **확인.** `spike:org-harness-hooks`가 셸의 naby 엔진을 가짜 SDK로 dev-claude에서 돌린다. 조직 하네스가 켜지고 토큰이 있으면 두 이름이 다 들어가고 SDK `Bash`가 토큰을 본다. 토큰을 지운 다음 턴과 `NABY_ORG_HARNESS=0`으로 끈 턴에는 빠진다. 예전 체크박스가 남긴 `false`가 있어도 그대로 들어간다(7.12). Skill Hub 키(저장된 것과 셸 프로필이 내보낸 것), 집계 토큰, `CLAUDE_SKILL_DIR`, `CLAUDE_PLUGIN_ROOT`는 어느 턴에도 없다. 실패 로그와 오류 이벤트에도 토큰이 없다. 실제 CLI로 pdoc 템플릿을 받는 턴은 돌리지 않았다.

### 7.12 끄는 스위치 제거 (2026-10-12)

조직 하네스를 필수로 정한 결정(§1, §4.8)에 따라 사용자가 끄는 길을 없앴다.

- **런타임.** `orgHarnessOnState`가 `harness.org.enabled`를 읽지 않는다. 꺼진 까닭(`OrgHarnessOffReason`)에서 `user-off`를 뺐다. 남은 값은 `no-skill-hub`, `env-off`, `unauthorized`다. 설정을 쓰던 `setOrgHarnessEnabled`와 상태의 `enabledSetting`을 지웠다. 설정 키는 `ORG_HARNESS_RETIRED_ENABLED_SETTING`으로만 남는다. 시험이 옛 값을 심어 무시되는지 확인할 때 쓴다.
- **셸.** 동작 `orgHarness.set`, 6시간 확인의 `user-off` 건너뛰기, 상태 줄의 `user-off` 빨강과 문장을 지웠다. 설정 카드에서 체크박스와 `NABY_ORG_HARNESS=0` 보조 문장을 지웠다. 꺼진 까닭은 카드 맨 위 상태 문장이 이미 말한다. 카드 설명에 "필수라 끌 수 없다"를 넣었다. 쓰지 않게 된 문구(`orgHarness.toggle`, `orgHarness.envOffHint`, `orgHarness.status.userOff`)를 en·ko에서 지웠다.
- **확인.** 옛 `false`가 있어도 켜진 채라는 것을 런타임과 셸 모두에서 본다. `spike:org-harness-migrate`(93개)는 옛 값이 무시되고, 체크박스로 꺼 둔 DB가 업데이트 뒤 첫 반영에서 켜진 상태로 정확히 돌아오며, 저장된 값은 남는다는 것을 본다. `spike:org-harness-load`(46개)는 목록·미리 불러오기·`naby_skill_load`가 그대로 되는지, `spike:org-harness-recheck`(39개)는 확인이 건너뛰지 않고 나가는지, `spike:org-harness-hooks`(77개)는 Claude 엔진의 프로세스 환경이 그대로 들어가는지 본다. 셸 테스트는 `orgHarness.set`이 거절되는지, 상태와 `status.connections`가 켜짐을 말하는지, 턴에 목록과 불러오기 도구가 들어가는지, 설정 카드에 체크박스가 없고 문구가 지워졌는지 본다. `NABY_ORG_HARNESS=0`으로 꺼지는 경로는 그대로 시험한다.

## 변경 이력

- 0.11.3 (2026-12-04) — 역참조: memory-pages §7.4. 패키지의 `memory/` 폴더(Markdown, frontmatter `slug`·`title`·`aliases`·`category`)를 조직 공용 기억 문서로 읽는다(읽기 전용, 버전이 바뀌면 갱신). 지금 패키지에는 이 폴더가 없다.
- 0.11.2(2026-11-11): §3.8 OAuth 흐름 1번을 고쳤다. 브라우저 로그인마다 클라이언트를 새로 등록한다. 저장한 등록을 다시 쓰다가 인증 서버가 그 등록을 모르면 "failed to retrieve client"에서 빠져나오지 못하던 문제다. §3.10에 이전 이름 경고(지금 주소 기준으로 다시 세기, v1 이름 12개, 일대일 새 이름 4개)와 "호출 이름은 바꿔 주지 않는다"를 더했다.
- 0.11.1(2026-11-11): §3.10에 v2 도구 이름(`getConfluenceContent`)과 여러 페이지 `tools/list`를 더했다. 로그인 확인이 v1·v2 이름을 모두 받고, 도구 목록을 끝까지 읽는다.
- 0.11.0(2026-11-11): §3.10을 더했다. 패키지 `.mcp.json`의 서버 주소를 기억해 같은 이름의 naby 행에 반영한다. 0.11.1의 Atlassian v2 이전이 naby에 들어오지 않던 문제를 고쳤다. §3.8 표의 주소 행을 고쳤다.
- 0.10.1(2026-10-13): §3.8에 mcp-oauth-catalog 포인터를 더했다. Atlassian 밖의 원격 MCP도 같은 OAuth 코드를 쓴다.
- 0.10.0(2026-10-12): 조직 하네스를 필수로 정하고 사용자가 끄는 설정을 없앴다(사용자 결정). §1에 결정을 더하고 §4.8을 "끄는 스위치는 없다"로 다시 썼다. 저장된 `harness.org.enabled`는 읽지 않고 지우지도 않는다. 꺼짐은 키 없음·키 거부·개발용 `NABY_ORG_HARNESS=0` 셋만 남는다. §3.1, §3.4, §3.9, §4.9의 4번, 7.2, 7.7, 7.11에서 토글을 가리키던 문구를 고치고 §4.9에 12번을, 7.12를 더했다.
- 0.9.4(2026-10-12): §3.4에 환경을 읽는 시점을 7.11과 같게 적었다(턴 시작에 한 번, 자율 실행이면 단계마다). 0.9.3 항목의 §6 문구를 실제 변경대로 고쳤다.
- 0.9.3(2026-10-12): Claude 엔진에서 cic 토큰과 `HARNESS_CLIENT`, `CLAUDE_PROJECT_DIR`을 CLI 프로세스 환경에 넣는다(§3.4, 7.11, 사용자 결정). 토큰은 사용자가 naby에 넣은 값을 naby가 내준다. §7.6 "아직 정하는 중이다"의 cic 항목을 풀고 §6의 cic 포인터를 지웠다. 7.5의 제약 문구에 새 동작과 노출 범위의 차이를 적었다.
- 0.9.2(2026-10-12): 훅과 정책의 순서를 코드대로 §3.5 `PreToolUse` 행과 7.10에 같게 적었다(훅 실행 → 정책 판정 → 승인 창). `allow` + `updatedInput`이면 정책이 바뀐 입력을 다시 판정한다고 출력 처리 표에 적었다. §5에 M6(승인 창 합치기)을 더하고 related에 `phase-1-contracts`를 넣었다.
- 0.9.1(2026-10-12): 훅 `ask`와 정책 `ask`가 겹치면 승인 창을 하나로 합쳤다(7.10). 훅의 `updatedInput`을 읽어 정책 판정과 실행에 쓰고(§3.5 출력 처리), 입력이 바뀐 경우에만 창을 둘 띄운다. §7.6의 해당 항목을 7.10으로 옮겼다.
- 0.9.0(2026-10-12): v1.40.0 배포로 draft에서 active로 올렸다. §7.6을 확인한 것, 사용자가 직접 확인할 것, 문제가 생기면 다룰 것, 그대로 둘 것, 정하는 중인 것으로 나눠 다시 적었다. 실서버 집계와 OAuth 이전을 배포본에서 확인했다.
- 0.8.0(2026-10-08): 조용한 설치와 버전마다 한 번의 팝업(§3.1), 기다리는 새 훅(§3.5), 채팅 연결 상태(§3.9, chat-connection-status로 분리)를 더했다. §6의 미결정 "허용 목록 갱신 주기"를 풀어 §3.5로 옮겼다. 새 훅은 설치해 두고 naby 업데이트 뒤에 실행하며, 그 사이는 팝업과 설정 카드로 알린다.
