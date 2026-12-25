#!/usr/bin/env node
/**
 * Claude Code 어댑터 — 구현 전 문서 알림 (PostToolUse · Write|Edit). D27.
 *
 * 판정은 `core/commit.mjs` 의 `prereqNotice`. 여기는 입력을 읽고, 알릴 말이 있으면
 * **모델 컨텍스트에 넣는 형식**(`hookSpecificOutput.additionalContext`)으로 내보낸다.
 *
 * ## 막지 않는다 — 그래서 감싸지 않고, 실패해도 조용하다
 *
 * 막는 일은 커밋 게이트(D7)가 한다. 이 훅은 그 사실을 **먼저** 알리는 것뿐이라, 이 훅이
 * 죽어도 잃는 것은 "일찍 알기" 하나다. 그래서 `session-log` 처럼 실패를 삼킨다.
 *
 * ## 세션에 한 번 — 편집마다 말하면 소음이다
 *
 * 한 번 알렸으면 `<git-dir>/harness/notice-<세션>` 을 남기고 그 세션에서는 다시 말하지
 * 않는다. 한 번 쓰고 안 고치는 표식이라 세는 상태가 아니다(D14 와 같은 이유).
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { readStdin, editedFile } from './hook-io.mjs';
import { prereqNotice } from '../../core/commit.mjs';
import { loadGates } from '../../core/gates.mjs';
import { stateDir } from '../../core/done.mjs';
import { readOff } from '../../core/off.mjs';
import { topLevel } from '../../core/git.mjs';
import { relPosix } from '../../core/project.mjs';

try {
  // 입력을 읽는다. 꺼진 하네스는 말하지 않는다(D15).
  const input = JSON.parse((await readStdin()) || '{}');                 // 훅 입력
  if (readOff().off) process.exit(0);                                    // 사람이 꺼 뒀다

  // 고친 파일과 그 저장소를 찾는다. 저장소 밖이면 소관이 아니다.
  const raw = editedFile(input);                                         // Write/Edit 대상 파일(상대일 수 있다)
  const file = raw ? resolve(input?.cwd || process.cwd(), raw) : '';     // 절대 경로로
  const root = file ? topLevel(dirname(file)) : null;                    // 그 파일의 저장소
  if (!root) process.exit(0);                                            // 저장소가 아니다

  // 이 세션에 이미 알렸으면 조용하다.
  const s = stateDir(root);                                              // `<git-dir>/harness`
  const mark = s.ok ? join(s.dir, `notice-${String(input?.session_id ?? 'unknown').replace(/[^A-Za-z0-9_-]/g, '_')}`) : null;
  if (!mark || existsSync(mark)) process.exit(0);                        // 상태 자리가 없거나 이미 알렸다

  // 알릴 말을 판정에 묻는다. 경로 선언이 깨졌으면 알리지 않는다 — 커밋 게이트가 판정 불가로 말한다.
  const gates = loadGates(root);                                         // 구현 경로 선언
  if (gates.error) process.exit(0);                                      // 깨진 선언은 커밋 게이트 몫
  const notice = prereqNotice(root, relPosix(root, file), gates.paths);   // 알릴 말 또는 null
  if (!notice) process.exit(0);                                          // 알릴 것이 없다

  // 모델에게 넣고, 이 세션에 알렸다고 표시한다.
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: notice },   // 모델 컨텍스트로 간다
  }));
  mkdirSync(s.dir, { recursive: true });                                 // 상태 자리를 만든다
  writeFileSync(mark, new Date().toISOString());                         // 다시 말하지 않게 남긴다
} catch {
  // 위 주석 — 알림 훅은 실패해도 작업을 막지 않는다. 막는 것은 커밋 게이트다.
}
process.exit(0);
