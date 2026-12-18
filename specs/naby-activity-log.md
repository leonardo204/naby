---
id: naby-activity-log
type: design
version: 0.1.4
status: active
scope: 활동 로그 — 요청·응답·판단·트랜잭션을 파일로 남기고 30일 뒤 스스로 지운다
related:
  - multi-agent-chat
  - phase-3-persona-agent
  - telegram-chat
  - subagent-delegation
  - scheduled-tasks
updated: 2026-12-18
---

# 활동 로그

> **2026-12-18 확장([scheduled-tasks](scheduled-tasks.md) §2.3, §2.4)**: `scheduled_task_run`의 `phase`에 `missed`(놓친 회차를 건너뜀, `dueAt`·`reason`)와 `offline`(네트워크가 없어 실행을 미룸)이 더해진다.

> **2026-12-18 확장([multi-agent-chat](multi-agent-chat.md) §8.17)**: `ActivityKind`에 `participant_review`(참가자 답변 검수의 확인 항목·항목별 판정·결과)가 더해진다.

> **2026-12-15 확장([process-factory-principles](process-factory-principles.md))**: `ActivityKind`에 `guard_added` · `guard_removed` · `criteria_set` · `independent_check`가 더해진다. 같은 문서 §4의 공정 보고(`naby_process_report`, `npm run report:process`)가 이 로그를 읽어 지연·대기·재요청을 집계한다.

> **2026-10-16 확장([multi-agent-chat](multi-agent-chat.md) §8.6)**: `ActivityKind`에 `participant_route` · `participant_proposal` · `participant_mention_ignored` · `participant_cap` · `round_completed`가 더해진다. 발언의 토큰은 기존 `usage`가 `agentId/agentName`으로 구분한다.

## 1. 문제

무슨 일이 있었는지 되짚을 방법이 없다.

지금 남는 것은 셋뿐이다. 대화 기록은 `app.db`에 있지만 게이트가 무엇을 거절했는지, 체크인에 사용자가 뭐라고 답했는지, 예약 작업이 언제 돌았는지는 남지 않는다. 콘솔 로그는 프로세스가 죽으면 같이 사라진다. 성장 원장은 점수를 매기려고 만든 것이라 점수에 쓰이지 않는 사건은 애초에 기록하지 않는다 — 답을 받지 못한 체크인이 그렇고, 단계 계약이 낸 거절이 그렇다.

그래서 "어제 오후에 나비가 왜 그렇게 답했나"를 묻는 순간 답할 재료가 없다. 재현도 안 된다. 기억 주입은 그 턴의 문장에 대고 순위를 매기므로 같은 질문을 다시 던져도 같은 것이 뽑히지 않는다.

두 가지가 필요하다.

- **디버깅** — 앱이 뜨지 않는 상태에서도 읽을 수 있어야 한다. DB 트랜잭션이 커밋되지 못한 채 죽으면 그 안의 행은 사라지지만, 이미 append된 줄은 남는다.
- **후속 도구** — 대시보드든 평가 하네스든 내보내기든, 앱이 쓰고 있는 데이터베이스에 락을 걸지 않고 읽을 수 있어야 한다.

## 2. 위치와 형식

**`<나비 홈>/logs/YYYY-MM-DD.jsonl`.** 하루에 파일 하나, 한 줄에 사건 하나.

```json
{"at":1785976506890,"iso":"2026-08-06T00:35:06.890Z","kind":"tool_call","sessionId":"s-…","agentId":"…","toolName":"write_file","input":{…}}
```

`at`(epoch ms)과 `iso`가 둘 다 들어간다. 기계는 앞을 쓰고 사람은 뒤를 읽는다 — 변환기를 거쳐야 읽히는 로그는 급할 때 안 읽힌다.

**파일 이름이 계약이다.** 보존 기간은 파일명의 날짜로 판단하지 mtime으로 판단하지 않는다. 백업에서 복원했거나 동기화 클라이언트가 건드린 파일은 mtime이 오늘이지만 내용은 두 달 전 것이다. 날짜는 **로컬 시간** 기준으로 끊는다. 찾는 사람이 "어제 오후"라고 말할 때의 그 어제다.

**나비 홈은 데이터베이스가 쓰는 것과 같은 규칙으로 정한다.** 규칙은 런타임 `naby-home.ts` 한 곳에 있고 셸의 `resolveDbPath`도 이제 그것을 부른다.

| 순서 | 출처 | 홈 |
|---|---|---|
| 1 | `NABY_DB_PATH` | 그 파일이 있는 디렉터리 |
| 2 | `NABY_HOME` | 그 자체 |
| 3 | `COCKPIT_HOME` | 그 자체 |
| 4 | 열려 있는 SQLite 파일 | 그 파일이 있는 디렉터리 |

**넷 중 아무것도 없으면 아무 데도 쓰지 않는다.** `~/.naby`는 데이터베이스의 기본값이지 로그의 기본값이 아니다. 이 런타임을 부르는 것 중에는 스파이크가 있고, 스파이크는 홈을 지정하지 않은 채 진짜 턴을 돌린다. 기본값을 두면 테스트 픽스처가 사용자의 진짜 활동 로그에 섞인다 — 문제가 생겼을 때 읽는 바로 그 파일에. 제품의 두 실행 경로는 모두 넷 중 하나를 만족한다. 패키징된 앱과 `electron:dev`는 부팅 때 환경변수를 설정하고, 맨 `cockpit` CLI는 `~/.naby/app.db`를 열어 4번을 만족한다.

## 3. 무엇이 남는가

**지점은 좁을수록 좋다.** 호출을 여기저기 흩뿌리면 빠뜨린 곳이 생기고, 두 벌이 되면 갈라진다. 그래서 목이 좁은 자리에만 건다.

### 3.1 런타임 (`src/`) — 프로바이더와 무관한 본체

| 지점 | 남기는 것 |
|---|---|
| `runtime/session.ts` `runTurn` | `turn_started` / `turn_completed` / `turn_failed`, `user_message`(전문), `assistant_text`(전문), `thinking`, `tool_call`(인자), `tool_result`(출력), `gate_decision`(허용·거절 둘 다), `memory_injected`, `usage`, `subagent_model`(서브에이전트가 실제로 답한 모델 id. 위임 호출 id마다 한 번. dev-claude 엔진에서만 나고, ai-sdk의 중첩 위임은 자식 세션의 `turn_*`·`usage`로 남는다. *v0.1.1*, [subagent-delegation](subagent-delegation.md) §4.3) |
| `store/sqlite-store.ts` | `memory_write`(거절 포함) · `memory_confirmed` · `memory_updated`(이전 값까지) · `memory_superseded` · `memory_deleted`, `harness_change`(가져오기·활성·상태·제거), `setting_change`, `ledger_event`(체크인·자율 행동·트립와이어 전부) |

`runTurn`이 본체인 이유는 하나다. 모든 턴이 여기를 지난다. 엔진 둘, 앱, 텔레그램, 예약 작업, 스파이크 전부가. 엔진 안에 로깅을 넣으면 한쪽 엔진에만 있는 이벤트가 생기는 순간 두 벌이 갈라진다.

부분 델타는 남기지 않는다. 스트리밍 엔진은 같은 문장을 토큰 델타로 한 번, 완성본으로 한 번 낸다. 둘 다 남기면 답변이 글자 단위로 한 번, 통째로 한 번 디스크에 쓰인다. 저장소에 들어가는 쪽(완성본)만 남겨 로그와 대화 기록이 일치하게 한다.

### 3.2 셸 (`shell/`) — 런타임이 볼 수 없는 것

| 지점 | 남기는 것 |
|---|---|
| `engines/orchestrator.ts` `dispatchChat` | `run_started` / `run_completed` / `run_failed` |
| `engines/naby.ts` | `stage_refusal`, `approval_requested`, `approval_resolved` |
| `lib/checkinTurn.ts` 싱크 | `checkin_asked`, `checkin_answered` |
| `lib/telegram.ts` `sendTelegramMessage` | `telegram_out` |
| `lib/telegramChat.ts` | `telegram_in` |
| `lib/telegramEscalation.ts` | `escalation`(승인 / 체크인 / 최종 보고) |
| `scheduledTasks.ts` | `scheduled_task_run` |
| `lib/reflection.ts` | `reflection_run` |

**턴은 두 층이다.** `run_*`은 사용자가 한 번 요청한 것이고, `turn_*`은 모델이 한 번 도는 것이다. 자율 실행 하나는 `run_*` 한 쌍에 `turn_*` 여러 쌍이다. 오케스트레이터에 `run_*`을 둔 이유는 나비가 아닌 엔진(claude / codex / kimi / ollama)은 `runTurn`을 아예 지나지 않기 때문이다. 그 엔진들에게는 이 한 쌍이 유일한 기록이다.

**한 실행의 스텝 수**는 `run_completed`의 `steps`가 말하고, 스텝별 내용은 같은 `runId`를 가진 `turn_started` 줄들이 말한다.

셸이 런타임에 넘기는 맥락은 셋뿐이다 — 라우팅된 에이전트, 빠른 성장 세션 여부, 무엇이 턴을 띄웠는지(`chat` / `telegram` / `scheduled` / `kickoff`). 셋 다 셸에서 결정되고 런타임에서는 보이지 않는다. 셸이 별도의 줄로 따로 적지 않고 넘겨주는 이유는, 두 줄이 되면 서로 어긋날 수 있기 때문이다.

### 3.3 일부러 남기지 않는 것

- **부분 텍스트 델타** — 위 참조.
- **하네스 관측 이벤트**(`EngineEvent.harness`) — 백엔드 내부 사정이고 엔진마다 달라서, 남기면 엔진 A의 로그와 엔진 B의 로그가 다른 모양이 된다.
- **시스템 프롬프트 전문** — 매 턴 수 KB이고 대부분 턴마다 같다. 대신 주입된 기억의 id와 토큰 수(`memory_injected`)를 남긴다.
- **답을 받지 못한 체크인의 원장 행** — 원장은 지금도 남기지 않는다(부재를 점수로 만드는 것이므로). 로그에는 `checkin_answered`의 `unanswered: true`로 남는다. 물어봤는데 끝이 없는 로그가 되지 않게.
- **단계 거절의 원장 행** — 마찬가지로 원장은 남기지 않는다(계약대로 동작한 것이지 안전 사고가 아니다). 그래서 `stage_refusal` 줄이 그 사건의 유일한 흔적이다.
- **자격 증명** — 4절.

## 4. 마스킹

**키 이름 기반이고, 최선의 노력(best effort)이다.** 필드 이름을 정규화해서(소문자·영숫자만) `token` `apikey` `secret` `password` `authorization` `credential` `privatekey` `accesskey` `cookie` `bearer` 중 하나를 포함하면 그 값을 `[redacted]`로 바꾼다.

두 가지 예외가 있다.

- **문자열만 가린다.** `inputTokens: 4096`은 숫자이므로 그대로 남는다. 토큰 수를 가리면 회계가 사라진다.
- **개수 이름은 뺀다.** `inputTokens` `outputTokens` `tokenBudget` 같은 이름은 문자열로 와도 가리지 않는다.

설정 쓰기(`setSetting`)만 예외적으로 호출 지점에서 직접 가린다. 그 자리에서 필드 이름은 항상 `value`이고, 비밀인지 아닌지는 설정의 **키**가 말하기 때문이다.

이것은 분류기가 아니라 그물이다. 사용자가 대화 중에 붙여넣은 키는 그대로 남는다 — 그 대화가 디버깅 대상이기 때문이다. 봇 토큰은 애초에 로그에 넘기지 않는다(텔레그램 전송 기록은 `chatId`와 본문만 남긴다). 마스킹은 그 뒤의 안전망이다.

## 5. 보존

**`LOG_RETENTION_DAYS = 30`.** 파일명의 날짜가 오늘로부터 30일보다 더 오래됐으면 지운다.

- 로거가 초기화될 때 한 번, 그 뒤로는 하루에 한 번 돈다(날짜가 바뀌는 첫 쓰기에서).
- 조용하다. 디렉터리가 없으면 할 일이 없는 것이고, 이름이 `YYYY-MM-DD.jsonl`이 아닌 파일은 우리 것이 아니므로 건드리지 않는다. 삭제가 실패하면(다른 프로세스가 열고 있으면) 넘어간다.

크기 상한도 있다. 한 문자열은 32KB(`ACTIVITY_LOG_MAX_FIELD_CHARS`)에서 잘리고, 잘린 레코드에는 `truncated: true`가 붙는다. 4MB짜리 파일을 읽은 `tool_result`를 그대로 남기면 디버깅을 도우려던 로그가 디스크를 채운다. 한 줄 전체가 256KB를 넘으면 종류와 세션만 남긴 짧은 줄로 대체한다.

## 6. 끌 수 있다

**설정 키 `logging.activityEnabled`, 기본값은 켜짐.** `memory.learningEnabled`와 같은 방향이다 — 설정을 한 번도 열어보지 않은 설치에서도 제품이 설명대로 동작하고, 명시적인 `'false'`만 끈다.

`memory.learningEnabled`와 달리 **프로세스당 한 번만 읽는다.** 학습 스위치는 턴마다 읽는다(껐으면 바로 다음 메시지부터 적용돼야 하므로). 로그는 중간에 멈췄다 재개하면 구멍 난 파일이 되는데, 그것은 아예 없는 파일보다 디버깅에 나쁘다.

이번 작업에 UI 토글은 없다. 키가 설정돼 있으면 존중한다. 급한 경우를 위해 환경변수 `NABY_ACTIVITY_LOG=0|off|false`도 본다.

## 7. 실패해도 턴은 끝난다

로거의 모든 진입점은 자기 예외를 삼킨다. 디스크가 꽉 찼든, 디렉터리가 읽기 전용이 됐든, 순환 참조가 든 페이로드가 왔든 턴은 계속된다. **관측이 관측 대상을 실패시키면 로그가 없는 것만 못하다.**

쓰기는 줄마다 `appendFileSync`다. 비울 버퍼가 없으므로 턴 도중에 죽어도 그 전까지의 줄은 전부 남는다. 이벤트가 작기 때문에 치르는 비용이고, 반대편에는 "필요한 부분만 없는 로그"가 있다.

## 8. 검증

`npm run spike:activity` — 임시 홈에 진짜 턴을 돌리고 파일을 읽어 되파싱한다. 유효한 JSONL인지, 하루 경계에서 파일이 갈리는지, 보존이 파일명 기준으로 우리 파일만 지우는지, 거대한 도구 출력이 잘리고 표시되는지, 토큰 비슷한 키가 가려지는지, 쓸 수 없는 디렉터리에서 턴이 죽지 않는지, 끄면 한 줄도 안 쓰는지, 홈이 없으면 아무 데도 안 쓰는지.

셸 쪽은 `packages/feature/agent/src/server/lib/activityLog.test.ts` — 오케스트레이터의 `run_*`, 체크인 문답(답 없는 경우 포함), 텔레그램 전송(봇 토큰이 파일에 없다는 것까지), 보존.
