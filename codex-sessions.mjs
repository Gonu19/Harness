import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const root = process.env.HARNESS_CODEX_SESSIONS ?? join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'sessions');
const sameFolder = (a, b) => {
  if (!a || !b) return false;
  const normalize = (p) => process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p);
  return normalize(a) === normalize(b);
};

function files() {
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name))
    .map((entry) => ({ path: join(entry.parentPath, entry.name), name: entry.name }));
}

const messageText = (content) => Array.isArray(content)
  ? content.filter((part) => part.type === 'input_text' || part.type === 'text').map((part) => part.text).join('\n')
  : typeof content === 'string' ? content : '';

function userPrompt(text) {
  return text && !/^(?:# AGENTS\.md instructions|<environment_context>|<INSTRUCTIONS>)/.test(text.trim());
}

function readRecord(path) {
  const record = { id: null, cwd: null, movedAt: statSync(path).mtimeMs, turns: [], threadUsage: null };
  const turns = new Map();
  const responses = new Set();
  let unidentifiedResponses = 0;
  let current = null;
  let pending = '';
  const turnFor = (id, timestamp) => {
    if (!id) return null;
    if (!turns.has(id)) turns.set(id, { id, at: timestamp, prompt: '', state: '진행 중', usage: null });
    return turns.get(id);
  };
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    let item;
    try { item = JSON.parse(line); } catch { continue; }
    const { type, payload: p, timestamp } = item;
    if (!p) continue;
    if (type === 'session_meta') {
      record.id = p.id ?? p.session_id;
      record.cwd = p.cwd;
    } else if (type === 'event_msg' && p.type === 'task_started') {
      current = turnFor(p.turn_id, timestamp);
      if (current && pending && !current.prompt) current.prompt = pending;
      pending = '';
    } else if (type === 'turn_context' && p.turn_id) {
      current = turnFor(p.turn_id, timestamp);
    } else if (type === 'event_msg' && p.type === 'user_message') {
      if (current?.state === '진행 중') current.prompt = p.message ?? '';
      else pending = p.message ?? '';
    } else if (type === 'response_item' && p.type === 'message' && p.role === 'user') {
      const text = messageText(p.content);
      if (!userPrompt(text)) continue;
      if (current?.state === '진행 중') current.prompt = text;
      else pending = text;
    } else if (type === 'event_msg' && p.type === 'task_complete') {
      const turn = turnFor(p.turn_id, timestamp);
      if (turn) turn.state = '끝남';
    } else if (type === 'event_msg' && ['turn_aborted', 'task_aborted'].includes(p.type)) {
      const turn = turnFor(p.turn_id, timestamp) ?? current;
      if (turn) turn.state = '사람이 멈춤';
    } else if (type === 'token_usage_record') {
      if (p.thread_token_usage) record.threadUsage = p.thread_token_usage;
      if (p.response_id) responses.add(p.response_id);
      else unidentifiedResponses += 1;
      if (p.turn_id && p.turn_token_usage) turnFor(p.turn_id, timestamp).usage = p.turn_token_usage;
    } else if (type === 'response_item' && p.type === 'function_call' && p.name?.endsWith('update_plan') && current) {
      try {
        const plan = JSON.parse(p.arguments).plan;
        current.step = plan?.find((item) => item.status === 'in_progress')?.step;
      } catch { /* 잘린 도구 기록은 상태 판단에 사용하지 않는다. */ }
    }
  }
  record.turns = [...turns.values()];
  record.responseCount = responses.size;
  record.unidentifiedResponses = unidentifiedResponses;
  return record.id && record.cwd ? record : null;
}

export function codexSessions(folders, since) {
  const records = [];
  for (const file of files()) {
    if (statSync(file.path).mtimeMs < since) continue;
    const record = readRecord(file.path);
    if (record && folders.some((folder) => sameFolder(record.cwd, folder))) records.push(record);
  }
  return records.sort((a, b) => b.movedAt - a.movedAt);
}

export function codexSession(folders, id) {
  if (!id) return null;
  for (const file of files()) {
    if (!file.name.endsWith(`-${id}.jsonl`)) continue;
    const record = readRecord(file.path);
    if (record?.id === id && folders.some((folder) => sameFolder(record.cwd, folder))) return record;
  }
  return null;
}

export function codexTokens(turn) {
  const usage = turn?.usage;
  if (!usage) return null;
  const { input_tokens: input, cached_input_tokens: cached, output_tokens: output } = usage;
  if (![input, cached, output].every((value) => Number.isFinite(value) && value >= 0) || cached > input) return null;
  return { fresh: input - cached, again: cached, wrote: output, record: null };
}
