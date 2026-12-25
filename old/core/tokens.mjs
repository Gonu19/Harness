/**
 * 토큰 관측 — **판정이 아니라 재는 것이다.** (F7 · D36)
 *
 * 재료는 Claude Code 세션 기록(`~/.claude/projects/<디렉터리>/<세션>.jsonl`)이다. 그 형식은
 * **공식 약속이 아니다.** 그래서 이 숫자는 어떤 게이트의 판정에도 쓰지 않는다(`D11` 과 같은 이유) —
 * 보여 주기만 한다. 못 읽었으면 「못 읽었다」(`cannot`)이지 0 이 아니다.
 *
 * **내용은 읽지만 내보내지 않는다.** 기록에는 대화가 다 있다. 결과에는 숫자·크기·도구 이름만 담는다.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { pass, cannot } from './verdict.mjs';

/** 압축을 나타내는 줄 — 실제 기록에서 아직 못 봤다(2026-10-08). 알려진 두 표식을 받는다. */
const isCompactLine = (o) => o.isCompactSummary === true || (o.type === 'system' && o.subtype === 'compact_boundary');

/** 도구 결과의 길이(글자 수) — 문자열이든 {text} 조각 배열이든. 내용은 돌려주지 않는다. */
function resultSize(content) {
  if (typeof content === 'string') return content.length;                                  // 문자열이면 그 길이
  if (Array.isArray(content)) return content.reduce((n, c) => n + (typeof c?.text === 'string' ? c.text.length : 0), 0);   // 조각들의 합
  return 0;                                                                                  // 모르는 모양
}

/**
 * 기록 본문 하나를 센다.
 * @param {string} text   jsonl 본문
 * @param {{since?:string}} [opt]   `YYYY-MM-DD` — 이 날 0시(UTC) 이후의 줄만
 */
export function analyze(text, opt = {}) {
  const since = opt.since ? Date.parse(opt.since) : null;                                    // 창의 시작
  const seen = new Set();                                                                    // 이미 센 message.id
  const ctx = [];                                                                            // 호출마다의 컨텍스트
  const toolName = new Map();                                                                // tool_use id → 도구 이름
  const big = [];                                                                            // 큰 도구 결과 후보
  let cacheRead = 0, output = 0, compactions = 0, bad = 0, lines = 0;                        // 합계와 센 줄

  for (const raw of text.split('\n')) {
    if (!raw.trim()) continue;                                                               // 빈 줄
    let o;                                                                                   // 파싱한 줄
    try { o = JSON.parse(raw); } catch { bad += 1; continue; }                               // 깨진 줄은 건너뛰고 센다
    lines += 1;                                                                              // 읽은 줄
    if (since !== null && !(Date.parse(o.timestamp) >= since)) continue;                     // 창 밖(시각 없는 줄도 뺀다)
    if (isCompactLine(o)) compactions += 1;                                                  // 압축 표시

    if (o.type === 'assistant' && o.message?.usage) {
      for (const c of Array.isArray(o.message.content) ? o.message.content : []) {
        if (c?.type === 'tool_use' && c.id) toolName.set(c.id, c.name);                      // 도구 결과에 이름을 붙이려고
      }
      const id = o.message.id;                                                               // 같은 메시지는 내용 조각마다 줄이 남는다
      if (id && seen.has(id)) continue;                                                      // 이미 센 메시지
      if (id) seen.add(id);                                                                  // 센 것으로 적는다
      const u = o.message.usage;                                                             // 사용량
      ctx.push((u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0));   // 이 호출의 컨텍스트
      cacheRead += u.cache_read_input_tokens ?? 0;                                           // 누적 캐시 읽기
      output += u.output_tokens ?? 0;                                                        // 누적 출력
    } else if (o.type === 'user' && Array.isArray(o.message?.content)) {
      for (const c of o.message.content) {
        if (c?.type === 'tool_result') big.push({ size: resultSize(c.content), tool: c.tool_use_id });   // 크기만 담는다
      }
    }
  }

  if (ctx.length === 0) {
    return cannot('사용량을 읽지 못했다', `usage 가 든 assistant 줄이 없다(읽은 줄 ${lines} · 깨진 줄 ${bad}) — 기록 형식이 바뀌었거나 창이 비었다`);   // 0 이 아니다
  }
  const bigTools = big.sort((a, b) => b.size - a.size).slice(0, 3)                           // 상위 셋
    .map((b) => ({ size: b.size, tool: toolName.get(b.tool) ?? '(알 수 없음)' }));            // 도구 이름만 붙인다
  return { ...pass('셌다'), calls: ctx.length, start: ctx[0], max: Math.max(...ctx), cacheRead, output, compactions, bigTools, badLines: bad, lines };
}

/** 저장소 경로 → Claude Code 의 프로젝트 디렉터리 이름(영숫자 아닌 글자는 `-`). */
export const projectDirName = (root) => resolve(root).replace(/[^a-zA-Z0-9]/g, '-');

/**
 * 그 저장소의 세션 기록 파일들 — 수정 시각 최신순.
 * @returns {{files:{path:string,id:string,mtime:number}[]}|{cannot:string}}
 */
export function listSessions(root, home = homedir()) {
  const dir = join(home, '.claude', 'projects', projectDirName(root));                       // 추측한 자리
  let names;                                                                                  // 디렉터리 항목
  try { names = readdirSync(dir); } catch { return { cannot: `세션 기록 디렉터리를 못 열었다: ${dir}` }; }   // 없는 것도 모르는 것이다
  const files = names.filter((n) => n.endsWith('.jsonl')).map((n) => {
    const path = join(dir, n);                                                                // 기록 파일
    return { path, id: n.slice(0, -'.jsonl'.length), mtime: statSync(path).mtimeMs };         // 세션 id 는 파일 이름
  }).sort((a, b) => b.mtime - a.mtime);                                                       // 최신이 앞
  return { files };
}

/** 파일 하나를 읽어 센다. 못 읽으면 `cannot`. */
export function analyzeFile(path, opt = {}) {
  let text;                                                                                   // 본문
  try { text = readFileSync(path, 'utf8'); } catch (e) { return cannot('기록 파일을 못 읽었다', String(e.message || e)); }
  return analyze(text, opt);
}
