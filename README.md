# 하네스

AI와 함께 개발할 때 지금 무엇을 하는지, 무엇을 했는지, 왜 그렇게 정했는지를 개발자가 파일만 읽고 알 수 있게 한다. Claude Code와 Codex에서 쓴다.

일반 작업은 짧은 `skill/SKILL.md`부터 읽으며 상세 규칙은 `skill/references/workflow.md`에 있다. Codex에서는 스킬을 전역에 등록하되 하네스를 쓰는 프로젝트에서 필요한 규칙을 불러온다.

규칙은 이 저장소에 한 벌만 둔다. 다른 프로젝트는 스킬로 함께 쓰기에, 여기를 고치면 모든 프로젝트에 적용된다.

## PC마다 한 번

저장소를 원하는 곳에 받고, 연결을 두 개 만든다. `.harness`는 PC마다 받은 위치가 달라도 같은 경로로 부르기 위한 것이고, `skills/harness`는 각 도구가 스킬을 찾는 자리이다.

Windows PowerShell

```powershell
git clone https://github.com/Gonu19/Harness.git C:\Inbox\project\Harness
New-Item -ItemType Junction -Path "$HOME\.harness" -Target C:\Inbox\project\Harness
New-Item -ItemType Junction -Path "$HOME\.claude\skills\harness" -Target C:\Inbox\project\Harness\skill
```

macOS (아직 시험하지 않았다)

```sh
git clone https://github.com/Gonu19/Harness.git ~/project/Harness
ln -s ~/project/Harness ~/.harness
mkdir -p ~/.claude/skills
ln -s ~/project/Harness/skill ~/.claude/skills/harness
```

그다음 전역 `~/.claude/CLAUDE.md`에 아래 한 줄을 넣는다. 개발자가 이해하기 어려워한 것에서 배운 "이해하기 쉽게 쓰는 법"이 모든 프로젝트에 적용된다.

```
@~/.harness/explain.md
```

Node.js가 필요하다. Codex에서는 `~/.agents/skills/harness`를 같은 `skill` 디렉터리에 연결하고, 하네스 프로젝트의 `AGENTS.md`에 아래 프로젝트 규칙을 넣는다.

## 프로젝트마다 한 번

프로젝트에서 AI에게 "하네스 붙여줘"라고 한다. 직접 하려면 프로젝트의 `CLAUDE.md`에 아래 한 줄을 넣는다.

```
파일을 고치거나 무언가를 정할 때는 harness 스킬을 쓴다.
```

`.gitignore`에는 `reference/`를 넣는다. 참고한 자료를 git에 올리지 않기 위해서이다.

스킬은 AI가 필요할 때 꺼내 읽는 규칙집이다. 이 줄이 없으면 꺼내는 것을 잊을 수 있다.

## 여러 도구가 함께 쓸 때

Claude, Codex, Antigravity가 함께 하는 작업은 오르카로만 진행한다. 로그에 담당 도구와 고치는 파일을 적는다. 번갈아 작업하면 로그의 `재개` 절로 이어 가고, 동시에 작업하면 오르카의 git worktree로 폴더를 나눈다. 자세한 규칙은 `skill/SKILL.md`에 있다.

## 남는 것

| 위치 | 내용 |
|---|---|
| 프로젝트의 `decision/` | 무엇을 왜 정했는지 |
| 프로젝트의 `log/` | 어떤 작업을 했고 토큰을 얼마나 썼는지 |
| 프로젝트의 `reference/` | 참고할 자료를 가공한 것과 써 본 평가. git에는 올리지 않는다 |
| 프로젝트의 `.claude/skills/<프로젝트 이름>-dev/` | 이 프로젝트에서만 다르게 따르는 개발 방법. 필요해졌을 때 만든다 |
| 이 저장소의 `understanding/` | 개발자가 이해하기 어려워한 것. 모든 프로젝트의 것을 모은다 |

여러 프로젝트에 통하는 개발 방법은 개발용 스킬(`dev-guide`)에 모은다. 이 저장소가 아니라 비공개 스킬 저장소에 있고, 없어도 하네스는 동작한다.

지금 하는 작업과 토큰은 프로젝트 폴더에서 명령으로 볼 수 있다. AI에게 물어도 된다.

```
node "$HOME/.harness/harness.mjs" status
node "$HOME/.harness/harness.mjs" token
node "$HOME/.harness/harness.mjs" usage
node "$HOME/.harness/harness.mjs" usage --watch
```

`usage`는 Codex 세션 전체의 새 입력·캐시 입력·출력과 모델 응답 수를 실제 기록에서 읽는다. `--watch`는 10초마다 로컬 기록을 확인하고 값이 바뀔 때만 출력한다. 모델을 호출하지 않으며 Ctrl+C로 멈춘다. 구독 잔여 한도는 Codex의 사용량 화면에서 별도로 확인한다.

무엇을 만들려는 것인지는 [PRD.md](PRD.md)에 있다. `old/`는 예전 하네스이다.
