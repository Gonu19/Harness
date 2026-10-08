> **답하는 질문:** 게이트를 어떻게 돌리고 어떻게 검증하나
> **읽을 때:** 명령이 필요할 때. 외우거나 다시 만들지 않는다
> **크기:** 3KB 이하. 명령과 **그 명령이 실패하는 방식**만

# 명령

```bash
node scripts/verify.mjs                   # 판정이 맞나 (변조 회귀)
node scripts/gates-report.mjs <저장소>    # 그 판정이 걸려 있나
node scripts/budget.mjs <저장소>          # 문서가 한도 안인가
node scripts/done.mjs F<n>                # 기능 판정 + 기록
node scripts/next.mjs                     # 지금 할 활동
node scripts/prepush.mjs <저장소>         # 원격에 처음 올리기 전
node scripts/tokens.mjs [--since 날짜]  # 토큰 관측
node scripts/feedback.mjs               # 이식처 차단·회고
```

앞 둘은 하나만 보면 반쪽이다. 놓치기 쉬운 것 둘만 —

- verify 의 **"전부 통과"는 "전부 돌았다"가 아니다.** 못 돌린 사례를 따로 찍는다
- gates-report 의 **"등록됨"은 "발화한다"가 아니다.** 발화 확인은 verify 다

## 손으로 한 건 돌리기

```bash
echo '{"tool_name":"Edit","tool_input":{"file_path":"<경로>"}}' \
  | node adapters/claude-code/edit-check.mjs; echo "exit=$?"
```

`0` 소관 아님/통과 · `2` 차단 또는 판정 불가. `2` 일 때 stdout 의 JSON
`reason` 이 모델에게 가는 본문이다.

## 설치

```bash
node adapters/git/install.mjs <저장소>   # 커밋 계층. 저장소마다
node adapters/claude-code/install.mjs    # 도구 계층. 전역 한 번. --apply
```

git 쪽은 남의 훅이 있으면 **거부하고 멈춘다**(exit 1) — 파일 하나라 덮어쓰기밖에
없다. Claude Code 쪽은 배열이라 공존한다. 전역인 이유: 프로젝트 `.claude/` 는
보통 git 밖이라 거기 걸면 워크트리에서 훅이 없다 — 조용히.

## 도구가 실패하는 방식

**에이전트 도구** 지뢰다. 없으면 다음 세션이 같은 시간을 쓴다.

| 증상 | 진짜 원인 |
|---|---|
| 결정 문서의 오타·해시만 고쳐도 커밋이 막힌다 | OPEN 동반 게이트는 `decisions/` 의 변경이면 다 켜진다. `OPEN.md` 에 주석 한 줄로 사유를 남긴다 |
| 소스 커밋이 「메시지를 읽지 못했다」 로 막힌다 | `-F <파일>` 은 훅이 못 읽는다. `-m` 이나 `-F - <<'EOF'` 로 |
| 타입 오류 직후 조용하다 | tsc 게이트는 비동기다 — 차단이 몇 초 뒤 온다 |

밀려난 지뢰는 `docs/지뢰.md`(`D10`).

## 비상 — 하네스가 전부 막을 때 · 되돌릴 때

```bash
echo "이유" > ~/.claude/harness-off   # 도구 계층을 끈다(D15). 지우면 켜진다
node scripts/done.mjs --green          # 마지막 통과 트리와 되돌리는 명령(D16)
```

## 절대 하지 않는 것

- **게이트가 막은 것을 우회하기.** 우회하려는 순간이 설계를 다시 볼 때다
- 실저장소 인덱스에 테스트용 스테이징 남기기 — `verify` 는 임시 저장소다
- `git push` — 원격은 사람이 한다
