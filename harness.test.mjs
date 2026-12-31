/**
 * harness.mjs 시험. 가짜 세션 기록을 임시 폴더에 만들어 놓고 명령을 실제로 실행한다.
 *
 *   node --test harness.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HARNESS = join(import.meta.dirname, 'harness.mjs');

// 세션 기록의 줄을 만드는 도구들
const ask = (promptId, content) => ({ type: 'user', promptId, timestamp: '2026-12-26T00:00:00Z', message: { content } });
const say = (id, content, stop_reason = 'tool_use', usage = { input_tokens: 0, output_tokens: 0 }) =>
  ({ type: 'assistant', message: { id, content, stop_reason, usage } });
const use = (id, name, input = {}) => ({ type: 'tool_use', id, name, input });
const result = (promptId, id) => ask(promptId, [{ type: 'tool_result', tool_use_id: id, content: 'ok' }]);
const use100 = { input_tokens: 10, cache_creation_input_tokens: 90, cache_read_input_tokens: 1000, output_tokens: 50 };

/** 시험용 프로젝트. 세션 s1의 기록과 에이전트, 로그를 넣는다. */
function project({ lines = [], agents = [], logs = {}, quiet = 0 }) {
  const box = mkdtempSync(join(tmpdir(), 'harness-'));
  const root = join(box, 'project');
  const sessions = join(box, 'sessions');
  const dir = join(sessions, root.replace(/[^A-Za-z0-9]/g, '-'));
  mkdirSync(join(dir, 's1', 'subagents'), { recursive: true });
  mkdirSync(join(root, 'log'), { recursive: true });
  const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join('\n');
  const path = join(dir, 's1.jsonl');
  writeFileSync(path, jsonl(lines));
  if (quiet) { const at = new Date(Date.now() - quiet); utimesSync(path, at, at); }
  agents.forEach((a, i) => {
    writeFileSync(join(dir, 's1', 'subagents', `agent-${i}.jsonl`), jsonl(a.lines));
    writeFileSync(join(dir, 's1', 'subagents', `agent-${i}.meta.json`), JSON.stringify(a.meta));
  });
  for (const [name, text] of Object.entries(logs)) writeFileSync(join(root, 'log', name), text);
  const run = (args, env = {}) => spawnSync(process.execPath, [HARNESS, ...args], {
    cwd: root, encoding: 'utf8', env: { ...process.env, HARNESS_SESSIONS: sessions, HARNESS_CODEX_SESSIONS: join(box, 'codex-sessions'), CLAUDE_CODE_SESSION_ID: 's1', CODEX_THREAD_ID: '', CODEX_SESSION_ID: '', ...env },
  });
  return { run, log: (name) => readFileSync(join(root, 'log', name), 'utf8') };
}

const LOG = '# 001. 화면을 만들었다\n\n2026-12-26, 끝남\n\n## 결과\n\n됐다\n';

// ---------------------------------------------------------------- 턴 상태

test('마지막 요청과 계획에서 지금 하는 단계를 보여 준다', () => {
  const p = project({ lines: [
    ask('t1', '예전 요청'), say('m1', [{ type: 'text', text: '끝' }], 'end_turn'),
    ask('t2', '로그인 만들어'),
    say('m2', [use('a', 'mcp__ccd_turn__update_plan', { items: [{ content: '조사', status: 'in_progress' }, { content: '화면 작성', status: 'pending' }] })]),
    result('t2', 'a'), say('m3', [use('b', 'mcp__ccd_turn__update_plan', { advance: true })]), result('t2', 'b'),
  ] });
  const out = p.run(['status']).stdout;
  assert.match(out, /요청 +로그인 만들어/);
  assert.match(out, /상태 +진행 중/);
  assert.match(out, /하는 일 +화면 작성/);
  assert.doesNotMatch(out, /예전 요청/);
});

test('답을 마쳤으면 끝남이라고 한다', () => {
  const p = project({ lines: [ask('t1', '해 줘'), say('m1', [{ type: 'text', text: '끝' }], 'end_turn')] });
  assert.match(p.run(['status']).stdout, /상태 +끝남/);
});

test('사람에게 물어 놓고 답이 없으면 답을 기다린다고 한다', () => {
  const p = project({ lines: [ask('t1', '해 줘'), say('m1', [use('q', 'AskUserQuestion')])] });
  assert.match(p.run(['status']).stdout, /사람의 답을 기다림/);
});

test('답을 받았으면 더는 기다린다고 하지 않는다', () => {
  const p = project({ lines: [ask('t1', '해 줘'), say('m1', [use('q', 'AskUserQuestion')]), result('t1', 'q')] });
  assert.match(p.run(['status']).stdout, /상태 +진행 중/);
});

test('사람이 멈춘 턴과 오래 조용한 턴을 진행 중이라고 하지 않는다', () => {
  const stopped = project({ lines: [ask('t1', '해 줘'), ask('t1', [{ type: 'text', text: '[Request interrupted by user]' }])] });
  assert.match(stopped.run(['status']).stdout, /사람이 멈춤/);
  const quiet = project({ quiet: 10 * 60_000, lines: [ask('t1', '해 줘'), say('m1', [use('a', 'Bash')])] });
  assert.match(quiet.run(['status']).stdout, /10분째 조용함/);
});

test('에이전트마다 하는 일과 상태를 보여 준다', () => {
  const p = project({
    lines: [ask('t1', '해 줘'), say('m1', [use('a', 'Agent')])],
    agents: [
      { meta: { description: '방식 비교', finished: true }, lines: [ask('t1', '비교')] },
      { meta: { description: '코드 검토' }, lines: [ask('t1', '검토'), say('x', [use('r', 'Read')])] },
      { meta: { description: '지난 일', finished: true }, lines: [ask('t0', '옛날')] },
    ],
  });
  const out = p.run(['status']).stdout;
  assert.match(out, /방식 비교 \/ 끝남/);
  assert.match(out, /코드 검토 \/ 진행 중/);
  assert.doesNotMatch(out, /지난 일/);
});

test('세션이 없으면 없다고 하고 실패로 끝난다', () => {
  const r = project({}).run(['status']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /찾지 못했다/);
});

// ---------------------------------------------------------------- 토큰

test('같은 답은 한 번만 세고 에이전트가 쓴 것도 더한다', () => {
  const p = project({
    lines: [ask('t1', '해 줘'), say('m1', [{ type: 'text', text: '가' }], null, use100), say('m1', [use('a', 'Bash')], 'tool_use', use100)],
    agents: [{ meta: {}, lines: [ask('t1', '조사'), say('x1', [], 'end_turn', use100)] }],
    logs: { '001-화면.md': LOG },
  });
  assert.equal(p.run(['token', '001']).status, 0);
  assert.match(p.log('001-화면.md'), /새로 읽음 200, 다시 읽음 2\.0k, 씀 100 \(턴 1개\)/);
});

test('하네스 기록에 쓴 양을 따로 센다', () => {
  const only = (path) => {
    const p = project({ lines: [ask('t1', '해 줘'), say('m1', [use('a', 'Write', { file_path: path, content: 'PRD.md' })], 'tool_use', use100)], logs: { '001-화면.md': LOG } });
    p.run(['token', '001']);
    return p.log('001-화면.md');
  };
  assert.match(only('C:\\p\\decision\\001-a.md'), /하네스 기록에 약 50/);
  assert.match(only('C:\\p\\reference\\001-a.md'), /하네스 기록에 약 50/);
  assert.match(only('C:\\p\\src\\catalog\\a.js'), /하네스 기록에 약 0/);
});

test('다른 칸은 그대로 두고, 다시 실행해도 턴이 겹치지 않는다', () => {
  const text = `${LOG}\n## 토큰\n\n옛 값\n\n## 문제\n\n없음\n`;
  const p = project({ lines: [ask('t1', '해 줘'), say('m1', [], 'end_turn', use100)], logs: { '001-화면.md': text } });
  p.run(['token', '001']);
  const once = p.log('001-화면.md');
  p.run(['token', '001']);
  assert.equal(p.log('001-화면.md'), once);
  assert.match(once, /## 결과\n\n됐다\n/);
  assert.match(once, /## 문제\n\n없음\n$/);
  assert.doesNotMatch(once, /옛 값/);
});

test('세션 기록이 지워졌으면 적어 둔 값을 지우지 않고 못 셌다고 말한다', () => {
  const text = `${LOG}\n## 토큰\n\n새로 읽음 5.0k, 다시 읽음 1.0M, 씀 2.0k (턴 1개)\n\n<!-- 턴: 없는세션/t9 -->\n`;
  const p = project({ lines: [ask('t1', '해 줘')], logs: { '001-화면.md': text } });
  const r = p.run(['token']);
  assert.equal(p.log('001-화면.md'), text);
  assert.match(r.stdout, /다시 세지 못한 로그가 1개/);
  assert.match(r.stdout, /전에 적은 값: 새로 읽음 5\.0k/);
});

test('없는 번호, 모르는 세션, 잘못된 명령은 실패로 끝난다', () => {
  const p = project({ lines: [ask('t1', '해 줘')], logs: { '001-화면.md': LOG } });
  assert.equal(p.run(['token', '009']).status, 1);
  assert.equal(p.run(['token', '001'], { CLAUDE_CODE_SESSION_ID: '' }).status, 1);
  assert.equal(p.run(['tokens']).status, 1);
  assert.equal(p.log('001-화면.md'), LOG);
});
