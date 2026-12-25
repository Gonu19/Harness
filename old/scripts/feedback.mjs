#!/usr/bin/env node
/**
 * 이식된 프로젝트들의 차단과 회고의 `하네스:` 줄을 모아 보여 준다. (F8) 계산은 `core/feedback.mjs`.
 *
 *   node scripts/feedback.mjs [--add <경로>]...
 *
 *   --add   그 경로를 이식된 프로젝트 목록에 더하고 본다(이미 이식된 곳을 채우는 길)
 *
 *   exit 0  모았다 — 비어 있어도 0 이다(없다는 사실을 말한다)
 *   exit 2  모으지 못했다 — 목록이 깨졌다
 *
 * **하네스 OPEN 에 자동으로 쓰지 않는다.** 후보로 보여 주고 사람이 고른다(OPEN 은 사람 확정).
 */
import { resolve } from 'node:path';
import { collect, register, registryPath } from '../core/feedback.mjs';

const args = process.argv.slice(2);
const adds = args.flatMap((a, i) => (args[i - 1] === '--add' ? [resolve(a)] : []));   // `--add` 바로 뒤의 값들

// 더하라고 한 경로를 등록한다. 못 했으면 말하고, 이번 실행에는 그래도 본다.
for (const p of adds) {
  const r = register(p);                                                       // 등록부에 덧붙임
  if (!r.ok) console.error(`등록하지 못했다 — ${p}: ${r.reason}`);
}

const c = collect({ extra: adds });                                            // 모은다
if (c.verdict === 'cannot') { console.error(`모으지 못했다 — ${c.what}\n${c.detail}`); process.exit(2); }

console.log(`이식된 프로젝트 ${c.projects.length}곳 (목록: ${registryPath()})`);
for (const p of c.projects) {
  console.log(`\n${p.path}`);
  if (p.missing) { console.log('  ✗ 경로가 없다 — 옮겼거나 지웠다. 목록에서 사람이 뺀다'); continue; }
  if (p.blocks.error) console.log(`  ✗ 차단 기록을 못 읽었다 — ${p.blocks.error}`);
  else if (p.blocks.groups.length === 0) console.log('  차단(30일)  없다');
  else {
    console.log('  차단(30일)');
    for (const g of p.blocks.groups) console.log(`    ${String(g.count).padStart(3)}번  [${g.gate}] ${g.head}`);
  }
  if (p.notes.error) console.log(`  ✗ 회고를 못 읽었다 — ${p.notes.error}`);
  else if (p.notes.length === 0) console.log('  하네스: 줄  없다');
  else {
    console.log('  하네스: 줄');
    for (const n of p.notes) console.log(`    ${n.date} ${n.hash}  ${n.text}`);
  }
}
if (c.unregistered.length > 0) {
  console.log('\n등록 안 된 곳에서 막혔다 — 이식된 프로젝트면 `--add <경로>`');
  for (const u of c.unregistered) console.log(`  · ${u}`);
}
console.log('\n이것은 후보다 — OPEN 에 올릴지는 사람이 고른다');
process.exit(0);
