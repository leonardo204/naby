---
id: chat-file-attachments
title: 입력창 파일 첨부 — 칩으로 보이고 경로로 넘긴다
type: design
version: 0.2.6
status: implemented
scope: Finder·탐색기에서 복사하거나 끌어 온 파일, 첨부 버튼으로 고른 파일을 입력창이 받는 방식. 이미지는 지금처럼 인라인으로 첨부하고, 나머지 파일과 폴더는 칩으로 보여 준 뒤 에이전트에는 절대 경로로 넘긴다. 첨부한 경로의 읽기 허용, 임시 폴더 파일 복사, 대화 기록 표시를 다룬다. ai-sdk 엔진의 PDF·Office 내용 추출은 2차로 미룬다.
related: [chat-message-queue, cross-project-context, multi-agent-chat, agy-subagent, speech-input, mobile-ui]
updated: 2026-12-10
---

# 입력창 파일 첨부 — 칩으로 보이고 경로로 넘긴다

> 이 문서가 답하는 질문 — **"이미지가 아닌 파일을 입력창에 붙여 넣으면 무슨 일이 일어나야 하나?"**
>
> 상태: 1차 구현 완료(2026-12-02). 4절은 아직 하지 않았다. 사용자 요청: "탐색기나 파인더에서 파일을 복사해서 붙여 넣으면 이미지는 첨부가 되는데, 다른 타입의 파일들은 어떻게 첨부하는 게 편리할까? 첨부하는 것처럼 하고 실제로는 path만 넘겨서 읽게 하는 방식이 낫지 않을까?"

## 1. 결정

파일을 업로드하지 않는다. 입력창에는 이미지처럼 **파일 칩**을 보여 주고, 보낼 때는 **절대 경로**를 메시지에 붙인다. 에이전트는 그 경로를 자기 도구로 읽는다.

Claude 데스크톱이나 ChatGPT가 파일을 업로드하는 건 모델이 원격에서 돌아 사용자 디스크를 볼 수 없어서다. 나비는 로컬 에이전트라 그 이유가 없다. 같은 구조인 Orca(stablyai/orca)도 이렇게 한다. 지원하는 이미지만 인라인으로 보내고, 나머지는 `@/절대/경로` 참조로 넘긴다. 원격(SSH) 작업 공간처럼 에이전트가 그 경로를 못 읽을 때만 파일을 복사한다.

## 2. 지금

| 진입점 | 이미지 | 그 외 파일 |
|---|---|---|
| 붙여넣기 | 첨부 | **아무 일도 안 한다** |
| 끌어다 놓기 | 첨부 | 절대 경로를 글자로 삽입 |
| 첨부 버튼 | 첨부 | 고를 수 없다(`accept`가 이미지만) |

진입점마다 규칙이 다르다. 끌어다 놓기로 넣은 경로도 ai-sdk 엔진에서는 읽지 못한다. `read_file`이 프로젝트 폴더 밖 경로를 거절하기 때문이다(`src/runtime/fs-tools.ts`, "outside the open project folder").

## 3. 동작

### 3.1 세 진입점이 같은 규칙을 따른다

붙여넣기, 끌어다 놓기, 첨부 버튼이 파일 하나를 받으면 이렇게 나눈다.

- 지원 이미지(png·jpeg·webp·gif)는 지금처럼 인라인으로 첨부한다.
- 나머지 파일과 폴더는 `window.naby.getPathForFile()`(Electron `webUtils.getPathForFile`)로 경로를 얻어 파일 칩을 만든다.
- 경로를 얻지 못한 파일(브라우저 개발 서버, 앱이 만든 그림)은 버린다. 이미지라면 위 규칙대로 첨부된다.

붙여넣기에는 판정이 하나 더 있다. 클립보드의 파일이 **모두** 경로로 바뀌고, 함께 실린 텍스트가 비었거나 파일 이름만 담고 있을 때만 파일 붙여넣기로 본다. 그 밖에는 지금처럼 텍스트로 붙여 넣는다. Finder는 파일을 복사하면 파일 이름을 텍스트로도 올리기 때문이다. Orca의 `clipboardEventCopiedFilePaths`와 같은 규칙이다.

Chromium은 이미지가 아닌 파일을 붙여넣기 이벤트에 싣지 않는다. Finder에서 PDF를 복사해 붙여 넣으면 이벤트에는 파일 이름 텍스트만 들어온다(2026-12-02 실제 앱에서 확인). 그래서 이벤트에서 파일을 얻지 못하면 preload의 `copiedFiles()`가 main 프로세스에 동기 IPC(`clipboard:copied-files`)로 묻는다. main은 시스템 클립보드에서 `text/uri-list`, macOS `NSFilenamesPboardType`·`public.file-url`, Windows `FileNameW` 순서로 경로를 읽고 크기와 폴더 여부를 붙여 돌려준다(`electron/clipboard-file-paths.ts`). 텍스트가 이 파일들의 이름뿐이면 칩으로 받는다. 동기로 묻는 이유는 붙여넣기 처리기가 그 자리에서 이벤트를 가로챌지 정해야 해서다. 가로채지 않은 글 붙여넣기는 브라우저 기본 동작으로 남아 되돌리기(Cmd+Z)가 그대로 동작한다.

브리지 자체가 없던 문제도 있었다. Electron은 앱이 시작할 때 함께 뜨는 `/project` iframe에는 preload를 싣지 않는다. 같은 iframe을 새로고침하거나 새로 만들면 실린다(2026-12-02, 사용자 DB 복사본으로 재현). 그래서 그 iframe에서는 `window.naby`가 없어 경로 얻기와 클립보드 읽기가 모두 조용히 실패했다. 이제 iframe이 시작될 때 자기 브리지가 없으면 같은 출처인 부모 창의 브리지를 쓴다(`workspace/src/client/nabyBridgeShim.ts`, TabManager가 모듈을 불러올 때 호출한다). 부모의 `getPathForFile`도 iframe의 `File`에서 경로를 얻는다.

macOS 스크린샷 도구는 그림과 저장된 파일을 함께 올린다. 이때는 이미지 첨부가 이긴다. 지원 이미지는 경로보다 인라인 첨부가 먼저다.

### 3.2 파일 칩

입력창 위, 이미지 미리보기 옆에 칩을 그린다. 칩에는 아이콘(파일·폴더), 파일 이름, 크기를 보여 주고 마우스를 올리면 전체 경로가 뜬다. ×로 뺄 수 있다. 같은 경로는 한 번만 들어간다.

끌어다 놓기 안내 문구도 바꾼다. "놓기: 이미지는 첨부 · 그 외 파일은 경로 삽입" → "놓기: 파일 첨부".

### 3.3 보낼 때의 형식

칩이 있으면 메시지 끝에 빈 줄 하나를 두고 아래 블록을 붙인다.

```
<attached-files>
"/Users/me/Downloads/보고서.pdf" (2.3 MB, modified 2026-12-02 10:31)
"/Users/me/work/specs" (folder)
</attached-files>
```

- 경로는 줄마다 하나씩 JSON 문자열로 쓴다. 공백이나 따옴표가 든 경로도 그대로 되돌릴 수 있다.
- 괄호 안은 크기와 수정 시각이다. 폴더는 `(folder)`, 알 수 없으면 괄호를 생략한다. 보낸 뒤 파일이 바뀌었는지 나중에 알아볼 근거가 된다.
- 텍스트 없이 칩만 보내도 된다.
- 형식을 만들고 읽는 코드는 하나만 둔다(셸 `src/shared/attachedFiles.ts`). 서버와 클라이언트가 같은 모듈을 쓴다.

### 3.4 읽기 허용

사용자가 첨부한 경로는 그 세션에서 읽어도 된다는 허락으로 본다.

- **ai-sdk 엔진**: 턴마다 세션의 사용자 메시지와 이번 프롬프트에서 첨부 경로를 모아 `buildWorkspaceTools`의 `readRoots`에 더한다. 존재하는 절대 경로만 넣는다. 파일이면 그 파일만, 폴더면 그 안을 읽을 수 있다. 쓰기 도구에는 닿지 않는다.
- **참가자**: 같은 도구 실행기를 쓰므로 같은 허용을 받는다.
- **Claude 엔진**: `bypassPermissions`로 돌고 나비 쪽에 프로젝트 밖 Read를 막는 검사가 없어 따로 할 일이 없다.

프로젝트를 열지 않은 세션은 ai-sdk 엔진에 파일 도구 자체가 없다. 이 경우는 이번 범위에서 다루지 않는다.

### 3.5 임시 폴더 파일은 복사한다

경로를 넘기는 방식의 약점은 보낸 뒤 파일이 사라질 수 있다는 점이다. 그중 확실히 사라지는 곳만 막는다. 첨부 경로가 임시 폴더(`os.tmpdir()`, macOS `/var/folders`·`/private/var/folders`, `/tmp`·`/private/tmp`) 안의 파일이면 서버가 요청을 받은 직후 `~/.naby/attachments/<날짜-임의값>/<파일 이름>`으로 복사하고 블록의 경로를 바꿔 쓴다. 저장되는 메시지와 엔진이 보는 프롬프트 모두 바뀐 경로를 쓴다. 200MB를 넘는 파일과 폴더는 복사하지 않는다.

위치는 `engines/orchestrator.ts`의 `dispatchRun` 맨 앞이다. 채팅·텔레그램·예약 작업이 모두 이 함수를 지난다.

### 3.6 대화 기록과 다시 쓰기

- 사용자 말풍선은 블록을 떼어 내고 본문만 보여 준다. 칩은 말풍선 위쪽, 이미지 자리에 그린다.
- 편집과 입력 기록(↑)으로 이전 메시지를 입력창에 되살리면 블록은 칩으로 되돌아간다. 입력창의 본문 교체 함수 한 곳에서 처리한다.
- 세션 제목을 만들 때는 블록을 뺀다.

## 4. 범위 밖(2차)

- ai-sdk 엔진에서 PDF·docx·xlsx 내용 읽기. 지금 `read_file`은 텍스트 위주다. Claude 엔진은 Read 도구가 PDF를 읽고, Office 파일은 스킬로 처리한다.
- 원격 작업 공간으로 파일 복사.
- 클라이언트에서 파일 종류별 아이콘 구분.

## 5. 구현 위치

| 내용 | 파일 |
|---|---|
| 형식 만들기·읽기·합치기 | `shell/packages/feature/agent/src/shared/attachedFiles.ts` |
| 임시 폴더 복사, 읽기 허용 경로 | `shell/packages/feature/agent/src/server/lib/attachedFilesServer.ts` |
| 원격 화면 업로드(`POST /api/attachments/upload`, mobile-ui §7 C3) | `shell/packages/feature/agent/src/server/api/attachments-upload.ts`, `attachedFilesServer.ts`의 `saveUploadedFile` |
| 복사 연결 | `engines/orchestrator.ts` `dispatchRun` 맨 앞 |
| 읽기 허용 연결 | `engines/naby.ts` `buildWorkspaceTools`의 `readRoots` |
| iframe 브리지 연결 | `workspace/src/client/nabyBridgeShim.ts`, `TabManager.tsx` |
| 클립보드 파일 목록(main) | `electron/clipboard-file-paths.ts`, `electron/ipc.ts`, `electron/preload.ts` |
| 입력창 판정과 칩 | `client/composerAttachments.ts`, `client/AttachedFileChips.tsx`, `client/ChatInput.tsx` |
| 말풍선 칩, 제목·미리보기 | `client/MessageBubble.tsx`, `api/sessions/nabyBrowse.ts`, `client/composerHistory.ts`, `client/QueuedMessages.tsx`, `client/messageQueue.ts` |

## 6. 검증

- 셸 vitest: 형식 만들기·읽기(공백·따옴표 경로, 폴더, 크기 없음), 붙여넣기 판정(파일만 복사됐는지, 텍스트가 섞였는지, 경로를 못 얻는 파일), 임시 폴더 복사와 경로 바꿔 쓰기, `readRoots`에 첨부 경로가 들어가는지.
- 실제 앱: Finder에서 PDF와 폴더를 복사해 붙여 넣고 칩이 뜨는지, 보낸 뒤 나비가 읽는지 본다.
