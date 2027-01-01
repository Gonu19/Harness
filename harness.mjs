#!/usr/bin/env node
/**
 * 하네스 명령. Claude Code가 이미 남기는 세션 기록을 읽어서 보여 준다.
 *
 *   node harness.mjs status      지금 무슨 작업을 하는지, 에이전트마다 무엇을 하는지 보여 준다
 *   node harness.mjs token       작업마다 토큰을 얼마나 썼는지 보여 준다
 *   node harness.mjs token 007   지금 턴을 로그 007의 작업으로 치고 토큰을 적는다
 *
 * 훅을 쓰지 않는다. 실행할 때만 읽고, 고치는 파일은 log/ 안의 "토큰" 칸뿐이다.
 * 못 읽은 것은 0이나 빈칸으로 두지 않고 못 읽었다고 말한다.
 */
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { codexSession, codexSessions, codexTokens } from './codex-sessions.mjs';

const SESSIONS = process.env.HARNESS_SESSIONS ?? join(homedir(), '.claude', 'projects');   // 세션 기록이 있는 곳
const QUIET_MS = 5 * 60_000;                                                               // 이만큼 조용하면 멈췄을 수도 있다고 말한다
const DAY_MS = 24 * 60 * 60_000;                                                           // status는 하루 안에 움직인 세션만 본다
const RECORD = /(?:^|[^\w])(?:decision|log|reference|understanding)[\\/]+\d{3}-|PRD\.md|CLAUDE\.md/;   // 하네스 기록의 경로인가

const stop = (message) => { console.error(message); process.exit(1); };

// ---------------------------------------------------------------- 세션 기록 읽기

/** jsonl 파일을 읽는다. 쓰는 중이라 덜 적힌 마지막 줄은 건너뛴다. */
function readLines(path) {
  return readFileSync(path, 'utf8').split('\n').flatMap((line) => {
    try { return line.trim() ? [JSON.parse(line)] : []; } catch { return []; }
  });
}

/** 폴더 하나의 세션 기록 자리. Claude Code는 경로의 글자와 숫자가 아닌 것을 모두 -로 바꿔 이름을 짓는다. */
const sessionDir = (folder) => join(SESSIONS, resolve(folder).replace(/[^A-Za-z0-9]/g, '-'));

const blocks = (line) => (Array.isArray(line.message?.content) ? line.message.content : []);
const textOf = (line) => (typeof line.message?.content === 'string'
  ? line.message.content
  : blocks(line).filter((b) => b.type === 'text').map((b) => b.text).join('\n'));

/** 세션을 턴으로 나눈다. 턴은 사람의 요청 하나와 그 뒤에 AI가 한 일 전부이다. */
function readTurns(path) {
  const turns = new Map();
  let turn = null;
  for (const line of readLines(path)) {
    if (line.type === 'user' && line.promptId) {
      if (!turns.has(line.promptId)) turns.set(line.promptId, { id: line.promptId, at: line.timestamp, prompt: textOf(line), lines: [] });
      turn = turns.get(line.promptId);
    }
    if (turn && (line.type === 'user' || line.type === 'assistant')) turn.lines.push(line);
  }
  return [...turns.values()];
}

/** 세션이 일을 맡긴 에이전트들. */
function readAgents(dir, session) {
  const folder = join(dir, session, 'subagents');
  if (!existsSync(folder)) return [];
  return readdirSync(folder).filter((name) => name.endsWith('.jsonl')).map((name) => {
    const path = join(folder, name);
    const metaPath = path.replace(/\.jsonl$/, '.meta.json');
    let meta = {};
    try { meta = JSON.parse(readFileSync(metaPath, 'utf8')); } catch { /* 설명이 없으면 이름 없이 보여 준다 */ }
    const lines = readLines(path);
    return { meta, lines, turn: lines.find((l) => l.promptId)?.promptId, movedAt: statSync(path).mtimeMs };
  });
}

// ---------------------------------------------------------------- 턴 상태

/** AI가 세운 계획에서 지금 하는 단계를 찾는다. */
function currentStep(lines) {
  let items = [];
  for (const { name, input } of lines.flatMap(blocks).filter((b) => b.type === 'tool_use')) {
    if (name === 'TodoWrite') items = (input.todos ?? []).map((t) => ({ ...t }));
    if (!name.endsWith('update_plan')) continue;
    if (input.items) items = input.items.map((t) => ({ ...t }));
    if (input.advance) {
      const now = items.findIndex((t) => t.status === 'in_progress');
      if (now >= 0) items[now].status = 'completed';
      const next = items.find((t) => t.status === 'pending');
      if (next) next.status = 'in_progress';
    }
    for (const n of input.done ?? []) if (items[n - 1]) items[n - 1].status = 'completed';
    if (input.start && items[input.start - 1]) items[input.start - 1].status = 'in_progress';
  }
  return items.find((t) => t.status === 'in_progress')?.content;
}

/** 진행 중인지, 끝났는지, 사람의 답을 기다리는지. */
function stateOf(lines, movedAt) {
  const last = lines.filter((l) => l.type === 'user' || l.type === 'assistant').pop();
  if (!last) return '아직 시작하지 않음';
  if (last.type === 'user' && textOf(last).startsWith('[Request interrupted by user')) return '사람이 멈춤';
  if (last.type === 'assistant' && last.message.stop_reason === 'end_turn') return '끝남';

  // 결과가 아직 안 온 도구를 찾는다. 사람에게 묻는 도구이면 답을 기다리는 것이다.
  const answered = new Set(lines.flatMap(blocks).filter((b) => b.type === 'tool_result').map((b) => b.tool_use_id));
  const waiting = lines.flatMap(blocks).filter((b) => b.type === 'tool_use' && !answered.has(b.id));
  if (waiting.some((b) => /^(AskUserQuestion|ExitPlanMode)$/.test(b.name))) return '사람의 답을 기다림';

  const quiet = Date.now() - movedAt;
  if (quiet > QUIET_MS) return `${Math.floor(quiet / 60_000)}분째 조용함 (오래 걸리는 명령이거나, 허락을 기다리거나, 꺼졌을 수 있음)`;
  return '진행 중';
}

const oneLine = (text, max = 80) => {
  const line = String(text ?? '').trim().split('\n')[0];
  return line.length > max ? `${line.slice(0, max)}…` : line;
};
const clock = (time) => new Date(time).toLocaleString('sv-SE').slice(0, 16);

/** 이 저장소의 폴더들. git worktree로 나눈 폴더도 같은 저장소의 작업이라 함께 본다. */
function folders(root) {
  try {
    return execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice(9));
  } catch { return [root]; }                                                               // git 저장소가 아니면 이 폴더만 본다
}

function status(root) {
  let shown = 0;
  for (const folder of folders(root)) {
    const dir = sessionDir(folder);
    if (!existsSync(dir)) continue;
    const sessions = readdirSync(dir).filter((n) => n.endsWith('.jsonl'))
      .map((n) => ({ id: n.slice(0, -6), path: join(dir, n), movedAt: statSync(join(dir, n)).mtimeMs }))
      .filter((s) => Date.now() - s.movedAt < DAY_MS)
      .sort((a, b) => b.movedAt - a.movedAt);

    for (const session of sessions) {
      const turn = readTurns(session.path).pop();
      if (!turn) continue;                                                                 // 요청이 없는 세션
      shown += 1;
      const state = stateOf(turn.lines, session.movedAt);
      console.log(`\n${folder}  (세션 ${session.id.slice(0, 8)})`);
      console.log(`  요청      ${oneLine(turn.prompt) || '글 없는 요청'}`);
      console.log(`  상태      ${state === '끝남' ? '끝남, 사람의 다음 말을 기다림' : state}`);
      const step = state === '끝남' ? null : currentStep(turn.lines);
      if (step) console.log(`  하는 일   ${step}`);
      console.log(`  시각      ${clock(turn.at)} 시작, ${clock(session.movedAt)} 마지막 움직임`);

      // 이번 턴의 에이전트와, 전에 맡겼는데 아직 안 끝난 에이전트를 보여 준다.
      const agents = readAgents(dir, session.id)
        .map((a) => ({ ...a, state: a.meta.finished ? '끝남' : stateOf(a.lines, a.movedAt) }))
        .filter((a) => a.turn === turn.id || a.state !== '끝남');
      for (const a of agents) console.log(`  에이전트  ${a.meta.description ?? '설명 없음'} / ${a.state}`);
      if (agents.length === 0) console.log('  에이전트  없음');
    }
  }
  for (const session of codexSessions(folders(root), Date.now() - DAY_MS)) {
    const turn = session.turns.at(-1);
    if (!turn) continue;
    shown += 1;
    const quiet = Date.now() - session.movedAt;
    const state = turn.state === '진행 중' && quiet > QUIET_MS
      ? `${Math.floor(quiet / 60_000)}분째 조용함 (오래 걸리는 명령이거나, 허락을 기다리거나, 꺼졌을 수 있음)`
      : turn.state;
    console.log(`\n${session.cwd}  (Codex 세션 ${session.id.slice(0, 8)})`);
    console.log(`  요청      ${oneLine(turn.prompt) || '글 없는 요청'}`);
    console.log(`  상태      ${state === '끝남' ? '끝남, 사람의 다음 말을 기다림' : state}`);
    if (state !== '끝남' && turn.step) console.log(`  하는 일   ${turn.step}`);
    console.log(`  시각      ${clock(turn.at)} 시작, ${clock(session.movedAt)} 마지막 움직임`);
    console.log('  에이전트  Codex 세션에서는 확인하지 않음');
  }
  if (shown === 0) stop(`하루 안에 움직인 세션을 찾지 못했다: ${root}`);

  const open = readLogs(root).filter((l) => l.state.includes('진행 중'));
  console.log(`\n진행 중인 로그: ${open.length ? open.map((l) => `${l.number} ${l.title}`).join(', ') : '없음'}`);
}

// ---------------------------------------------------------------- 토큰

/** 토큰 합계. 같은 답이 여러 줄로 나뉘어 적히기에 답 번호마다 한 번만 센다. */
function countTokens(lines) {
  const total = { fresh: 0, again: 0, wrote: 0, record: 0 };
  const answers = new Map();
  for (const line of lines) {
    if (line.type !== 'assistant' || !line.message?.usage) continue;
    if (!answers.has(line.message.id)) answers.set(line.message.id, { usage: line.message.usage, parts: [] });
    answers.get(line.message.id).parts.push(...blocks(line));
  }
  for (const { usage, parts } of answers.values()) {
    const wrote = usage.output_tokens ?? 0;
    total.fresh += (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);   // 처음 읽은 것
    total.again += usage.cache_read_input_tokens ?? 0;                                     // 앞에서 읽은 것을 다시 읽은 것
    total.wrote += wrote;

    // 하네스 기록에 쓴 양은 따로 주지 않는다. 답의 글자 중 기록을 다룬 글자의 비율로 어림한다.
    const size = (b) => (b.type === 'tool_use' ? JSON.stringify(b.input ?? {}) : b.text ?? b.thinking ?? '').length;
    // 파일을 쓰는 도구는 경로만 본다. 코드 안에 PRD.md라는 글자가 있다고 기록으로 세지 않기 위해서이다.
    const target = (b) => String(b.input?.file_path ?? b.input?.command ?? '');
    const all = parts.reduce((n, b) => n + size(b), 0);
    const record = parts.filter((b) => b.type === 'tool_use' && RECORD.test(target(b))).reduce((n, b) => n + size(b), 0);
    if (all > 0) total.record += wrote * (record / all);
  }
  return total;
}

/** log/의 파일들. 번호순이다. */
function readLogs(root) {
  const dir = join(root, 'log');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((n) => /^\d{3}-.*\.md$/.test(n)).sort().map((name) => {
    const path = join(dir, name);
    const text = readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
    const rows = text.split('\n').filter((l) => l.trim());
    return {
      path, text, number: name.slice(0, 3),
      title: (rows[0] ?? '').replace(/^#\s*\d+\.\s*/, ''),
      state: (rows[1] ?? '').split(', ').slice(1).join(', ') || '적히지 않음',             // "날짜, 끝남"에서 날짜를 뺀 것
      turns: (/<!-- 턴: (.*?) -->/.exec(text)?.[1] ?? '').split(' ').filter(Boolean),      // "세션/턴" 목록
      saved: /^새로 읽음 .*$/m.exec(text)?.[0],                                            // 전에 적어 둔 합계
    };
  });
}

/** 한 작업에 든 턴들의 토큰을 더한다. 세션 기록이 하나라도 없으면 세지 않는다. */
function tokensOf(root, turns, cache) {
  const total = { fresh: 0, again: 0, wrote: 0, record: 0 };
  for (const key of turns) {
    const [session, id] = key.split('/');
    if (!cache.has(session)) {
      const dir = folders(root).map(sessionDir).find((d) => existsSync(join(d, `${session}.jsonl`)));
      cache.set(session, dir
        ? { turns: readTurns(join(dir, `${session}.jsonl`)), agents: readAgents(dir, session) }
        : { codex: codexSession(folders(root), session) });
    }
    const record = cache.get(session);
    if (record?.codex) {
      const part = codexTokens(record.codex.turns.find((turn) => turn.id === id));
      if (!part) return null;
      for (const k of ['fresh', 'again', 'wrote']) total[k] += part[k];
      total.record = null;
      continue;
    }
    const turn = record?.turns?.find((t) => t.id === id);
    if (!turn) return null;
    for (const lines of [turn.lines, ...record.agents.filter((a) => a.turn === id).map((a) => a.lines)]) {
      const part = countTokens(lines);
      for (const k in total) if (total[k] !== null) total[k] += part[k];
    }
  }
  return total;
}

const short = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(Math.round(n)));

/** 로그의 "토큰" 칸을 고친다. 다른 칸은 건드리지 않는다. */
function saveTokens(log, turns, sum) {
  const body = `## 토큰\n\n새로 읽음 ${short(sum.fresh)}, 다시 읽음 ${short(sum.again)}, 씀 ${short(sum.wrote)} (턴 ${turns.length}개)\n\n`
    + `${sum.record === null ? '쓴 것 중 하네스 기록에 쓴 양은 확인할 수 없음' : `쓴 것 중 하네스 기록에 약 ${short(sum.record)}`}\n\n<!-- 턴: ${turns.join(' ')} -->\n`;
  const at = log.text.search(/^## 토큰$/m);
  const next = at < 0 ? -1 : log.text.slice(at + 1).search(/^## /m);                      // 토큰 뒤에 다른 칸이 있으면 남긴다
  const text = at < 0
    ? `${log.text.trimEnd()}\n\n${body}`
    : log.text.slice(0, at) + body + (next < 0 ? '' : `\n${log.text.slice(at + 1 + next)}`);
  if (text !== log.text) writeFileSync(log.path, text);
}

function token(root, number) {
  let logs = readLogs(root);
  if (logs.length === 0) stop(`로그가 없다: ${join(root, 'log')}`);

  // 번호를 주면 지금 턴을 그 작업에 더한다.
  if (number !== undefined) {
    const log = logs.find((l) => l.number === number);
    if (!log) stop(`로그 ${number}을 찾지 못했다. 세 자리 번호로 적는다.`);
    const claudeSession = process.env.CLAUDE_CODE_SESSION_ID;
    const session = claudeSession || process.env.CODEX_THREAD_ID || process.env.CODEX_SESSION_ID;
    if (!session) stop('지금 세션을 알 수 없다. 번호를 주는 것은 Claude Code 또는 Codex 안에서만 된다.');
    const dir = folders(root).map(sessionDir).find((d) => existsSync(join(d, `${session}.jsonl`)));
    const turn = claudeSession
      ? dir && readTurns(join(dir, `${session}.jsonl`)).pop()
      : codexSession(folders(root), session)?.turns.at(-1);
    if (!turn) stop('지금 턴을 세션 기록에서 찾지 못했다.');
    const key = `${session}/${turn.id}`;
    if (!log.turns.includes(key)) log.turns.push(key);
  }

  // 모든 로그를 다시 센다. 지난번에는 적는 중이던 턴의 나머지가 이때 채워진다.
  const cache = new Map();
  const rows = [['번호', '새로 읽음', '다시 읽음', '씀', '기록에 씀', '상태', '작업']];
  let lost = 0;
  for (const log of logs) {
    const sum = log.turns.length ? tokensOf(root, log.turns, cache) : null;
    if (sum) saveTokens(log, log.turns, sum);
    if (log.turns.length && !sum) lost += 1;
    const cells = sum ? [sum.fresh, sum.again, sum.wrote, sum.record].map((value) => value === null ? '?' : short(value)) : ['?', '?', '?', '?'];
    rows.push([log.number, ...cells, log.state, log.title]);
    if (!sum) rows.at(-1)[6] += log.saved ? ` (전에 적은 값: ${log.saved})` : ' (어느 턴인지 적히지 않음)';
  }

  // 한글은 두 칸을 차지하므로 너비를 따로 센다.
  const width = (s) => [...s].reduce((n, c) => n + (c.charCodeAt(0) > 0x2e7f ? 2 : 1), 0);
  const wide = rows[0].map((_, i) => Math.max(...rows.map((r) => width(r[i]))));
  for (const r of rows) console.log(r.map((c, i) => c + ' '.repeat(wide[i] - width(c))).join('  ').trimEnd());
  if (lost) console.log(`\n세션 기록이 지워져 다시 세지 못한 로그가 ${lost}개 있다. 로그에 적어 둔 값은 그대로 두었다.`);
}

// ---------------------------------------------------------------- Codex 세션 전체 토큰

async function usage(root, args) {
  const watch = args.includes('--watch');
  const ids = args.filter((arg) => arg !== '--watch');
  if (ids.length > 1 || ids.some((arg) => arg.startsWith('-'))) stop('쓰는 법: node harness.mjs usage [세션 ID] [--watch]');
  const paths = folders(root);
  const id = ids[0] || process.env.CODEX_THREAD_ID || process.env.CODEX_SESSION_ID;
  const session = id ? codexSession(paths, id) : codexSessions(paths, Date.now() - DAY_MS).find((record) => record.threadUsage);
  if (!session) stop('현재 프로젝트의 Codex 세션을 찾지 못했다. 세션 ID를 지정한다.');
  const number = new Intl.NumberFormat('ko-KR');
  const fmt = (value) => number.format(value);
  let previous = '';
  do {
    const current = codexSession(paths, session.id);
    const u = current?.threadUsage;
    if (!u) stop('세션의 누적 토큰 기록을 찾지 못했다.');
    const values = [u.input_tokens, u.cached_input_tokens, u.output_tokens, u.total_tokens];
    if (!values.every((v) => Number.isSafeInteger(v) && v >= 0) || u.cached_input_tokens > u.input_tokens) {
      stop('세션 누적 토큰 기록의 형식을 확인할 수 없다.');
    }
    const signature = JSON.stringify([u, current.responseCount, current.unidentifiedResponses]);
    if (signature !== previous) {
      const fresh = u.input_tokens - u.cached_input_tokens;
      const cachedPct = u.input_tokens ? (100 * u.cached_input_tokens / u.input_tokens).toFixed(2) : '0.00';
      const highest = current.turns.filter((turn) => Number.isSafeInteger(turn.usage?.total_tokens))
        .reduce((max, turn) => Math.max(max, turn.usage.total_tokens), 0);
      const reasoning = Number.isSafeInteger(u.reasoning_output_tokens) && u.reasoning_output_tokens >= 0 && u.reasoning_output_tokens <= u.output_tokens;
      console.log(`\n${clock(current.movedAt)} | Codex 세션 ${current.id}`);
      console.log(`모델 응답 기록: ${fmt(current.responseCount)}개${current.unidentifiedResponses ? ` (식별자 없는 기록 ${fmt(current.unidentifiedResponses)}개 별도)` : ''}`);
      console.log(`입력 전체: ${fmt(u.input_tokens)} | 캐시 입력: ${fmt(u.cached_input_tokens)} (${cachedPct}%) | 새 입력: ${fmt(fresh)}`);
      console.log(`출력 전체: ${fmt(u.output_tokens)}${reasoning ? ` (추론 출력 ${fmt(u.reasoning_output_tokens)} 포함)` : ''}`);
      console.log(`기록상 총 토큰: ${fmt(u.total_tokens)} | 새 입력+출력: ${fmt(fresh + u.output_tokens)}`);
      if (highest) console.log(`가장 큰 턴: ${fmt(highest)} 토큰`);
      console.log('토큰 기록이며 구독 한도 소비율이나 청구액과 동일하지 않다.');
      previous = signature;
    }
    if (watch) await delay(10000);
  } while (watch);
}

// ---------------------------------------------------------------- 실행

const [command, argument, ...extra] = process.argv.slice(2);
const root = process.cwd();
if (command === 'status' && argument === undefined) status(root);
else if (command === 'token' && extra.length === 0) token(root, argument);
else if (command === 'usage') await usage(root, [argument, ...extra].filter(Boolean));
else stop('쓰는 법: node harness.mjs status | token | token 007 | usage [세션 ID] [--watch]');
