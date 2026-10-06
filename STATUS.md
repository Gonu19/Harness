> **답하는 질문:** 지금 무엇이 되어 있고, 다음이 무엇인가
> **읽을 때:** 세션 시작 직후
> **크기:** 3KB 이하. 넘으면 `.claude/rules/` 나 `decisions/` 로 갈 때가 된 것이다

# 지금 상태 (2026-10-06)

## 이번 반복

- 시작: 2026-10-06
- 목표: 파일럿(Budget)에서 나온 결함 ①~⑧이 각각 `verify` 사례로 재현되고, 고친 뒤 통과한다
- 기능: F1, F2, F4, F6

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
| `stop-check` | 턴 끝 — 판정 기록 없으면 한 번 막음(`D11`) | 없다(턴을 모른다) |
| 비밀값(`D18`) | `commit-checklist` 안에서 | `pre-commit` |

실제 발화 확인 — 위 전부. TS `tsc` 는 Budget(10-06)에서, 비동기(`asyncRewake`)로 늦게 온다.
경로는 `harness-gates.json` 선언, 기본 `src/`(`D17`).

## 이식 — 스크립트가 놓고 스킬이 채운다 (`D4`)

`apply-template` · **두 계층 `install`** · `gates-report` · `/harness-init`.
절차는 `docs/이식-절차.md`. 이식본은 하네스를 `$HARNESS_HOME` 으로 부른다.

`/harness-init` 첫 실제 이식 — 2026-10-05, `C:\Inbox\project\Budget`.
사이클(이끈다·지킨다·남긴다)이 무엇이 왜인지는 `PRD.md` 와 `ls decisions/`.

## 다음

`node scripts/next.mjs`. 파일럿(`C:\Inbox\project\Budget`) 결함 ①~⑧ 은 재현 사례를 먼저 만들고
고쳤다(10-06, `D30`·`D31`) — 남은 것은 회고. ⑥(전체 `verify` 가 판정 기록을 남긴다)만 회귀가 없다 —
`verify` 안에서 `verify` 를 돌릴 수 없어 손으로 확인했다.

## 막힌 것 · 미확인

- **실제 Gradle 미검증.** 스텁으로 태스크 분기와 종료 코드까지. 실제 tsc 는
  `HARNESS_REAL_TSC` 를 주면 `verify` 가 돌린다 — 없으면 건너뜀을 찍는다
- **편집 시 알림(`D27`)이 모델에 닿는지 못 봤다.** `install --apply` 뒤 새 세션에서
  PRD 빈 칸이 있는 저장소의 `src/` 를 고쳐 본다. 안 닿으면 훅을 지운다
- **도구 계층이 못 읽는 커밋이 둘 남았다** — 스크립트 파일 안의 커밋, 값을 모르는
  `bash -c "$변수"`. 일부러다(`D23`). git 계층이 받는다
