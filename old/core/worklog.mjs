/**
 * 작업 로그 — 턴마다 무엇을 했나. **판정이 아니라 기록이다.** (F16 · D45)
 *
 * ## 무엇을 남기나
 *
 * 훅이 **관측한 사실만** 남긴다: 요청 원문 · 턴 앞뒤의 코드 상태 · 바뀐 파일 · 생긴 커밋 ·
 * `done.mjs` 의 판정 · 실패한 명령 · 하네스가 막은 것 · 토큰. 에이전트의 자기 평가는 없다.
 *
 * ## 덧붙이기만 한다
 *
 * 한 턴은 사건 여러 줄이고(`start`·`fail`·`block`·`end`·`tokens`), 읽을 때 모은다(`readTurns`).
 * 줄을 고치지 않으므로 동시에 써도 섞이지 않고, 나중에 고친 흔적을 걱정할 일도 없다.
 * Stop 은 한 턴에 여러 번 올 수 있다(다른 훅이 막으면 이어서 돈다) — 마지막 `end` 가 맞다.
 *
 * ## 어디에 두나
 *
 * 모든 워크트리가 함께 쓰는 git 디렉터리의 `harness/log/<세션>.jsonl`. 커밋되지 않고, 워크트리를
 * 지워도 남는다. 판정 기록(`done.jsonl`)은 워크트리마다 따로라 자리가 다르다.
 *
 * ## 못 읽은 값
 *
 * 못 읽은 값은 `null` 이 아니라 `{ unread: 이유 }` 다. 빈 목록이나 0 으로 적으면 「한 일이 없다」 로 읽힌다.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { hostname } from 'node:os';
import { git, gitNameStatus } from './git.mjs';
import { redact } from './secrets.mjs';
import { stateDir, readRuns, worktreeTree, judge } from './done.mjs';
import { blockLogPath } from './blocklog.mjs';
import { turnUsage } from './tokens.mjs';

const MAX_TEXT = 100_000;                                                 // 요청 원문의 상한 — 붙여 넣은 거대한 글 대비
const MAX_COMMAND = 2_000;                                                // 명령 한 줄의 상한
const MAX_FILES = 300;                                                    // 한 턴에 적는 파일 수의 상한 — 전체 수는 따로 적는다

/** 커밋이 하나도 없던 저장소의 기준점. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/** 하네스가 이식된 곳인가 — 이식이 놓는 선언 파일로 안다. 아니면 기록하지 않는다. */
export const isPorted = (root) =>
  ['harness-gates.json', 'harness-budgets.json'].some((n) => existsSync(join(root, '.claude', n)));

/** 로그 디렉터리. 워크트리가 여럿이어도 한 곳이다. */
export function logDir(root) {
  const r = git(root, ['rev-parse', '--git-common-dir']);                 // 워크트리에서도 본체의 .git 을 준다
  if (!r.ok) return { ok: false, reason: r.reason };                      // 자리를 못 찾았다
  return { ok: true, dir: join(resolve(root, r.stdout.trim()), 'harness', 'log') };
}

/** 가리고 자른다. 잘랐으면 잘랐다고 남긴다 — 원문 대조가 조용히 틀리지 않게. */
function clean(text, max) {
  const s = redact(String(text ?? ''));                                   // 비밀값 형식을 먼저 가린다 — 자른 뒤면 형식이 깨져 못 알아본다
  return s.length <= max ? s : `${s.slice(0, max)}…(전체 ${s.length}자)`;
}

const fileOf = (dir, session) => join(dir, `${String(session).replace(/[^A-Za-z0-9_-]/g, '_')}.jsonl`);   // 세션마다 한 파일

/** 한 줄 덧붙인다. 실패는 던진다 — 어댑터가 사람에게 알린다. */
function append(root, session, event) {
  const d = logDir(root);                                                 // 로그 자리
  if (!d.ok) throw new Error(`로그 자리를 찾지 못했다 — ${d.reason}`);
  mkdirSync(d.dir, { recursive: true });                                  // 처음이면 만든다
  const line = { at: new Date().toISOString(), session, machine: hostname(), worktree: basename(root), ...event };   // 공통 칸
  appendFileSync(fileOf(d.dir, session), `${JSON.stringify(line)}\n`, 'utf8');
}

/** jsonl 을 읽는다. 깨진 줄은 버리지 않고 센다. */
function readLines(path) {
  let bad = 0;                                                            // 깨진 줄 수
  const events = [];                                                      // 읽은 사건
  for (const raw of readFileSync(path, 'utf8').split('\n')) {
    if (!raw.trim()) continue;                                            // 빈 줄
    try { events.push(JSON.parse(raw)); } catch { bad += 1; }             // 깨진 줄은 센다
  }
  return { events, bad };
}

/** 이 세션이 지금까지 남긴 사건. 첫 턴이면 비었다. */
function sessionEvents(root, session) {
  const d = logDir(root);                                                 // 로그 자리
  if (!d.ok) throw new Error(`로그 자리를 찾지 못했다 — ${d.reason}`);
  const path = fileOf(d.dir, session);                                    // 이 세션의 파일
  return existsSync(path) ? readLines(path).events : [];
}

/** 지금 코드 상태 — 워킹트리 전체의 해시와 HEAD. */
function snapshot(root) {
  const t = worktreeTree(root);                                           // 추적 안 된 파일까지
  const h = git(root, ['rev-parse', '--verify', '-q', 'HEAD']);           // 커밋이 없으면 실패한다
  const b = git(root, ['symbolic-ref', '-q', '--short', 'HEAD']);         // 분리된 HEAD 면 실패한다
  return {
    tree: t.ok ? t.tree : { unread: t.reason },                           // 못 읽으면 이유
    head: h.ok ? h.stdout.trim() : null,                                  // null 은 「커밋이 없다」
    branch: b.ok ? b.stdout.trim() : null,                                // null 은 「브랜치가 아니다」
  };
}

/** 두 상태 사이에 바뀐 파일. 누가 바꿨는지는 모른다 — 사람이나 다른 세션도 같은 폴더를 고친다. */
function changedFiles(root, from, to) {
  if (typeof from !== 'string' || typeof to !== 'string') {
    return { unread: `코드 상태를 못 읽었다 — ${from?.unread ?? to?.unread ?? '시작 기록이 없다'}` };
  }
  if (from === to) return { total: 0, files: [] };                        // 정말 안 바뀌었다
  const d = gitNameStatus(root, ['diff-tree', '-r', '--name-status', from, to]);   // 한글 경로도 -z 로 안전하다
  if (!d.ok) return { unread: d.reason };
  return { total: d.entries.length, files: d.entries.slice(0, MAX_FILES).map((e) => `${e.status} ${e.path}`) };
}

/** 이 턴에 생긴 커밋. 브랜치를 옮기거나 받아 온 옛 커밋은 날짜로 거른다. */
function newCommits(root, fromHead, toHead, since) {
  if (toHead === null || fromHead === toHead) return [];                  // 커밋이 없거나 그대로다
  const range = fromHead ? `${fromHead}..${toHead}` : toHead;             // 첫 커밋이면 전부
  const r = git(root, ['log', '--format=%H%x09%s', `--since=${since}`, range]);
  if (!r.ok) return { unread: r.reason };
  return r.stdout.split('\n').filter(Boolean).map((l) => {
    const i = l.indexOf('\t');                                            // 해시와 제목의 경계
    return { hash: l.slice(0, i), subject: clean(l.slice(i + 1), 200) };
  });
}

/** 이 턴에 돌린 `done.mjs` 판정. 통과·미달·못 잼을 가른다. */
function judgments(root, since) {
  const s = stateDir(root);                                               // 이 워크트리의 판정 기록
  if (!s.ok) return { unread: s.reason };
  return readRuns(s.dir).filter((r) => r.at >= since)
    .map((r) => ({ feature: r.feature, exit: r.exit, result: judge(r) }));
}

/** git 훅이 막은 것. git 은 세션을 모르므로 차단 기록에서 자리와 시각으로 찾는다. */
function gitBlocks(root, since) {
  const path = blockLogPath();                                            // 전역 차단 기록
  if (!existsSync(path)) return [];                                       // 막힌 적이 없다
  const norm = (p) => resolve(p).replace(/\\/g, '/').toLowerCase();       // Windows 는 대소문자를 안 가린다
  const here = norm(root);                                                // 이 저장소
  try {
    return readLines(path).events
      .filter((e) => e.layer === 'git' && e.at >= since && e.cwd)         // git 계층 · 이 턴 안
      .filter((e) => norm(e.cwd) === here || norm(e.cwd).startsWith(`${here}/`))
      .map((e) => ({ gate: e.gate, kind: e.kind, head: e.head }));
  } catch (error) { return { unread: String(error) }; }
}

/** 턴의 끝에서 본 것을 한 줄로 적는다. */
function writeEnd(root, session, start, turn, status, now, transcript, error) {
  const since = start?.at ?? null;                                        // 시작 기록이 없으면 구간을 모른다
  const unknown = { unread: '턴의 시작 기록이 없다' };                    // 그때 적을 값
  append(root, session, {
    type: 'end', turn, status, ...now,
    ...(error ? { error: clean(error, 500) } : {}),                       // API 오류로 끝난 경우
    changed: changedFiles(root, start?.tree, now.tree),
    commits: since ? newCommits(root, start.head, now.head, since) : unknown,
    judgments: since ? judgments(root, since) : unknown,
    gitBlocks: since ? gitBlocks(root, since) : unknown,
    tokens: turnUsage(transcript, turn, since),                           // 마지막 답이 아직 안 적혔을 수 있다 — 다음 턴이 다시 센다
  });
}

/** 세션 기록에 사람이 멈춘 표시가 있나. 없으면 왜 끝을 못 봤는지 모르는 것이다. */
function wasInterrupted(transcript, turn) {
  try {
    return readLines(transcript).events.some((o) => o.type === 'user' && o.promptId === turn
      && JSON.stringify(o.message?.content ?? '').includes('[Request interrupted by user'));
  } catch { return false; }                                               // 못 읽으면 중단이라고 단정하지 않는다
}

/** 새 요청이 왔다. 끝을 못 본 지난 턴을 먼저 닫는다 — 중단하면 Stop 이 오지 않는다. */
export function startTurn({ root, session, turn, prompt, transcript }) {
  const events = sessionEvents(root, session);                            // 이 세션의 지난 사건
  if (events.some((e) => e.type === 'start' && e.turn === turn)) return;  // 같은 요청이 두 번 왔다
  const now = snapshot(root);                                             // 지난 턴의 끝이자 이 턴의 시작

  const last = events.filter((e) => e.type === 'start').pop();            // 바로 앞 턴
  if (last && !events.some((e) => e.type === 'end' && e.turn === last.turn)) {
    writeEnd(root, session, last, last.turn, wasInterrupted(transcript, last.turn) ? '중단됨' : '끝을 못 봄', now, transcript);
  } else if (last) {
    append(root, session, { type: 'tokens', turn: last.turn, tokens: turnUsage(transcript, last.turn, last.at) });   // 이제 마지막 답까지 적혔다
  }

  append(root, session, { type: 'start', turn, prompt: clean(prompt, MAX_TEXT), ...now });
}

/** 턴이 끝났다(Stop · StopFailure). */
export function endTurn({ root, session, turn, transcript, status = '끝남', error }) {
  const start = sessionEvents(root, session).filter((e) => e.type === 'start' && e.turn === turn).pop();   // 이 턴의 시작
  writeEnd(root, session, start, turn, status, snapshot(root), transcript, error);
}

/** 실패한 명령. 종료 코드는 오류 글 첫 줄의 `Exit code N` 이다 — 없으면 못 읽은 것이다. */
export function recordFail({ root, session, turn, command, error, interrupted, agent }) {
  const code = /^Exit code (\d+)/.exec(String(error ?? ''))?.[1];         // 숫자 칸은 따로 오지 않는다
  append(root, session, {
    type: 'fail', turn, command: clean(command, MAX_COMMAND),
    exit: code === undefined ? { unread: '종료 코드가 없다' } : Number(code),
    error: clean(error, 500),
    ...(interrupted ? { interrupted: true } : {}),                        // 사람이 멈춘 명령
    ...(agent ? { agent } : {}),                                          // 서브에이전트가 돌린 명령
  });
}

/** 하네스가 막은 것 — 무엇을 하려다 막혔는지까지. 이식된 저장소에서만 남긴다. */
export function recordBlock({ root, session, turn, gate, kind, head, target }) {
  append(root, session, { type: 'block', turn, gate, kind, head: clean(head, 200), target: clean(target, MAX_COMMAND) });
}

/**
 * 로그를 턴으로 모은다. 시작 시각 순서.
 * @returns {{cannot:string}|{turns:object[], bad:number, files:number}}
 */
export function readTurns(root) {
  const d = logDir(root);                                                 // 로그 자리
  if (!d.ok) return { cannot: d.reason };
  if (!existsSync(d.dir)) return { turns: [], bad: 0, files: 0 };         // 아직 한 번도 안 남겼다
  const turns = new Map();                                                // 세션+턴 → 모은 것
  let bad = 0;                                                            // 깨진 줄
  let files = 0;                                                          // 읽은 세션 수

  for (const name of readdirSync(d.dir).filter((n) => n.endsWith('.jsonl'))) {
    let r;                                                                // 이 세션의 사건
    try { r = readLines(join(d.dir, name)); } catch (error) { return { cannot: `${name} 을 못 읽었다 — ${error}` }; }
    bad += r.bad; files += 1;
    for (const e of r.events) {
      const key = `${e.session}\0${e.turn}`;                              // 턴의 이름
      if (!turns.has(key)) turns.set(key, { session: e.session, turn: e.turn, at: e.at, fails: [], blocks: [] });
      const t = turns.get(key);                                           // 모으는 중인 턴
      if (e.type === 'start') { t.start = e; t.at = e.at; }
      else if (e.type === 'end') { t.end = e; t.tokens = { ...e.tokens, partial: true }; }   // 마지막 끝이 맞다
      else if (e.type === 'tokens') t.tokens = e.tokens;                  // 다시 센 값이 맞다
      else if (e.type === 'fail') t.fails.push(e);
      else if (e.type === 'block') t.blocks.push(e);
    }
  }
  return { turns: [...turns.values()].sort((a, b) => (a.at < b.at ? -1 : 1)), bad, files };
}

/** 그 파일이 바뀐 턴. 저장소 기준 경로로, 폴더를 주면 그 아래 전부. */
export function turnsForFile(turns, path) {
  const want = path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');   // 표기를 맞춘다
  return turns.filter((t) => (t.end?.changed?.files ?? []).some((f) => {
    const p = f.slice(f.indexOf(' ') + 1);                                // 상태 글자를 뗀다
    return p === want || p.startsWith(`${want}/`);
  }));
}

/** 그 커밋이 생긴 턴. 짧은 해시도 받는다. */
export const turnsForCommit = (turns, hash) => turns.filter((t) =>
  Array.isArray(t.end?.commits) && t.end.commits.some((c) => c.hash.startsWith(hash.toLowerCase())));

/** 훅이 부르는 자리에서 저장소 뿌리를 찾는다. 「저장소가 아니다」 와 「git 이 답하지 않는다」 를 가른다. */
export function findRoot(cwd) {
  const r = git(cwd, ['rev-parse', '--show-toplevel']);                   // git 에게 묻는다
  if (r.ok) return { root: r.stdout.trim() };
  for (let d = resolve(cwd); ; d = dirname(d)) {                          // 위로 올라가며
    if (existsSync(join(d, '.git'))) return { unread: r.reason };         // 저장소인데 git 이 답하지 않았다
    if (dirname(d) === d) return { none: true };                          // 정말 저장소가 아니다
  }
}

export { EMPTY_TREE };
