---
id: agy-subagent
title: Antigravity CLI(agy)를 서브에이전트로 쓴다 — 연결 설정·연결 테스트·참가자 실행기
type: design
version: 0.2.2
status: implemented
scope: 사용자가 설치하고 로그인한 Antigravity CLI(`agy`)를 나비가 ACP(Agent Client Protocol)로 띄워 서브에이전트로만 쓰는 기능. 설정 화면의 연결 안내와 상태, 연결 테스트, 참가자를 agy로 돌리는 실행기, 권한 요청을 나비 게이트로 잇는 규칙, 쓰지 않는 자리(메인 엔진·단발 LLM 호출)를 다룬다. 나비 런타임 도구를 MCP로 agy에 넘기는 것과 백그라운드 위임 도구는 2차로 둔다.
related: [multi-agent-chat, subagent-delegation, chat-file-attachments, settings-ia-reorg]
updated: 2026-12-03
---

# Antigravity CLI(agy)를 서브에이전트로 쓴다

> 이 문서가 답하는 질문 — **"사용자가 가진 Antigravity 구독을 나비에서 어디까지, 어떻게 쓰는가?"**
>
> 상태: 1차 구현 완료(2026-12-03). 연결 카드, 연결 테스트, 참가자 실행기를 만들었고 실제 agy 1.5.23으로 확인했다(3절, 8절). 사용자 요청(2026-12-03): "AGY 대화 참가자를 지정해서 AGY에게 맡길 업무 처리가 가능해야 합니다." 

## 1. 결정 (2026-12-03 사용자 결정)

1. **연결은 사용자가 한다.** 나비는 설정 화면에 agy 설치와 로그인 안내를 보여 주고, 연결 상태를 알려 준다. 나비가 agy를 설치하거나 Google 로그인을 대신하지 않는다.
2. **연결 테스트를 준다.** 설치, 로그인, 실제 응답을 단계별로 확인하는 버튼이다.
3. **agy는 서브에이전트로만 쓴다.** 대화 참가자의 특정 역할(조사·구현·테스트·검수 등)을 agy가 맡는다. 나비의 메인 엔진으로는 쓰지 않는다.

3번에서 따라 나오는 규칙이 있다. **agy에는 에이전트 턴 전체만 맡긴다.** 제목 생성, 나비 레이어(응답 재가공), 리뷰 루프, 기억 작업 같은 단발 LLM 호출은 agy로 보내지 않는다. 약관이 금지하는 "외부 에이전트 루프용 raw model proxy"가 바로 이런 쓰임이기 때문이다.

## 2. 약관 근거

2026-09-21에는 이 기능을 만들지 않기로 했다. 당시 Antigravity FAQ가 서드파티 소프트웨어로 접근하는 것을 금지했다. 2026-12-03에 다시 확인한 공식 약관(antigravity.google/terms §6)과 FAQ는 문구가 바뀌어 있다.

- **허용한다:** 수정하지 않은 agy를 지원 인터페이스로 실행하는 것. "wrapping it with a third-party user interface (e.g., via agent client protocol)", 다른 하네스에서 도구나 서브에이전트로 부르는 것, headless 모드가 예로 적혀 있다.
- **금지한다:** OAuth 토큰 같은 자격 증명을 서드파티에서 직접 쓰는 것, 런타임을 고치거나 우회하는 것, raw model proxy로 쓰는 것, 계정을 여럿이 나눠 쓰는 것.

약관 페이지에는 날짜가 없다. 2026-11-12 GitHub 협업자 답변(antigravity-cli #1493)은 개인 계정으로는 안 된다고 했는데, 지금 약관 문구와 맞지 않는다. 그래서 나비는 agy 바이너리를 그대로 띄우기만 하고, 인증 파일이나 키체인은 읽지 않는다. 약관이 다시 바뀌면 이 절부터 고친다.

## 3. 확인한 사실 (2026-12-03, agy 1.5.23, Google AI Pro 계정)

`agy acp`에 JSON-RPC로 직접 붙어 임시 폴더에서 확인했다.

| 항목 | 결과 |
|---|---|
| `initialize` | `loadSession`, `resume`·`load`·`list`·`close`·`fork`, `additionalDirectories`, 이미지 프롬프트. `_meta.antigravity.systemPrompt.append: true`. 인증 방법은 `oauth-personal`·`oauth-business`·`gemini-api-key`·`agent-platform` |
| `session/new` 응답 | 모델 목록(`gemini-4-hydrogen-{low,medium,high,xhigh}`), 모드(`default`·`accept-edits`·`auto`·`plan`), 설정 항목(`model`·`thought_level`·`mode`), `_meta.antigravity.tier`(요금제 이름 "Google AI Pro"). **모델 턴 없이 받는다** |
| 시스템 프롬프트 덧붙이기 | `session/new`의 `_meta.antigravity.systemPrompt.append`가 적용된다(덧붙인 지시대로 답 끝에 표시어를 붙였다) |
| 작업 폴더 안 읽기 | 묻지 않고 실행한다(`kind: read`) |
| 작업 폴더 밖 읽기 | `session/request_permission`으로 묻는다 |
| 파일 쓰기 | 묻는다(`kind: edit`, 내용은 `diff`로 온다). 거절하면 파일이 생기지 않았다 |
| 명령 실행 | 묻는다(`kind: execute`, 명령줄이 온다). 거절하면 실행되지 않았다. agy가 모델에게 "우회하지 말라"는 문장을 돌려준다 |
| stdio MCP 서버 | `session/new`의 `mcpServers`로 넘긴 서버를 agy가 띄우고 도구 목록을 읽었다. 도구 이름은 `mcp_<서버>_<도구>`, 부를 때 묻는다(`kind: other`) |
| 권한 선택지 | `allow`(allow_once)와 `deny`(reject_once) 두 개 |
| 사용량 | `session/prompt` 결과에 `usage`(입력·출력·캐시·생각 토큰)가 온다. 맥락 사용량은 `usage_update`(`size` 1,048,576)로 온다 |
| 사용자 설정 유입 | 사용자 전역 스킬(`~/.agents/skills/...`)을 읽으려 했다. agy가 사용자의 전역 커스터마이즈를 그대로 싣는다 |

엔진을 만든 뒤 실제 agy로 더 확인한 것(`spike:agy-acp`)은 다음과 같다.

| 항목 | 결과 |
|---|---|
| 모델 선택 | `session/set_model`로 고른 모델(`gemini-4-hydrogen-low`)이 답한다 |
| 세션 이어 쓰기 | `session/close`로 닫은 세션도 `session/resume`으로 이어지고, 앞선 발언을 기억한다 |
| 거절 뒤 동작 | agy는 거절당한 호출에서 **답을 쓰지 않고 턴을 끝낸다.** 빈 발언이 남지 않도록 엔진이 "(Stopped: the Write call was not allowed.)" 한 줄을 남긴다 |
| 연결 테스트 | 설치 0.1초, 로그인·요금제 2.1초, 응답 "OK" 2.4초 |

아직 확인하지 못한 것은 셋이다. 로그인하지 않은 상태에서 `session/new`가 실패하는지(문서에는 `-32000 Authentication required`라고 되어 있다. 사용자 로그인을 풀어야 해서 하지 않았다), agy가 자체 서브에이전트(`/teamwork`, `/browser`)를 띄울 때도 권한을 묻는지, `--include-default-customizations=false`로 사용자 설정 유입을 막을 수 있는지다.

## 4. 동작

### 4.1 연결 설정

**2026-12-03 사용자 결정: 설정에서는 연결까지만 한다.** 따로 켜고 끄는 스위치는 두지 않는다. 연결되면 agy를 실행기로 고른 참가자는 바로 발언할 수 있다. 참가자는 다른 참가자와 같은 방법(참가자 편집기, 세션에 추가)으로 만들고 연결한다.

설정 → AI 프로바이더 화면 아래에 **"외부 에이전트 · Antigravity CLI"** 카드를 둔다. 프로바이더 목록(메인 엔진 선택)과는 따로 둔다. 메인 엔진으로 고를 수 없다는 점이 화면에서 바로 보여야 한다.

카드에는 상태를 넷 중 하나로 보인다.

| 상태 | 판정 | 카드에 보이는 것 |
|---|---|---|
| 설치 안 됨 | agy 실행 파일을 찾지 못한다 | 설치 안내 |
| 로그인 필요 | 실행 파일은 있는데 `session/new`가 인증 오류로 실패한다 | 로그인 안내 |
| 연결됨 | `session/new` 성공 | 요금제 이름, 버전, 모델 수 |
| 오류 | 그 밖의 실패 | 오류 문구와 로그 위치 |

**실행 파일 찾기.** macOS에서 Finder로 띄운 앱은 셸의 PATH를 모른다. 그래서 PATH 다음에 공식 설치 위치를 차례로 본다. macOS·Linux는 `~/.local/bin/agy`, Windows는 `%LOCALAPPDATA%\agy\bin\agy.exe`다. 사용자가 경로를 직접 적는 칸도 둔다.

**설치 안내**(공식 문서 그대로, 복사 버튼을 붙인다).

```
macOS · Linux     curl -fsSL https://antigravity.google/cli/install.sh | bash
Windows (PowerShell)  irm https://antigravity.google/cli/install.ps1 | iex
```

**로그인 안내.** 터미널에서 `agy`를 실행하고 Google 계정으로 로그인한다. 브라우저 없이 하려면 `agy acp --login`을 쓴다. 로그인이 끝나면 카드의 "다시 확인"을 누른다. 나비는 로그인 창을 직접 띄우지 않는다. 인증 정보는 agy가 OS 키체인에 저장하며, 나비는 그 정보를 읽지 않는다.

상태 확인은 설정 화면을 열 때와 "다시 확인"을 누를 때만 한다. 결과는 서버 메모리에 1분 동안 둔다.

### 4.2 연결 테스트

카드의 "연결 테스트" 버튼은 세 단계를 차례로 보이고, 단계마다 성공·실패와 걸린 시간을 표시한다.

1. **설치** — `agy --version`
2. **로그인·요금제** — 임시 폴더에서 `initialize` → `session/new`. 요금제 이름과 모델 목록을 보인다. 모델 턴이 없어 할당량을 쓰지 않는다.
3. **응답** — 같은 세션에 "Reply with exactly: OK"를 보내 답, 토큰 수, 걸린 시간을 보인다. 이 단계는 할당량을 조금 쓴다고 버튼 옆에 적는다.

테스트에서 만든 세션은 끝나면 `session/close`로 닫고 임시 폴더를 지운다.

### 4.3 참가자 실행기

참가자 프로필에 `runner: { kind: 'agy', model? }`를 더한다. 없으면 나비 엔진이 돌린다. 기존 참가자는 바뀌지 않는다. 편집기 "모델 · 기억" 칸에서 실행기(나비 엔진 / Antigravity CLI)와 agy 모델을 고른다. agy를 고르면 나비 모델과 temperature 칸은 숨긴다. 참가자 목록 카드에는 모델 대신 "Antigravity CLI · 모델"이 보인다.

**쓰는 법.** agy 참가자를 세션에 넣고 `@이름`으로 일을 맡긴다. 나비가 라우팅으로 넘겨도 된다. agy를 찾지 못하면 발언 대신 그 이유가 오류로 보인다(편집기에서는 고를 수 있다. 연결은 발언할 때 확인한다).

agy 참가자의 발언([multi-agent-chat](multi-agent-chat.md) §8.3)은 나비 엔진 대신 agy 세션에서 돈다. 라운드 루프, 발언자 표시, 기록 뷰, 학습 격리는 그대로 쓴다. 바뀌는 것은 실행 부분 하나다.

| 항목 | 나비 실행기 | agy 실행기 |
|---|---|---|
| 시스템 프롬프트 | `composeParticipantSystem` | 같은 문자열을 `_meta.antigravity.systemPrompt.append`로 덧붙인다 |
| 이번 발언의 입력 | 전달 행의 `brief` | 같다. `session/prompt`로 보낸다 |
| 앞선 대화 | 기록 뷰를 엔진에 넘긴다 | (나비 세션, 참가자)마다 agy 세션 하나를 두고 이어 쓴다. 이어 쓸 핸들은 Claude 엔진과 같은 자리(`resumeKeyFor`)에 같은 판정(`planSdkResume`)으로 저장하되, 계정 칸을 `agy`로 둬서 두 엔진이 서로의 세션을 이어 쓰지 않는다. 이어 쓸 수 없으면 새 세션을 만들고 기록 뷰를 텍스트로 붙인다(`renderPrompt`) |
| 도구 | 수준에 맞춘 나비 도구 | agy 내장 도구. 나비 도구는 넘기지 않는다(2차) |
| 모델 | `profile.model` | agy 모델 id(`gemini-4-hydrogen-*`)와 생각 수준. 편집기 목록은 4.1에서 읽은 모델 목록을 쓴다 |
| 작업 폴더 | 세션 cwd | `session/new`의 `cwd`. 세션에 첨부한 파일의 폴더는 `additionalDirectories`로 넘긴다 |
| 새 세션의 첫 프롬프트 | — | 최근 대화만 보낸다(`renderReplay`, 6만 자). 가장 최근 사용자 행은 항상 넣고, 뺀 행 수를 첫 줄에 적는다. 2026-12-03 현장 사례: 긴 세션에서 기록 전체(약 407KB)를 보냈더니 agy가 끝부분(요청 자체)을 잘라 "요청이 전달되지 않았다"고 답했다 |
| 발언자 줄 | — | 이름 옆에 `agy · 모델`(모델을 안 골랐으면 "기본 모델")을 보인다 |
| 중단 | 엔진 중단 | `session/cancel` |
| 사용량 | 엔진 usage | `session/prompt` 결과의 `usage`. `costBasis: 'subscription'`, 프로바이더 `agy` |

agy가 보낸 `tool_call`·`tool_call_update`는 나비의 도구 블록 이벤트로 바꿔 채팅에 보인다. `agent_message_chunk`는 텍스트, `agent_thought_chunk`는 생각 블록이다.

**역할 묶음(2차).** 참가자 추천과 대화에서 만들기([multi-agent-chat](multi-agent-chat.md) §8.12·§8.13)에 agy 역할 네 개를 미리 두는 안이다. 1차에서는 사용자가 편집기에서 지시문과 권한 수준을 직접 정한다. 지시문과 기본 권한 수준만 다르다.

| 역할 | 지시의 요지 | 기본 수준 |
|---|---|---|
| 조사 | 코드·문서·웹을 찾고 근거와 경로를 붙여 보고한다 | `read` |
| 구현 | 명세된 변경을 하고 바꾼 파일을 보고한다 | `write` |
| 테스트 | 테스트를 돌리고 실패를 재현해 보고한다 | `elevated` |
| 검수 | 변경을 읽고 문제만 지적한다. 고치지 않는다 | `read` |

### 4.4 권한 — agy의 요청을 나비 게이트로 잇는다

agy는 항상 `default` 모드로 띄운다. `auto` 모드는 명령을 묻지 않고 실행하고, `--dangerously-skip-permissions`는 모든 요청을 승인한다. 둘 다 쓰지 않는다.

`default` 모드에서 agy가 묻지 않는 것은 작업 폴더 안 읽기뿐이다(3절). 이건 참가자 수준 `read`보다 좁다. 나머지 요청은 모두 `session/request_permission`으로 오고, 나비가 참가자 권한 규칙([multi-agent-chat](multi-agent-chat.md) §8.14 R10.5, `participantCallPlan`)으로 답한다. agy 요청을 나비 수준에 맞추는 판정은 런타임 순수 함수 하나로 둔다.

| agy `kind` | 나비 수준 | 비고 |
|---|---|---|
| `read`(작업 폴더 밖) | `read` | 첨부한 경로(`attachedReadRoots`) 안이면 묻지 않고 허용한다 |
| `edit` | `write` | 작업 폴더 밖 쓰기는 `elevated` |
| `execute` | `elevated` | 승인 카드에 명령줄을 그대로 보인다 |
| `fetch` | `read` | |
| `other`(MCP 등) | `elevated` | 읽기 전용 표시를 알 수 없어서다 |
| 모르는 값 | `elevated` | 닫힌 쪽이 기본값이다 |

수준 안이면 `allow`로 답한다. 수준 밖이면 기존 승인 카드(발언자 표시)로 사용자에게 묻고 답을 그대로 전한다. 승인 창이 없는 경로(텔레그램 등)는 R10.2대로 거절한다. 계획 모드 바닥과 조직 훅 거절은 나비 쪽에서 먼저 본다.

사용자 전역 설정이 agy에 실리는 문제(3절)는 1차에서 막지 않았다. agy가 사용자 스킬이나 MCP를 쓰려 해도 그 호출은 권한 요청으로 오고(MCP는 `elevated`), 작업 폴더 밖 파일 읽기도 요청으로 온다. 막을지는 9절 2번 결정을 따른다.

### 4.5 프로세스

나비 서버에 `agy acp` 자식 프로세스 하나를 두고 여러 세션을 싣는다. 처음 필요할 때 띄우고, 10분 동안 쓰지 않으면 끈다. 발언이 끝날 때마다 그 세션을 `session/close`로 닫고, 다음 발언은 `session/resume`으로 잇는다. 로그는 `--log-file`로 `~/.naby/logs/agy-acp.log`에 남긴다. 프로세스가 죽으면 진행 중인 발언을 오류로 끝내고 다음 요청에서 다시 띄운다. `--disable-telemetry`를 붙인다. 상태 확인과 연결 테스트는 공용 프로세스를 쓰지 않고 임시 폴더에서 따로 띄웠다가 닫는다.

## 5. 하지 않는 것

- 메인 엔진으로 쓰기(엔진 선택 목록에 넣지 않는다)
- 단발 LLM 호출: 제목, 나비 레이어, 리뷰 루프, 기억 작업, 참가자 추천 판단
- agy 인증 정보 읽기, agy 바이너리 수정
- `auto` 모드, `--dangerously-skip-permissions`
- 계정 여러 개 번갈아 쓰기
- **2차로 미룬다:** 나비 런타임 도구(기억 읽기, 세션 도구)를 stdio MCP로 agy에 넘기기, 메인 턴이 agy에 일을 맡기고 결론만 받는 백그라운드 위임 도구

## 6. 구현 위치

| 내용 | 파일 |
|---|---|
| ACP 클라이언트(JSON-RPC, 세션, 권한 콜백, 이벤트 변환). agy 전용이 아닌 범용으로 쓴다 | `src/engines/acp-client.ts` (신규) |
| agy 찾기, 실행 인자, 상태 판정, `kind`→수준 판정, 역할 묶음 | `src/engines/agy.ts` (신규) |
| 참가자 `runner` 파싱, `participantRunnerOf` | `src/runtime/participants.ts` |
| 스파이크 | `src/spikes/spike-agy-acp.ts`(실제 agy, `spike:all` 제외), `spike-acp-client.ts`와 `fixtures/fake-acp-agent.mjs`(가짜 ACP 에이전트, `spike:all` 포함) |
| 경로 설정, 상태 캐시, 실행 가능 판정 `agyRunnerFor` | `shell/.../server/lib/agyConnection.ts` (신규) |
| 액션 `agy.get`, `agy.set`, `agy.test` | `shell/.../server/api/naby.ts` |
| 참가자 발언의 실행기 분기 | `shell/.../server/engines/naby.ts` `participantTurnOptions` |
| 설정 카드 | `shell/.../workspace/src/client/AgySetupCard.tsx` (신규), `NabyProviderSetup.tsx` |
| 편집기의 실행기·agy 모델, 목록 카드 표시 | `ParticipantEditor.tsx`, `participantForm.ts`, `ParticipantSection.tsx` |
| 문구 | i18n `ko.json`·`en.json` (`agySetup.*`, `participants.editor.runner*`·`agy*`) |

## 7. 마일스톤

| 단계 | 내용 | 상태 |
|---|---|---|
| M1 | ACP 클라이언트, agy 찾기·상태, 엔진 | 완료. `spike:acp-client` 통과, `spike:agy-acp` 실제 로그인으로 통과 |
| M2 | 설정 카드, 연결 안내, 연결 테스트 | 완료. 실제 앱 화면 확인은 아직 |
| M3 | 참가자 실행기, 권한 연결 | 완료. 셸 테스트로 확인(가짜 agy). 역할 묶음은 2차 |

## 8. 검증

2026-12-03에 돌린 것:

- `spike:acp-client`(가짜 ACP 에이전트): `kind`→나비 도구 대응, 프로필 `runner` 파싱, 텍스트 묶기, 시스템 프롬프트 덧붙이기, 모델 선택, 사용량과 맥락 크기, 이어 쓰기와 새 메시지만 보내기, 모르는 세션이면 다시 보내기, 묻지 않은 읽기 표시, 거절·허용, 거절로 끝난 턴의 한 줄, 중단. 통과.
- `spike:agy-acp`(실제 agy 1.5.23): 3절 두 번째 표. 통과.
- 셸 vitest `nabyAgyParticipant.test.ts`: 실제 `createNabySpec`로 `@이름` 호출이 agy로 가고, 나비 모델에 닿지 않고, 수준 밖 쓰기가 참가자 이름이 붙은 승인 카드로 묻고, 거절하면 쓰지 않고 허용하면 쓰고, agy를 찾지 못하면 이유를 남긴다. `agyConnection.test.ts`(설정, 상태 캐시, 실행 판정), `agyParticipant.test.tsx`(폼 왕복, 편집기, 설정 카드). 셸 전체 306개 파일 5399개 통과.
- 회귀: `spike:02`, `spike:autonomy`, `spike-participants`, `spike-participant-permission`, `spike-round-loop` 통과. 양 트리 typecheck는 기존 오류(셸 테스트 파일 55개) 외에 새 오류가 없다.

아직 하지 않은 것: 실제 앱에서 설정 카드 세 상태와 agy 참가자 발언을 눈으로 확인하는 일, 3절의 미확인 세 가지.

## 9. 결정이 필요한 것

1. ~~백그라운드 위임 도구를 1차에 넣을지.~~ **2026-12-03 결정: 1차는 참가자 지정이다.** 사용자가 agy 참가자를 지정해 일을 맡긴다. 결론만 받는 위임 도구는 2차로 둔다.
2. **사용자 전역 스킬·MCP를 agy에 실을지.** 기본은 막는 쪽이다(4.4). 사용자가 agy에 등록해 둔 도구를 쓰고 싶어 할 수 있다.
