/**
 * 원격에 처음 올리기 전 점검 — **판정만.** (목표 라)
 *
 * 커밋 게이트(D18)는 **새로 들어오는** 줄만 본다. 그래서 이것들은 지나간다 —
 *
 *   · 게이트를 걸기 전의 기록 · `--no-verify` 로 지나간 커밋
 *   · 커밋했다가 지운 파일 속 값 — 지금 트리에는 없지만 기록에 남아 푸시하면 올라간다
 *
 * 그래서 푸시 전에 **기록 전체**를 같은 탐지기(`core/secrets.mjs`)로 훑는다. 그리고 두 가지를 더 본다:
 * `.gitignore` 가 비밀 파일을 막는지, PRD 「데이터와 공개」 의 공개 범위가 정해졌는지.
 *
 * 공개 범위는 **막지 않는다** — 정하는 것은 사람이고, 비었으면 「사람에게 묻는다」 고 말한다.
 * 푸시는 하지 않는다. 사람이 한다.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { scanLines, addedLines, envFiles } from './secrets.mjs';
import { git } from './git.mjs';
import { pass, block, cannot } from './verdict.mjs';

/** `.gitignore` 가 막아야 하는 비밀 파일 — 이 이름들이 무시되는지 git 에게 직접 묻는다. */
export const SECRET_PROBES = ['.env', '.env.local', 'id.pem', 'server.key'];

/** PRD 「데이터와 공개」 의 공개 범위 값. 없거나 자리표시자면 null. */
export function visibility(root) {
  // PRD 를 읽는다 — 없으면 모른다.
  let text;                                                                   // PRD 본문
  try { text = readFileSync(join(root, 'PRD.md'), 'utf8'); } catch { return null; }
  const m = /^-\s*저장소 공개 범위:\s*(.+)$/m.exec(text);                     // 그 줄
  const v = m?.[1]?.trim() ?? '';                                             // 값
  return !v || v.startsWith('<') ? null : v;                                  // 자리표시자면 정한 것이 아니다
}

/**
 * 판정. `facts` 는 막는 사실들, `notes` 는 알리기만 하는 것들이다.
 * @returns {{verdict:string, facts?:string[], notes?:string[], visibility?:string|null}}
 */
export function checkPrePush(root) {
  // 1. 기록 전체의 추가 줄 — 커밋마다 나눠 어느 커밋인지 같이 말한다.
  const log = spawnSync('git', ['-C', root, '-c', 'core.quotePath=false', 'log', '--all', '-p', '-U0',
    '--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', '--format=@@commit %h'],
    { encoding: 'utf8', windowsHide: true, maxBuffer: 512 * 1024 * 1024 });   // 큰 기록도 한 번에
  if (log.error || log.status !== 0) {
    return cannot('기록을 읽지 못했다', String(log.error?.message || log.stderr || `종료코드 ${log.status}`).trim());
  }
  const facts = [];                                                           // 막는 사실
  for (const chunk of log.stdout.split(/^@@commit /m).slice(1)) {
    const hash = chunk.slice(0, chunk.indexOf('\n')).trim();                  // 그 커밋
    for (const f of scanLines(addedLines(chunk))) {                           // 같은 탐지기로
      facts.push(`  · ${hash} ${f.path}:${f.line} — ${f.kind} (${f.shown})`);
    }
  }

  // 2. 한 번이라도 커밋된 .env 파일 — 값이 무엇이든 그릇 자체가 비밀이다.
  const names = git(root, ['-c', 'core.quotePath=false', 'log', '--all', '--format=', '--name-only', '--diff-filter=A']);
  if (!names.ok) return cannot('기록의 파일 이름을 읽지 못했다', names.reason);
  for (const p of [...new Set(envFiles(names.stdout.split('\n').filter(Boolean)))]) {
    facts.push(`  · ${p} — .env 파일이 기록에 있다`);
  }

  // 3. .gitignore 가 비밀 파일을 막나 — 규칙을 해석하지 않고 git 에게 직접 묻는다.
  const open = SECRET_PROBES.filter((p) => git(root, ['check-ignore', '-q', '--no-index', p]).ok === false);
  if (open.length > 0) facts.push(`  · .gitignore 가 막지 않는다: ${open.join(' · ')}`);

  // 4. 공개 범위 — 알리기만 한다.
  const vis = visibility(root);                                               // 사람이 정한 값
  const notes = vis ? [] : ['PRD 「데이터와 공개」 의 공개 범위가 비었다 — 올리기 전에 사람에게 묻는다(나만 · 동료 · 공개)'];

  return facts.length > 0
    ? { ...block('원격에 올리면 안 되는 것이 있다'), facts, notes, visibility: vis }
    : { ...pass('기록과 .gitignore 가 깨끗하다'), facts, notes, visibility: vis };
}

/** 그 저장소가 이미 원격을 가졌나 — 「처음」 올리기인지 말해 주려고. */
export function hasRemote(root) {
  const r = git(root, ['remote']);
  return r.ok && r.stdout.trim() !== '';
}
