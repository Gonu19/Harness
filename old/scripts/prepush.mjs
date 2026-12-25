#!/usr/bin/env node
/**
 * 원격에 올리기 전 점검. (목표 라) 판정은 `core/prepush.mjs`.
 *
 *   node scripts/prepush.mjs [저장소]
 *
 *   exit 0  올려도 된다 — 기록과 .gitignore 가 깨끗하다
 *   exit 1  올리면 안 되는 것이 있다 — 기록 속 비밀값 · 커밋된 .env · .gitignore 구멍
 *   exit 2  점검하지 못했다 — git 저장소가 아니다 · 기록을 못 읽었다
 *
 * **푸시하지 않는다.** 원격을 만들고 올리는 것은 사람이 한다 — 이 스크립트는 그 전에 볼 것과
 * 사람이 칠 명령을 보여 줄 뿐이다. 공개 범위(PRD 「데이터와 공개」)가 비었으면 사람에게 묻는다.
 */
import { resolve } from 'node:path';
import { checkPrePush, hasRemote } from '../core/prepush.mjs';
import { topLevel } from '../core/git.mjs';

const where = resolve(process.argv[2] ?? process.cwd());
const root = topLevel(where);
if (!root) { console.error(`점검하지 못했다 — git 저장소가 아니다: ${where}`); process.exit(2); }

const v = checkPrePush(root);
if (v.verdict === 'cannot') { console.error(`점검하지 못했다 — ${v.what}\n${v.detail ?? ''}`); process.exit(2); }

// 막는 사실 — 하나라도 있으면 올리지 않는다. 기록 속 값은 이미 새 나간 것으로 보고 **키를 폐기**해야 한다.
// 할 일은 찾은 것의 종류마다 다르다 — 해당하는 것만 말한다(.gitignore 구멍에 키 폐기를 말하면 소음이다).
if (v.facts.length > 0) {
  console.log(`\n올리면 안 되는 것 ${v.facts.length}건\n${v.facts.join('\n')}\n`);
  const ignoreGap = v.facts.some((f) => f.includes('.gitignore 가 막지 않는다'));    // 무시 목록 구멍
  const leaked = v.facts.some((f) => !f.includes('.gitignore 가 막지 않는다'));      // 기록에 들어간 값·파일
  if (leaked) {
    console.log('  · 기록에 들어간 키는 지워도 기록에 남는다 — **그 키를 폐기하고 새로 발급**하는 것이 먼저다');
    console.log('  · 기록에서 걷어내려면 기록을 다시 쓴다(git filter-repo) — 되돌리기 어렵다. 사람이 한다');
  }
  if (ignoreGap) console.log('  · .gitignore 에 비밀 파일 줄을 더한다(.env · .env.* · !.env.example · *.pem · *.key)');
}

// 공개 범위 — 정해졌으면 그 값을, 아니면 물으라고 말한다.
const vis = v.visibility;                                                       // PRD 의 값
console.log(`\n공개 범위   ${vis ?? '(정해지지 않았다)'}`);
for (const n of v.notes) console.log(`  · ${n}`);

// 사람이 칠 명령 — 원격이 없을 때만. 공개 범위에 따라 비공개/공개를 고른다.
if (!hasRemote(root)) {
  // 값은 첫 낱말로 가른다 — 「공개 — 읽는 사람은 …」 처럼 설명이 붙는다. 정해지지 않았으면 비공개 쪽으로.
  const isPublic = /^공개/.test(vis ?? '');                                   // 공개
  const withPeers = /^동료/.test(vis ?? '');                                  // 동료와 나눈다 — 비공개 + 초대
  console.log(`\n처음 올리기 — **사람이 한다**${vis ? '' : ' (공개 범위를 정한 뒤)'}`);
  console.log(`  ${isPublic ? '공개' : '비공개'} 저장소: GitHub 웹에서 만들거나  gh repo create <이름> ${isPublic ? '--public' : '--private'} --source . --remote origin`);
  console.log('  git push -u origin HEAD');
  if (withPeers) console.log('  동료는 저장소 Settings → Collaborators 에서 초대한다');
}

console.log(v.facts.length > 0 ? '\n판정: 올리지 마라 (exit 1)\n' : '\n판정: 올려도 된다 — 기록과 .gitignore 가 깨끗하다 (exit 0)\n');
process.exit(v.facts.length > 0 ? 1 : 0);
