/**
 * 기능 완료 판정이 **돌았는가.** (D11 — D8 을 게이트로 올렸다)
 *
 * D8 은 "기능이 끝났다고 말하기 전에 그 명령을 돌린다" 였다. 문서에만 있던
 * 규칙이 스스로 집행되지 않는다는 것은 D6 이 이 저장소에서 세 번 증명했다.
 * 그래서 Stop(턴이 끝날 때)에 묻는다: **이 세션이 소스를 바꿨는데, 지금 이
 * 트리에 대해 판정 명령이 한 번이라도 돌았나?**
 *
 * ## 결과가 아니라 **돌았는지**만 본다
 *
 * 턴은 기능이 끝날 때만 끝나지 않는다 — 중간 보고, 사람에게 묻기. 그때 판정이
 * 실패하는 것은 정상이다. 결과까지 요구하면 모든 중간 턴이 막힌다(거짓 차단).
 * 결과는 명령이 에이전트에게 직접 말한다. 게이트가 막는 것은 **안 돌리고
 * 넘기는 것** 하나다.
 *
 * ## 상태 — 카운터가 없다
 *
 * 두 가지만 남긴다. 둘 다 **내용 해시**라 수명·동시성 문제가 없다.
 *
 *   · 세션 시작 트리  — 한 번 쓰고 안 고친다(SessionStart). 세션 id 가 키다
 *   · 판정 기록       — 덧붙이기만 한다(`done.mjs`). 트리 해시가 키다
 *
 * 위치는 `<git-dir>/harness/` — 커밋되지 않고, 워크트리마다 따로다.
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync,
         appendFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { git, gitPaths } from './git.mjs';
import { skip, pass, block, cannot } from './verdict.mjs';
import { loadGates, isSourcePath, isTestPath } from './gates.mjs';

/** git 의 빈 트리. 커밋이 하나도 없는 저장소의 기준점이다. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/**
 * PRD 「핵심 기능」에서 판정 명령을 뽑는다. 첫 백틱이 명령이다.
 *
 * `gates-report` 도 이것을 쓴다 — 두 곳이 다르게 읽으면 표는 "명령이 있다"
 * 는데 게이트는 "없다" 고 한다.
 *
 * @returns {{id:string, command:string|null}[]} command 가 null 이면 판정 없는 기능
 */
export function parseFeatures(prdText) {
  // 「핵심 기능」 절을 찾는다. 주석 안의 예시 표는 값이 아니다.
  const section = prdText.replace(/<!--[\s\S]*?-->/g, '').split(/^## /m)   // 주석을 빼고 절마다 자른다
    .find((s) => s.startsWith('핵심 기능'));                                 // 기능 표가 있는 절
  if (!section) return [];                                                   // 절이 없으면 기능도 없다

  // 표 줄을 기능으로 바꾼다 — 첫 칸이 번호, 마지막 칸이 판정.
  return section.split('\n')
    .filter((l) => l.trim().startsWith('|'))                                 // 표 줄만
    .map((l) => l.split('|').map((c) => c.trim()).filter((c, i, a) => i > 0 && i < a.length - 1))   // 칸으로 나눈다
    .filter((cells) => cells.length >= 3 && !/^-+$/.test(cells[0]) && cells[0] !== '#')            // 머리줄·구분선은 뺀다
    .map((cells) => {
      const verdict = cells[cells.length - 1];                               // 「완료 판정」 칸
      const command = /<채울 것/.test(verdict) ? null : (verdict.match(/`([^`]+)`/)?.[1] ?? null);  // 첫 백틱이 명령 · 빈 칸이면 없음
      return { id: cells[0], command };                                      // 기능 번호와 판정 명령
    });
}

/**
 * 판정 대상인 경로. 문서는 판정 명령을 바꾸지 않는다 — 문서만 고친 턴은 막지 않는다.
 *
 * 프로젝트가 구현 경로를 **선언했으면**(`harness-gates.json` 의 `source`) 커밋
 * 게이트와 같은 정의를 쓴다. 두 게이트가 "소스" 를 다르게 세면 한쪽은 막고
 * 한쪽은 지나간다.
 *
 * 선언이 없으면 넓게 본다 — 기본값 `src/` 로 좁히면 `src/` 가 없는 저장소에서
 * 이 게이트가 **조용히 사라진다.** 대신 하네스·에디터 설정과 문서 디렉터리는
 * 뺀다. 예전에는 `.md` 만 뺐고, 그래서 `.gitignore` 한 줄 고친 턴도 막혔다(거짓 차단).
 */
const NOT_SOURCE = /(\.md$|^\.claude\/|^\.cursor\/|^\.vscode\/|^\.idea\/|^docs\/|^decisions\/|^\.git(ignore|attributes)$|^\.editorconfig$|^LICENSE)/i;

export function isSource(path, gates = null) {
  // 선언이 있으면 커밋 게이트와 같은 정의를 쓴다 — 구현 경로 **또는 테스트 경로**.
  // 테스트는 구현 경로 밖에 있을 수 있다(`tests/`). 구현 경로만 보면 테스트만 고친 턴이
  // 판정 없이 지나간다 — 판정 명령이 돌리는 것이 바로 그 테스트인데도.
  if (gates?.declared?.source) {
    const code = isSourcePath(path, gates) || isTestPath(path, gates);   // 구현이거나 테스트다
    return code && !/\.md$/i.test(path);                                 // 그 안의 문서는 뺀다
  }

  // 선언이 없으면 넓게 본다(위 주석) — 설정·문서만 뺀다.
  return !NOT_SOURCE.test(path);
}

/** 하네스 상태 디렉터리. `--git-path` 는 워크트리마다 다른 git-dir 을 준다. */
export function stateDir(root) {
  const r = git(root, ['rev-parse', '--git-path', 'harness']);
  if (!r.ok) return { ok: false, reason: r.reason };
  return { ok: true, dir: resolve(root, r.stdout.trim()) };
}

/**
 * 워킹트리 **내용**의 트리 해시 — 추적 안 된 파일까지(`.gitignore` 는 존중).
 *
 * 실제 인덱스를 **건드리지 않는다.** 복사본 인덱스에 `add -A` 하고 `write-tree`
 * 한다. 복사본에서 시작하므로 바뀐 파일만 다시 해시한다. 부작용은 하나 —
 * 바뀐 파일의 blob 이 객체 저장소에 들어간다(`git stash create` 와 같다).
 *
 * 커밋 전후로 같은 값이 나온다. 판정을 돌리고 커밋해도 기록이 살아 있다.
 */
export function worktreeTree(root) {
  // 실제 인덱스의 자리를 묻는다 — 워크트리마다 다르다.
  const real = git(root, ['rev-parse', '--git-path', 'index']);          // 이 워크트리의 인덱스 경로
  if (!real.ok) return { ok: false, reason: real.reason };               // 못 물었다
  const realIndex = resolve(root, real.stdout.trim());                   // 절대 경로로

  // 임시 디렉터리에 인덱스를 **복사**해서 거기에 모든 변경을 올린다. 실제 인덱스는 건드리지 않는다.
  const tmp = mkdtempSync(join(tmpdir(), 'harness-tree-'));               // 복사본을 둘 자리
  try {
    const index = join(tmp, 'index');                                    // 복사한 인덱스
    if (existsSync(realIndex)) copyFileSync(realIndex, index);           // 있으면 복사(바뀐 파일만 다시 해시된다)
    const env = { ...process.env, GIT_INDEX_FILE: index };               // git 이 복사본을 쓰게 한다
    const run = (args) => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true, env });   // 복사본으로 git 을 돈다

    // 추적 안 된 파일까지 올린다(.gitignore 는 존중). 실패는 판정 불가다.
    const add = run(['add', '-A']);                                      // 워킹트리 전부를 복사 인덱스에
    if (add.error || add.status !== 0) {
      return { ok: false, reason: String(add.error?.message || add.stderr || `add 종료코드 ${add.status}`).trim() };
    }

    // 그 인덱스를 트리 객체로 만든다 — 이 해시가 "지금 워킹트리" 의 이름이다.
    const w = run(['write-tree']);                                       // 트리 해시를 얻는다
    if (w.error || w.status !== 0) {
      return { ok: false, reason: String(w.error?.message || w.stderr || `write-tree 종료코드 ${w.status}`).trim() };
    }
    const tree = w.stdout.trim();                                        // 지금 워킹트리의 트리 해시
    return { ok: true, tree, src: sourceDigest(root, tree) };            // 그리고 그중 판정 대상만의 지문
  } finally {
    rmSync(tmp, { recursive: true, force: true });                       // 복사본을 치운다
  }
}

/**
 * 트리에서 **판정 대상(`isSource`)만** 골라 만든 지문. 못 만들면 null.
 *
 * 판정이 재는 것은 코드다. 전체 트리 해시로 비교하면 판정 뒤에 STATUS 를 고치는 것만으로
 * 「코드가 바뀌었다」 가 되어, 문서화가 QA 를 다시 부르고 Stop 이 돌린 판정을 못 알아봤다
 * (파일럿 결함 ③). Stop 이 「이 세션이 소스를 바꿨나」 를 가르는 정의와 **같은 정의**를 쓴다 —
 * 두 곳이 소스를 다르게 세면 한쪽은 문서라 넘기고 한쪽은 코드라 붙잡는다.
 *
 * null 은 「모른다」 다. 그때 비교는 전체 트리 해시로 물러난다 — 판정을 더 자주 시킬 뿐
 * 거짓 통과는 나지 않는다.
 */
export function sourceDigest(root, tree) {
  // 소스의 정의(구현 경로 선언)를 읽는다. 깨졌으면 모른다.
  const gates = loadGates(root);                                         // 구현·테스트 경로 선언
  if (gates.error) return null;

  // 트리의 파일 목록(모드·해시·경로)을 받아 판정 대상만 남긴다. `-z` — 한글 경로가 따옴표에 갇히지 않게.
  const r = spawnSync('git', ['-C', root, 'ls-tree', '-r', '-z', '--full-tree', tree],
    { encoding: 'utf8', windowsHide: true, maxBuffer: 256 * 1024 * 1024 });   // 큰 저장소도 한 번에
  if (r.error || r.status !== 0) return null;                            // 못 읽었다 — 모른다
  const entries = r.stdout.split('\0').filter(Boolean)                   // 파일마다 한 줄
    .filter((line) => isSource(line.slice(line.indexOf('\t') + 1), gates));   // 탭 뒤가 경로다
  return createHash('sha1').update(entries.join('\0')).digest('hex');    // 판정 대상의 내용·경로·모드가 같으면 같은 값
}

/**
 * 판정 기록 `run` 이 **지금 코드**(`cur`)에 대해 돈 것인가.
 *
 * 둘 다 소스 지문이 있으면 그것으로, 아니면(지문 이전의 옛 기록 · 지문을 못 만든 때)
 * 전체 트리 해시로 비교한다.
 */
export function sameCode(run, cur) {
  if (run?.src && cur?.src) return run.src === cur.src;                  // 판정 대상만 같으면 같은 코드
  return run?.tree === cur?.tree;                                        // 옛 기록 — 예전처럼 전체로
}

const sessionFile = (dir, id) => join(dir, `session-${String(id).replace(/[^A-Za-z0-9_-]/g, '_')}.json`);

/** 세션 시작 트리를 **한 번만** 쓴다. 이미 있으면 그대로 둔다(resume · clear · compact). */
export function recordBaseline(root, sessionId) {
  // 이미 있으면 그대로 둔다 — resume · clear · compact 에도 "세션 시작" 은 처음 한 번이다.
  const s = stateDir(root);                                              // `<git-dir>/harness`
  if (!s.ok) return { ok: false, reason: s.reason };                     // 상태 자리를 못 찾았다
  const file = sessionFile(s.dir, sessionId);                            // 이 세션의 기준점 파일
  if (existsSync(file)) return { ok: true, kept: true };                 // 이미 남겼다

  // 지금 코드의 해시를 남긴다. Stop 이 "이 세션이 무엇을 바꿨나" 를 이것과 비교한다.
  const t = worktreeTree(root);                                          // 세션 시작 시점의 트리
  if (!t.ok) return t;                                                   // 해시 실패 — Stop 이 HEAD 로 물러난다
  mkdirSync(s.dir, { recursive: true });                                 // 상태 자리를 만든다
  writeFileSync(file, JSON.stringify({ tree: t.tree, at: new Date().toISOString() }));   // 한 번 쓰고 안 고친다
  prune(s.dir);                                                          // 오래된 세션 파일을 치운다
  return { ok: true, tree: t.tree };
}

/** 한 달 지난 세션 기준점은 지운다. 판정 기록(`done.jsonl`)은 건드리지 않는다. */
function prune(dir) {
  const old = Date.now() - 30 * 86400000;                                // 한 달 전
  try {
    for (const f of readdirSync(dir)) {
      if (!/^(session|notice|shift)-/.test(f)) continue;                 // 세션 기준점·알림 표식(D27)·활동 기록(목표 나)만 — 판정 기록은 안 건드린다
      const p = join(dir, f);                                            // 그 파일
      if (statSync(p).mtimeMs < old) rmSync(p, { force: true });         // 한 달 지났으면 지운다
    }
  } catch { /* 청소 실패는 판정과 무관하다 */ }
}

/**
 * 복구점 — 판정이 **통과한** 마지막 트리. (D16)
 *
 * `refs/worktree/` 는 워크트리마다 따로다. ref 가 붙잡고 있으므로 `git gc` 가
 * 트리를 지우지 않는다. 판정 기록(`done.jsonl`)의 트리는 ref 가 없어 언젠가
 * 지워질 수 있다 — 그래서 되돌릴 지점은 이 ref 하나다.
 */
export const GREEN_REF = 'refs/worktree/harness/green';

export function markGreen(root, tree) {
  const r = git(root, ['update-ref', GREEN_REF, tree]);                  // 복구점 ref 가 이 트리를 가리키게 한다
  return r.ok ? { ok: true } : { ok: false, reason: r.reason };          // 실패는 이유와 함께 돌려준다
}

/** 복구 명령. 추적되는 파일을 그 트리대로 되돌린다 — 그 뒤에 더한 파일은 지워지고, 추적 안 된 파일은 남는다. */
export const restoreCommand = `git restore --source=${GREEN_REF} --staged --worktree -- .`;

/** 판정 기록을 덧붙인다. 한 호출에 한 줄 — 동시에 써도 줄이 섞이지 않는다. */
export function recordRun(root, entry) {
  const s = stateDir(root);                                              // `<git-dir>/harness`
  if (!s.ok) return { ok: false, reason: s.reason };                     // 상태 자리를 못 찾았다
  mkdirSync(s.dir, { recursive: true });                                 // 없으면 만든다
  appendFileSync(join(s.dir, 'done.jsonl'), `${JSON.stringify(entry)}\n`, 'utf8');   // 한 줄 덧붙인다 — 고치지 않는다
  return { ok: true };
}

export function readRuns(dir) {
  const file = join(dir, 'done.jsonl');                                  // 판정 기록 파일
  if (!existsSync(file)) return [];                                      // 아직 판정을 돌린 적이 없다
  return readFileSync(file, 'utf8').split('\n').filter(Boolean)          // 줄마다
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })   // JSON 으로 — 깨진 줄은 null
    .filter(Boolean);                                                    // 깨진 줄은 버린다
}

/**
 * Stop 판정.
 *
 * @param {object} arg
 * @param {string} arg.root
 * @param {string} arg.sessionId
 * @param {boolean} arg.stopActive  이미 이 게이트가 한 번 막았다 — **두 번은 안 막는다**
 */
export function checkStop({ root, sessionId, stopActive }) {
  // 한 번만 막는다. 막힌 뒤에도 돌리지 않았다면 에이전트가 이유를 말했을 것이고,
  // 그걸 또 막으면 턴이 끝나지 않는다 — 비용의 상한이 "턴당 한 번" 이다.
  if (stopActive) return skip('이미 한 번 막았다');                       // 턴당 한 번

  // 판정 명령이 있는 기능을 모은다. 하나도 없으면 이 게이트가 물을 것이 없다.
  const prd = join(root, 'PRD.md');                                       // 요구 문서
  if (!existsSync(prd)) return skip('PRD.md 가 없다 — 판정 명령을 둘 곳이 없다');
  let features;                                                           // 판정 명령이 있는 기능들
  try { features = parseFeatures(readFileSync(prd, 'utf8')).filter((f) => f.command); }
  catch (error) { return cannot('PRD.md 를 읽지 못했다', String(error)); }   // 있는데 못 읽었다 — 판정 불가
  // 명령이 하나도 없으면 이 게이트의 소관이 아니다. 그 부재는 gates-report 가 센다.
  if (features.length === 0) return skip('판정 명령이 있는 기능이 없다');

  // 지금 코드의 해시를 구한다. 판정 기록과 맞대 볼 키다.
  const s = stateDir(root);                                               // `<git-dir>/harness`
  if (!s.ok) return cannot('git 상태 디렉터리를 찾지 못했다', s.reason);
  const cur = worktreeTree(root);                                         // 지금 워킹트리의 트리 해시
  if (!cur.ok) return cannot('워킹트리를 해시하지 못했다', cur.reason);

  // 기준점: 세션 시작 트리. 없으면(훅이 늦게 걸렸다 · 기록 실패) HEAD 로 물러난다 —
  // 그러면 **이번 세션의 커밋은 못 본다.** 그 사실을 막을 때 같이 말한다.
  let base = null;                                                        // 비교 기준 트리
  let fellBack = false;                                                   // HEAD 로 물러났나
  try { base = JSON.parse(readFileSync(sessionFile(s.dir, sessionId), 'utf8')).tree ?? null; } catch { /* 없다 */ }
  if (!base) {
    fellBack = true;                                                      // 세션 기준점이 없다
    const h = git(root, ['rev-parse', '--verify', '-q', 'HEAD^{tree}']);  // 마지막 커밋의 트리
    base = h.ok ? h.stdout.trim() : EMPTY_TREE;                           // 커밋이 없으면 빈 트리
  }
  if (base === cur.tree) return skip('이 세션에서 바뀐 것이 없다');       // 아무것도 안 바뀌었다

  // 바뀐 파일 중 판정 대상(소스·테스트)만 본다. 문서만 고친 턴은 막지 않는다.
  const d = gitPaths(root, ['diff-tree', '-r', '--name-only', base, cur.tree]);   // 기준점 이후 바뀐 파일
  if (!d.ok) return cannot('바뀐 파일을 읽지 못했다', d.reason);
  const gates = loadGates(root);                                          // 구현 경로 선언
  if (gates.error) return cannot('게이트 선언 파일을 읽지 못했다', gates.error);
  const changed = d.paths.filter((p) => isSource(p, gates));              // 판정 대상만
  if (changed.length === 0) return skip('문서만 바뀌었다');

  // 지금 코드로 판정을 돌린 기록이 있으면 통과 — 결과가 실패여도 돌린 것이다.
  // 「지금 코드」 는 판정 대상만으로 본다(`sameCode`) — 판정 뒤 문서만 고친 것은 같은 코드다.
  if (readRuns(s.dir).some((r) => sameCode(r, cur))) return pass('지금 코드에 대해 판정이 돌았다');

  // 없으면 한 번 막는다. 돌릴 명령을 같이 보여 준다.
  return block(
    `소스가 바뀌었는데 지금 트리로 완료 판정을 돌린 기록이 없다 (D11).\n` +
    `바뀐 것: ${changed.slice(0, 5).join(', ')}${changed.length > 5 ? ' …' : ''}\n\n` +
    `끝났다고 말하기 전에 해당 기능의 판정을 돌려라 — 결과가 실패여도 된다, 돌렸는지를 본다:\n` +
    features.slice(0, 6).map((f) => `  node "$HARNESS_HOME/scripts/done.mjs" ${f.id}    # ${f.command}`).join('\n') +
    `\n\n아직 기능이 끝나지 않은 중간 턴이면 그렇다고 말하고 멈춰도 된다 — 이 확인은 한 번만 막는다.` +
    (fellBack ? '\n(세션 시작 기록이 없어 HEAD 기준으로 봤다 — 이번 세션의 커밋은 안 보인다)' : ''),
  );
}
