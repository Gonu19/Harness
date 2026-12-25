/**
 * 하네스가 하는 일의 이름을 **코드에서 뽑는다** — 판정 재료만. (F11 · D39)
 *
 * 사람이 아는 일만 한다는 규칙은 「하는 일」 목록이 코드와 어긋나면 지켜지지 않는다. 목록을 손으로 따로 두면
 * 그 목록이 또 낡으므로, 이름을 파일 구조와 소스에서 읽는다 — 새 명령·훅·스킬·기록 파일이 생기면 여기에 저절로 잡힌다.
 *
 * 이름만 센다. 설명이 맞는지는 모른다(말하지 않는다).
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** 디렉터리의 파일 이름들. 없으면 빈 목록 — 호출한 쪽이 「뽑은 게 0개」 를 실패로 본다. */
const names = (dir) => { try { return readdirSync(dir); } catch { return []; } };

/** 소스 파일들을 재귀로 모은다(`fixtures` · `verify.mjs` 는 시험 재료라 뺀다 — 거기 적힌 가짜 이름이 섞이면 안 된다). */
function sources(dir) {
  const out = [];                                                                   // .mjs 경로들
  for (const n of names(dir)) {
    const p = join(dir, n);                                                         // 이 항목
    if (n === 'fixtures' || n === 'node_modules' || n === 'verify.mjs') continue;   // 시험 재료·의존성
    if (statSync(p).isDirectory()) out.push(...sources(p));                         // 하위 폴더
    else if (n.endsWith('.mjs')) out.push(p);                                       // 소스
  }
  return out;
}

/**
 * 하네스가 하는 일 — 종류와 README 에 있어야 할 글자.
 * @returns {{kind:string, name:string, needle:string}[]}
 */
export function listServices(repo) {
  const out = [];                                                                   // 뽑은 것
  for (const n of names(join(repo, 'scripts')).filter((f) => f.endsWith('.mjs'))) {
    out.push({ kind: '명령', name: n, needle: n });                                 // scripts/*.mjs
  }

  // Claude Code 훅 — 설치가 등록하는 파일은 `install.mjs` 의 HOOKS 표가 말한다.
  const install = readFileSync(join(repo, 'adapters', 'claude-code', 'install.mjs'), 'utf8');   // 설치 스크립트
  for (const m of install.matchAll(/file:\s*'([^']+\.mjs)'/g)) out.push({ kind: 'Claude Code 훅', name: m[1], needle: m[1] });

  // git 훅 — 설치가 `.git/hooks` 에 놓는 둘.
  for (const n of names(join(repo, 'adapters', 'git')).filter((f) => /^(pre-commit|commit-msg)\.mjs$/.test(f))) {
    out.push({ kind: 'git 훅', name: n.replace(/\.mjs$/, ''), needle: n.replace(/\.mjs$/, '') });
  }

  for (const n of names(join(repo, 'skills'))) out.push({ kind: '스킬', name: n, needle: n });   // 스킬 폴더

  // 사람의 기계(또는 저장소)에 쓰는 이름 — 소스에서 찾는다. 새 기록 파일이 생기면 여기서 잡힌다.
  const found = new Set();                                                          // 중복 없이
  for (const dir of ['core', 'adapters', 'scripts']) {
    for (const f of sources(join(repo, dir))) {
      const text = readFileSync(f, 'utf8');                                         // 소스 본문
      for (const m of text.matchAll(/harness-[a-z]+(?:-[a-z]+)*\.(?:jsonl?|log)|harness-off\b|refs\/worktree\/harness\/green/g)) found.add(m[0]);
      if (/'harness'/.test(text) && /--git-path/.test(text)) found.add('.git/harness');   // 판정 기록이 사는 곳
    }
  }
  for (const n of [...found].sort()) out.push({ kind: '기록·설정 파일', name: n, needle: n });
  return out;
}

/** README 에 없는 것들. 글자 포함으로 센다. */
export function missingFrom(services, readmeText) {
  return services.filter((s) => !readmeText.includes(s.needle));
}
