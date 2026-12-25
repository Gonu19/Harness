#!/usr/bin/env node
/**
 * Claude Code 어댑터 — 작업 로그 (F16 · D45). 이벤트 넷을 한 파일이 받는다.
 *
 *   UserPromptSubmit     턴의 시작 · 요청 원문. 끝을 못 본 지난 턴도 여기서 닫는다
 *   PostToolUseFailure   실패한 셸 명령
 *   Stop · StopFailure   턴의 끝 · 바뀐 파일 · 커밋 · 판정 · 토큰
 *
 * **막지 않는다.** 그래서 `guard` 를 쓰지 않는다 — 그건 실패를 exit 2 로 만든다. 대신 기록에
 * 실패하면 **사람에게 말한다**(`systemMessage`). 조용하면 「한 일이 없다」 로 읽힌다.
 *
 * 이식되지 않은 폴더와 git 저장소가 아닌 폴더에는 아무것도 남기지 않는다.
 */
import { readStdin } from './hook-io.mjs';
import { readOff } from '../../core/off.mjs';
import { endTurn, findRoot, isPorted, recordFail, startTurn } from '../../core/worklog.mjs';

/** 기록하지 못했다고 사람에게 알리고 끝낸다. 작업은 그대로 이어진다. */
function tell(why) {
  process.stdout.write(JSON.stringify({ systemMessage: `[harness] 작업 로그를 남기지 못했다 — ${why}` }));
  process.exit(0);
}

try {
  if (readOff().off) process.exit(0);                                     // 사람이 하네스를 껐다(D15)
  const input = JSON.parse(await readStdin());                            // 깨졌으면 아래에서 알린다

  // 우리 소관인가 — 이식된 저장소인가.
  const where = findRoot(input.cwd || process.cwd());                     // 저장소 뿌리
  if (where.none) process.exit(0);                                        // git 저장소가 아니다
  if (where.unread) tell(where.unread);                                   // 저장소인데 못 읽었다
  if (!isPorted(where.root)) process.exit(0);                             // 이식되지 않았다

  // 어느 턴인지 모르면 남길 자리가 없다.
  if (!input.session_id || !input.prompt_id) tell('훅 입력에 세션이나 요청 번호가 없다');
  const at = { root: where.root, session: input.session_id, turn: input.prompt_id, transcript: input.transcript_path };   // 공통 값

  switch (input.hook_event_name) {
    case 'UserPromptSubmit':
      if (!input.agent_id) startTurn({ ...at, prompt: input.prompt });    // 서브에이전트에게 준 지시는 사람의 요청이 아니다
      break;
    case 'PostToolUseFailure':
      if (/^(Bash|PowerShell)$/.test(input.tool_name)) {                  // 명령만. 편집 실패는 다시 하면 끝이라 소음이다
        recordFail({ ...at, command: input.tool_input?.command, error: input.error, interrupted: input.is_interrupt === true, agent: input.agent_id });
      }
      break;
    case 'Stop':
      endTurn(at);
      break;
    case 'StopFailure':
      endTurn({ ...at, status: '오류로 끝남', error: input.error });
      break;
    default:
      tell(`모르는 이벤트: ${input.hook_event_name}`);                    // 잘못 등록됐다
  }
} catch (error) {
  tell(String(error?.message ?? error));
}
process.exit(0);
