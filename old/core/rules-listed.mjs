/**
 * 조건부 규칙이 AGENTS.md 에 올라 있나 — **알릴 재료만.** (F13 · D43)
 *
 * `.claude/rules/*.md` 의 `paths:` 는 Claude Code 만 골라 읽는다. Codex·Gemini 는 `AGENTS.md` 만 읽으므로
 * 규칙 파일이 거기 경로로 한 줄 올라 있지 않으면 **그 에이전트에게는 규칙이 없다**(writing-docs 규칙).
 * 보안 규칙을 나중에 더할 때 특히 빠뜨리기 쉽다. 막지 않는다(D40) — gates-report 가 보여 준다.
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

/**
 * AGENTS.md 에 경로가 없는 규칙 파일들. AGENTS.md 나 규칙 폴더가 없으면 빈 목록 — 그 부재는 다른 지표가 말한다.
 * @returns {string[]}  `.claude/rules/<이름>.md`
 */
export function unlistedRules(root) {
  const dir = join(root, '.claude', 'rules');                                        // 조건부 규칙 폴더
  const agents = join(root, 'AGENTS.md');                                            // 다른 에이전트가 읽는 곳
  if (!existsSync(dir) || !existsSync(agents)) return [];                            // 볼 것이 없다
  const text = readFileSync(agents, 'utf8');                                         // AGENTS 본문
  return readdirSync(dir).filter((n) => n.endsWith('.md'))                           // 규칙 파일들
    .map((n) => `.claude/rules/${n}`)
    .filter((p) => !text.includes(p));                                               // 경로로 안 올라 있는 것
}
