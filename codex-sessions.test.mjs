import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const harness = join(import.meta.dirname, 'harness.mjs');
const timestamp = '2026-12-31T10:00:00Z';
const row = (type, payload) => ({ type, payload, timestamp });
const event = (type, payload) => row('event_msg', { type, ...payload });
const user = (text) => row('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
const usage = (input, cached, output) => row('token_usage_record', {
  turn_id: 'turn1', turn_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output },
});

function fixture({ events, initialLog } = {}) {
  const box = mkdtempSync(join(tmpdir(), 'harness-codex-'));
  const project = join(box, 'project');
  const sessions = join(box, 'sessions');
  const date = join(sessions, '2026', '12', '31');
  const log = join(project, 'log', '001-시험.md');
  mkdirSync(date, { recursive: true });
  mkdirSync(join(project, 'log'), { recursive: true });
  writeFileSync(log, initialLog ?? '# 001. 시험\n\n2026-12-31, 진행 중\n');
  const rollout = join(date, 'rollout-2026-12-31T10-00-00-session1.jsonl');
  writeFileSync(rollout, [
    row('session_meta', { id: 'session1', cwd: project }),
    event('task_started', { turn_id: 'turn1' }),
    user('# AGENTS.md instructions\n규칙'),
    user('사람의 실제 요청'),
    ...(events ?? []),
  ].map((line) => JSON.stringify(line)).join('\n') + '\n{');
  const options = {
    cwd: project, encoding: 'utf8', env: { ...process.env, HARNESS_SESSIONS: join(box, 'claude'),
      HARNESS_CODEX_SESSIONS: sessions, CLAUDE_CODE_SESSION_ID: '', CODEX_THREAD_ID: 'session1', CODEX_SESSION_ID: '' },
  };
  const run = (...args) => spawnSync(process.execPath, [harness, ...args], options);
  return { run, read: () => readFileSync(log, 'utf8'), rollout, options };
}

const aggregate = (response, input, cached, output, reasoning = 0) => row('token_usage_record', {
  turn_id: 'turn1', response_id: response,
  thread_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, reasoning_output_tokens: reasoning, total_tokens: input + output },
  turn_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, total_tokens: input + output },
});

test('세션 전체 토큰은 누적 기록의 마지막 값과 고유 모델 응답 수를 사용한다', () => {
  const { run, read } = fixture({ events: [aggregate('r1', 100, 80, 20), aggregate('r2', 500, 400, 60, 10), aggregate('r2', 500, 400, 60, 10)] });
  const before = read();
  const result = run('usage');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /모델 응답 기록: 2개/);
  assert.match(result.stdout, /입력 전체: 500 \| 캐시 입력: 400 \(80\.00%\) \| 새 입력: 100/);
  assert.match(result.stdout, /출력 전체: 60 \(추론 출력 10 포함\)/);
  assert.match(result.stdout, /기록상 총 토큰: 560 \| 새 입력\+출력: 160/);
  assert.equal(read(), before);
});

test('세션 누적 토큰 기록이 없으면 실패를 알린다', () => {
  const { run } = fixture({ events: [usage(90, 20, 10)] });
  const result = run('usage');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /누적 토큰 기록을 찾지 못했다/);
});

test('별도 터미널에서도 현재 프로젝트의 최근 세션을 조회한다', () => {
  const f = fixture({ events: [aggregate('r1', 100, 80, 20)] });
  const result = spawnSync(process.execPath, [harness, 'usage'], {
    ...f.options, env: { ...f.options.env, CODEX_THREAD_ID: '', CODEX_SESSION_ID: '' },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Codex 세션 session1/);
});

test('감시 중 누적 기록이 달라지면 새 합계를 출력한다', { timeout: 15000 }, async () => {
  const f = fixture({ events: [aggregate('r1', 100, 80, 20)] });
  const child = spawn(process.execPath, [harness, 'usage', '--watch'], f.options);
  let output = '';
  let appended = false;
  try {
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('감시 업데이트 시간 초과')), 13000);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        output += chunk;
        if (!appended && output.includes('기록상 총 토큰: 120')) {
          appended = true;
          appendFileSync(f.rollout, '\n' + JSON.stringify(aggregate('r2', 200, 150, 30)) + '\n');
        }
        if (output.includes('기록상 총 토큰: 230')) { clearTimeout(timeout); resolve(); }
      });
      child.once('error', (error) => { clearTimeout(timeout); reject(error); });
    });
  } finally { child.kill(); }
});

test('Codex 요청과 완료 상태를 보여 주고 지침을 사용자 요청으로 오인하지 않는다', () => {
  const { run } = fixture({ events: [event('task_complete', { turn_id: 'turn1' })] });
  const result = run('status');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Codex 세션 session1/);
  assert.match(result.stdout, /사람의 실제 요청/);
  assert.match(result.stdout, /끝남, 사람의 다음 말을 기다림/);
  assert.doesNotMatch(result.stdout, /AGENTS/);
});

test('Codex 턴의 누적 토큰은 마지막 기록만 사용하고 다시 실행해도 중복되지 않는다', () => {
  const { run, read } = fixture({ events: [usage(90, 20, 10), usage(250, 150, 40)] });
  const result = run('token', '001');
  assert.equal(result.status, 0, result.stderr);
  assert.match(read(), /새로 읽음 100, 다시 읽음 150, 씀 40 \(턴 1개\)/);
  assert.match(read(), /하네스 기록에 쓴 양은 확인할 수 없음/);
  const saved = read();
  assert.equal(run('token', '001').status, 0);
  assert.equal(read(), saved);
});

test('토큰 기록이 없으면 이전 로그를 바꾸지 않는다', () => {
  const { run, read } = fixture({ initialLog: '# 001. 시험\n\n2026-12-31, 진행 중\n\n## 토큰\n\n새로 읽음 9, 다시 읽음 0, 씀 3\n\n<!-- 턴: legacy/turn -->\n' });
  const before = read();
  assert.equal(run('token', '001').status, 0);
  assert.equal(read(), before);
});

test('Codex가 중단한 턴을 진행 중이라고 표시하지 않는다', () => {
  const { run } = fixture({ events: [event('task_aborted', { turn_id: 'turn1' })] });
  const result = run('status');
  assert.equal(result.status, 0);
  assert.match(result.stdout, /사람이 멈춤/);
});
