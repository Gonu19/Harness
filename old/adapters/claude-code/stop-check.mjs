#!/usr/bin/env node
/**
 * Claude Code 어댑터 — 완료 판정을 돌렸나 (Stop). 판정은 `core/done.mjs`.
 *
 * Stop 은 **턴이 끝날 때마다** 발화한다. 그래서 두 가지를 지킨다:
 *
 *   · 한 번만 막는다 — 입력의 `stop_hook_active` 가 참이면 이미 막은 뒤다
 *   · git 저장소가 아니면 소관이 아니다 — Stop 은 어느 디렉터리에서든 발화한다
 *
 * 막을 때 `decision: block` 의 `reason` 이 모델에게 시스템 메시지로 간다
 * (`hook-io.block`). 매 반복마다 보이므로 짧게 쓴다.
 */
import { readStdin, parseInput, notMine, emit, guard } from './hook-io.mjs';
import { checkStop } from '../../core/done.mjs';
import { activityShift, GROUP } from '../../core/cycle.mjs';
import { topLevel } from '../../core/git.mjs';

await guard('stop-check', async () => {
  const input = parseInput(await readStdin(), 'stop-check');
  if (input?.hook_event_name && input.hook_event_name !== 'Stop') notMine();

  const root = topLevel(input?.cwd || process.cwd());
  if (!root) notMine();

  // 완료 판정을 묻는다(D11). 막을 것이면 그것만 말한다 — 알림을 섞으면 막는 이유가 묻힌다.
  const sessionId = input?.session_id ?? 'unknown';                      // 이 세션
  const verdict = checkStop({ root, sessionId, stopActive: input?.stop_hook_active === true });
  if (verdict.verdict !== 'pass' && verdict.verdict !== 'skip') emit(verdict);

  // 활동 묶음이 바뀌었으면 **사람에게** 한 번 알린다(목표 나). 새 세션을 여는 것·`/model` 은 사람만 한다 —
  // 그래서 모델 컨텍스트가 아니라 `systemMessage` 다. 막지 않는다. 계산 실패는 조용하다(알림일 뿐).
  let shift = null;
  try { shift = activityShift(root, sessionId); } catch { /* 알림 실패는 판정과 무관하다 */ }
  if (shift) {
    const to = GROUP[shift.to];                                          // 새 묶음
    const model = to === '정하기' ? '구조·경계를 정하는 기획이면 Opus' : 'Sonnet 이면 충분하다';
    process.stdout.write(JSON.stringify({ systemMessage:
      `[harness] 활동이 바뀌었다: ${shift.from} → ${shift.to} (${GROUP[shift.from]} → ${to}). ` +
      `STATUS.md 를 쓰고 이 세션을 닫은 뒤 새 세션을 열기를 권한다 — 세션은 셋이다: 정하기(기획) · 만들기(구현·QA) · 닫기(문서화·회고). ` +
      `새 세션은 사람만 열 수 있다. 모델: ${model}(D1)` }));
  }
  emit(verdict);
});
