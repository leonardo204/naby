---
id: teams-graph
type: design
version: 0.6.0
status: draft
scope: Microsoft Graph 직접 연동으로 Teams 채팅을 읽고 요약·할 일·브리핑을 만들며, 놓친 메시지를 OS 알림으로 알리고, 승인 후 메시지를 보낸다. Teams 프로젝트·세션·사이드바 배치, 대화방별로 오래 쌓이는 맥락(방 노트)과 그것으로 놓친 부분을 챙기는 어시스턴트 동작, 함께 들어가는 할 일 목록과 OS 알림 확장("답을 기다려요")을 포함한다
related:
  - browser-access
  - mcp-oauth-catalog
  - naby-speed-and-delegation
  - cross-session-messaging
  - phase-3-persona-agent
  - memory-pages
  - memory-worker
  - project-groups
updated: 2026-12-16
---

# Teams 연결 (Microsoft Graph)

> 이 문서가 답하는 질문 — **"나비가 내 Teams 대화를 읽고 정리하고, 놓친 메시지를 알려 주고, 내가 승인한 메시지만 보내려면 무엇을 어디에 만드는가?"**

## 1. 결정 요약

- **Graph에 직접 연결한다.** MCP 서버는 쓰지 않는다. MCP는 나비가 필요할 때 부르는 도구라서, 나비가 먼저 말을 거는 "놓친 메시지 알림"을 만들 수 없다.
- **위임 권한만 쓴다.** 로그인한 본인이 볼 수 있는 범위만 읽는다. 앱 권한(`Chat.Read.All` 등)은 신청하지 않는다.
- **데스크톱 앱 전용이다.** 토큰은 데스크톱 앱의 암호화 저장소(`electron/credentials.ts`)에 둔다. 브라우저 접속과 `server.mjs`로 띄운 서버에서는 Teams 항목이 "데스크톱 앱에서 연결하세요"로 보인다.
- **할 일은 새 목록으로 만든다.** `app.db`에 `todos` 테이블을 추가한다. 기억 문서에 쌓지 않는다. 체크·마감·브리핑에서 상태를 읽어야 하기 때문이다(사용자 결정, 2026-12-16).
- **보내기는 정책과 상관없이 매번 묻는다.** 정책 파일에 허용 규칙이 있어도 Teams 전송은 승인 카드를 거친다.
- **Teams 프로젝트 하나, 고정 세션 하나.** 대화방마다 세션을 자동으로 만들지 않는다. 새 메시지가 와도 모델을 돌리지 않는다(§5a, 2026-12-16 사용자 결정 C안).
- **지켜보는 방은 방 노트를 갖는다.** 오래된 대화일수록 결정·약속·나에게 온 요청을 기억해 놓친 부분을 챙긴다. 방 노트는 사용자 기억(페르소나 학습)과 섞지 않는다(§5b).

## 2. 앱 등록 (사내 IT 포털)

| 항목 | 값 |
|---|---|
| 앱 이름 | `naby-desktop-teams` |
| 앱 유형 | 모바일·데스크톱·CLI (공개 클라이언트, 비밀값 없음) |
| 리디렉션 URI | `http://localhost` |
| 위임 권한 | `User.Read`, `openid`, `profile`, `offline_access`, `Chat.Read`, `ChatMessage.Send`, `ChannelMessage.Read.All`, `Team.ReadBasic.All`, `Channel.ReadBasic.All` |
| 애플리케이션 권한 | 없음 |
| 받을 값 | Client ID, Tenant ID |

- 포털의 애플리케이션 권한 칸에도 `Team.ReadBasic.All`, `Channel.ReadBasic.All`이 있다. 이름이 같은 앱 권한이므로 체크하지 않는다. 위임 쪽 "기타" 칸에 적는다.
- `ChannelMessage.Read.All`은 관리자 동의가 필요하다. 동의가 안 나도 채팅 기능은 동작해야 하므로 채널 기능은 따로 켠다(§9).
- Client ID와 Tenant ID는 설정값 `teams.clientId`, `teams.tenantId`로 받는다. 비어 있으면 승인된 앱(`naby-desktop-teams`)의 값을 기본값으로 쓴다(2026-12-16 사용자 지시). 비밀값이 없는 공개 클라이언트의 식별자라 빌드에 들어가도 유출이 아니다.
- 2026-12-16 승인 결과: 위임 권한 9개 모두 관리자 동의 완료(`ChannelMessage.Read.All` 포함). 사용자 배정 없이 회사 계정이면 누구나 쓴다. 유지 기한 2028-12-16.

## 3. 인증

### 3.1 흐름

`@azure/msal-node`의 `PublicClientApplication`을 쓴다. authority는 `https://login.microsoftonline.com/<tenantId>`다.

1. **첫 로그인** — `acquireTokenInteractive`. `openBrowser`에서 `shell.openExternal`로 시스템 브라우저를 열고, MSAL이 띄운 `http://localhost:<임의 포트>` 루프백으로 코드를 받는다.
2. **대체 경로** — 루프백이 막힌 환경(포트 차단, 원격 데스크톱 등)에서는 장치 코드 흐름(`acquireTokenByDeviceCode`)을 쓴다. 화면에 코드와 주소를 보여 준다. 포털에서 "공개 클라이언트 흐름 허용"이 켜져 있어야 한다.
3. **이후** — `acquireTokenSilent`로 갱신한다. `offline_access` 덕에 refresh token이 있다.
4. **갱신 실패** — `InteractionRequiredAuthError`면 연결 상태를 "다시 로그인 필요"로 바꾸고 확인 루프를 멈춘다. 반복해서 브라우저를 열지 않는다.

### 3.2 토큰 캐시

스펙 초안은 `@azure/msal-node-extensions`를 제안했지만 쓰지 않는다. 플랫폼마다 따로 빌드되는 모듈이라 Mac(Apple Silicon·Intel)·Windows·Linux 네 빌드에 각각 부담이 생긴다.

대신 MSAL의 `ICachePlugin`을 직접 구현해, 직렬화한 캐시를 `credentials.ts` 저장소의 `microsoft-teams` 항목에 넣는다.

- 이 저장소는 Electron `safeStorage`로 암호화한다(macOS Keychain, Windows DPAPI, Linux libsecret).
- Linux에서 보안 저장소가 없을 때 경고하고 거절하는 동작도 그대로 따른다.
- `safeStorage`는 main 프로세스에서만 동작한다. 셸 서버는 main 프로세스 안에서 돈다(`electron/next-server.ts`가 직접 import). 그래서 main이 부팅할 때 `globalThis.__nabyTeamsVault = { read, write, clear }`를 설치하고, 셸의 Teams 모듈은 이것을 찾는다. 텔레그램 제어 핸들과 같은 방식이다. 없으면 데스크톱 앱이 아닌 것으로 보고 연결을 거절한다.

### 3.3 설정 화면

설정 → 연결에 "Microsoft Teams" 항목을 추가한다.

| 표시 | 내용 |
|---|---|
| 입력 | Client ID, Tenant ID (비어 있으면 로그인 버튼이 꺼진다) |
| 상태 | 연결 안 됨 / 연결됨(계정 이메일) / 다시 로그인 필요 / 데스크톱 앱에서만 가능 |
| 허용된 권한 | 토큰의 `scp`에 실제로 들어온 권한. 채널 권한이 없으면 "채널: 관리자 동의 대기"로 표시한다 |
| 동작 | 로그인, 로그아웃, 로그아웃 + Teams 데이터 삭제 |
| 놓친 메시지 | 켜기/끄기, 확인 간격(1~10분, 기본 2분), 알림 대상(§6.3) |

## 4. Graph 호출 계층

`shell/packages/feature/agent/src/server/lib/teams/graph.ts`에 둔다. 런타임(`src/`)이 아니라 셸에 둔다. 프로바이더와 무관하지만 외부 채널이라는 점에서 텔레그램과 같은 자리다.

| 용도 | 호출 |
|---|---|
| 내 정보 | `GET /me` — 내 user id를 저장해 내가 보낸 메시지를 거른다 |
| 채팅 목록 | `GET /me/chats?$expand=lastMessagePreview&$top=50`, 다음 페이지는 `@odata.nextLink` |
| 채팅 멤버 | `GET /chats/{id}/members` — 승인 카드와 1:1 이름 표시용 |
| 채팅 메시지 | `GET /chats/{id}/messages?$top=50&$orderby=lastModifiedDateTime desc&$filter=lastModifiedDateTime gt {시각}` |
| 팀·채널 | `GET /me/joinedTeams`, `GET /teams/{id}/channels` |
| 채널 메시지 | `GET /teams/{id}/channels/{id}/messages`, 답글 `.../messages/{id}/replies` |
| 보내기 | `POST /chats/{id}/messages` |

- 모든 호출은 주입 가능한 `fetch`를 받는다. 테스트는 모의 응답으로 돈다.
- 429·503은 `Retry-After`를 따르고, 없으면 지수 백오프(1s → 2s → 4s, 최대 3회)를 한다.
- 본문은 HTML이다. `htmlToText`가 멘션(`<at>`)을 `@이름`으로, 첨부를 `[첨부: 파일명]`으로, 인용(`<blockquote>`)을 `> `로 바꾸고 나머지 태그를 지운다.
- `messageType !== 'message'`(시스템 이벤트)와 `deletedDateTime`이 있는 메시지는 버린다.

## 5. 읽기·요약·할 일·브리핑

### 5.1 지켜볼 대화방

사용자가 고른 채팅만 분석하고 저장한다. 전체 채팅을 한꺼번에 모으지 않는다.

- 목록은 설정값 `teams.watchedChats`(채팅 id와 표시 이름 배열)에 둔다.
- 설정 화면의 "대화방 고르기"에서 최근 채팅 50개를 보여 주고 체크한다.
- 나비가 지켜보지 않는 채팅을 읽으려 하면 게이트가 묻는다(§5.2의 `naby_teams_read_chat`).

### 5.2 나비 도구

| 도구 | 하는 일 | 게이트 |
|---|---|---|
| `naby_teams_list_chats` | 지켜볼 대화방과 최근 채팅 목록(이름, 마지막 메시지 시각, 안 읽음 여부) | 허용 |
| `naby_teams_read_chat` | 채팅 하나의 최근 메시지를 텍스트로(기본 지난 24시간, 최대 200개) | 지켜보는 채팅은 바로 읽는다. 아니면 도구가 읽지 않고 "사용자에게 먼저 물어라"고 답하며, 사용자가 대화에서 동의한 뒤 `confirmUnwatched: true`로 다시 부른다(승인 카드 대신 대화가 승인 기록이 된다) |
| `naby_teams_draft_send` | 받는 채팅과 본문을 받아 승인 카드를 띄우고, 승인되면 보낸다 | 항상 묻기(§7) |
| `naby_todo_add` / `naby_todo_list` / `naby_todo_update` | 할 일 목록(§5.3) | 허용 |

Teams 도구는 로그인돼 있을 때만 등록한다. 지연 로드(tool search) 대상이라 평소 턴의 프롬프트를 늘리지 않는다.

### 5.3 할 일 목록

`app.db`에 테이블을 추가한다. 스키마 버전을 하나 올리고, `CREATE TABLE IF NOT EXISTS`로 만든다.

```sql
CREATE TABLE IF NOT EXISTS todos (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  note        TEXT,
  status      TEXT NOT NULL DEFAULT 'open',   -- open | done | dropped
  due_at      TEXT,                           -- ISO date, optional
  source_kind TEXT NOT NULL DEFAULT 'manual', -- manual | chat | teams
  source_ref  TEXT,                           -- teams: chatId/messageId, chat: sessionId
  project_cwd TEXT,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  done_at     INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS todos_source ON todos(source_kind, source_ref)
  WHERE source_ref IS NOT NULL;
```

- 같은 Teams 메시지에서 할 일을 두 번 뽑아도 하나만 남는다(`todos_source` 고유 인덱스).
- 스토어 메서드는 런타임(`src/runtime/store`)에 두고, 스파이크 `spike:todos`로 검증한다.
- UI는 사이드바에 "할 일" 패널을 둔다. 열린 것 위, 완료한 것 아래, 체크 한 번으로 완료한다. 출처가 Teams면 채팅방 이름을 붙이고, 누르면 Teams 웹 링크(`webUrl`)를 연다.

### 5.4 브리핑

브리핑은 새 기능이 아니라 예약 작업(`scheduledTasks`)의 프롬프트다. 설정 화면에서 "아침 브리핑 만들기"를 누르면 평일 09:00 예약 작업을 하나 만든다. 프롬프트는 이렇다.

> 지켜보는 Teams 대화방의 지난 브리핑 이후 메시지를 읽고, 나에게 온 요청·결정·일정을 요약해 줘. 새로 생긴 할 일은 할 일 목록에 넣고, 열린 할 일 중 마감이 가까운 것을 알려 줘.

결과는 그 세션에 남고, 끝나면 기존 "대화가 끝났어요" OS 알림이 뜬다.

## 5a. 세션과 화면 배치

### 5a.1 Teams 프로젝트와 브리핑 세션

- **R-S1** 로그인에 처음 성공하면 `<naby home>/teams` 폴더를 만들고 "Teams"라는 이름의 프로젝트로 연다. 그 안에 "Teams 브리핑" 세션을 하나 만들어 고정한다.
- **R-S2** 브리핑, "놓친 거 정리해 줘", 사이드바 버튼에서 시작한 요약·답장 초안, 백그라운드에서 생긴 전송 승인은 모두 이 세션의 턴으로 돈다.
- **R-S3** 브리핑 결과는 이 폴더의 `briefings/YYYY-MM-DD.md`에도 남긴다. 세션 기록이 길어져도 날짜로 찾을 수 있다.
- **R-S4** 사용자가 프로젝트나 세션을 지우면 다시 만들지 않는다. 설정 → 연결 → Teams에 "Teams 프로젝트 다시 만들기"를 둔다.
- **R-S5** 이 프로젝트의 세션은 회고(기억 학습)에서 뺀다. 다른 사람이 쓴 글이 대부분이라 나를 학습하는 재료로 맞지 않는다. 사용자 본인에 관한 것(내가 맡은 일, 내 역할)은 §5b.5의 규칙으로만 기억 후보가 된다.

### 5a.2 새 메시지가 와도 모델은 돌지 않는다

- **R-S6** 놓친 메시지 확인(§6)은 Graph 조회와 규칙 판정만 한다. 결과는 OS 알림과 사이드바 배지로만 나간다. 세션에 턴을 만들지 않으므로 비용이 들지 않고 안 읽음 점이 쌓이지 않는다.
- **R-S7** 방 노트 갱신(§5b)은 기억 작업 세션의 대기열에서 낮은 우선순위로 돈다. 사용자 세션에 턴을 만들지 않는다.

### 5a.3 사이드바

사이드바 아래쪽 버튼 줄(최근·고정·예약 작업)에 **Teams**와 **할 일**을 더한다. 누르면 같은 방식으로 옆에 팝오버가 열린다.

```
┌ Teams ─────────────────────────┐
│ 안 읽음 3                    ⚙ │
│ ● 김OO (1:1)    "내일 회의…"  2분│
│   [요약] [답장 초안] [할 일로]  │
│ ● 플랫폼팀      @나 "배포 확인…" │
│   [요약] [답장 초안] [할 일로]  │
│ ─ 지켜보는 대화방 ─            │
│   디자인시스템 TF  ⚑ 답 안 한 요청 1 │
│   백엔드                        │
│ [Teams 브리핑 세션 열기]        │
└────────────────────────────────┘
```

- **R-S8** 버튼 배지는 안 읽은 채팅 수다. 방 노트에 "답 안 한 요청"이 있으면 방 이름 옆에 ⚑로 보인다.
- **R-S9** [요약]·[답장 초안]·[할 일로]는 브리핑 세션에 정해진 문장을 보내 턴을 시작한다. 예: "‘디자인시스템 TF’ 방의 안 읽은 메시지를 방 노트를 참고해 요약해 줘".
- **R-S10** 지켜보는 방을 누르면 방 노트(§5b)가 열린다. 방 메뉴에 "이 대화방 전용 세션 열기"를 둔다. Teams 프로젝트 아래에 방 이름으로 세션을 만들고, 그 방을 기본 대상으로 삼는다. 맥락을 길게 이어 가야 하는 방에만 쓰는 선택 기능이다.
- **R-S11** OS 알림(§8.2)을 누르면 앱이 앞으로 오고 이 팝오버가 열린다.
- **R-S12** 할 일 팝오버는 §5.3의 목록이다. 열린 것은 위에, 마감이 가까운 순으로 보인다.
- **R-S13** 다른 프로젝트 세션에서도 Teams 도구를 쓴다. "TF방에 이 결과 공유해 줘"는 그 세션에서 승인 카드가 뜬다.

## 5b. 방 노트 — 오래된 대화의 맥락으로 놓친 부분을 챙긴다

### 5b.1 왜 필요한가

대화방이 몇 달 이어지면 사람이 기억하지 못하는 것이 쌓인다. 석 달 전에 정한 결정, 내가 "금요일까지 할게요"라고 한 말, 누가 나에게 물었는데 묻힌 질문 같은 것들이다. 새 메시지 요약만으로는 이것을 잡지 못한다. 요약은 최근 메시지만 보고, 놓친 것은 대개 오래된 맥락과 새 메시지가 부딪히는 곳에 있다.

그래서 지켜보는 방마다 **방 노트**를 두고 계속 고쳐 쓴다. 나비는 요약·답장 초안·브리핑을 할 때 이 노트를 먼저 읽는다.

### 5b.2 방 노트의 모양

| 칸 | 내용 | 예 |
|---|---|---|
| 방 개요 | 방의 목적, 지금 진행 중인 주제 2~3개 | "디자인시스템 v2 이관. 지금은 토큰 이름 정리와 배포 일정" |
| 사람 | 참여자와 역할, 누가 결정하고 누가 나에게 묻는지 | "박OO — 최종 결정, 김OO — 디자인 검수 요청자" |
| 결정 | 날짜, 결정, 누가, 근거 메시지 | "11-02 색 토큰은 semantic 이름만 쓴다 (박OO)" |
| 나에게 온 요청 | 나를 멘션하거나 나에게 물은 것, 답했는지 | "12-14 김OO: 버튼 상태 정의 언제 돼요? — 답 안 함" |
| 내 약속 | 내가 하겠다고 한 것, 기한 | "12-10 나: 금요일까지 문서 정리 — 할 일 #12" |
| 열린 질문 | 방에서 아직 결론이 안 난 것 | "다크 모드 토큰을 v2에 넣을지" |
| 일정 | 날짜가 걸린 것 | "12-20 배포, 12-18 리뷰 회의" |
| 용어 | 방에서만 쓰는 말 | "DS2 = 디자인시스템 v2" |
| 시기별 요약 | 오래된 기간을 주 단위로 접은 것 | "11월 2주: 토큰 이름 규칙 확정" |

- **R-N1 모든 항목에 근거를 단다.** 항목마다 근거 메시지 id와 시각, Teams 링크(`webUrl`)를 둔다. 근거 없는 항목은 만들지 않는다. 누르면 그 메시지로 간다.
- **R-N2 항목은 상태를 갖는다.** 요청은 `답 안 함 → 답함`, 약속은 `진행 → 완료`, 질문은 `열림 → 결론`이 된다. 끝난 항목은 바로 지우지 않고 접어 둔다. "그때 뭐라고 했더라"에 답해야 하기 때문이다.
- **R-N3 사용자가 고칠 수 있다.** 항목마다 "틀림"과 "끝남" 버튼을 둔다. "틀림"은 지우고 같은 근거로 다시 만들지 않는다. 사용자 메모 칸은 나비가 덮어쓰지 않는다(기억 문서의 `user_note`와 같은 규칙).
- **R-N4 크기를 묶어 둔다.** 노트 본문은 약 2,000토큰을 넘지 않는다. 넘으면 오래된 결정과 끝난 항목부터 "시기별 요약"으로 접는다. 접힌 것의 근거는 남긴다.

### 5b.3 어떻게 갱신하는가

- **R-N5 증분 갱신.** 방마다 "노트에 반영한 마지막 메시지 시각"을 둔다. 새 메시지가 20개 쌓이거나, 마지막 반영 뒤 6시간이 지나고 새 메시지가 있으면 갱신 작업을 하나 넣는다. 같은 방의 작업은 하나로 합친다.
- **R-N6 입력은 노트 + 새 메시지.** 모델에 "지금 노트"와 "반영 안 된 메시지"만 준다. 방 전체를 다시 읽지 않는다. 출력은 항목 단위의 추가·변경·종료 목록이고, 코드가 그것을 노트에 적용한다. 모델이 노트 전체를 다시 쓰지 않으므로 사용자 메모와 "틀림" 표시가 지켜진다.
- **R-N7 기억 작업 세션에서 돈다.** 대기열·낮은 우선순위·한도에 걸리면 물러서는 규칙(memory-worker R2·R4·R5)을 그대로 따른다. 모델은 기억 작업과 같은 규칙으로 고른다.
- **R-N8 처음 지켜볼 때.** 방을 처음 지켜보면 최근 30일(최대 500개) 메시지로 노트를 처음 만든다. 더 오래된 것은 사용자가 "더 거슬러 올라가기"를 누를 때 30일씩 읽는다.
- **R-N9 결정이 바뀌면 표시한다.** 새 메시지가 기존 결정과 어긋나면 덮어쓰지 않고 "바뀜: 이전 결정 → 새 결정"으로 남긴다. 다음 브리핑에 이것을 올린다.

### 5b.4 놓친 부분 챙기기 — 나비가 먼저 말하는 것

| 동작 | 판정 | 알리는 방법 |
|---|---|---|
| 답 안 한 요청 | "나에게 온 요청"이 `답 안 함`으로 24시간(설정 가능) 지남 | 브리핑에 올림. 나를 멘션한 1:1이면 OS 알림 |
| 다가오는 내 약속 | "내 약속"의 기한이 내일이거나 오늘 | 브리핑에 올림. 오늘이면 아침에 OS 알림 한 번 |
| 결정이 바뀜 | R-N9 | 브리핑에 올림 |
| 오랜만에 연 방 | 방을 연 게 3일 넘었고 그사이 메시지 30개 이상 | 방 노트를 열 때 맨 위에 "그동안" 요약 |
| 답장할 때 | 답장 초안을 만들 때 | 방 노트의 관련 결정·약속·열린 질문을 초안에 반영하고, 어긋나면 경고 |
| 다른 방·프로젝트와 겹침 | 같은 주제가 다른 지켜보는 방이나 연결한 나비 프로젝트에 있음 | 브리핑에 "관련: …" 한 줄 |

- **R-A1 먼저 말하는 횟수를 묶는다.** OS 알림은 §8.2의 새 메시지 알림 말고는 하루 3번을 넘지 않는다. 나머지는 브리핑에 모은다. 놓친 것을 챙기려다 알림이 또 하나의 놓칠 거리가 되면 안 된다.
- **R-A2 "답함"은 내 메시지로 판정한다.** 요청 뒤에 내가 그 방(또는 그 사람과의 1:1)에 답했고, 모델이 그 답이 그 요청에 대한 것이라고 판정하면 `답함`이 된다. 애매하면 `답 안 함`으로 두고 사용자가 "끝남"을 누르게 한다. 거짓 "답함"이 거짓 "답 안 함"보다 비싸다.
- **R-A3 프로젝트와 방을 잇는다.** 방 노트에서 "이 방은 나비 프로젝트 ○○와 관련"을 고를 수 있다. 이어 둔 프로젝트의 세션은 방 노트의 개요·결정·열린 질문을 프로젝트 맥락으로 읽는다(다른 프로젝트 컨텍스트 규칙과 같은 방식). DesignSystem 세션에서 작업할 때 TF방의 결정을 따로 묻지 않아도 된다.

### 5b.5 사용자 기억과의 경계

- **R-M1 방 노트는 기억 문서가 아니다.** 새 표(§5b.6)에 두고, 기억 주입·회고·쓰기 게이트를 거치지 않는다. 다른 사람이 한 말이 "나에 대한 사실"로 섞이지 않게 하기 위해서다.
- **R-M2 나에 관한 것만 올린다.** "내 약속"과 "사람" 칸의 내 역할(예: "나는 이 TF의 프런트 담당")은 기억 후보(proposed)로 올릴 수 있다. 자동으로 확정하지 않고 기존 검토 흐름을 탄다.
- **R-M3 내가 쓴 메시지는 문체 학습 후보다.** 내가 Teams에 쓴 메시지는 나의 말투를 배우는 좋은 재료다. 다만 이번 범위에서는 쓰지 않고, 스타일 프로필에 넣을지는 따로 정한다(§13).

### 5b.6 저장

```sql
CREATE TABLE IF NOT EXISTS teams_rooms (
  chat_id        TEXT PRIMARY KEY,
  kind           TEXT NOT NULL,          -- chat | channel
  display_name   TEXT NOT NULL,
  linked_cwd     TEXT,                   -- R-A3
  watched        INTEGER NOT NULL DEFAULT 1,
  synced_until   TEXT,                   -- R-N5 last message folded into the note
  last_opened_at TEXT,
  user_note      TEXT
);
CREATE TABLE IF NOT EXISTS teams_room_items (
  id          TEXT PRIMARY KEY,
  chat_id     TEXT NOT NULL,
  kind        TEXT NOT NULL,   -- overview | person | decision | ask | commitment | question | date | term | period
  body        TEXT NOT NULL,
  state       TEXT NOT NULL DEFAULT 'open',  -- open | done | changed | wrong
  due_at      TEXT,
  todo_id     TEXT,            -- commitment -> todos.id
  source_ids  TEXT NOT NULL,   -- JSON array of message ids
  source_at   TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
```

메시지 원본과 검색용 표는 §5c.2에 있다.

- **R-D1 지켜보는 방의 메시지는 원본째 로컬에 둔다.** §10의 처음 원칙("원문을 따로 쌓지 않는다")을 지켜보는 방에 한해 바꾼다. 자세한 것은 §5c.
- **R-D3 지켜보기를 끄면 묻는다.** "이 방의 노트와 저장한 메시지를 지울까요?" 지우지 않으면 갱신만 멈춘다.

## 5c. 원본 저장과 대화 검색

### 5c.1 왜 원본까지 두는가

"석 달 전에 API 버전 뭘로 하기로 했지?", "김OO가 배포 얘기한 거 찾아 줘" 같은 지시에 답하려면 오래된 메시지를 다시 볼 수 있어야 한다. Graph에서 매번 수백 개를 다시 읽으면 호출 한도에 걸리고 느리다. 그래서 지켜보는 방의 메시지를 **Graph가 준 원본 그대로** 이 PC에 둔다.

텍스트만 두지 않고 원본을 두는 이유는 둘이다.
- HTML을 텍스트로 바꾸는 규칙(`htmlToText`)은 고쳐질 수 있다. 원본이 있으면 Graph를 다시 부르지 않고 다시 변환한다.
- 멘션, 첨부, 답글 관계, 반응(👍), 수정·삭제 시각은 텍스트에 없다. 방 노트의 "답함" 판정(R-A2)과 검색 필터가 이것을 쓴다.

### 5c.2 저장

```sql
CREATE TABLE IF NOT EXISTS teams_messages (
  chat_id       TEXT NOT NULL,
  message_id    TEXT NOT NULL,
  reply_to_id   TEXT,                 -- channel thread root
  sender_id     TEXT,
  sender_name   TEXT,
  created_at    TEXT NOT NULL,
  modified_at   TEXT,
  deleted_at    TEXT,
  text          TEXT NOT NULL,        -- htmlToText(raw.body), re-derivable
  mentions_me   INTEGER NOT NULL DEFAULT 0,
  web_url       TEXT,
  raw           BLOB NOT NULL,        -- deflate(JSON of the Graph chatMessage)
  raw_version   INTEGER NOT NULL,     -- htmlToText rules version used for `text`
  PRIMARY KEY (chat_id, message_id)
);
CREATE INDEX IF NOT EXISTS teams_messages_time ON teams_messages(chat_id, created_at);

-- Lexical index. trigram handles Korean substrings of 3+ characters.
CREATE VIRTUAL TABLE IF NOT EXISTS teams_messages_fts USING fts5(
  text, sender_name, content='teams_messages', tokenize='trigram'
);

-- What gets embedded: a short window of one conversation, not one message.
CREATE TABLE IF NOT EXISTS teams_chunks (
  id            TEXT PRIMARY KEY,
  chat_id       TEXT NOT NULL,
  first_at      TEXT NOT NULL,
  last_at       TEXT NOT NULL,
  message_ids   TEXT NOT NULL,        -- JSON array, in order
  text          TEXT NOT NULL         -- "[room] sender: text" lines
);
```

- **R-R1 원본은 압축해 둔다.** Graph의 `chatMessage` JSON은 한 통에 수 KB다. `zlib.deflateRawSync`로 줄여 BLOB로 둔다. 텍스트 칸은 원본에서 만든 것이고 `raw_version`이 오르면 다시 만든다.
- **R-R2 수정과 삭제를 따라간다.** 확인 루프(§6)와 방 노트 갱신은 `lastModifiedDateTime` 기준으로 읽으므로 수정된 메시지도 다시 온다. 원본과 텍스트를 바꾸고, 그 메시지가 든 조각을 다시 임베딩한다. `deletedDateTime`이 있으면 텍스트와 원본을 비우고 `deleted_at`만 남긴다. 상대가 지운 글을 나비가 계속 들고 있으면 안 된다.
- **R-R3 보존 기간.** 기본 180일, 설정에서 30~365일. 원본·텍스트·조각·임베딩을 함께 지운다. 방 노트 항목의 근거 id와 Teams 링크는 남는다.
- **R-R4 첨부와 이미지는 받지 않는다.** 첨부는 이름과 링크만, 본문의 이미지(hosted content)는 `[이미지]`로 둔다. 파일 내용까지 받으면 SharePoint 권한이 따로 필요하고 저장량이 커진다.
- **R-R5 지난 대화 가져오기.** 방을 처음 지켜보면 최근 30일을 받는다(R-N8과 같은 호출). 방 노트 화면의 "더 거슬러 올라가기"로 30일씩 더 받는다. 보존 기간보다 오래된 것은 받지 않는다.

### 5c.3 임베딩

기억 문서의 로컬 임베딩(memory-pages §9a)을 그대로 쓴다. 모델은 `bekko-embedding-v1-a8m`(384차원, 최대 8,192토큰)이고, 기억 작업 프로세스에서 낮은 우선순위로 돈다.

- **R-E1 메시지 하나가 아니라 대화 조각을 임베딩한다.** "네 좋아요", "그걸로 가죠" 같은 짧은 답은 혼자서는 뜻이 없다. 같은 방에서 10분 안에 이어진 메시지(채널은 같은 스레드)를 묶되, 한 조각은 약 400토큰을 넘지 않게 한다. 조각 첫 줄에 방 이름을 붙인다.
- **R-E2 저장 위치는 기억 임베딩 표다.** `memory_embeddings`에 `target_kind='teams_chunk'`로 넣는다. 모델 교체, `content_sha256`로 다시 만들기, 상태 표시(R58a)를 기억과 함께 쓴다.
- **R-E3 의미 검색이 꺼져 있으면 어휘 검색만 한다.** 결과 머리에 어느 쪽으로 찾았는지 적는다(R58a와 같은 규칙).
- **R-E4 양.** 조각 하나에 약 30ms(측정값, memory-embeddings.ts)이므로 메시지 3만 개(조각 약 1만 개)를 처음 색인하는 데 약 5분 걸린다. 벡터는 조각당 1.5KB라 1만 개면 15MB다. 전부 비교해도 수십 밀리초라 벡터 DB를 따로 두지 않는다. 지켜보는 방이 많아 조각이 20만 개를 넘으면 그때 다시 본다.

### 5c.4 검색

```
naby_teams_search({
  query: string,            // 자연어 또는 키워드
  rooms?: string[],         // 방 이름 또는 id. 없으면 지켜보는 방 전체
  from?: string, to?: string,
  sender?: string,
  mentionsMe?: boolean,
  limit?: number            // 기본 8
})
```

- **R-Q1 두 검색을 섞는다.** 의미 검색(조각 임베딩의 코사인 유사도)과 어휘 검색(아래 R-Q2)의 순위를 RRF(순위 역수 합)로 합친다. 이름·숫자·약어처럼 의미 검색이 약한 질의는 어휘 검색이 잡고, "배포 미루자는 얘기" 같은 질의는 의미 검색이 잡는다.
- **R-Q2 두 글자 한국어 단어를 놓치지 않는다.** FTS5 trigram은 세 글자 이상만 찾는다. "상태", "배포" 같은 두 글자 단어는 일치하지 않는다(Node 24.22, SQLite 3.54에서 확인). 그래서 세 글자 이상인 단어는 FTS로, 두 글자 이하는 기간·방 필터를 먼저 건 뒤 `LIKE`로 찾는다.
- **R-Q3 결과는 근거째 돌려준다.** 결과마다 방 이름, 시각, 보낸 사람, 해당 메시지와 앞뒤 2통, Teams 링크를 준다. 나비는 답할 때 링크를 붙인다. 결과 전체 텍스트는 약 4,000토큰을 넘지 않게 자른다.
- **R-Q4 방 노트와 함께 쓴다.** "그때 뭐로 정했지"류 질문은 방 노트의 결정 항목을 먼저 보고, 근거 메시지 주변을 검색으로 확인한다. 노트에 없으면 검색 결과로 답하고, 결정이면 노트에 추가 후보로 올린다.
- **R-Q5 지켜보지 않는 방은 찾지 않는다.** 저장된 것이 없기 때문이다. 결과가 없고 질문이 특정 방을 가리키면 "이 방을 지켜보면 지난 30일부터 찾을 수 있어요"라고 안내한다.
- **R-Q6 게이트는 허용이다.** 이미 이 PC에 있는 내 대화를 찾는 일이라 묻지 않는다. 다만 결과는 그 턴의 모델 입력이 되므로 §10의 안내가 그대로 적용된다.

### 5c.5 화면

- 사이드바 Teams 팝오버 위쪽에 검색창을 둔다. 입력하면 같은 검색(`naby_teams_search`와 같은 함수)을 모델 없이 바로 돌려 결과 목록을 보인다. 결과를 누르면 Teams 링크를 연다. "나비에게 묻기"를 누르면 브리핑 세션에 그 질문을 보낸다.
- 설정 → 연결 → Teams에 저장 현황을 보인다: 방별 메시지 수, 가장 오래된 날짜, 저장 용량, 색인 상태(기억의 "의미 검색" 상태와 같은 표).

## 6. 놓친 메시지 확인

### 6.1 어디서 도는가

나비의 백그라운드 작업(`jobs.ts`)은 명령을 실행하는 구조라 맞지 않는다. 텔레그램 봇처럼 앱이 켜질 때 함께 시작하는 상시 서비스로 둔다.

- 셸 빌드에 `dist/teamsWatch.mjs`를 추가한다.
- `electron/next-server.ts`의 `startBackgroundServices`가 이것을 import해 `startTeamsWatch()`를 부른다.
- 실패해도 앱 부팅은 계속한다.
- `server.mjs`에서는 시작하지 않는다(토큰 저장소가 없다).

### 6.2 한 번 확인하는 흐름

1. `GET /me/chats?$expand=lastMessagePreview` 한 번.
2. 채팅마다 `viewpoint.lastMessageReadDateTime < lastMessagePreview.createdDateTime`이고, 마지막 메시지를 보낸 사람이 내가 아니면 안 읽은 채팅으로 본다.
3. 알림 대상(§6.3)에 드는 채팅만 메시지를 조회한다(`lastMessageReadDateTime` 이후).
4. 이미 알린 메시지 id는 설정값 `teams.notifiedIds`(최근 500개)에 두고 거른다.
5. 남은 메시지를 OS 알림으로 보낸다(§8.2).

`viewpoint.lastMessageReadDateTime`은 실제 응답에 들어온다(2026-12-16 실제 로그인, 최근 채팅 50개 중 50개). 빠진 채팅이 있으면 그 채팅만 "마지막으로 확인한 시각"을 로컬에 두고 그 이후 메시지를 새 메시지로 본다.

### 6.2a "놓친" 메시지의 기준 (구현에서 정한 것)

Teams는 메시지가 오는 순간 자체 알림을 띄운다. 나비가 같은 순간에 또 띄우면 소음이다. 그래서 나비는 **도착하고 `delayMin`분(기본 10분)이 지나도 아직 안 읽은 메시지**를 놓친 것으로 본다. 0으로 두면 보이는 즉시 알린다. 하루가 넘은 메시지는 알리지 않는다(월요일에 노트북을 열었을 때 주말 메시지를 쏟아내지 않기 위해서다). 한 번의 확인에서 띄우는 알림은 5개까지이고, 대상이 된 메시지 id는 모두 기억해 다음 확인에서 다시 알리지 않는다. `teams-message` 알림은 main 프로세스의 확인 루프만 띄울 수 있고, 화면(IPC)에서는 띄울 수 없다.

### 6.3 알림 대상 (설정에서 고른다)

- 지켜보는 대화방의 새 메시지
- 1:1 채팅의 새 메시지 (기본 켬)
- 나를 멘션한 메시지 (`mentions[].mentioned.user.id`가 내 id, 기본 켬)

### 6.4 주기와 멈춤

| 상황 | 동작 |
|---|---|
| 평소 | 기본 2분, 설정 1~10분 |
| 절전·화면 잠금 | `powerMonitor`의 `suspend`/`lock-screen`에서 멈추고 `resume`/`unlock-screen`에서 바로 한 번 확인한 뒤 다시 돈다 |
| 로그아웃·다시 로그인 필요 | 멈춘다 |
| 앱 종료 | 멈춘다 |
| Graph 오류 연속 5회 | 간격을 두 배로(최대 10분) 늘리고, 성공하면 되돌린다 |

## 7. 메시지 보내기

1. 나비는 `naby_teams_draft_send({ chatId, text })`로 초안을 넘긴다.
2. 게이트는 정책과 상관없이 `ask`다. 참가자 추가 승인과 같은 방식으로 승인 레지스트리에 올린다.
3. 승인 카드에는 받는 채팅방 이름, 참여자 이름, 보낼 본문이 그대로 보인다. 카드의 본문이 곧 전송 본문이다. 승인 뒤 나비가 바꿀 수 없다.
4. 승인되면 `POST /chats/{id}/messages`를 부른다. 본문은 `contentType: 'text'`로 보낸다. 나비가 쓴 HTML이 그대로 렌더되는 일을 막기 위해서다.
5. 결과(성공, 실패 사유)를 도구 결과로 돌려준다.

채널 게시는 이번 범위에서 뺀다(`ChannelMessage.Send` 미신청).

승인 요청이 뜨면 §8.1의 "답을 기다려요" OS 알림이 함께 뜬다. 텔레그램 승인 전달이 켜져 있으면 텔레그램으로도 간다.

## 8. OS 알림

### 8.1 "답을 기다려요" (이번에 구현)

지금까지 OS 알림은 대화가 끝났을 때(`unread`)만 떴다. 그런데 더 비싼 침묵은 끝나지 않은 대화다. 도구 승인이나 체크인 질문은 턴을 붙잡아 두고, 아무도 답하지 않으면 시간이 지나 거절된다.

- **서버** — 승인·체크인을 레지스트리에 올리는 네 곳(`engines/naby.ts` 두 곳, `participantDraft.ts`, `checkinTurn.ts`)이 `announceNeedsYou`를 부른다. `/ws/global-state`로 `{type:'needs-you', id, sessionId, reason}`을 보낸다. 글자는 싣지 않는다.
- **화면** — `useSessionDoneNotifications`가 이 메시지를 받는다. 같은 id는 한 번만 처리한다. 앱이 앞에 있고 그 세션을 보고 있으면 띄우지 않는다. 라벨은 이 화면이 이미 가진 세션 제목을 쓴다.
- **데스크톱** — 알림 목록에 `needs-you` 종류를 추가했다. 문구는 "나비가 답을 기다려요 / 확인이 필요해요: {세션 제목}"이다. 종류마다 OS 식별자(`naby.runs-finished`, `naby.needs-you`)가 따로라서, 대화가 끝났다는 알림이 승인 대기 알림을 덮어쓰지 않는다. 같은 종류끼리는 지금처럼 하나로 합쳐 개수를 센다.
- **브라우저** — 브라우저가 알림 화면으로 뽑혔으면 같은 문구로 브라우저 알림을 띄운다(`tag: naby-needs-you`).

세션 간 요청과 백그라운드 작업 보고는 받는 세션의 턴이 끝날 때 `unread`가 되므로 기존 "대화가 끝났어요" 알림으로 이미 온다.

### 8.2 Teams 새 메시지 (Teams 구현 때)

- 확인 루프는 main 프로세스 안에서 돌기 때문에 화면을 거치지 않고 main 알림 모듈을 직접 부른다. 볼 세션이 없으므로 화면 쪽 판단이 필요 없다.
- 새 종류 `teams-message`를 알림 목록에 추가한다. 제목은 고정("Teams 새 메시지")이고, 본문은 `보낸 사람 · 채팅방: 앞부분 60자`다.
- 본문은 다른 사람이 쓴 글이다. 그대로 띄우면 누군가 naby 알림처럼 보이는 문장을 보낼 수 있다. 그래서 보낸 사람과 채팅방을 항상 앞에 붙이고, `sanitizeLabel`로 줄바꿈·제어 문자·방향 제어 문자를 지운다.
- 여러 개가 오면 하나로 합쳐 "새 메시지 N개 — 마지막: …"으로 바꾼다.
- 누르면 나비를 앞으로 가져오고 Teams 패널을 연다.

## 9. 채널 (관리자 동의 뒤)

- 토큰의 `scp`에 `ChannelMessage.Read.All`이 있을 때만 채널 기능을 켠다.
- 지켜볼 대상에 채널을 추가할 수 있게 하고, 읽기 도구는 `naby_teams_read_channel`로 따로 둔다.
- 놓친 메시지 확인은 채널에 대해 "나를 멘션한 메시지"만 본다. 채널은 `viewpoint`가 없어 안 읽음을 알 수 없기 때문이다.

## 10. 데이터와 보안

- 로그(`activity-log`)에는 채팅 id, 메시지 개수, 호출 결과만 남긴다. 메시지 본문과 토큰은 남기지 않는다. `teams.` 설정 키 중 토큰 성격의 값은 기존 `SECRET_SETTING_KEY_RE` 마스킹을 받는다.
- 요약할 때 읽은 메시지는 그 턴의 모델 입력이 된다. 회사 데이터가 Claude로 가는 지점이므로 설정 화면에 한 줄로 알린다.
- 저장하는 것은 지켜볼 대화방 목록, 알린 메시지 id, 할 일, 브리핑 결과, 방 노트, 그리고 **지켜보는 방의 메시지 원본과 검색 색인(보존 기간 안)**이다(§5c). 지켜보지 않는 채팅의 원문은 쌓지 않는다.
- "로그아웃 + Teams 데이터 삭제"는 토큰 캐시, `teams.*` 설정, `teams_*` 표(방 노트·저장한 메시지), `source_kind='teams'` 할 일을 지운다. 할 일은 지우기 전에 개수를 보여 주고 묻는다.

## 11. 테스트

| 대상 | 방법 |
|---|---|
| `htmlToText`, 안 읽음 판별, 알림 대상 거르기, 알린 id 관리 | 순수 함수 vitest |
| Graph 호출, 페이지 넘기기, 429 재시도 | 모의 `fetch` vitest |
| 토큰 캐시 플러그인 | 가짜 vault로 읽기·쓰기·지우기 vitest |
| `todos` 스토어 | `spike:todos` (임시 `NABY_DB_PATH`) |
| 보내기 게이트 | 승인 없이 `POST`가 나가지 않음, 카드 본문 = 전송 본문 |
| 알림 문구 | `spike:notify`에 `teams-message` 추가 |
| 원본 저장·검색 | 모의 메시지로 원본 압축·재변환, 수정·삭제 반영, 두 글자 질의, RRF 순위, 보존 기간 삭제 vitest |
| 실제 로그인 | Client ID를 받은 뒤 사람이 확인 — `viewpoint` 존재, `scp` 목록, 1:1 알림 1건, 승인 후 전송 1건 |

## 12. 진행 순서

1. **완료** — 이 문서와 OS 알림 "답을 기다려요"(§8.1).
2. **완료** — 할 일 목록: 스토어(v23 `todos`), 나비 도구 `naby_todo_add`·`naby_todo_list`·`naby_todo_update`, 사이드바 "할 일" 팝오버, `/api/naby` `todos.*`. 검증은 `spike:todos`와 `todos.test.ts`.
3. **완료** — 인증 모듈(`lib/teams/auth.ts`, 금고 캐시 플러그인, 5분 시간 제한), Graph 호출 계층(`lib/teams/graph.ts`), 설정 → 연결 → Microsoft Teams(로그인·로그아웃·연결 확인·고급: 앱 등록 정보), `/api/naby` `teams.*`. 장치 코드 대체 경로는 아직 없다.
4. **대부분 완료** — Teams 프로젝트·브리핑 세션(§5a.1, 고정·학습 제외), 사이드바 "Teams" 팝오버(안 읽음·지켜보기 별·요약/답장 초안/할 일로/놓친 것 정리), `naby_teams_list_chats`·`naby_teams_read_chat`, `/api/naby` `teams.chats`·`teams.watch.set`·`teams.ask`. 남은 것: 아침 브리핑 예약 작업, 대화방 전용 세션(R-S10).
5. **완료** — 놓친 메시지 확인(`lib/teams/watcher.ts`, 부팅 때 시작, 절전·잠금 때 멈춤)과 `teams-message` 알림, 설정 → 연결 → Teams의 알림 설정과 "지금 확인".
6. 메시지 원본 저장·어휘 검색·임베딩 색인·`naby_teams_search`와 검색창(§5c).
7. 방 노트: 증분 갱신, 노트 화면(§5b.1~5b.3, 5b.6).
8. 놓친 부분 챙기기(§5b.4)와 프로젝트 연결(R-A3).
9. **완료(앞당김)** — 승인 후 보내기: `naby_teams_send`, 정책이 규칙과 상관없이 항상 묻고(`policy.ts`, MCP 접두어 포함) "항상 허용"으로 기억되지 않는다(`approvalMayRemember`). 정확한 이름이나 id만 받고 일반 텍스트로 보낸다.
10. 채널(관리자 동의 뒤).

## 13. 확인이 필요한 것

- Client ID, Tenant ID — 포털 승인 뒤 받는다.
- ~~관리자 동의 결과~~ — 확인함(2026-12-16). 동의 화면 없이 로그인되고, 토큰에 `ChannelMessage.Read.All`이 들어온다.
- 회사 데이터를 Claude로 보내도 되는지 — 사내 정책 확인.
- ~~`viewpoint.lastMessageReadDateTime`이 실제로 오는지~~ — 확인함(2026-12-16, 50/50).
- 지켜보는 방의 메시지 원본을 로컬에 180일 두는 것(§5c.2)이 사내 보안 정책에 맞는지.
- 내가 Teams에 쓴 메시지를 문체 학습에 쓸지(R-M3).

## 변경 이력

- 0.6.0 (2026-12-16) — 놓친 메시지 확인과 OS 알림을 구현했다. "놓친"의 기준을 도착 뒤 지연(기본 10분)으로 정해 Teams 자체 알림과 겹치지 않게 했다(§6.2a).
- 0.5.1 (2026-12-16) — 사용자 요청으로 보내기(§7)를 앞당겨 구현했다. 승인 카드에는 도구 입력(받는 채팅 이름, 본문)이 그대로 보인다. 참여자 이름 표시는 아직 없다.
- 0.5.0 (2026-12-16) — 읽기 도구 2개, 지켜보기, 브리핑 세션(학습 제외), 사이드바 Teams 팝오버를 구현했다. 지켜보지 않는 채팅은 승인 카드 대신 대화에서 묻고 다시 부르는 방식으로 정했다.
- 0.4.1 (2026-12-16) — 개발용 데스크톱 창에서 실제 로그인을 확인했다. 동의 화면 없이 로그인, 채널 권한 포함, 채팅 50개 모두 읽음 표시 있음, 소속 팀 11개. 토큰 캐시는 금고에 암호화되어(keychain) 들어가고 로그에 토큰이 남지 않는다.
- 0.4.0 (2026-12-16) — Azure 앱 승인(관리자 동의 완료)을 반영하고 인증 모듈·Graph 호출 계층·설정 화면을 구현했다. Electron main이 `globalThis.__nabyTeamsHost`로 금고 읽기·쓰기와 `login.microsoftonline.com`만 여는 브라우저 열기를 넘긴다.
- 0.3.1 (2026-12-16) — 할 일 목록(§5.3, §5a.3 R-S12)을 구현했다. 배지는 마감이 지났거나 오늘인 것만 센다. 시간은 `app.db`의 다른 표처럼 밀리초 정수로 둔다(§5.3의 SQL은 TEXT로 적었던 것을 고친다).
- 0.3.0 (2026-12-16) — 메시지 원본 저장과 대화 검색(§5c)을 더했다. 원본은 압축 BLOB, 어휘 검색은 FTS5 trigram + 두 글자 단어 LIKE, 의미 검색은 기억과 같은 로컬 임베딩으로 대화 조각을 색인하고 두 결과를 RRF로 합친다. 사이드바 Teams 팝오버에 검색창을 둔다.
- 0.2.0 (2026-12-16) — 세션·화면 배치(§5a, C안: Teams 프로젝트 하나와 고정 브리핑 세션, 자동 턴 없음, 사이드바 Teams·할 일 팝오버)와 방 노트(§5b)를 더했다. 지켜보는 방의 메시지는 보존 기간 안에서 로컬에 둔다(§10 변경).
- 0.1.0 (2026-12-16) — 처음 작성. 할 일 목록은 새 테이블로 결정. OS 알림에 `needs-you` 종류 구현.
