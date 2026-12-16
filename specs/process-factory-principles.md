---
id: process-factory-principles
type: design
version: 0.1.2
status: active
scope: 공정 원칙 4가지 — 공정 측정, 교정의 검사 승격, 완료 기준, 독립 검사
related:
  - naby-activity-log
  - phase-3-persona-agent
  - subagent-delegation
  - phase-3-continuous-learning
  - multi-agent-chat
  - naby-speed-and-delegation
updated: 2026-12-16
---

# 공정 원칙 — 측정하고, 교정을 검사로 바꾸고, 기준을 먼저 쓰고, 남이 검사한다

## 1. 결론

AI 소프트웨어 팩토리(Confluence 4495442271 "AI 소프트웨어 팩토리: 코딩 에이전트를 공정으로 묶어 대량 생산하는 방법")의 공정 전체는 들이지 않는다. 원칙 네 가지만 나비에 맞게 넣는다.

| ID | 이름 | 한 줄 요약 |
|---|---|---|
| F1 | 공정 측정 | 활동 로그에서 지연·대기·재요청·거절을 집계해 보고하고, 고칠 곳을 짚는다 |
| F2 | 교정의 검사 승격 | 같은 교정이 반복되면 나비가 결정적 검사(가드)를 제안하고, 사용자가 승인하면 게이트가 지킨다 |
| F3 | 완료 기준 먼저 | 여러 파일을 바꾸거나 무언가를 내보내는 일은 시작할 때 완료 기준 3~6개를 기록한다 |
| F4 | 독립 검사 | 큰 변경은 만든 쪽이 아닌 읽기 전용 검사자가 백그라운드에서 다시 확인하고 기준별로 판정한다 |

간단한 요청의 처리 방식과 속도는 바뀌지 않는다. 새 장치는 전부 대화를 막지 않는다.

## 2. 문제

2026-12-15 VOC 분석(1.52.0)에서 세 가지가 드러났다.

- **공정을 재는 장치가 없다.** "간단한 일이 느리다"는 VOC를 확인하려고 활동 로그 6일 치를 손으로 집계했다. 그 결과 Bash 시간의 29%가 포그라운드 대기였고, "한국어로 다시" 재요청 14건 중 10건이 영어 작업 보고에서 나왔다. 이런 공정 문제는 누가 일부러 재기 전에는 보이지 않는다.
- **교정이 글로만 남는다.** 나비는 사용자 교정을 절차 기억(텍스트 규칙)으로 배운다. 그런데 "한국어로 답하라", "포그라운드에서 기다리지 마라"는 기억이 있어도 다시 어겨졌고, 결국 사람이 코드로 고쳤다(1.51.2, 1.52.0). Lauren Tan의 기준으로는 가장 약한 통제 수단(글)에 머문 것이다.
- **검증이 자기 채점이다.** 페르소나 규칙 `VERIFY BEFORE DONE`과 autonomy의 `[[VERIFIED: …]]` 표시는 같은 모델이 스스로 쓰고 스스로 확인한다. Anthropic 하네스 연구는 자기 채점이 긍정 쪽으로 치우친다고 밝혔다.

## 3. 원칙

1. **간단한 일은 지금 그대로 둔다.** 모든 요청을 스펙 → 빌드 → 검사 → 승인으로 돌리지 않는다. 그렇게 하면 에이전트 세션이 요청마다 4개 이상 필요하다.
2. **반복되는 부분은 코드가, 판단은 모델이 맡는다.** 측정 집계와 가드 판정은 결정적 코드로 한다.
3. **결정적 규칙은 사용자가 승인한 것만 된다.** 나비는 제안만 한다. 가드를 더하는 것도 빼는 것도 승인을 거친다.
4. **새 장치는 대화를 막지 않는다.** 독립 검사는 백그라운드에서 돌고, 결과는 보고 턴으로 돌아온다.

## 4. F1 공정 측정

### 4.1 무엇을 세는가

활동 로그(`<NABY_HOME>/logs/YYYY-MM-DD.jsonl`, [naby-activity-log](naby-activity-log.md))만 읽는다. DB는 읽지 않는다.

| 지표 | 계산 |
|---|---|
| 실행 수, 총 시간 | `source`가 `chat`·`telegram`인 `run_started`/`run_completed` 쌍 |
| 준비 시간 중앙값 | `run_started` → 같은 run의 첫 `turn_started` |
| 첫 출력까지 중앙값 | 첫 `turn_started` → 첫 `assistant_text`·`tool_call`·`thinking` |
| 포그라운드 대기 | 나비가 직접 실행한 셸 명령(`Bash`, 다른 엔진의 `run_command`) 중 `isLongForegroundWait`에 걸리는 명령의 수와 실행 시간 합. 게이트가 거절한 명령은 빼고 "대기 거절"로 센다 |
| 대기 거절 | `gate_decision` deny 중 사유가 `Waiting in the foreground`로 시작하는 것 |
| 가드 차단 | `gate_decision` deny 중 사유가 `Blocked by a check the user approved`로 시작하는 것(F2) |
| 재요청 | 사용자 프롬프트가 재요청 패턴(아래)에 맞는 실행 |
| 라우팅 | `participant_route` 중 `decision: route`의 수, 그중 `prefetched: true`의 수 |
| 작업·검토·검사 | `naby_start_job` 호출 수, 검토 루프 수, `independent_check` 기록의 판정별 수(F4) |
| 완료 기준 | `criteria_set` 수(F3) |

재요청 패턴은 언어 재요청(`한국어로`, `in Korean`, `in English`)과 반복 요청(`다시 (해|응답|답|작성|정리)`)이다. 패턴은 런타임 상수 하나로 둔다.

### 4.2 고칠 곳 짚기(카이젠 항목)

집계 뒤에 규칙으로 항목을 만든다. 모델이 판단하지 않는다.

- 포그라운드 대기가 1건 이상이면, 건수와 시간을 적고 "대기 게이트가 놓친 형태"로 표시한다.
- 언어 재요청이 1건 이상이면, 직전 응답의 `source`(chat·background-job 등)별로 나눠 적는다.
- 같은 가드가 3번 넘게 막았으면 "이 가드가 막는 행동을 모델이 계속 시도한다"로 적는다.
- 독립 검사 FAIL이 있으면 해당 세션과 문제 수를 적는다.
- 준비 시간 중앙값이 8초를 넘으면 적는다.

### 4.3 어디서 보는가

- 나비 도구 `naby_process_report` `{ days?: number }`(1~30, 기본 7). 읽기 전용이고 모든 엔진에 제공한다. 결과는 영어 Markdown이고, 나비가 사용자 언어로 전한다. 활동 로그가 꺼져 있으면 그렇다고 답한다.
- 개발자용 명령 `npm run report:process -- --days 7`. 같은 런타임 함수를 부른다.

### 4.4 구현

- `src/runtime/process-report.ts`
  - `readActivityEvents(dir, sinceMs)`: 날짜 파일을 읽고, 깨진 줄은 건너뛴다. 하루 로그가 수십 MB라 필요한 종류만 파싱하고 `tool_result.output`은 버린다.
  - `summarizeProcess(events)`: 순수 함수. 지표와 카이젠 항목을 돌려준다.
  - `renderProcessReport(summary)`: Markdown을 만든다.
- 도구 등록은 `buildToolset`에 넣는다.
- 검증은 `npm run spike:process`로 한다. 고정 로그로 지표와 항목을 확인한다.

## 5. F2 교정의 검사 승격(가드)

### 5.1 가드

가드는 "이 도구 호출은 하지 않는다"는 사용자 승인 규칙이다. 설정 키 `guards.rules`에 JSON 배열로 저장한다.

```json
{ "id": "g-mxyz12", "tool": "Bash", "pattern": "git\\s+push\\s+.*\\bmain\\b", "reason": "main에 직접 push하지 않는다", "correction": "사용자가 두 번 지적함", "createdAt": 1797300000000 }
```

- `tool`: 정규화된 도구 이름, 또는 모든 도구를 뜻하는 `*`.
- `pattern`: JavaScript 정규식(플래그 `i`). 검사 대상은 Bash면 `command`, 파일 쓰기 도구면 경로 인자(`PATH_WRITING_TOOLS`), 그 밖에는 입력 JSON 문자열이다.
- 패턴 제한: 300자 이하이고 컴파일되어야 한다. 빈 문자열에 맞는 패턴(`.*` 등)은 거절한다. 모든 호출을 막게 되기 때문이다.

### 5.2 적용

`realPolicy`가 사용자 규칙보다 먼저, 능력 거절(`backgroundBashRefusal`, `longWaitRefusal`) 다음에 가드를 본다. 맞는 가드가 있으면 거절한다. 사유는 `Blocked by a check the user approved (<id>): <reason>. Do not try another way to do the same thing; tell the user if it is in the way.`이다.

- 사용자가 정한 규칙이므로 안전 거절로 분류한다. 원장에 `tripwire`로 남는 것이 맞다.
- 나비 본인, 서브에이전트, 참가자 게이트 모두에 적용한다.
- 가드 목록은 호출할 때마다 설정에서 읽는다. 승인 직후부터 효력이 있다.

### 5.3 제안과 승인

나비 도구 세 개를 둔다.

| 도구 | 입력 | 승인 |
|---|---|---|
| `naby_add_guard` | `tool`, `pattern`, `reason`, `correction` | 항상 사용자 승인. 허용 규칙이 있어도 묻는다 |
| `naby_remove_guard` | `id` | 항상 사용자 승인. 승인 없이 지울 수 있으면 모델이 가드를 우회하는 길이 된다 |
| `naby_list_guards` | 없음 | 필요 없음 |

승인은 기존 도구 승인 카드(`requestApproval`)를 그대로 쓴다. 카드에 도구 입력(패턴과 사유)이 보인다. 승인 경로가 없는 턴(예약 작업 등)에서는 추가와 삭제를 거절한다.

페르소나 규칙에 한 단락을 더한다. 사용자가 기계적으로 검사할 수 있는 실수를 교정했고, 그 교정이 처음이 아니면(기억에 같은 교정이 있거나 사용자가 "또"라고 말하면) `naby_add_guard`를 제안한다. 판단이 필요한 일(말투, 설계 선택)에는 제안하지 않는다.

### 5.4 구현

- 런타임 `src/runtime/guards.ts`: 가드 타입, 검증(`validateGuard`), 매칭(`matchGuard`), 거절 생성(`guardRefusal`), 저장소 읽기·쓰기(`readGuards`/`writeGuards`), 도구 정의(`buildGuardTools`).
- `realPolicy`에 `guards?: () => readonly Guard[]` 의존성을 더한다.
- 도구 등록은 셸 `naby.ts`가 한다. 실행기가 설정 저장소를 써야 하는데 `buildToolset`은 저장소를 받지 않기 때문이다. 나비 본인의 턴에만 제공한다.
- `naby_add_guard`·`naby_remove_guard`의 "항상 묻기"는 `realPolicy`가 사용자 규칙보다 먼저 처리한다. 승인 카드에서 "항상 허용"을 눌러 허용 규칙이 생겨도 다음에 또 묻는다.
- 다섯 도구 모두 `OBSERVATION_RUNTIME_TOOLS`(checkin.ts)에 넣는다. 목록에 없으면 위험한 행동으로 분류되어 원장에 자율 행동으로 남고, 초기 단계에서는 단계 계약이 막는다.
- 활동 로그 종류 `guard_added`, `guard_removed`를 더한다.

## 6. F3 완료 기준 먼저

### 6.1 기록

나비 도구 `naby_set_criteria` `{ criteria: string[] }`(1~8개, 각 200자 이하). 세션별로 마지막 기준을 저장한다(설정 키 `session.criteria.<sessionId>`, 값은 `{ at, criteria }`). 도구 호출 줄이 대화에 보이므로, 사용자는 따로 묻지 않아도 기준을 본다. 활동 로그에 `criteria_set`을 남긴다.

플랜 모드와 변경이 꺼진 턴에서도 허용한다. 프로젝트 파일을 바꾸지 않기 때문이다. 도구 정의는 런타임 `independent-check.ts`(`buildCriteriaTool`), 등록은 셸 `naby.ts`가 한다.

### 6.2 언제 쓰는가

페르소나 규칙 `VERIFY BEFORE DONE`을 고친다.

- 여러 파일을 바꾸거나 무언가를 내보내는(배포, 게시, 전송) 일은 변경을 시작하기 전에 `naby_set_criteria`로 완료 기준 3~6개를 기록한다. 각 기준에는 무엇으로 확인할지(테스트, 명령 출력, 화면)를 붙인다.
- 끝에 보고할 때는 기준별로 충족 여부를 적는다.
- 짧은 질문이나 한두 줄 수정에는 쓰지 않는다.

F4의 독립 검사는 이 기준을 채점표로 쓴다.

## 7. F4 독립 검사

### 7.1 무엇을 하는가

읽기 전용 검사자 하나가 중첩 턴(`runNestedTurn`)으로 백그라운드에서 돈다. 검사자가 하는 일은 다음과 같다.

1. 사용자 요청, 완료 기준(F3), 바뀐 파일 목록을 받는다.
2. 만든 쪽의 보고는 받지 않는다. 대신 프로젝트의 검사 명령(테스트·타입 검사·빌드, `CLAUDE.md`와 `package.json` 기준)을 직접 돌린다.
3. 기준별로 충족 여부와 증거를 적는다.
4. 마지막에 JSON을 낸다: `{ "verdict": "PASS"|"FAIL", "criteria": [{ "n", "met", "evidence" }], "problems": [string] }`.

검사자의 역할 게이트는 부모 게이트보다 좁기만 하다.

- 파일 쓰기 도구(`PATH_WRITING_TOOLS`, `MultiEdit`, `NotebookEdit`)는 거절한다.
- Bash 중 `git commit|push|reset|checkout|rebase|merge|stash|clean|tag`, `rm -r`, `npm publish`는 거절한다.
- 그 밖에는 부모 게이트를 그대로 거친다.

### 7.2 언제 도는가

- **자동:** 한 실행(`source`가 `chat`·`telegram`)에서 서로 다른 파일 5개 이상에 대한 쓰기가 허용되었으면 실행이 끝날 때 시작한다. 서브에이전트의 쓰기도 센다.
  - 조건: 프로젝트가 열려 있고, 변경이 허용되고, 플랜 모드가 아니고, 실행이 중단·오류로 끝나지 않았을 때.
  - 기준 파일 수는 설정 `independentCheck.minFiles`(기본 5, 0이면 끔)로 바꾼다.
- **명시:** 나비 도구 `naby_verify` `{ focus?: string }`. 파일 수가 적어도 위험한 변경(인증, 결제, 마이그레이션)이면 나비가 부른다.
- 한 세션에는 검사 하나만 돈다. 보고 턴(`source: background-job`)은 자동 검사를 다시 시작하지 않는다. 그래서 검사 → 수정 → 검사 반복이 생기지 않는다.

### 7.3 결과

- 보고서는 `<NABY_HOME>/checks/<id>.md`(JSON은 옆에)에 쓴다.
- 보고 턴 프롬프트의 지시는 다음과 같다.
  - PASS면 판정과 증거를 짧게 전한다.
  - FAIL이면 문제 목록을 전하고, 원래 요청 범위 안의 문제는 그 턴에서 고친 뒤 무엇을 고쳤는지 말한다. 다시 검사하지는 않는다.
  - 사용자 언어로 답한다(`REPORT_LANGUAGE_LINE`).
- 활동 로그에 `independent_check`(`verdict`, 기준 수, 문제 수, 시간)를 남긴다.
- 검사 모델은 설정 `independentCheck.model`, 없으면 대화 모델이다.

### 7.4 구현

- 셸 `lib/independentCheck.ts`: 검토 루프(`reviewLoopRun.ts`)와 같은 구조로 쓴다. 백그라운드 실행, 세션당 하나, 보고서 쓰기, 보고 턴 재시도(409)를 따른다.
- 런타임 `src/runtime/independent-check.ts`: 검사자 프롬프트 만들기, 결과 JSON 파싱, 역할 거절 판정. 모두 순수 함수다.
- `naby.ts`: 게이트 관찰부에서 허용된 파일 쓰기 경로를 실행 단위로 모으고, 실행이 끝날 때 자동 조건을 판정한다.

## 8. 페르소나 규칙 변경 요약

`BUILTIN_PERSONA_SEED`의 `Operating protocols`에서 다음을 바꾼다.

- `VERIFY BEFORE DONE`: F3(기준 먼저)과 F4(큰 변경은 독립 검사가 돈다, 자기 확인만으로 "검증했다"고 하지 않는다)를 반영한다.
- 새 단락 `TURN REPEATED CORRECTIONS INTO CHECKS`: F2 제안 조건을 담는다.

## 9. 범위 밖

- 가드와 검사 기록을 보는 설정 화면. 이번에는 `naby_list_guards`와 보고서 파일로 본다.
- 반성(reflection) 작업이 반복 교정을 스스로 찾아 가드를 제안하는 것. 이번에는 대화 중 나비가 제안한다.
- 작업마다 worktree를 따로 두는 것, 병합 대기열.
- FAIL 뒤 자동 재작업 반복. 수정은 보고 턴에서 한 번만 한다.

## 10. 완료 기준

- `npm run spike:process`: 고정 로그에서 4.1 지표와 4.2 항목이 기대값과 같다.
- `spike:jobs`(또는 새 `spike:guards`): 가드 매칭, 빈 문자열 패턴 거절, 허용 규칙이 있어도 가드가 이기는 것, `naby_add_guard`·`naby_remove_guard`가 항상 승인을 묻는 것, 승인 경로가 없으면 거절되는 것.
- 셸 vitest: 독립 검사 역할 게이트, 결과 JSON 파싱, 자동 조건(파일 5개, 플랜 모드, 보고 턴 제외), 세션당 하나.
- `spike:autonomy`, `spike:02` 통과(턴 루프 회귀).
- 실제 DB 대신 `NABY_DB_PATH` 임시 경로로 검증한다.
