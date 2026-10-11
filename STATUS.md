> **답하는 질문:** 지금 무엇이 되어 있고, 다음이 무엇인가
> **읽을 때:** 세션 시작 직후
> **크기:** 3KB 이하. 넘으면 `.claude/rules/` 나 `decisions/` 로 갈 때가 된 것이다

# 지금 상태 (2026-10-11)

## 이번 반복

- 시작: 2026-10-11
- 목표: 하네스가 하는 일(명령·훅·알림·사람의 기계에 쓰는 파일·스킬)이 README 에 전부 이름으로 있다(F11, `D39`)
- 기능: F11

## 구조

`core/` 가 판정(`skip`·`pass`·`block`·`cannot`)과 사이클 계산, 어댑터가 종료 코드.
도구 계층은 Claude Code 에서만, git 계층은 어디서나·`--no-verify` 로 뚫림. 상보다.

## 되는 것 — 변조 회귀로 검증됨 (`verify` 가 센다)

| 게이트 | 도구 계층 | git 계층 |
|---|---|---|
| `guard-migrations` | Write/Edit/Bash/PowerShell | `pre-commit` |
| `commit-checklist` | Bash·PowerShell 가로채기(heredoc 메시지 읽음) | `commit-msg` |
| `edit-check` | Java · TS `tsc` · Py `ast.parse`/mypy | 없다(느려서 값을 잃는다) |
| `guard-script-writes` | python 파일 쓰기 차단(`D6`) | 없다(쓴 방법을 모른다) |
| `stop-check` | 판정 기록 없으면 한 번 막음(`D11`) · 활동 묶음 전환 알림(`D32`) | 없다(턴을 모른다) |
| 비밀값(`D18`) | `commit-checklist` 안에서 · 첫 푸시 전 기록 전체(`prepush`, `D34`) | `pre-commit` |

실제 발화 확인 — 위 전부(묶음 알림 제외). TS `tsc` 는 Budget(10-06)에서, 비동기로 늦게 온다.
Python 검사 경로는 이 기계에 Python 이 생겨(10-08) `verify` 가 실제로 돌린다 — Java·Gradle·실제 tsc 만 남았다.
경로는 `harness-gates.json` 선언, 기본 `src/`(`D17`).

## 이식 — 스크립트가 놓고 스킬이 채운다 (`D4`)

`apply-template`(이식한 곳을 목록에 올린다) · **두 계층 `install`** · `gates-report` · `/harness-init`. 절차는 `docs/이식-절차.md`.
첫 실제 이식 — 2026-10-05, `C:\Inbox\project\Budget`.

## 다음

`node scripts/next.mjs`. 다음 반복 후보 — N+3 프로젝트 GitHub 이슈 이력(공개 포트폴리오 —
질문→결정→회고 과정을 보여 준다, Actions) + CI. 이 반복 뒤에 정한다.

## 막힌 것 · 미확인

- **`tokens --since`: 창 안에 줄 없는 세션을 「못 읽었다」로 센다** — 사람이 정한다
- **압축 표식(`tokens`)은 실기록에서 못 봤다** — 가짜 기록으로만 검증(`D36`)
- **실제 Gradle 미검증.** 실제 tsc 는 `HARNESS_REAL_TSC` 를 주면 `verify` 가 돌린다
- **사람에게 가는 알림 둘이 실제로 보이는지 못 봤다** — 편집 시 알림(`D27`, 모델에게)과
  활동 묶음 전환(`D32`, 사람에게 `systemMessage`). 새 세션에서 본다. 안 보이면 지운다
- **⑥ 전체 `verify` 의 판정 기록은 회귀가 없다** — 손으로 확인했다
- **도구 계층이 못 읽는 커밋이 둘** — 스크립트 파일 안의 커밋, 값을 모르는 `bash -c "$변수"`.
  일부러다(`D23`). git 계층이 받는다
