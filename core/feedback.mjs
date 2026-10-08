/**
 * 피드백 모으기 — **보여 줄 후보를 모을 뿐 판정하지 않는다.** (F8 · D36)
 *
 * 이식된 프로젝트에서 하네스가 막은 것과, 회고 커밋의 `하네스: <관찰>` 줄을 하네스 쪽에서 한 번에 본다.
 * 하네스 OPEN 에는 **쓰지 않는다** — OPEN 은 사람이 확정한다. 후보를 보고 사람이 고른다.
 *
 * 재료는 셋: 차단 기록(`D14`, 전역) · 이식된 프로젝트 목록(`apply-template` 이 덧붙인다) · 회고 커밋.
 * 목록이 깨졌으면 `cannot` — 빈 목록으로 접으면 「피드백이 없다」 로 읽힌다.
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { pass, cannot } from './verdict.mjs';
import { blockLogPath } from './blocklog.mjs';
import { topLevel } from './git.mjs';

/** 등록부 자리 — `HARNESS_PROJECTS` 가 있으면 거기(회귀가 쓴다), 없으면 `~/.claude/harness-projects.json`. */
export const registryPath = () => process.env.HARNESS_PROJECTS || join(homedir(), '.claude', 'harness-projects.json');

/** 경로 비교용 — 절대 경로 · 슬래시 · 소문자(Windows). */
const norm = (p) => resolve(p).replace(/\\/g, '/').toLowerCase();

/**
 * 등록부를 읽는다. 없으면 빈 목록(처음), 깨졌으면 `error`.
 * @returns {{projects:string[]}|{error:string}}
 */
export function readRegistry() {
  const path = registryPath();                                                // 등록부 파일
  if (!existsSync(path)) return { projects: [] };                             // 아직 아무도 등록하지 않았다
  try {
    const j = JSON.parse(readFileSync(path, 'utf8'));                         // 본문
    if (!Array.isArray(j) || j.some((p) => typeof p !== 'string')) return { error: '문자열 배열이 아니다' };   // 모양이 틀렸다
    return { projects: j };
  } catch (e) { return { error: String(e.message || e) }; }                   // 못 읽었거나 JSON 이 깨졌다
}

/** 경로 하나를 등록부에 더한다(이미 있으면 그대로). 깨진 등록부는 덮지 않는다. @returns {{ok:boolean, added?:boolean, reason?:string}} */
export function register(root) {
  const cur = readRegistry();                                                 // 지금 등록부
  if (cur.error) return { ok: false, reason: `등록부가 깨져 있어 덮지 않는다: ${cur.error}` };   // 깨진 것을 덮으면 나머지를 잃는다
  if (cur.projects.some((p) => norm(p) === norm(root))) return { ok: true, added: false };   // 이미 있다
  try {
    mkdirSync(dirname(registryPath()), { recursive: true });                  // 디렉터리
    writeFileSync(registryPath(), `${JSON.stringify([...cur.projects, resolve(root)], null, 2)}\n`, 'utf8');   // 덧붙여 쓴다
    return { ok: true, added: true };
  } catch (e) { return { ok: false, reason: String(e.message || e) }; }
}

/** 회고 커밋들의 `하네스:` 줄. 못 읽으면 `error`. @returns {{notes:{hash:string,date:string,text:string}[]}|{error:string}} */
export function harnessNotes(root) {
  const r = spawnSync('git', ['-C', root, 'log', '--no-color', '--grep=^회고:', '--format=@@%h %ad%n%B', '--date=short'],
    { encoding: 'utf8', windowsHide: true });                                 // 회고 커밋의 메시지 전체
  if (r.error || r.status !== 0) return { error: String(r.error?.message || r.stderr || `종료코드 ${r.status}`).trim() };
  const notes = [];                                                           // 찾은 줄
  for (const chunk of r.stdout.split(/^@@/m).slice(1)) {
    const [head, ...body] = chunk.split('\n');                                // 첫 줄은 「해시 날짜」
    const [hash, date] = head.trim().split(' ');                              // 둘로 나눈다
    for (const line of body) {
      const m = /^하네스:\s*(.+)$/.exec(line.trim());                         // `하네스: <관찰>`
      if (m) notes.push({ hash, date, text: m[1].trim() });                   // 한 줄이 하나의 관찰
    }
  }
  return { notes };
}

/** 차단 기록을 읽어 줄들로. 없으면 빈 목록, 못 읽으면 `error`. */
function readBlocks() {
  const path = blockLogPath();                                                // 전역 기록
  if (!existsSync(path)) return { lines: [] };                                // 막힌 적이 없다
  try {
    const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })   // 깨진 줄은 버린다
      .filter((e) => e && e.cwd && e.at);                                     // 위치와 시각이 있는 줄
    return { lines };
  } catch (e) { return { error: String(e.message || e) }; }
}

/**
 * 프로젝트마다 모은다.
 * @param {{extra?:string[], days?:number}} [opt]  `extra` 는 이번에만 더 볼 경로
 */
export function collect(opt = {}) {
  const reg = readRegistry();                                                 // 등록부
  if (reg.error) return cannot('이식된 프로젝트 목록을 못 읽었다', `${registryPath()} — ${reg.error}`);   // 빈 목록으로 접지 않는다
  const paths = [...new Map([...reg.projects, ...(opt.extra ?? [])].map((p) => [norm(p), resolve(p)])).values()];   // 중복 없이
  const blocks = readBlocks();                                                // 차단 기록
  const since = Date.now() - (opt.days ?? 30) * 86400000;                     // 최근 30일
  const recent = blocks.lines?.filter((e) => Date.parse(e.at) >= since) ?? [];   // 기간 안

  const projects = paths.map((path) => {
    if (!existsSync(path)) return { path, missing: true };                    // 조용히 빼지 않는다
    const root = norm(path);                                                  // 비교용
    const groups = new Map();                                                 // 게이트·이유 → 횟수
    for (const e of recent) {
      const c = norm(e.cwd);                                                  // 막힌 곳
      if (c !== root && !c.startsWith(`${root}/`)) continue;                  // 이 프로젝트 밖
      const key = `${e.gate}\0${e.head}`;                                     // 같은 게이트·같은 이유
      groups.set(key, { gate: e.gate, head: e.head, count: (groups.get(key)?.count ?? 0) + 1 });
    }
    const n = harnessNotes(path);                                             // 회고의 하네스: 줄
    return {
      path, missing: false,
      blocks: blocks.error ? { error: blocks.error } : { groups: [...groups.values()].sort((a, b) => b.count - a.count) },
      notes: n.error ? { error: n.error } : n.notes,
    };
  });

  // 등록되지 않았는데 막힌 곳 — 이식된 프로젝트일 수 있다. 사람이 `--add` 로 채운다.
  const known = paths.map(norm);                                              // 이미 아는 곳
  const unregistered = new Set();                                             // 후보
  for (const e of recent) {
    const c = norm(e.cwd);                                                    // 막힌 곳
    if (known.some((k) => c === k || c.startsWith(`${k}/`))) continue;        // 아는 프로젝트 안
    const top = existsSync(e.cwd) ? topLevel(e.cwd) : null;                   // 저장소 뿌리로 올린다(하위 폴더·워크트리 소음)
    unregistered.add(resolve(top ?? e.cwd));
  }
  return { ...pass('모았다'), projects, unregistered: [...unregistered] };
}
