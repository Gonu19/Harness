#!/usr/bin/env node
/**
 * 작업 로그를 본다 — 어떤 작업을 했고, 문제가 어디서 생겼나. (F16 · D45)
 *
 *   node scripts/worklog.mjs [저장소]                 최근 20턴
 *   node scripts/worklog.mjs [저장소] --since 날짜    그날부터 전부
 *   node scripts/worklog.mjs [저장소] --file <경로>   그 파일(폴더)이 바뀐 턴
 *   node scripts/worklog.mjs [저장소] --commit <해시> 그 커밋이 생긴 턴
 *
 *   exit 0  보여 줬다
 *   exit 1  맞는 턴이 없다
 *   exit 2  못 읽었다 — 없는 것과 다른 사실이다
 *
 * 요청 원문이 그대로 나온다. 남에게 보이는 글에 붙이기 전에 사람이 읽는다.
 */
import { resolve } from 'node:path';
import { topLevel } from '../core/git.mjs';
import { readTurns, turnsForCommit, turnsForFile } from '../core/worklog.mjs';

const fail = (msg) => { console.error(`로그를 못 읽었다 — ${msg}`); process.exit(2); };

// 인자를 읽는다. 모르는 옵션을 조용히 넘기면 「거른 결과」 로 읽힌다.
const opt = {};                                                           // --이름 → 값
const rest = [];                                                          // 저장소 자리
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i += 1) {
  if (!args[i].startsWith('--')) { rest.push(args[i]); continue; }        // 옵션이 아니다
  const name = args[i].slice(2);                                          // 옵션 이름
  if (!['since', 'file', 'commit'].includes(name)) fail(`모르는 옵션: ${args[i]}`);
  if (!args[i + 1]) fail(`${args[i]} 에 값이 없다`);
  opt[name] = args[i + 1]; i += 1;
}
if (opt.since && Number.isNaN(Date.parse(opt.since))) fail(`날짜가 아니다: ${opt.since}`);
if (opt.commit && !/^[0-9a-f]{4,40}$/i.test(opt.commit)) fail(`커밋 해시가 아니다: ${opt.commit}`);

const root = topLevel(resolve(rest[0] ?? '.'));                           // 저장소 뿌리
if (!root) fail(`git 저장소가 아니다: ${resolve(rest[0] ?? '.')}`);
const log = readTurns(root);                                              // 턴으로 모은 로그
if (log.cannot) fail(log.cannot);

// 거른다. 조건이 없을 때만 최근 것으로 줄이고, 줄였다고 말한다.
let turns = log.turns;                                                    // 보여 줄 턴
if (opt.file) turns = turnsForFile(turns, opt.file);
if (opt.commit) turns = turnsForCommit(turns, opt.commit);
if (opt.since) turns = turns.filter((t) => Date.parse(t.at) >= Date.parse(opt.since));
const found = turns.length;                                               // 줄이기 전 수
if (Object.keys(opt).length === 0) turns = turns.slice(-20);

/** 못 읽은 값과 빈 값을 다른 말로 찍는다. */
const show = (v, render) => (v === undefined ? '기록 없음' : v?.unread ? `못 읽음(${String(v.unread).split('\n')[0]})` : render(v));
const k = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));   // 토큰 표기
const usage = (u) => `새 입력 ${k(u.input)} · 캐시 쓰기 ${k(u.cacheWrite)} · 캐시 읽기 ${k(u.cacheRead)} · 출력 ${k(u.output)}`;
const when = (iso) => new Date(iso).toLocaleString('sv-SE').slice(0, 16);   // 이 기계의 시각

for (const t of turns) {
  const e = t.end;                                                        // 끝 기록 — 없을 수 있다
  console.log(`\n${when(t.at)}  ${e ? e.status : '끝 기록 없음(진행 중일 수 있다)'}  [${(t.start ?? e ?? t.fails[0] ?? t.blocks[0])?.worktree} · ${String(t.session).slice(0, 8)}]`);
  console.log(`  요청    ${(t.start?.prompt ?? '기록 없음').split('\n').join('\n          ')}`);
  if (e) {
    console.log(`  파일    ${show(e.changed, (c) => (c.total === 0 ? '이 턴 동안 바뀐 것 없음' : `이 턴 동안 바뀐 파일 ${c.total}개\n          ${c.files.join('\n          ')}${c.total > c.files.length ? `\n          … 외 ${c.total - c.files.length}개` : ''}`))}`);
    console.log(`  커밋    ${show(e.commits, (c) => (c.length === 0 ? '없음' : c.map((x) => `${x.hash.slice(0, 8)} ${x.subject}`).join('\n          ')))}`);
    console.log(`  판정    ${show(e.judgments, (j) => (j.length === 0 ? '돌리지 않음' : j.map((x) => `${x.feature} ${x.result}(exit ${x.exit})`).join(' · ')))}`);
    if (e.error) console.log(`  오류    ${e.error}`);
  }
  for (const f of t.fails) console.log(`  실패    exit ${f.exit?.unread ? '못 읽음' : f.exit}  ${f.command.split('\n')[0].slice(0, 160)}`);
  for (const b of [...t.blocks, ...(Array.isArray(e?.gitBlocks) ? e.gitBlocks : [])]) console.log(`  막힘    ${b.gate} — ${b.head}${b.target ? `\n          ${b.target.split('\n')[0].slice(0, 160)}` : ''}`);
  if (e?.gitBlocks?.unread) console.log(`  막힘    못 읽음(${e.gitBlocks.unread})`);
  console.log(`  토큰    ${show(t.tokens, (u) => `${usage(u)}${u.sub ? `\n          서브에이전트 ${show(u.sub, usage)}` : ''}${u.partial ? ' (마지막 답이 빠졌을 수 있다)' : ''}`)}`);
}

// 무엇을 못 봤는지까지 말한다.
console.log(`\n${turns.length}턴${found > turns.length ? ` (전체 ${found}턴 중 최근 것만 — 더 보려면 --since)` : ''} · 세션 ${log.files}개`);
if (log.bad > 0) console.log(`★ 깨진 줄 ${log.bad}개는 못 읽었다 — 위 목록에 빠진 것이 있을 수 있다`);
process.exit(turns.length > 0 ? 0 : 1);
