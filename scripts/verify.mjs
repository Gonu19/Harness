#!/usr/bin/env node
/**
 * 변조 검증 회귀.
 *
 * RUNBOOK 에 손으로 하는 절차로만 있던 것을 다시 돌릴 수 있게 못 박는다.
 * 구조를 바꾸는 동안 **무엇이 깨졌는지 알 방법**이 이것 하나다.
 *
 * ## 이 스크립트가 지키는 규칙
 *
 * 통과 사례만 넣지 않는다. **막아야 하는 것과 통과해야 하는 것을 짝으로** 넣는다.
 * 한쪽만 보면 "항상 막는 훅"과 구별되지 않기 때문이다. 각 검사에 최소 한 쌍이
 * 있는지를 스크립트 스스로 확인하고, 없으면 그 사실을 보고한다.
 *
 * ## 돌릴 수 없는 사례를 숨기지 않는다
 *
 * 실제 Gradle 컴파일은 JDK 와 래퍼가 있어야 한다. 없는 환경에서 그 사례를
 * 조용히 빼면 **"전부 통과" 가 "전부 돌았다" 로 읽힌다** — 이 저장소가 없애려는
 * 바로 그 혼동이다. 그래서 건너뛴 사례는 개수와 이름을 따로 찍는다.
 *
 *   exit 0  돌린 것 전부 통과
 *   exit 1  하나라도 기대와 다르다
 *   exit 2  검증 자체가 성립하지 않았다 (git 없음 · 픽스처 실패)
 *
 * 사용법: node scripts/verify.mjs [--verbose]
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, copyFileSync, chmodSync, symlinkSync, appendFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..');
const VERBOSE = process.argv.includes('--verbose');

/**
 * 검사 구현의 위치. **구조를 옮기면 여기만 고친다.**
 * 옮긴 뒤 같은 사례가 같은 결과를 내는지가 이관 성공의 판정이다.
 */
// 회귀는 일부러 수백 번 막힌다. 그 차단이 **사람의 실제 기록**(D14)에 섞이면
// gates-report 의 되풀이 지표가 회귀 소음이 된다. 이 프로세스와 자식 전부를
// 임시 기록으로 돌린다.
const BLOCK_LOG = join(mkdtempSync(join(tmpdir(), 'harness-blocklog-')), 'blocks.jsonl');
process.env.HARNESS_BLOCK_LOG = BLOCK_LOG;
// 같은 이유로 끄는 스위치(D15)도 임시 경로로 — 사람이 실제로 꺼 뒀으면 회귀가
// 전부 "통과" 로 보일 수 있다. 회귀는 켜진 하네스를 잰다.
const OFF_FILE = join(dirname(BLOCK_LOG), 'harness-off');
process.env.HARNESS_OFF_FILE = OFF_FILE;

// 이식 회귀가 `apply-template` 을 돌리면 이식된 프로젝트 목록(F8)에 임시 경로가 쌓인다 — 사람의 목록이 아니라 임시 파일로.
process.env.HARNESS_PROJECTS = join(dirname(BLOCK_LOG), 'harness-projects.json');

const CC = join(REPO, 'adapters', 'claude-code');
const HOOK = {
  edit: join(CC, 'edit-check.mjs'),
  migrations: join(CC, 'guard-migrations.mjs'),
  commit: join(CC, 'commit-checklist.mjs'),
  stop: join(CC, 'stop-check.mjs'),
  baseline: join(CC, 'session-baseline.mjs'),
  notice: join(CC, 'prereq-notice.mjs'),
};
const GIT_COMMAND_LIB = join(CC, 'git-command.mjs');

// ---------------------------------------------------------------------------
// 결과 수집
// ---------------------------------------------------------------------------
const results = [];   // {group, name, kind:'block'|'pass', ok, detail}
const skipped = [];   // {group, name, why}

function record(group, name, kind, ok, detail) {
  results.push({ group, name, kind, ok, detail });
  if (VERBOSE || !ok) {
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} [${group}] ${name}${ok ? '' : `\n       ${detail}`}`);
  }
}

// ---------------------------------------------------------------------------
// 훅 실행
// ---------------------------------------------------------------------------
function runHook(path, payload, cwd) {
  const r = spawnSync(process.execPath, [path], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    encoding: 'utf8',
    cwd,
    windowsHide: true,
  });
  if (r.error) return { code: null, out: '', err: String(r.error.message || r.error) };
  return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
}

/**
 * 스크립트를 인자와 함께 돌린다.
 *
 * `env` 로 `USERPROFILE`/`HOME` 을 갈아끼울 수 있게 한 것이 핵심이다.
 * `gates-report` 는 사용자 전역 설정(`~/.claude/settings.json`)을 읽으므로,
 * 그대로 두면 **검증 결과가 이 기계의 설정에 딸려 간다** — 훅을 등록한
 * 기계에서는 통과하고 안 한 기계에서는 실패하는 검사가 된다. 그건 검사가
 * 아니라 환경 보고다. 가짜 홈을 쥐여 주고 재현 가능하게 만든다.
 */
function runScript(path, args = [], opts = {}) {
  const r = spawnSync(process.execPath, [path, ...args], {
    encoding: 'utf8', windowsHide: true, ...opts,
    env: { ...process.env, ...(opts.env ?? {}) },
  });
  if (r.error) return { code: null, out: '', err: String(r.error.message || r.error) };
  return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
}

/** 훅 등록 상태를 통제한 가짜 홈. `null` 이면 훅이 하나도 없는 홈이다. */
function fakeHome(register, { withStop = true, powershell = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'harness-home-'));
  mkdirSync(join(home, '.claude'), { recursive: true });
  const H = join(REPO, 'adapters', 'claude-code').replace(/\\/g, '/');
  const ps = powershell ? '|PowerShell' : '';
  const settings = register
    ? { hooks: {
        ...(withStop ? { Stop: [{ hooks: [{ type: 'command', command: `node "${H}/stop-check.mjs"` }] }] } : {}),
        PostToolUse: [{ matcher: 'Write|Edit', hooks: [{ type: 'command', command: `node "${H}/edit-check.mjs"` }] }],
        PreToolUse: [
          { matcher: `Write|Edit|Bash${ps}`, hooks: [{ type: 'command', command: `node "${H}/guard-migrations.mjs"` }] },
          { matcher: `Bash${ps}`, hooks: [
            { type: 'command', command: `node "${H}/commit-checklist.mjs"` },
            { type: 'command', command: `node "${H}/guard-script-writes.mjs"` },
          ] },
        ],
      } }
    : {};
  writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify(settings, null, 2));
  return { home, env: { USERPROFILE: home, HOME: home } };
}

/**
 * 하나의 사례. `kind` 는 이 사례가 짝의 어느 쪽인지를 말한다 —
 * `block` 은 막혀야 하는 것, `pass` 는 통과해야 하는 것.
 */
function expect(group, name, kind, expectedCode, actual, contains) {
  const codeOk = actual.code === expectedCode;
  const body = actual.out + actual.err;
  const textOk = !contains || body.includes(contains);
  record(group, name, kind, codeOk && textOk,
    `기대 exit=${expectedCode}${contains ? ` + 본문에 "${contains}"` : ''} / ` +
    `실제 exit=${actual.code}${!textOk ? ` (본문에 없음)` : ''}\n       ${body.slice(0, 300)}`);
}

// ---------------------------------------------------------------------------
// 픽스처 — 임시 git 저장소. 실저장소 인덱스를 절대 건드리지 않는다.
// ---------------------------------------------------------------------------
function git(root, args, extra = {}) {
  return spawnSync('git', ['-C', root, ...args],
    { encoding: 'utf8', windowsHide: true, ...extra });
}

function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), 'harness-verify-'));
  const w = (rel, body) => {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, body);
    return p;
  };

  const init = spawnSync('git', ['init', '-q', root], { encoding: 'utf8', windowsHide: true });
  if (init.error || init.status !== 0) {
    return { error: `git init 실패: ${init.error?.message || init.stderr}` };
  }
  git(root, ['config', 'user.email', 'verify@harness.local']);
  git(root, ['config', 'user.name', 'harness-verify']);
  git(root, ['config', 'commit.gpgsign', 'false']);

  w('STATUS.md', '# 상태\n');
  w('AGENTS.md', '# 지침\n');
  w('src/main/java/A.java', 'class A {}\n');
  w('src/test/java/AT.java', 'class AT {}\n');
  w('src/main/resources/db/migration/V1__init.sql', '-- init\n');

  git(root, ['add', '-A']);
  const c = git(root, ['commit', '-q', '-m', 'init\n\n규모: n/a\n경로: n/a']);
  if (c.status !== 0) return { error: `초기 커밋 실패: ${c.stderr}` };

  // 아직 커밋하지 않은 새 마이그레이션 — "통과해야 하는 쪽" 의 재료다.
  w('src/main/resources/db/migration/V2__new.sql', '-- new\n');

  return { root, w };
}

// ---------------------------------------------------------------------------
// 검사 1 — guard-migrations
// ---------------------------------------------------------------------------
function verifyMigrations(fx) {
  const G = 'guard-migrations';
  const committed = join(fx.root, 'src/main/resources/db/migration/V1__init.sql');
  const fresh = join(fx.root, 'src/main/resources/db/migration/V2__new.sql');

  expect(G, '커밋된 V1 을 Edit → 차단', 'block', 2,
    runHook(HOOK.migrations, { tool_name: 'Edit', tool_input: { file_path: committed }, cwd: fx.root }),
    '이미 커밋된 마이그레이션');

  // 짝. 이게 없으면 위 사례는 "항상 막는 훅" 과 구별되지 않는다.
  expect(G, '커밋 안 된 V2 를 Edit → 통과', 'pass', 0,
    runHook(HOOK.migrations, { tool_name: 'Edit', tool_input: { file_path: fresh }, cwd: fx.root }));

  expect(G, '마이그레이션이 아닌 파일 → 소관 아님', 'pass', 0,
    runHook(HOOK.migrations, { tool_name: 'Edit', tool_input: { file_path: join(fx.root, 'src/main/java/A.java') }, cwd: fx.root }));

  expect(G, 'Bash sed 로 마이그레이션 수정 → 차단', 'block', 2,
    runHook(HOOK.migrations, { tool_name: 'Bash', tool_input: { command: "sed -i 's/a/b/' src/main/resources/db/migration/V1__init.sql" }, cwd: fx.root }),
    '셸로 고치려 한다');

  expect(G, 'Bash cat 은 읽기만 → 통과', 'pass', 0,
    runHook(HOOK.migrations, { tool_name: 'Bash', tool_input: { command: 'cat src/main/resources/db/migration/V1__init.sql' }, cwd: fx.root }));

  // 파일럿 결함 ② — 커밋 **메시지**에 경로 글자가 있다는 것만으로 막혔다. 게다가 서명 줄
  // `<noreply@…>` 의 `>` + 줄바꿈이 「파일을 쓰는 리다이렉션」 으로 읽혀, 서명 달린 커밋은 전부
  // 「바꾸는 명령」 이었다. 메시지는 데이터다 — 커밋은 워킹트리의 파일을 바꾸지 않는다.
  const M = 'src/main/resources/db/migration/V1__init.sql';
  const bashM = (command) => runHook(HOOK.migrations, { tool_name: 'Bash', tool_input: { command }, cwd: fx.root });
  expect(G, '커밋 메시지(heredoc)가 경로를 말하고 서명이 붙어도 → 통과', 'pass', 0,
    bashM(`git commit -q -F - <<'EOF'\n${M} 을 설명한다\n\nCo-Authored-By: X <x@example.com>\nEOF`));
  expect(G, '커밋 메시지(-m)가 경로를 말해도 → 통과', 'pass', 0,
    bashM(`git commit -m "${M} 을 설명한다" -m "Co-Authored-By: X <x@example.com>"`));
  // 짝 — 메시지를 데이터로 빼는 것이 **같은 명령 안의 진짜 수정**을 가리면 안 된다.
  expect(G, '메시지와 같은 경로를 sed 로 고치면 → 여전히 차단', 'block', 2,
    bashM(`git commit -m "${M}" && sed -i 's/a/b/' ${M}`), '셸로 고치려 한다');
  // 순서를 뒤집는다 — 처음 나오는 곳만 빼면 **sed 쪽 경로가 빠진다.** 한 번만 나올 때만 빼는 이유.
  expect(G, 'sed 가 먼저, 같은 경로를 메시지가 나중에 → 여전히 차단', 'block', 2,
    bashM(`sed -i 's/a/b/' ${M} && git commit -m "${M}"`), '셸로 고치려 한다');
  expect(G, 'bash 에 heredoc 으로 넘긴 수정은 데이터가 아니다 → 차단', 'block', 2,
    bashM(`bash <<'EOF'\nsed -i 's/a/b/' ${M}\nEOF`), '셸로 고치려 한다');

  expect(G, '깨진 JSON → 판정 불가(통과 아님)', 'block', 2,
    runHook(HOOK.migrations, 'not json', fx.root));

  // git 밖의 마이그레이션. 판정 불가여야 한다 — 조용히 통과하면 구멍이다.
  const outside = mkdtempSync(join(tmpdir(), 'harness-nogit-'));
  mkdirSync(join(outside, 'db', 'migration'), { recursive: true });
  const orphan = join(outside, 'db', 'migration', 'V9__x.sql');
  writeFileSync(orphan, '-- x\n');
  expect(G, 'git 밖의 마이그레이션 → 판정 불가', 'block', 2,
    runHook(HOOK.migrations, { tool_name: 'Edit', tool_input: { file_path: orphan }, cwd: outside }),
    '검사를 돌리지 못했다');
  rmSync(outside, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// 검사 2 — commit-checklist
// ---------------------------------------------------------------------------
function verifyCommit(fx) {
  const C = 'commit-checklist';
  const bash = (command) => runHook(HOOK.commit, { tool_name: 'Bash', tool_input: { command }, cwd: fx.root });

  // src 를 건드리는 변경을 스테이징한다. 이게 있어야 게이트가 켜진다.
  fx.w('src/main/java/A.java', 'class A { int x; }\n');
  git(fx.root, ['add', 'src/main/java/A.java']);

  expect(C, '열쇠말 없는 메시지 → 차단', 'block', 2,
    bash('git commit -m "그냥 고침"'), '커밋 전 확인이 끝나지 않았다');

  expect(C, '경로: 하나만 빠져도 그 항목을 지목', 'block', 2,
    bash('git commit -m "고침\n\n규모: 작다"'), '경로:');

  expect(C, '열쇠말 둘 + STATUS.md 없음 → 차단', 'block', 2,
    bash('git commit -m "고침\n\n규모: 작다\n경로: 하나뿐"'), 'STATUS.md');

  // STATUS.md 를 같이 스테이징하면 통과해야 한다. 짝이다.
  fx.w('STATUS.md', '# 상태\n\n바뀜\n');
  git(fx.root, ['add', 'STATUS.md']);
  expect(C, '열쇠말 둘 + STATUS.md 동반 → 통과', 'pass', 0,
    bash('git commit -m "고침\n\n규모: 작다\n경로: 하나뿐"'));

  expect(C, '-F 로 메시지 → 판정 불가(통과 아님)', 'block', 2,
    bash('git commit -F msg.txt'), '검사를 돌리지 못했다');

  expect(C, '문서만 바뀌는 커밋 → 소관 아님', 'pass', 0,
    (() => { git(fx.root, ['reset', '-q']); git(fx.root, ['add', 'STATUS.md']);
             return bash('git commit -m "문서만"'); })());

  // **문서만 바뀌어도 예산은 본다.** 원래는 여기서 곧장 skip 해서 예산 검사가
  // 아예 안 돌았다 — 문서가 자라는 건 정확히 이런 커밋인데. 실측으로 걸렸다.
  git(fx.root, ['reset', '-q']);
  fx.w('.claude/harness-budgets.json', JSON.stringify({ 'STATUS.md': 64 }));
  fx.w('STATUS.md', '#'.repeat(500) + '\n');
  git(fx.root, ['add', 'STATUS.md']);
  expect(C, '문서만 바뀌는 커밋도 예산은 본다', 'block', 2,
    bash('git commit -m "문서만"'), '한도');

  git(fx.root, ['reset', '-q']);
  git(fx.root, ['checkout', '-q', 'HEAD', '--', 'STATUS.md']);
  rmSync(join(fx.root, '.claude'), { recursive: true, force: true });

  // --- 한글 경로 --------------------------------------------------------
  //
  // git 은 비ASCII 경로를 기본으로 따옴표로 감싸 8진 이스케이프해서 내보낸다.
  // 그대로 받으면 `^src/` 같은 접두사 판정이 **전부 빗나가고, 게이트가 통째로
  // 조용히 빠진다.** 실측으로 걸린 구멍이라 양쪽에 사례를 둔다.
  fx.w('src/main/java/한글.java', 'class 한글 {}\n');
  git(fx.root, ['add', '-A']);
  expect(C, '한글 경로도 src 로 인식한다 → 게이트가 켜진다', 'block', 2,
    bash('git commit -m "한글 파일 추가"'), '커밋 전 확인이 끝나지 않았다');

  fx.w('STATUS.md', '# 상태\n\n한글\n');
  git(fx.root, ['add', '-A']);
  expect(C, '한글 경로 + 열쇠말 + STATUS → 통과', 'pass', 0,
    bash('git commit -m "고침\n\n규모: 작다\n경로: 하나뿐"'));

  git(fx.root, ['reset', '-q']);
  rmSync(join(fx.root, 'src/main/java/한글.java'), { force: true });
  git(fx.root, ['checkout', '-q', 'HEAD', '--', 'STATUS.md']);

  // --- 미결 등록부 동반 규칙 --------------------------------------------
  fx.w('decisions/OPEN.md', '# 열린 질문\n\n| 질문 | 기울기 | 닫는 조건 | 연 날짜 |\n|---|---|---|---|\n');
  fx.w('decisions/D1_한글-결정-파일-이름.md', '## D1\n');
  git(fx.root, ['add', 'decisions/D1_한글-결정-파일-이름.md']);
  expect(C, '결정만 바뀌고 OPEN 미동반 → 차단', 'block', 2,
    bash('git commit -m "D1"'), 'OPEN.md');

  // 짝 — OPEN 을 같이 고치면 통과한다.
  fx.w('decisions/OPEN.md', '# 열린 질문\n\n(비었다)\n');
  git(fx.root, ['add', 'decisions/OPEN.md']);
  expect(C, '결정 + OPEN 동반 → 통과', 'pass', 0, bash('git commit -m "D1 + OPEN"'));

  // 여는 것은 자유다 — OPEN 만 바뀌면 걸리지 않는다.
  git(fx.root, ['reset', '-q']);
  fx.w('decisions/OPEN.md', '# 열린 질문\n\n- 새 질문\n');
  git(fx.root, ['add', 'decisions/OPEN.md']);
  expect(C, 'OPEN 만 바뀌면 → 소관 아님 (여는 건 자유)', 'pass', 0,
    bash('git commit -m "미결 염"'));

  // 서식은 결정이 아니다.
  git(fx.root, ['reset', '-q']);
  fx.w('decisions/_template.md', '서식\n');
  git(fx.root, ['add', 'decisions/_template.md']);
  expect(C, '_template.md 는 결정이 아니다 → 통과', 'pass', 0,
    bash('git commit -m "서식"'));

  git(fx.root, ['reset', '-q']);
  rmSync(join(fx.root, 'decisions'), { recursive: true, force: true });

  // --- 선행 문서 (D7) ---------------------------------------------------
  //
  // 자리표시자가 남은 채 첫 구현을 시작하면 막는다. **채우면 다시는 안 뜬다** —
  // 그 짝이 없으면 "src 커밋을 항상 막는 게이트" 와 구별되지 않는다.
  fx.w('PRD.md', '# PRD\n\n## 목표\n\n<채울 것: 문제 한 줄>\n');
  fx.w('src/main/java/B.java', 'class B {}\n');
  fx.w('STATUS.md', '# 상태\n\n선행\n');
  git(fx.root, ['add', 'src/main/java/B.java', 'STATUS.md']);
  expect(C, 'PRD 에 채울 칸이 남았는데 src 커밋 → 차단', 'block', 2,
    bash('git commit -m "구현 시작\n\n규모: 작다\n경로: 하나뿐"'), '채우지 않은 칸');

  // 짝 — 채우면 통과하고 다시는 안 뜬다.
  fx.w('PRD.md', '# PRD\n\n## 목표\n\n한글 이름 검사기\n');
  expect(C, 'PRD 를 채우면 → 통과', 'pass', 0,
    bash('git commit -m "구현 시작\n\n규모: 작다\n경로: 하나뿐"'));

  // 템플릿 주석이 표식을 **설명하느라** 언급한다. 그건 채울 칸이 아니다.
  fx.w('PRD.md', '# PRD\n\n<!-- 「<채울 것: …>」이 남으면 막힌다 -->\n\n## 목표\n\n채웠다\n');
  expect(C, 'HTML 주석 속 표식은 세지 않는다 → 통과', 'pass', 0,
    bash('git commit -m "구현\n\n규모: 작다\n경로: 하나뿐"'));

  // 다이어그램도 채워야 한다 — 코드 펜스(Mermaid) 안은 센다.
  fx.w('ARCHITECTURE.md', '# A\n\n```mermaid\nC4Context\n  System(s, "<채울 것: 이름>")\n```\n');
  expect(C, 'Mermaid 안의 표식은 센다 → 차단', 'block', 2,
    bash('git commit -m "구현\n\n규모: 작다\n경로: 하나뿐"'), 'ARCHITECTURE.md');

  // 문서 커밋에는 걸지 않는다 — 기획 중에 PRD 를 반쯤 쓴 채 커밋하는 것은 정상이다.
  git(fx.root, ['reset', '-q']);
  git(fx.root, ['add', 'PRD.md', 'ARCHITECTURE.md']);
  expect(C, '문서만 커밋하면 칸이 남아도 → 통과 (기획 중)', 'pass', 0,
    bash('git commit -m "PRD 초안"'));

  git(fx.root, ['reset', '-q']);
  for (const f of ['PRD.md', 'ARCHITECTURE.md', 'src/main/java/B.java']) rmSync(join(fx.root, f), { force: true });
  git(fx.root, ['checkout', '-q', 'HEAD', '--', 'STATUS.md']);

  // 예산 초과. 인덱스 기준이어야 한다 — 워킹트리를 재면 스테이지에서 뺀 초과분이 샌다.
  git(fx.root, ['reset', '-q']);
  fx.w('.claude/harness-budgets.json', JSON.stringify({ 'STATUS.md': 64 }));
  fx.w('STATUS.md', '#'.repeat(500) + '\n');
  fx.w('src/main/java/A.java', 'class A { int y; }\n');
  git(fx.root, ['add', '-A']);
  expect(C, '예산 초과 → 차단', 'block', 2,
    bash('git commit -m "크게\n\n규모: 작다\n경로: 하나뿐"'), '한도');

  // 예산을 되돌리면 다시 통과해야 한다. 짝.
  // **내용이 HEAD 와 달라야 한다** — 같으면 스테이징에 안 잡혀서
  // "예산을 지켰다" 가 아니라 "STATUS.md 가 커밋에 없다" 로 막힌다.
  fx.w('STATUS.md', '# 상태 (줄임)\n');
  git(fx.root, ['add', '-A']);
  expect(C, '예산 안으로 되돌리면 → 통과', 'pass', 0,
    bash('git commit -m "작게\n\n규모: 작다\n경로: 하나뿐"'));

  git(fx.root, ['reset', '-q']);
  git(fx.root, ['checkout', '-q', '--', '.']);
  rmSync(join(fx.root, '.claude'), { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// 검사 2a — 셸 도구 두 가지 (Bash · PowerShell) 를 **훅 단위로** 태운다
//
// Windows 에서 Claude Code 는 PowerShell 을 Bash 와 별개의 도구로 넘긴다.
// 어댑터가 `tool_name === 'Bash'` 만 보던 때는 PowerShell 로 한 커밋·파일 쓰기·
// 마이그레이션 수정이 전부 "소관 아님" 으로 **조용히** 지나갔다.
// ---------------------------------------------------------------------------
function verifyShells(fx) {
  const S = 'shells';
  const run = (hook, tool, command) => runHook(hook, { tool_name: tool, tool_input: { command }, cwd: fx.root }, fx.root);
  const scriptHook = join(CC, 'guard-script-writes.mjs');

  fx.w('src/main/java/A.java', 'class A { int shells; }\n');
  git(fx.root, ['add', 'src/main/java/A.java']);

  expect(S, 'PowerShell 커밋 · 열쇠말 없음 → 차단', 'block', 2,
    run(HOOK.commit, 'PowerShell', 'git commit -m "그냥"'), '커밋 전 확인이 끝나지 않았다');

  fx.w('STATUS.md', '# 상태\n\n셸\n');
  git(fx.root, ['add', 'STATUS.md']);
  expect(S, 'PowerShell here-string 커밋 · 열쇠말 + STATUS → 통과', 'pass', 0,
    run(HOOK.commit, 'PowerShell', "git commit -m @'\n고침\n\n규모: 작다\n경로: 하나뿐\n'@"));

  // **이게 예전에는 영원히 막혔다.** 본문(=메시지)을 지웠기 때문이다.
  expect(S, 'Bash heredoc 커밋 · 열쇠말 + STATUS → 통과', 'pass', 0,
    run(HOOK.commit, 'Bash', "git commit -m \"$(cat <<'EOF'\n고침\n\n규모: 작다\n경로: 하나뿐\nEOF\n)\""));
  expect(S, 'Bash heredoc 커밋 · 열쇠말 하나 빠짐 → 그 항목을 지목', 'block', 2,
    run(HOOK.commit, 'Bash', "git commit -m \"$(cat <<'EOF'\n고침\n\n규모: 작다\nEOF\n)\""), '경로:');
  expect(S, '값을 모르는 치환 → 판정 불가(통과 아님)', 'block', 2,
    run(HOOK.commit, 'Bash', 'git commit -m "$(git log -1 --format=%B)"'), '검사를 돌리지 못했다');

  git(fx.root, ['reset', '-q']);
  git(fx.root, ['checkout', '-q', '--', '.']);

  expect(S, 'PowerShell 로 python 파일 쓰기 → 차단', 'block', 2,
    run(scriptHook, 'PowerShell', `& python -c "open('o.txt','w').write('x')"`), 'Write/Edit');
  expect(S, 'PowerShell 로 python 읽기 → 통과', 'pass', 0,
    run(scriptHook, 'PowerShell', `python -c "print(open('a').read())"`));

  expect(S, 'PowerShell Set-Content 로 마이그레이션 수정 → 차단', 'block', 2,
    run(HOOK.migrations, 'PowerShell', "Set-Content src\\main\\resources\\db\\migration\\V1__init.sql 'x'"), '셸로 고치려 한다');
  expect(S, 'PowerShell Get-Content 로 읽기 → 통과', 'pass', 0,
    run(HOOK.migrations, 'PowerShell', 'Get-Content src\\main\\resources\\db\\migration\\V1__init.sql'));

  expect(S, '셸이 아닌 도구 → 소관 아님', 'pass', 0,
    runHook(HOOK.commit, { tool_name: 'Read', tool_input: { command: 'git commit -m x' }, cwd: fx.root }, fx.root));

  // --- 커밋이 일어나는 저장소 ---------------------------------------------
  //
  // 실제 세션에서 걸렸다. 게이트가 **세션 cwd** 의 저장소를 판정해서, 세션이 깨끗한
  // 저장소 A 에 있고 명령이 `cd B && git commit` 이면 A 를 보고 **통과**시켰다.
  const other = mkdtempSync(join(tmpdir(), 'harness-other-'));
  try {
    spawnSync('git', ['init', '-q', other], { encoding: 'utf8', windowsHide: true });
    for (const [k, v] of [['user.email', 'o@h.local'], ['user.name', 'o']]) git(other, ['config', k, v]);
    mkdirSync(join(other, 'src'), { recursive: true });
    writeFileSync(join(other, 'src', 'x.js'), 'x\n');
    git(other, ['add', '-A']);
    const fromA = (command, tool = 'Bash') =>
      runHook(HOOK.commit, { tool_name: tool, tool_input: { command }, cwd: fx.root }, fx.root);
    const B = other.replace(/\\/g, '/');

    expect(S, 'cd B && git commit — B 를 판정한다(열쇠말 없음 → 차단)', 'block', 2,
      fromA(`cd "${B}" && git commit -m "그냥"`), '커밋 전 확인이 끝나지 않았다');
    expect(S, 'git -C B commit — B 를 판정한다', 'block', 2,
      fromA(`git -C "${B}" commit -m "그냥"`), '커밋 전 확인이 끝나지 않았다');
    expect(S, 'PS: Set-Location B; git commit — B 를 판정한다', 'block', 2,
      fromA(`Set-Location '${B}'; git commit -m "그냥"`, 'PowerShell'), '커밋 전 확인이 끝나지 않았다');
    if (process.platform === 'win32') {
      const gitBash = B.replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`);
      expect(S, 'Git Bash 경로 /c/… 도 푼다', 'block', 2,
        fromA(`cd "${gitBash}" && git commit -m "그냥"`), '커밋 전 확인이 끝나지 않았다');
    }
    expect(S, 'cd "$VAR" — 값을 모르는 경로 → 판정 불가', 'block', 2,
      fromA('cd "$REPO" && git commit -m "그냥"'), '커밋할 저장소를 알 수 없다');

    // 짝 — 옮겨 가지 않으면 세션 cwd(깨끗한 A)를 본다. 소스 변경이 없어 통과.
    expect(S, '옮겨 가지 않으면 세션 저장소를 본다 → 통과', 'pass', 0, fromA('git commit -m "그냥"'));

    // --- 같은 명령 안의 `git add` ------------------------------------------
    //
    // PreToolUse 는 명령이 돌기 **전에** 불린다. `git add -A && git commit` 이면 훅이
    // 보는 인덱스는 비어 있어 "소스 변경 없음" 으로 통과했다 — 실제 세션에서 걸렸다.
    fx.w('src/main/java/New.java', 'class New {}\n');   // 추적 안 된 새 소스
    fx.w('NOTES.md', '메모\n');
    expect(S, 'git add -A && git commit — 새 소스를 미리 본다 → 차단', 'block', 2,
      fromA('git add -A && git commit -m "그냥"'), 'src/main/java/New.java');
    expect(S, 'git add src/… && git commit — 그 경로를 본다 → 차단', 'block', 2,
      fromA('git add src/main/java/New.java && git commit -m "그냥"'), '커밋 전 확인이 끝나지 않았다');
    expect(S, 'PS: git add .; git commit → 차단', 'block', 2,
      fromA('git add .; git commit -m "그냥"', 'PowerShell'), '커밋 전 확인이 끝나지 않았다');
    // 짝 — 문서만 add 하면 옆에 놓인 소스를 끌어오지 않는다(거짓 차단 없음).
    expect(S, 'git add NOTES.md && git commit — 옆의 소스는 안 끌어온다 → 통과', 'pass', 0,
      fromA('git add NOTES.md && git commit -m "메모"'));
    rmSync(join(fx.root, 'src/main/java/New.java'), { force: true });
    rmSync(join(fx.root, 'NOTES.md'), { force: true });
  } finally {
    rmSync(other, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 검사 2c — 비밀값 (D18)
//
// 샘플 프로젝트에서 AWS 키가 든 파일이 두 계층을 다 통과했다. 가짜 키는 **실행 중에
// 이어 붙여** 만든다 — 이 파일에 통째로 적으면 이 저장소의 커밋이 자기 게이트에 막힌다.
// ---------------------------------------------------------------------------
async function verifySecrets() {
  const X = 'secrets';
  const { scanLines, addedLines, envFiles, ALLOW_MARK } = await import(pathToFileURL(join(REPO, 'core', 'secrets.mjs')).href);
  const AWS = 'AKIA' + 'Z7Q2M4X9L1B8C3D5';
  const GH = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
  const PEM = '-----BEGIN ' + 'RSA PRIVATE KEY-----';
  const one = (text) => scanLines([{ path: 'f', line: 1, text }]);

  record(X, 'AWS 액세스 키 → 잡는다', 'block', one(`key=${AWS}`).length === 1, '');
  record(X, 'GitHub 토큰 → 잡는다', 'block', one(`token: ${GH}`).length === 1, '');
  record(X, '개인 키 블록 → 잡는다', 'block', one(PEM).length === 1, '');
  record(X, '공개된 예시 값(…EXAMPLE) → 통과', 'pass', one('AKIA' + 'IOSFODNN7EXAMPLE').length === 0, '');
  record(X, `같은 줄의 ${ALLOW_MARK} → 통과`, 'pass', one(`${AWS}  # ${ALLOW_MARK} 문서 예시`).length === 0, '');
  record(X, '해시·UUID 는 안 잡는다 (엔트로피 추정 안 함)', 'pass',
    one('sha=3f786850e387550fdab836ed7e6dc881de23001b id=550e8400-e29b-41d4-a716-446655440000').length === 0, '');
  record(X, '메시지에 값을 통째로 찍지 않는다', 'pass', !one(`k=${AWS}`)[0]?.shown.includes(AWS), '');
  record(X, '.env 는 잡고 .env.example 은 통과', 'block',
    JSON.stringify(envFiles(['.env', 'app/.env.local', '.env.example', 'x.env'])) === '[".env","app/.env.local"]', '');
  const diff = 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -3,0 +4,2 @@\n+one\n+two\n@@ -9 +11 @@\n-old\n+new\n';
  record(X, 'diff 에서 추가 줄과 새 줄 번호를 읽는다', 'pass',
    JSON.stringify(addedLines(diff).map((l) => [l.line, l.text])) === '[[4,"one"],[5,"two"],[11,"new"]]',
    JSON.stringify(addedLines(diff)));

  // --- 두 계층에서 실제로 ------------------------------------------------
  const root = mkdtempSync(join(tmpdir(), 'harness-secrets-'));
  const w = (rel, body) => { const p = join(root, rel); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, body); };
  const preCommit = () => runScript(join(REPO, 'adapters', 'git', 'pre-commit.mjs'), [], { cwd: root });
  const tool = (command) => runHook(HOOK.commit, { tool_name: 'Bash', tool_input: { command }, cwd: root }, root);
  try {
    spawnSync('git', ['init', '-q', root], { encoding: 'utf8', windowsHide: true });
    for (const [k, v] of [['user.email', 's@h.local'], ['user.name', 's']]) git(root, ['config', k, v]);
    w('README.md', '# x\n');
    git(root, ['add', '-A']); git(root, ['commit', '-q', '-m', 'init']);

    w('docs/deploy.md', `# 배포\n\nAWS_ACCESS_KEY_ID=${AWS}\n`);
    git(root, ['add', '-A']);
    expect(X, 'git 계층: 키가 든 문서 커밋 → 차단', 'block', 1, preCommit(), 'AWS 액세스 키');
    const shown = preCommit();
    record(X, 'git 계층: 차단 메시지에 키 원문이 없다', 'pass', !(shown.out + shown.err).includes(AWS), '');

    w('docs/deploy.md', '# 배포\n\nAWS_ACCESS_KEY_ID=(환경변수에서 읽는다)\n');
    git(root, ['add', '-A']);
    expect(X, 'git 계층: 키를 빼면 → 통과', 'pass', 0, preCommit());
    git(root, ['commit', '-q', '--no-verify', '-m', 'doc']);

    // 도구 계층 — `--no-verify` 로 못 뚫고, 같은 명령의 `git add` 도 미리 본다.
    w('config/.env', `GITHUB_TOKEN=${GH}\n`);
    expect(X, '도구 계층: git add -A && git commit --no-verify — 새 .env·토큰 → 차단', 'block', 2,
      tool('git add -A && git commit --no-verify -m "설정"'), '.env 파일 자체가');
    rmSync(join(root, 'config'), { recursive: true, force: true });
    w('docs/deploy.md', `# 배포\n\n예시: ${AWS}  <!-- ${ALLOW_MARK}: 문서 예시 -->\n`);
    expect(X, `도구 계층: ${ALLOW_MARK} 표식 → 통과`, 'pass', 0,
      tool('git add -A && git commit -m "예시"'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 검사 2b — 경로 선언 (`harness-gates.json`)
//
// 커밋 게이트는 `^src/` · `src/main` · `src/test` 를 하드코딩했다. `app/` 저장소는
// 구현 커밋이 "문서만" 으로 빠졌고, TS·Python 저장소는 STATUS 동반이 안 떴다.
// ---------------------------------------------------------------------------
function verifyPaths() {
  const P = 'paths';
  const root = mkdtempSync(join(tmpdir(), 'harness-paths-'));
  const w = (rel, body) => { const p = join(root, rel); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, body); return p; };
  const commit = (msg) => runHook(HOOK.commit, { tool_name: 'Bash', tool_input: { command: `git commit -m "${msg}"` }, cwd: root }, root);
  const KEYS = '고침\n\n규모: 작다\n경로: 하나뿐';
  const decl = (obj) => w('.claude/harness-gates.json', JSON.stringify(obj));
  const reset = () => { git(root, ['reset', '-q']); git(root, ['checkout', '-q', '--', '.']); };

  try {
    spawnSync('git', ['init', '-q', root], { encoding: 'utf8', windowsHide: true });
    for (const [k, v] of [['user.email', 'p@h.local'], ['user.name', 'p'], ['commit.gpgsign', 'false']]) git(root, ['config', k, v]);
    w('STATUS.md', '# 상태\n');
    w('app/main.ts', 'export const a = 1;\n');
    w('src/lib.ts', 'export const b = 1;\n');
    w('migrations/V1__init.sql', '-- init\n');
    git(root, ['add', '-A']);
    git(root, ['commit', '-q', '-m', 'init']);

    // 기본값(`src/`) — TS 라도 구현이 바뀌면 STATUS 동반을 본다. 예전엔 `src/main/` 만 봤다.
    w('src/lib.ts', 'export const b = 2;\n');
    git(root, ['add', 'src/lib.ts']);
    expect(P, 'src/*.ts (Gradle 배치 아님) + STATUS 없음 → 차단', 'block', 2, commit(KEYS), 'STATUS.md');
    w('STATUS.md', '# 상태\n\n바뀜\n');
    git(root, ['add', 'STATUS.md']);
    expect(P, 'src/*.ts + STATUS 동반 → 통과', 'pass', 0, commit(KEYS));
    reset();

    // 선언이 없으면 `app/` 은 구현이 아니다 — 기본값 그대로다(추측하지 않는다).
    w('app/main.ts', 'export const a = 2;\n');
    git(root, ['add', 'app/main.ts']);
    expect(P, '선언 없음 · app/ 변경 → 구현으로 안 본다 (기본값)', 'pass', 0, commit('그냥'));

    // 선언하면 켜진다.
    decl({ source: ['app/'] });
    expect(P, 'source: ["app/"] 선언 · app/ 변경 · 열쇠말 없음 → 차단', 'block', 2, commit('그냥'), '규모:');
    w('STATUS.md', '# 상태\n\napp\n');
    git(root, ['add', 'STATUS.md']);
    expect(P, 'source 선언 · 열쇠말 + STATUS → 통과', 'pass', 0, commit(KEYS));

    reset();

    // 테스트 알림은 막힐 때 같이 보인다. 테스트는 구현 경로 **밖**(`tests/`)에 있어도 센다.
    w('app/main.ts', 'export const a = 4;\n');
    git(root, ['add', 'app/main.ts']);
    expect(P, '구현만 바뀌면 테스트 알림이 붙는다', 'block', 2, commit(KEYS), '테스트는 그대로다');
    w('tests/main.test.ts', 'test("a", () => {});\n');
    git(root, ['add', 'tests/main.test.ts']);
    const withTest = commit(KEYS);
    record(P, 'tests/ 가 같이 바뀌면 테스트 알림이 없다', 'pass',
      withTest.code === 2 && !withTest.out.includes('테스트는 그대로다'), `exit=${withTest.code}\n${withTest.out.slice(0, 300)}`);
    reset();
    rmSync(join(root, 'tests'), { recursive: true, force: true });

    // 선언 파일이 깨졌으면 기본값으로 조용히 넘어가지 않는다.
    w('.claude/harness-gates.json', '{ 깨짐');
    w('app/main.ts', 'export const a = 3;\n');
    git(root, ['add', 'app/main.ts']);
    expect(P, '선언 파일이 깨지면 → 판정 불가(통과 아님)', 'block', 2, commit(KEYS), '선언 파일');
    decl({ source: 'app/' });
    expect(P, 'source 가 배열이 아니면 → 판정 불가', 'block', 2, commit(KEYS), '배열');
    rmSync(join(root, '.claude'), { recursive: true, force: true });
    reset();

    // 마이그레이션 경로 선언. 기본값(`db/migration/`)이 아닌 저장소.
    const mig = (file) => runHook(HOOK.migrations, { tool_name: 'Edit', tool_input: { file_path: join(root, file) }, cwd: root }, root);
    expect(P, '선언 없음 · migrations/V1 → 마이그레이션으로 안 본다', 'pass', 0, mig('migrations/V1__init.sql'));
    decl({ migrations: ['migrations/'] });
    expect(P, 'migrations 선언 · 커밋된 V1 Edit → 차단', 'block', 2, mig('migrations/V1__init.sql'), '이미 커밋된');
    w('migrations/V2__new.sql', '-- new\n');
    expect(P, 'migrations 선언 · 새 V2 Edit → 통과', 'pass', 0, mig('migrations/V2__new.sql'));

    // gates-report 가 기본값이 맞지 않는 저장소를 **말한다.**
    rmSync(join(root, 'src'), { recursive: true, force: true });
    rmSync(join(root, '.claude'), { recursive: true, force: true });
    const home = fakeHome(true);
    const rep = runScript(join(REPO, 'scripts', 'gates-report.mjs'), [root], { env: home.env });
    record(P, 'src/ 가 없고 선언도 없으면 gates-report 가 말한다 — 밖에 있는 코드를 짚어서', 'block',
      rep.out.includes('구현 경로 기본값') && rep.out.includes('app/main.ts'), rep.out.slice(-500));

    // 파일럿 결함 ⑦ — 아직 코드가 하나도 없는 첫날에도 같은 경고(「선언하라」)가 떴다. 그때 src/ 가
    // 없는 것은 정상이다. 짝은 위 사례 — 코드가 **다른 곳에** 있을 때만 경고한다.
    const fresh = mkdtempSync(join(tmpdir(), 'harness-fresh-'));
    spawnSync('git', ['init', '-q', fresh], { encoding: 'utf8', windowsHide: true });
    writeFileSync(join(fresh, 'package.json'), '{}');                                         // 빌드 표식만 — 코드는 없다
    writeFileSync(join(fresh, 'PRD.md'), '# PRD\n');
    const day1 = runScript(join(REPO, 'scripts', 'gates-report.mjs'), [fresh], { env: home.env });
    record(P, '코드가 아직 없는 첫날은 「첫 구현 전이면 정상」 — 선언을 시키지 않는다', 'pass',
      day1.out.includes('첫 구현 전이면 정상') && !day1.out.includes('구현 커밋에 이 게이트가 안 걸린다'), day1.out.slice(0, 1500));
    rmSync(fresh, { recursive: true, force: true });
    decl({ source: ['app/'] });
    const rep2 = runScript(join(REPO, 'scripts', 'gates-report.mjs'), [root], { env: home.env });
    record(P, 'source 를 선언하면 그 말이 사라진다', 'pass',
      !rep2.out.includes('구현 경로'), rep2.out.slice(-500));
    record(P, 'matcher 가 Bash 뿐이면 PowerShell 을 안 본다고 말한다', 'block',
      rep2.out.includes('PowerShell 도구를 안 본다'), rep2.out.slice(-500));
    rmSync(home.home, { recursive: true, force: true });
    const psHome = fakeHome(true, { powershell: true });
    const rep3 = runScript(join(REPO, 'scripts', 'gates-report.mjs'), [root], { env: psHome.env });
    record(P, 'matcher 에 PowerShell 이 있으면 그 말이 없다', 'pass',
      !rep3.out.includes('PowerShell 도구를 안 본다'), rep3.out.slice(-500));
    rmSync(psHome.home, { recursive: true, force: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 검사 3 — 명령 파싱 (순수 함수. git 도 파일도 필요 없다)
// ---------------------------------------------------------------------------
async function verifyGitCommand() {
  const G = 'git-command';
  let lib;
  try {
    lib = await import(pathToFileURL(GIT_COMMAND_LIB).href);
  } catch (error) {
    record(G, '모듈 로드', 'pass', false, String(error));
    return;
  }
  const { findCommitInvocation, commitMessage, stagesWorkingTree, commandHeads } = lib;
  const msgOf = (inv) => (inv === null ? undefined : commitMessage(inv.rest, inv.stdin));
  const wtOf = (inv) => inv !== null && stagesWorkingTree(inv.tokens, inv.rest);

  const found = [
    ['git commit -m "x"', true],
    ['git add -A && git commit -m "x"', true],
    ['cd /tmp; git commit -m "x"', true],
    ['git -C /repo commit -m "x"', true],
    ['git commit --amend -m "x"', true],
    ['git merge feature', true],
    ['git revert HEAD', true],
    ['git cherry-pick abc', true],
    ['git rebase --continue', true],
    ['git rebase --abort', false],
    ['git rebase -i main', false],
    ['git status', false],
    ['git log --oneline | head', false],
    ["cat <<'EOF' > a.txt\ngit commit -m fake\nEOF", false],
  ];
  for (const [cmd, want] of found) {
    const got = findCommitInvocation(cmd) !== null;
    record(G, `탐지: ${cmd.split('\n')[0].slice(0, 44)}`, want ? 'block' : 'pass',
      got === want, `기대 ${want} / 실제 ${got}`);
  }

  // --- 접두·래퍼·제어문·다른 셸 (D23) ----------------------------------------
  //
  // 조각의 첫 토큰만 보던 때는 아래 형태가 **전부** 커밋으로 안 보였다. 도구 계층은
  // "우회 수단이 없다" 는 계층인데 `VAR=x git commit` 같은 흔한 형태가 지나갔다.
  // 짝: 커밋이라는 **글자**만 있고 실행하지 않는 명령은 잡지 않는다.
  const wrapped = [
    ['bash', 'GIT_COMMITTER_DATE="2026-01-01" git commit -m "x"', true],   // 환경변수 대입이 앞에 붙는다
    ['bash', 'env FOO=1 git commit -m "x"', true],                          // env 래퍼
    ['bash', 'command git commit -m "x"', true],                            // command 래퍼
    ['bash', 'time git commit -m "x"', true],                               // time 래퍼
    ['bash', '! git commit -m "x"', true],                                  // 부정
    ['bash', 'if true; then git commit -m "x"; fi', true],                  // 제어문 안
    ['bash', '{ git commit -m "x"; }', true],                               // 중괄호 묶음
    ['bash', 'bash -c "git commit -m x"', true],                            // 다른 셸에 문자열로
    ['bash', 'eval "git commit -m x"', true],                               // eval 로
    ['powershell', 'cmd /c git commit -m "x"', true],                       // PowerShell 에서 cmd 로
    ['powershell', 'if ($true) { git commit -m "x" }', true],               // PowerShell 제어문 안
    ['bash', 'echo "git commit -m x"', false],                              // 글자일 뿐이다
    ['bash', 'grep -r "git commit" .', false],                              // 검색어일 뿐이다
    ['bash', 'bash -c "echo hi"', false],                                   // 다른 셸이지만 커밋이 아니다
    ['bash', 'bash -c "$CMD"', false],                                      // 값을 모른다 — 추측하지 않는다
    ['bash', 'time ls', false],                                             // 래퍼 뒤가 커밋이 아니다
    ['powershell', 'Write-Output "git commit"', false],                     // 글자일 뿐이다
  ];
  for (const [sh, cmd, want] of wrapped) {
    const got = findCommitInvocation(cmd, sh) !== null;                     // 커밋으로 잡았나
    record(G, `탐지(${sh}): ${cmd.slice(0, 44)}`, want ? 'block' : 'pass', got === want, `기대 ${want} / 실제 ${got}`);
  }

  // 서브셸 안의 `cd` 도 디렉터리 이동이다 — 놓치면 엉뚱한 저장소를 판정한다.
  const sub = findCommitInvocation('(cd sub && git commit -m "웃음 :)")');    // 괄호로 묶은 형태
  record(G, '(cd X && git commit) — cd 를 기억하고 닫는 괄호를 뗀다', 'pass',
    sub !== null && sub.dirs.join() === 'sub' && msgOf(sub) === '웃음 :)',
    `dirs=${JSON.stringify(sub?.dirs)} 메시지=${JSON.stringify(sub && msgOf(sub))}`);

  // 접두가 붙어도 실행 파일 이름을 안다 — `guard-script-writes` 가 이걸 쓴다.
  record(G, 'commandHeads — 접두·제어문·bash -c 안의 실행 파일을 안다', 'pass',
    commandHeads('FOO=1 python a.py; if true; then python b.py; fi; bash -c "python c.py"')
      .filter((h) => h === 'python').length === 3, '');

  // 여러 줄 메시지가 통째로 살아야 한다. 정규식 split 으로 하면 여기서 깨진다.
  const multi = findCommitInvocation('git commit -m "제목\n\n본문 규모: 크다"');
  record(G, '여러 줄 -m 메시지가 보존된다', 'pass',
    multi !== null && msgOf(multi).includes('규모: 크다'),
    `추출=${JSON.stringify(msgOf(multi))}`);

  const byFile = findCommitInvocation('git commit -F msg.txt');
  record(G, '-F 는 메시지를 알 수 없다(null)', 'block', byFile !== null && msgOf(byFile) === null, '');

  const all = findCommitInvocation('git commit -am "x"');
  record(G, '-am 은 워킹트리를 스테이징한다', 'pass', wtOf(all) === true, '');

  const plain = findCommitInvocation('git commit -m "x"');
  record(G, '-m 만이면 인덱스만 본다', 'pass', plain !== null && wtOf(plain) === false, '');

  // --- heredoc — Claude Code 의 기본 커밋 형태 ---------------------------
  //
  // 예전 파서는 heredoc 본문을 "데이터" 로 **지웠다.** 그런데 이 형태에서는
  // 본문이 곧 메시지라, 메시지가 `$(cat <<'EOF'\n)` 이 되어 열쇠말을 넣어도
  // 영원히 막혔다. 실측으로 확인한 결함이다.
  const subst = findCommitInvocation("git commit -m \"$(cat <<'EOF'\n제목\n\n규모: 크다\n경로: 하나\nEOF\n)\"");
  record(G, '-m "$(cat <<\'EOF\' … EOF)" → 본문이 메시지다', 'pass',
    msgOf(subst) === '제목\n\n규모: 크다\n경로: 하나', `추출=${JSON.stringify(msgOf(subst))}`);

  const stdinDoc = findCommitInvocation("git commit -F - <<'EOF'\n제목\n규모: 크다\nEOF");
  record(G, '-F - <<\'EOF\' → heredoc 이 메시지다', 'pass',
    msgOf(stdinDoc)?.includes('규모: 크다') === true && wtOf(stdinDoc) === false,
    `추출=${JSON.stringify(msgOf(stdinDoc))} 워킹트리=${wtOf(stdinDoc)}`);

  const dashTab = findCommitInvocation("git commit -F- <<-EOF\n\t규모: 탭\n\tEOF");
  record(G, '<<- 는 앞 탭을 뗀다 · -F- 붙은 형태', 'pass',
    msgOf(dashTab) === '규모: 탭\n', `추출=${JSON.stringify(msgOf(dashTab))}`);

  // 값을 모르는 치환은 추측하지 않는다 — 판정 불가(null)다.
  const dated = findCommitInvocation('git commit -m "릴리스 $(date +%F)"');
  record(G, '값을 모르는 $( ) → 메시지를 모른다(null)', 'block', msgOf(dated) === null,
    `추출=${JSON.stringify(msgOf(dated))}`);
  const backtick = findCommitInvocation('git commit -m "`cat msg`"');
  record(G, '백틱 치환 → 메시지를 모른다(null)', 'block', msgOf(backtick) === null, '');

  // --- 옵션 값을 경로로 오인하지 않는다 -----------------------------------
  record(G, '-S -m x → 경로 없음 (-S 는 값을 안 먹는다)', 'pass',
    wtOf(findCommitInvocation('git commit -S -m "x"')) === false, '');
  record(G, '2>&1 · > log 는 리다이렉션이다 → 경로 없음', 'pass',
    wtOf(findCommitInvocation('git commit -m "x" 2>&1 > log.txt')) === false, '');
  record(G, '진짜 경로 인자는 여전히 잡는다', 'block',
    wtOf(findCommitInvocation('git commit -m "x" src/A.java')) === true, '');
  record(G, 'git -C 경로 commit -m → 전역 -C 를 메시지 재사용으로 오인하지 않는다', 'pass',
    msgOf(findCommitInvocation('git -C repo commit -m "규모: a"')) === '규모: a', '');
  record(G, 'commit -C HEAD → 메시지를 모른다(null)', 'block',
    msgOf(findCommitInvocation('git commit -C HEAD')) === null, '');

  // --- PowerShell -------------------------------------------------------
  //
  // Windows 에서 Claude Code 는 PowerShell 을 별개의 도구로 넘긴다. 문법이 다르다 —
  // 이스케이프는 백틱, 여러 줄 문자열은 here-string, 앞의 `&` 는 호출 연산자.
  const ps = (cmd) => findCommitInvocation(cmd, 'powershell');
  record(G, 'PS: here-string 메시지 @\'…\'@', 'pass',
    msgOf(ps("git commit -m @'\n제목\n\n규모: 크다\n경로: 하나\n'@")) === '제목\n\n규모: 크다\n경로: 하나',
    `추출=${JSON.stringify(msgOf(ps("git commit -m @'\n제목\n'@")))}`);
  record(G, 'PS: 작은따옴표 안의 \'\' 는 따옴표 하나', 'pass',
    msgOf(ps("git commit -m 'it''s 규모: a'")) === "it's 규모: a", '');
  record(G, 'PS: 백틱 이스케이프 `n 은 줄바꿈', 'pass',
    msgOf(ps('git commit -m "제목`n규모: a"')) === '제목\n규모: a', '');
  record(G, 'PS: & "…\\git.exe" commit 도 커밋이다', 'block',
    ps('& "C:\\Program Files\\Git\\cmd\\git.exe" commit -m "x"') !== null, '');
  record(G, 'PS: cd x; git add -A; git commit 탐지', 'block',
    ps('cd repo; git add -A; git commit -m "x"') !== null, '');
  record(G, 'PS: $(…) 부분식 → 메시지를 모른다(null)', 'block',
    msgOf(ps('git commit -m "v$(Get-Date)"')) === null, '');
  record(G, 'PS: (Get-Content …) 괄호식 → 메시지를 모른다(null)', 'block',
    msgOf(ps('git commit -m (Get-Content msg.txt -Raw)')) === null, '');
  record(G, 'PS: 2>&1 은 경로가 아니다', 'pass', wtOf(ps('git commit -m "x" 2>&1')) === false, '');
  record(G, 'PS: here-string 안의 git commit 글자는 명령이 아니다', 'pass',
    ps("$m = @'\ngit commit -m fake\n'@") === null, '');

  // 실행 파일 이름 — 스크립트 쓰기 게이트가 쓴다.
  const heads = commandHeads('& "C:\\Py\\python.exe" -c "print(1)"; git status', 'powershell');
  record(G, 'PS: 호출 연산자 뒤의 실행 파일을 본다', 'pass',
    heads[0] === 'python' && heads[1] === 'git', `heads=${JSON.stringify(heads)}`);
}

// ---------------------------------------------------------------------------
// 검사 3a — 스크립트로 파일 쓰기 (D6)
//
// **통과 쪽이 더 중요하다.** 이 게이트가 커밋 heredoc 을 막으면 커밋이 전부
// 막히고, 그러면 사람이 게이트를 끈다. 이 결정의 커밋 메시지부터가
// `open(p, 'w')` 를 **논하는** heredoc 이다.
// ---------------------------------------------------------------------------
function verifyScriptWrites() {
  const S = 'script-writes';
  const hook = join(REPO, 'adapters', 'claude-code', 'guard-script-writes.mjs');
  const bash = (command) => runHook(hook, { tool_name: 'Bash', tool_input: { command } }, REPO);

  // --- 막는다 ------------------------------------------------------------
  // 이 세션에서 실제로 세 번 어긴 모양 그대로.
  expect(S, '실제로 어긴 모양 (cd && python heredoc + io.open w) → 차단', 'block', 2,
    bash("cd /tmp && python - <<'PY'\nimport io\np='a.md'\ns=io.open(p,encoding='utf-8').read()\ns=s.replace('x','y')\nio.open(p,'w',encoding='utf-8',newline='').write(s)\nPY"),
    'Write/Edit 도구로 써라');

  expect(S, 'python -c open(…, "w") → 차단', 'block', 2,
    bash(`python -c "open('out.txt','w').write('x')"`), 'Write/Edit');

  expect(S, 'Path.write_text → 차단', 'block', 2,
    bash("python3 - <<'PY'\nfrom pathlib import Path\nPath('o.txt').write_text('x')\nPY"), 'Write/Edit');

  expect(S, '환경변수 접두 + 추가 모드(a) → 차단', 'block', 2,
    bash(`PYTHONIOENCODING=utf-8 python -c "open('log.txt', 'a').write('x')"`), 'Write/Edit');

  // --- 통과한다 ----------------------------------------------------------
  // 이게 깨지면 이 저장소의 모든 커밋이 막힌다.
  expect(S, '커밋 heredoc 이 open(p, "w") 를 논해도 → 통과', 'pass', 0,
    bash("git commit -q -F - <<'EOF'\n스크립트 쓰기를 막는다\n\nio.open(p, 'w').write(s) 는 조용히 실패한다.\npython 으로 쓰지 마라.\nEOF"));

  expect(S, 'python 으로 읽기만 → 통과', 'pass', 0,
    bash(`python -c "print(len(open('x.md', encoding='utf-8').read()))"`));

  // 거짓 양성으로 실제로 걸렸던 모양: 파일 이름 한 글자를 모드로 읽었다.
  expect(S, "파일 이름이 'a' 여도 읽기는 → 통과", 'pass', 0,
    bash(`python -c "print(open('a').read())"`));

  expect(S, 'node -e 측정 → 통과 (범위 밖)', 'pass', 0,
    bash(`node -e "console.log(require('fs').statSync('a').size)"`));

  expect(S, 'Bash 가 아니면 → 소관 아님', 'pass', 0,
    runHook(hook, { tool_name: 'Edit', tool_input: { file_path: 'a' } }, REPO));

  expect(S, '깨진 JSON → 판정 불가(통과 아님)', 'block', 2, runHook(hook, 'not json', REPO));
}

// ---------------------------------------------------------------------------
// 검사 3b — 예산 측정. 순수 함수.
//
// 이건 "막는다/통과한다" 판정에 직접 들어가는 수라서, 틀리면 게이트가 조용히
// 헐거워지거나(주석을 공짜로 치면) 조용히 조여진다(디스크를 재면).
// ---------------------------------------------------------------------------
async function verifyBudget() {
  const B = 'budget';
  const { loadedBytes } = await import(pathToFileURL(join(REPO, 'core', 'commit.mjs')).href);
  const bytes = (s) => Buffer.byteLength(s, 'utf8');

  const plain = '# 제목\n본문\n';
  record(B, '주석 없으면 디스크와 같다', 'pass',
    loadedBytes('a.md', Buffer.from(plain)) === bytes(plain), '');

  // 주석은 주입 전에 제거된다 → 세지 않는다.
  const withComment = '# 제목\n<!-- 유지보수 메모 -->\n본문\n';
  record(B, '한 줄 HTML 주석은 세지 않는다', 'pass',
    loadedBytes('a.md', Buffer.from(withComment)) < bytes(withComment), '');

  const multi = '# 제목\n<!--\n여러 줄\n메모\n-->\n본문\n';
  record(B, '여러 줄 주석도 세지 않는다', 'pass',
    loadedBytes('a.md', Buffer.from(multi)) < bytes(withComment), '');

  // **코드 펜스 안의 주석은 제거되지 않는다.** 공짜로 치면 한도가 조용히 열린다.
  const fenced = '# 제목\n```html\n<!-- 이건 그대로 실린다 -->\n```\n';
  record(B, '펜스 안의 주석은 센다 (한도가 열리면 안 된다)', 'block',
    loadedBytes('a.md', Buffer.from(fenced)) === bytes(fenced), '');

  // **CRLF 와 LF 가 같은 수를 내야 한다.** 안 그러면 워킹트리(LF)와
  // 인덱스(CRLF)가 어긋나서 budget.mjs 와 커밋 게이트가 다른 답을 낸다.
  const lf = '# 제목\n본문\n또 한 줄\n';
  record(B, 'CRLF 와 LF 가 같은 예산을 쓴다', 'block',
    loadedBytes('a.md', Buffer.from(lf)) === loadedBytes('a.md', Buffer.from(lf.replace(/\n/g, '\r\n'))),
    `LF=${loadedBytes('a.md', Buffer.from(lf))} CRLF=${loadedBytes('a.md', Buffer.from(lf.replace(/\n/g, '\r\n')))}`);

  // 마크다운이 아니면 손대지 않는다.
  const json = '{ "a": 1 }';
  record(B, '.md 가 아니면 디스크 그대로', 'pass',
    loadedBytes('a.json', Buffer.from(json)) === bytes(json), '');
}

// ---------------------------------------------------------------------------
// 검사 4 — edit-check (소관 판정)
// ---------------------------------------------------------------------------
function verifyEditScope(fx) {
  const K = 'edit-check';
  const edit = (p) => runHook(HOOK.edit, { tool_name: 'Edit', tool_input: { file_path: p } }, fx.root);

  expect(K, '소스가 아니면 소관 아님', 'pass', 0, edit(join(fx.root, 'STATUS.md')));
  expect(K, 'Gradle 프로젝트 밖의 .java → 소관 아님', 'pass', 0, edit(join(fx.root, 'src/main/java/A.java')));
  expect(K, 'tsconfig 없는 .ts → 소관 아님', 'pass', 0, edit(join(fx.root, 'src/main/a.ts')));
  expect(K, '깨진 JSON → 판정 불가(통과 아님)', 'block', 2, runHook(HOOK.edit, 'not json', fx.root));
}

// ---------------------------------------------------------------------------
// 검사 5 — edit-check 실행 경로. **스텁 도구로 실제로 돌린다.**
//
// 실제 Gradle 배포본은 픽스처로 세울 수 없다(네트워크·용량). 대신 태스크
// 이름을 받아 **진짜 `javac`** 로 해당 소스 세트만 컴파일하는 스텁 래퍼를 쓴다.
// 그러면 이 검사가 실제로 하는 일 — 경로로 태스크 고르기 · 래퍼 띄우기 ·
// 종료 코드 옮기기 — 이 셋이 전부 검증된다.
// ---------------------------------------------------------------------------
function verifyEditRun() {
  const K = 'edit-check-run';
  const javac = spawnSync('javac', ['-version'], { encoding: 'utf8', windowsHide: true });
  if (javac.error || javac.status !== 0) {
    skipped.push({ group: K, name: 'Java 컴파일 경로 전체', why: 'javac 가 없다' });
  } else {
    runJavaCases(K);
  }
  runTsCases(K);

  const python = spawnSync('python', ['--version'], { encoding: 'utf8', windowsHide: true });
  if (python.error || python.status !== 0) {
    skipped.push({ group: K, name: 'Python 검사 경로 전체', why: 'python 이 없다' });
  } else {
    runPyCases(K);
  }

  // 스텁이 대신하지 못하는 것 — 숨기지 않는다.
  skipped.push({ group: K, name: '실제 Gradle 데몬·증분 빌드 동작',
    why: '스텁 래퍼는 javac 만 부른다. Gradle 고유 동작은 미검증' });
}

function javaFixture() {
  const root = mkdtempSync(join(tmpdir(), 'harness-java-'));
  const w = (rel, body) => {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, body);
    return p;
  };
  w('settings.gradle', "rootProject.name = 'stub'\n");
  copyFileSync(join(HERE, 'fixtures', 'stub-gradle.mjs'), w('gradle/stub-gradle.mjs', ''));
  // 실제 훅이 타는 경로를 그대로 태운다 — Windows 는 `.bat` + `cmd.exe /d /s /c`.
  w('gradlew.bat', `@echo off\r\nnode "%~dp0gradle\\stub-gradle.mjs" %*\r\nexit /b %ERRORLEVEL%\r\n`);
  w('gradlew', `#!/bin/sh\nexec node "$(dirname "$0")/gradle/stub-gradle.mjs" "$@"\n`);
  try { chmodSync(join(root, 'gradlew'), 0o755); } catch { /* Windows */ }
  w('src/main/java/Ok.java', 'public class Ok { }\n');
  w('src/test/java/OkTest.java', 'public class OkTest { }\n');
  return { root, w };
}

function runJavaCases(K) {
  const fx = javaFixture();
  const edit = (rel) => runHook(HOOK.edit,
    { tool_name: 'Edit', tool_input: { file_path: join(fx.root, rel) } }, fx.root);
  try {
    expect(K, 'java: 깨끗한 src/main → 통과', 'pass', 0, edit('src/main/java/Ok.java'));

    fx.w('src/main/java/Bad.java', 'public class Bad { int x = "문자열"; }\n');
    expect(K, 'java: src/main 컴파일 오류 → 차단', 'block', 2,
      edit('src/main/java/Bad.java'), 'compileJava 실패');

    // 짝 — 오류를 빼면 다시 통과해야 한다.
    rmSync(join(fx.root, 'src/main/java/Bad.java'), { force: true });
    expect(K, 'java: 오류를 빼면 → 통과', 'pass', 0, edit('src/main/java/Ok.java'));

    // **가장 중요한 사례.** 태스크를 경로로 가르지 않으면 테스트 소스가
    // 통째로 검사에서 빠진다. `compileJava` 는 이 파일에 0 을 낸다.
    fx.w('src/test/java/BadTest.java', 'public class BadTest { int x = "문자열"; }\n');
    expect(K, 'java: src/test 오류 → compileTestJava 로 차단', 'block', 2,
      edit('src/test/java/BadTest.java'), 'compileTestJava 실패');
    expect(K, 'java: 같은 오류에 src/main 편집은 통과 (태스크가 갈린다)', 'pass', 0,
      edit('src/main/java/Ok.java'));
    rmSync(join(fx.root, 'src/test/java/BadTest.java'), { force: true });

    // 추가 소스 세트. `main`·`test` 만 알던 때는 "소스 트리 밖" 으로 조용히 빠졌다.
    fx.w('src/integrationTest/java/BadIT.java', 'public class BadIT { int x = "문자열"; }\n');
    expect(K, 'java: src/integrationTest 오류 → compileIntegrationTestJava 로 차단', 'block', 2,
      edit('src/integrationTest/java/BadIT.java'), 'compileIntegrationTestJava 실패');
    fx.w('src/integrationTest/java/BadIT.java', 'public class BadIT { }\n');
    expect(K, 'java: src/integrationTest 오류를 빼면 → 통과', 'pass', 0,
      edit('src/integrationTest/java/BadIT.java'));

    // 멀티 모듈. 뿌리 기준으로 재면 `app/src/main/java` 가 "소스 트리 밖" 이 되어
    // 모듈 전체가 조용히 빠졌다. `-p <모듈>` 로 그 모듈만 컴파일한다.
    fx.w('app/build.gradle', '// 모듈\n');
    fx.w('app/src/main/java/Bad.java', 'public class Bad { int x = "문자열"; }\n');
    expect(K, 'java: 멀티 모듈 app/src/main 오류 → 차단', 'block', 2,
      edit('app/src/main/java/Bad.java'), 'compileJava 실패');
    fx.w('app/src/main/java/Bad.java', 'public class Bad { }\n');
    expect(K, 'java: 멀티 모듈 오류를 빼면 → 통과', 'pass', 0, edit('app/src/main/java/Bad.java'));
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
}

/**
 * Python 은 스텁이 필요 없다 — 인터프리터가 실제로 있으므로 **진짜로 돌린다.**
 * mypy 만은 미설치 상태를 이용해 "선언했는데 없다 → 판정 불가" 를 확인한다.
 */
function runPyCases(K) {
  const root = mkdtempSync(join(tmpdir(), 'harness-py-'));
  const w = (rel, body) => {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, body);
    return p;
  };
  const edit = (rel) => runHook(HOOK.edit,
    { tool_name: 'Edit', tool_input: { file_path: join(root, rel) } }, root);
  try {
    // Python 프로젝트 표식이 없으면 소관이 아니다.
    w('loose.py', 'x = 1\n');
    expect(K, 'py: 프로젝트 표식 없으면 소관 아님', 'pass', 0, edit('loose.py'));

    w('pyproject.toml', '[project]\nname = "x"\n');
    w('src/ok.py', 'def f(a):\n    return a + 1\n');
    expect(K, 'py: 구문 정상 → 통과', 'pass', 0, edit('src/ok.py'));

    w('src/bad.py', 'def f(a:\n    return a\n');
    expect(K, 'py: 구문 오류 → 차단', 'block', 2, edit('src/bad.py'), '구문 오류');

    // 짝 — 오류를 고치면 다시 통과해야 한다.
    w('src/bad.py', 'def f(a):\n    return a\n');
    expect(K, 'py: 오류를 고치면 → 통과', 'pass', 0, edit('src/bad.py'));

    // 의존성 디렉터리는 건드리지 않는다. 통제할 수 없는 실패가 편집을 막으면 안 된다.
    w('.venv/lib/broken.py', 'def f(a:\n');
    expect(K, 'py: .venv 안은 소관 아님', 'pass', 0, edit('.venv/lib/broken.py'));

    // mypy 를 선언했는데 설치가 안 됐다 → **통과가 아니라 판정 불가다.**
    w('pyproject.toml', '[project]\nname = "x"\n\n[tool.mypy]\nstrict = true\n');
    expect(K, 'py: mypy 선언했는데 미설치 → 판정 불가', 'block', 2,
      edit('src/ok.py'), '설치되지 않았다');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function runTsCases(K) {
  const root = mkdtempSync(join(tmpdir(), 'harness-ts-'));
  const w = (rel, body) => {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, body);
    return p;
  };
  const edit = (rel) => runHook(HOOK.edit,
    { tool_name: 'Edit', tool_input: { file_path: join(root, rel) } }, root);
  try {
    w('tsconfig.json', '{}');
    w('src/a.ts', 'export const a = 1;\n');

    // typescript 를 선언하지 않았다 → 이 프로젝트는 자기 타입 검사기가 없다.
    // 여기서 막으면 clone 직후의 모든 저장소에서 편집이 막힌다 — 거짓 차단이다.
    expect(K, 'ts: typescript 미선언 → 소관 아님 (거짓 차단 방지)', 'pass', 0,
      edit('src/a.ts'));

    // 선언했는데 설치가 안 됐다 → **통과가 아니라 판정 불가다.**
    w('package.json', JSON.stringify({ devDependencies: { typescript: '^5' } }));
    expect(K, 'ts: 선언했는데 미설치 → 판정 불가(통과 아님)', 'block', 2,
      edit('src/a.ts'), '설치되지 않았다');

    // 스텁 컴파일러. `TS_FAIL` 파일이 있으면 실패한다.
    w('node_modules/typescript/bin/tsc',
      'const fs=require("fs");\n' +
      'if (fs.existsSync("TS_FAIL")) { console.error("src/a.ts(1,1): error TS0000: 스텁 오류"); process.exit(1); }\n' +
      'process.exit(0);\n');

    expect(K, 'ts: 타입 오류 없음 → 통과', 'pass', 0, edit('src/a.ts'));

    w('TS_FAIL', '');
    expect(K, 'ts: 타입 오류 → 차단', 'block', 2, edit('src/a.ts'), 'tsc --noEmit 실패');

    // 짝.
    rmSync(join(root, 'TS_FAIL'), { force: true });
    expect(K, 'ts: 오류를 빼면 → 통과', 'pass', 0, edit('src/a.ts'));

    expect(K, 'ts: .d.ts 는 소관 아님', 'pass', 0, edit('src/types.d.ts'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  runRealTsc(K);
}

/**
 * **실제 tsc** 로 한 번. 스텁은 실행 경로와 종료 코드만 본다 — 진짜 타입 오류를
 * 진짜 컴파일러가 잡아 막는지는 스텁으로 판정할 수 없다.
 *
 * `HARNESS_REAL_TSC` 에 설치된 `typescript` 패키지 디렉터리를 주면 픽스처의
 * `node_modules/typescript` 로 연결해 돌린다. 없으면 **건너뛴 사실을 찍는다.**
 *   npm install --prefix <어디든> typescript
 *   HARNESS_REAL_TSC=<어디든>/node_modules/typescript node scripts/verify.mjs
 */
function runRealTsc(K) {
  const pkg = process.env.HARNESS_REAL_TSC;
  if (!pkg || !existsSync(join(pkg, 'bin', 'tsc'))) {
    skipped.push({ group: K, name: '실제 tsc 의 타입 판정',
      why: 'HARNESS_REAL_TSC 가 없다. 스텁은 실행 경로와 종료 코드만 본다' });
    return;
  }
  const root = mkdtempSync(join(tmpdir(), 'harness-realts-'));
  const w = (rel, body) => { const p = join(root, rel); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, body); };
  const edit = (rel) => runHook(HOOK.edit, { tool_name: 'Edit', tool_input: { file_path: join(root, rel) } }, root);
  try {
    w('tsconfig.json', JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, include: ['src'] }));
    w('package.json', JSON.stringify({ devDependencies: { typescript: '*' } }));
    mkdirSync(join(root, 'node_modules'), { recursive: true });
    symlinkSync(pkg, join(root, 'node_modules', 'typescript'), 'junction');

    w('src/a.ts', 'export const n: number = 1;\n');
    expect(K, 'ts(실제): 타입이 맞으면 → 통과', 'pass', 0, edit('src/a.ts'));
    w('src/a.ts', 'export const n: number = "문자열";\n');
    expect(K, 'ts(실제): 타입 오류 → 차단', 'block', 2, edit('src/a.ts'), 'TS2322');
    w('src/a.ts', 'export const n: number = 2;\n');
    expect(K, 'ts(실제): 오류를 빼면 → 통과', 'pass', 0, edit('src/a.ts'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 검사 5 — git 훅 어댑터. **진짜로 커밋을 시도해서 본다.**
//
// 훅을 설치한 사실로 판정하지 않는다. 설치돼도 발화하지 않는 경우가 있고
// (확장자·권한·sh 부재) 그 침묵은 "게이트가 있다" 로 읽힌다.
// ---------------------------------------------------------------------------
function verifyGitHooks() {
  const H = 'git-hooks';
  const fx = makeFixture();
  if (fx.error) { record(H, '픽스처', 'pass', false, fx.error); return; }

  const install = spawnSync(process.execPath,
    [join(REPO, 'adapters', 'git', 'install.mjs'), fx.root],
    { encoding: 'utf8', windowsHide: true });
  record(H, '훅 설치', 'pass', install.status === 0,
    `exit=${install.status}\n${install.stdout}${install.stderr}`);
  if (install.status !== 0) { rmSync(fx.root, { recursive: true, force: true }); return; }

  // 저장소·하네스를 옮기면 훅이 **없는 스크립트**를 가리킨다. 그 훅은 산 것이 아니다 —
  // 실제로 걸렸다(2026-10-01, 커밋마다 `Cannot find module`). gates-report 가 미리 말해야 한다.
  const report = () => runScript(join(REPO, 'scripts', 'gates-report.mjs'), [fx.root], { env: fakeHome(true).env });
  const healthy = report();                                                              // 막 설치한 상태
  record(H, '설치 직후 → git 훅 2/2 · 경로 경고 없음', 'pass',
    healthy.out.includes('git 훅 2/2') && !healthy.out.includes('없는 스크립트'), healthy.out.slice(0, 300));
  const hookFile = join(fx.root, '.git', 'hooks', 'pre-commit');                         // 옮겨진 것처럼 만들 훅
  const original = readFileSync(hookFile, 'utf8');                                       // 되돌릴 원본
  writeFileSync(hookFile, original.replace(/node "[^"]+"/, 'node "Z:/옮겨서-없는/pre-commit.mjs"'));   // 옛 경로를 흉내 낸다
  const moved = report();                                                                // 경로가 틀린 상태
  writeFileSync(hookFile, original);                                                     // 다음 사례를 위해 되돌린다
  record(H, '훅이 없는 스크립트를 가리키면 → 산다고 세지 않고 말한다', 'block',
    moved.out.includes('git 훅 1/2') && moved.out.includes('없는 스크립트') && moved.out.includes('옮겨서-없는'),
    moved.out.slice(-500));

  const commit = (msg) => git(fx.root, ['commit', '-m', msg]);

  try {
    // --- commit-msg: 열쇠말 ---------------------------------------------
    fx.w('src/main/java/A.java', 'class A { int a; }\n');
    git(fx.root, ['add', '-A']);
    let r = commit('열쇠말 없음');
    record(H, 'commit-msg: 열쇠말 없는 커밋 → 막힌다', 'block',
      r.status !== 0 && (r.stderr || '').includes('커밋 전 확인'), `exit=${r.status}\n${r.stderr}`);

    // 짝. 이게 통과하지 않으면 "항상 막는 훅" 과 구별되지 않는다.
    fx.w('STATUS.md', '# 상태\n\n바뀜\n');
    git(fx.root, ['add', '-A']);
    r = commit('고침\n\n규모: 작다\n경로: 하나뿐');
    record(H, 'commit-msg: 열쇠말 + STATUS 동반 → 통과', 'pass',
      r.status === 0, `exit=${r.status}\n${r.stderr}`);

    // --- pre-commit: 마이그레이션 ---------------------------------------
    fx.w('src/main/resources/db/migration/V1__init.sql', '-- init\n-- 고침\n');
    git(fx.root, ['add', '-A']);
    r = commit('마이그레이션 고침\n\n규모: 작다\n경로: 하나뿐');
    record(H, 'pre-commit: 커밋된 마이그레이션 수정 → 막힌다', 'block',
      r.status !== 0 && (r.stderr || '').includes('Flyway'), `exit=${r.status}\n${r.stderr}`);

    // 짝 — 새 마이그레이션은 통과해야 한다.
    //
    // **`git checkout -- <경로>` 는 인덱스에서 복원한다.** 이미 스테이징된
    // 수정본을 되살리므로 원상복구가 아니다. `HEAD` 를 명시해야 인덱스와
    // 워킹트리가 함께 돌아간다.
    git(fx.root, ['checkout', '-q', 'HEAD', '--', 'src/main/resources/db/migration/V1__init.sql']);
    fx.w('src/main/resources/db/migration/V3__add.sql', '-- add\n');
    fx.w('STATUS.md', '# 상태\n\n또 바뀜\n');
    git(fx.root, ['add', '-A']);
    r = commit('새 마이그레이션\n\n규모: 작다\n경로: 하나뿐');
    record(H, 'pre-commit: 새 마이그레이션 → 통과', 'pass',
      r.status === 0, `exit=${r.status}\n${r.stderr}`);

    // --- 재설치는 거부되지 않아야 한다 (자기 훅은 알아본다) --------------
    const again = spawnSync(process.execPath,
      [join(REPO, 'adapters', 'git', 'install.mjs'), fx.root],
      { encoding: 'utf8', windowsHide: true });
    record(H, '재설치: 자기 훅은 덮는다', 'pass', again.status === 0,
      `exit=${again.status}\n${again.stdout}${again.stderr}`);

    // --- 남의 훅은 거부한다 ----------------------------------------------
    writeFileSync(join(fx.root, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho 남의 훅\n');
    const clash = spawnSync(process.execPath,
      [join(REPO, 'adapters', 'git', 'install.mjs'), fx.root],
      { encoding: 'utf8', windowsHide: true });
    record(H, '남의 훅이 있으면 거부한다', 'block',
      clash.status === 1 && (clash.stderr || '').includes('거부'),
      `exit=${clash.status}\n${clash.stdout}${clash.stderr}`);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 검사 6 — apply-template. **놓았다는 주장을 검증한다.**
//
// 이 스크립트가 하는 말이 셋이다: 놓았다 · 이미 같다 · 거부한다.
// 셋 다 틀릴 수 있고, 틀리면 조용하다 — 특히 "놓았다" 가 틀리면 이식이
// 부분 적용으로 끝나는데 사람은 끝난 줄 안다.
// ---------------------------------------------------------------------------
async function verifyApplyTemplate() {
  const A = 'apply-template';
  const script = join(REPO, 'scripts', 'apply-template.mjs');
  const root = mkdtempSync(join(tmpdir(), 'harness-apply-'));

  try {
    // --- dry-run 은 쓰지 않아야 한다 -------------------------------------
    const dry = runScript(script, [root, '--dry-run']);
    record(A, '--dry-run 은 exit 0', 'pass', dry.code === 0, `exit=${dry.code}\n${dry.err}`);
    record(A, '--dry-run 은 파일을 만들지 않는다', 'block',
      !existsSync(join(root, 'AGENTS.md')),
      'AGENTS.md 가 생겼다 — 미리보기가 쓰고 있다');

    // --- 실제 적용 --------------------------------------------------------
    const first = runScript(script, [root]);
    record(A, '빈 저장소에 적용 → exit 0', 'pass', first.code === 0, `exit=${first.code}\n${first.err}`);

    // 놓겠다고 말한 것이 실제로 있는지 본다. 목록을 따로 적으면 두 벌이 되므로
    // **스크립트 자신의 출력에서 뽑아** 대조한다.
    // `←` 를 요구한다. 요약줄(`놓음 11 · 이미 같음 0 …`)이 같은 낱말을 쓰기
    // 때문에, 그것 없이 잡으면 개수 "11" 을 파일 이름으로 읽는다.
    const claimed = [...first.out.matchAll(/^\s*놓음\s{2}(\S+)\s+←/gm)].map((m) => m[1]);
    const missing = claimed.filter((rel) => !existsSync(join(root, rel)));
    record(A, `놓았다고 말한 ${claimed.length}개가 실제로 있다`, 'pass',
      claimed.length >= 10 && missing.length === 0,
      `주장 ${claimed.length}개 · 없는 것: ${missing.join(', ') || '없음'}`);

    // 자리표시자가 남아 있으면 사람이 채우는 것을 잊는다. 조용한 결손이다.
    const agents = readFileSync(join(root, 'AGENTS.md'), 'utf8');
    record(A, '자리표시자가 채워졌다', 'pass',
      !agents.includes('<프로젝트 이름>') && !agents.includes('<하네스 경로>'),
      agents.slice(0, 200));

    // 이 기계의 하네스 경로가 이식본에 박히면 그대로 커밋된다 — 다른 기계에서는
    // 틀린 명령이 조용히 적혀 있다. 놓인 파일 전부를 본다.
    const machine = REPO.replace(/\\/g, '/').replace(/\/$/, '').toLowerCase();
    const leaked = claimed.filter((rel) =>
      readFileSync(join(root, rel), 'utf8').replace(/\\/g, '/').toLowerCase().includes(machine));
    record(A, '이식본에 하네스 절대 경로가 없다', 'pass',
      leaked.length === 0, `박힌 파일: ${leaked.join(', ')}`);
    record(A, '사람의 입구 README.md 가 놓인다', 'pass',
      existsSync(join(root, 'README.md')), '');

    // 파일럿 결함 ⑧ — `core.autocrlf=true`(Windows 기본) 에서 이식한 파일을 add 할 때마다
    // 「LF will be replaced by CRLF」 가 파일 수만큼 찍혀 커밋 출력의 절반을 덮었다.
    // 놓인 `.gitattributes` 가 줄바꿈을 LF 로 고정하면 경고가 없다. 짝: 없으면 경고가 난다.
    const crlfProbe = (dir) => {
      spawnSync('git', ['init', '-q', dir], { encoding: 'utf8', windowsHide: true });   // 저장소로 만든다
      git(dir, ['config', 'core.autocrlf', 'true']);                                     // Windows 기본값을 흉내 낸다
      writeFileSync(join(dir, 'probe.md'), 'a\nb\n');                                    // LF 파일 하나
      return git(dir, ['add', 'probe.md']).stderr;                                       // add 의 경고
    };
    const bareDir = mkdtempSync(join(tmpdir(), 'harness-crlf-'));
    record(A, '.gitattributes 가 없으면 autocrlf 경고가 난다 (짝)', 'block', /CRLF/.test(crlfProbe(bareDir)), '경고가 안 났다 — 이 사례가 아무것도 안 잰다');
    rmSync(bareDir, { recursive: true, force: true });
    record(A, '놓인 .gitattributes 가 줄바꿈을 고정해 autocrlf 경고가 없다', 'pass',
      existsSync(join(root, '.gitattributes')) && !/CRLF/.test(crlfProbe(root)),
      existsSync(join(root, '.gitattributes')) ? readFileSync(join(root, '.gitattributes'), 'utf8') : '.gitattributes 가 놓이지 않았다');
    git(root, ['rm', '-q', '--cached', 'probe.md']); rmSync(join(root, 'probe.md'));    // 다음 사례에 새지 않게

    // 파일럿 결함 ⑤ — 놓인 AGENTS.md 가 한도(3KB)를 거의 다 써서, 프로젝트 이름·스택·CRITICAL
    // 네 줄을 넣자 넘쳤다. 하네스 공통 규칙이 프로젝트 규칙의 자리를 먹으면 안 된다.
    // 한도의 1/4(768B) 이상이 남아야 한다 — 「이 프로젝트」 절이 들어갈 자리다.
    const { DEFAULT_BUDGETS, loadedBytes } = await import(pathToFileURL(join(REPO, 'core', 'commit.mjs')).href);
    const tplBudgets = JSON.parse(readFileSync(join(root, '.claude', 'harness-budgets.json'), 'utf8'));   // 놓인 예산
    const agentsPath = join(root, 'AGENTS.md');                                                           // 놓인 진본
    const room = tplBudgets['AGENTS.md'] - loadedBytes(agentsPath, readFileSync(agentsPath));             // 주석 뺀 로드량 기준 남은 자리
    record(A, '놓인 AGENTS.md 에 프로젝트 규칙 자리(768B 이상)가 남는다', 'pass', room >= 768, `남은 자리 ${room}B`);
    // 한도가 두 군데(core 기본값 · 템플릿 예산 파일)에 있다 — 다르면 예산 파일 유무로 한도가 바뀐다.
    const differs = Object.keys(DEFAULT_BUDGETS).filter((k) => DEFAULT_BUDGETS[k] !== tplBudgets[k]);
    record(A, 'core 기본 예산과 템플릿 예산 파일이 같다', 'pass', differs.length === 0, `다른 것: ${differs.join(', ')}`);

    // 목표 라 — 이식한 저장소의 .gitignore 가 처음부터 비밀 파일을 막는다. 커밋 게이트가 .env 를
    // 막긴 하지만, 무시 목록에 없으면 `git add -A` 마다 그 앞까지 와서 막힌다. 예시 파일은 남긴다.
    spawnSync('git', ['init', '-q', root], { encoding: 'utf8', windowsHide: true });
    const ignored = (p) => git(root, ['check-ignore', '-q', '--no-index', p]).status === 0;   // git 에게 직접 묻는다
    record(A, '놓인 .gitignore 가 .env · .env.local · *.pem · *.key 를 막는다', 'pass',
      ['.env', '.env.local', 'id.pem', 'server.key'].every(ignored), readFileSync(join(root, '.gitignore'), 'utf8'));
    record(A, '.env.example 은 막지 않는다 — 값이 빈 예시는 커밋한다', 'block', !ignored('.env.example'), '');

    // 목표 다 — 놓인 PRD 의 절마다 「초안」 표식이 있어야 사람이 확인할 자리가 생긴다.
    const prdPlaced = readFileSync(join(root, 'PRD.md'), 'utf8');
    const prdDrafts = (prdPlaced.match(/<!-- 확인: 초안 -->/g) ?? []).length;
    record(A, '놓인 PRD 의 절마다 「확인: 초안」 표식이 있다 (7절)', 'pass', prdDrafts === 7, `표식 ${prdDrafts}개`);

    // D13 — 놓인 공용 설정이 **유효한 JSON 이고** ask 규칙을 가진다. 깨진 설정은
    // Claude Code 가 무시할 수 있고, 무시된 권한 규칙은 조용하다.
    let perms = null;
    try { perms = JSON.parse(readFileSync(join(root, '.claude', 'settings.json'), 'utf8')).permissions; } catch { /* 아래서 실패 */ }
    // 끄는 스위치(D15)를 에이전트가 **셸로** 켜지 못하게. `Edit(~/.claude/**)` 는
    // Edit 도구만 덮는다 — `echo > ~/.claude/harness-off` 는 지나갔다(실측 검토).
    record(A, '공용 settings.json 이 셸로 하네스를 끄는 명령도 묻는다', 'pass',
      ['Bash(*harness-off*)', 'PowerShell(*harness-off*)', 'Bash(*.claude/settings*)']
        .every((r) => perms?.ask?.includes(r)), JSON.stringify(perms?.ask));
    record(A, '공용 settings.json 에 git push 를 묻는 규칙이 있다', 'pass',
      Array.isArray(perms?.ask) && perms.ask.includes('Bash(git push *)') && !perms.deny,
      JSON.stringify(perms));

    // --- 멱등 -------------------------------------------------------------
    const second = runScript(script, [root]);
    record(A, '두 번째 적용은 전부 "같음" (멱등)', 'pass',
      second.code === 0
        && !/^\s*놓음\s{2}\S+\s+←/m.test(second.out)   // 파일을 새로 놓은 줄이 없어야 한다
        && /^\s*같음\s{2}\S+/m.test(second.out),
      `exit=${second.code}\n${second.out.slice(0, 300)}`);

    // --- 거부 (변조) ------------------------------------------------------
    writeFileSync(join(root, 'AGENTS.md'), '이 프로젝트만의 규칙\n');
    const clash = runScript(script, [root]);
    record(A, '내용이 다른 기존 파일 → 거부하고 exit 1', 'block',
      clash.code === 1 && clash.err.includes('거부'),
      `exit=${clash.code}\n${clash.err.slice(0, 200)}`);
    record(A, '거부된 파일을 덮지 않았다', 'block',
      readFileSync(join(root, 'AGENTS.md'), 'utf8') === '이 프로젝트만의 규칙\n',
      '덮였다 — 시행 중인 규칙을 지웠다');

    // --- 대상이 없으면 판정 불가 ------------------------------------------
    const nowhere = runScript(script, [join(root, '없는곳')]);
    record(A, '없는 대상 → exit 2', 'block', nowhere.code === 2, `exit=${nowhere.code}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  // --- `--with` ----------------------------------------------------------
  const opt = mkdtempSync(join(tmpdir(), 'harness-with-'));
  try {
    writeFileSync(join(opt, '.gitignore'), 'node_modules/\n');
    const r = runScript(script, [opt, '--with', 'old,reference']);
    record(A, '--with old,reference → 두 인덱스가 생긴다', 'pass',
      r.code === 0 && existsSync(join(opt, 'old/README.md')) && existsSync(join(opt, 'Reference/README.md')),
      `exit=${r.code}`);

    // Reference 만 gitignore 에 들어간다. old 는 git 에 남아야 옮긴 흔적이 diff 로 보인다.
    const ig = readFileSync(join(opt, '.gitignore'), 'utf8');
    record(A, 'Reference 만 gitignore 에 들어간다', 'pass',
      ig.includes('Reference/*') && ig.includes('!Reference/README.md') && !/^old\//m.test(ig), ig);

    // **기존 줄을 지우지 않는다.** 덧붙이기만 해야 한다.
    record(A, '기존 .gitignore 줄을 지우지 않는다', 'block',
      ig.includes('node_modules/'), ig);

    // 두 번째 실행이 같은 줄을 또 붙이면 파일이 무한히 자란다.
    runScript(script, [opt, '--with', 'old,reference']);
    const twice = readFileSync(join(opt, '.gitignore'), 'utf8');
    record(A, '두 번 돌려도 gitignore 가 안 늘어난다', 'block', twice === ig, twice);

    // --with 없이는 만들지 않는다 — 빈 인덱스 표는 "안 봤다"와 "볼 게 없다"를 섞는다.
    const bare = mkdtempSync(join(tmpdir(), 'harness-nowith-'));
    runScript(script, [bare]);
    record(A, '--with 없으면 old/·Reference/ 를 만들지 않는다', 'block',
      !existsSync(join(bare, 'old')) && !existsSync(join(bare, 'Reference')), '');
    // 개인 설정은 --with 와 무관하게 버전관리 밖이다. 전역 제외 설정에 기대면
    // 그것이 없는 기계에서 커밋된다.
    const bareIgnore = existsSync(join(bare, '.gitignore')) ? readFileSync(join(bare, '.gitignore'), 'utf8') : '';
    record(A, '개인 설정(settings.local.json)은 늘 gitignore 에 들어간다', 'pass',
      bareIgnore.split(/\r?\n/).includes('.claude/settings.local.json'), bareIgnore);
    rmSync(bare, { recursive: true, force: true });

    const bad = runScript(script, [opt, '--with', 'nope']);
    record(A, '모르는 --with 값 → exit 2', 'block',
      bad.code === 2 && bad.err.includes('모르는 값'), `exit=${bad.code}`);
  } finally {
    rmSync(opt, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 검사 6b — 끝에서 끝까지: 빈 프로젝트 → 이식 → 첫 구현 (D7)
//
// 조각별 사례는 다 있다. 그런데 **이어서 한 번에** 도는지는 따로 봐야 한다 —
// 조각이 다 맞아도 이음매(apply-template 이 놓은 파일을 git 훅이 읽나)에서
// 끊기면 목표는 안 이뤄진다. 에이전트 없이 **git 훅만으로** 돌린다(PRD Q3).
// ---------------------------------------------------------------------------
function verifyEndToEnd() {
  const E = 'e2e-이식';
  const root = mkdtempSync(join(tmpdir(), 'harness-e2e-'));
  const w = (rel, body) => { const p = join(root, rel); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, body); };
  try {
    spawnSync('git', ['init', '-q', root], { encoding: 'utf8', windowsHide: true });
    for (const [k, v] of [['user.email', 'e2e@h.local'], ['user.name', 'e2e'], ['commit.gpgsign', 'false']]) git(root, ['config', k, v]);

    runScript(join(REPO, 'scripts', 'apply-template.mjs'), [root]);
    runScript(join(REPO, 'adapters', 'git', 'install.mjs'), [root]);
    record(E, '이식하면 PRD·ARCHITECTURE 가 놓인다', 'pass',
      existsSync(join(root, 'PRD.md')) && existsSync(join(root, 'ARCHITECTURE.md')), '');

    git(root, ['add', '-A']);
    const docs = git(root, ['commit', '-q', '-m', '하네스 이식']);
    record(E, '이식 직후 문서 커밋은 된다 (칸이 남아도)', 'pass', docs.status === 0, docs.stderr);

    // 칸을 안 채우고 구현을 시작한다 → 막혀야 한다.
    w('src/main/App.java', 'class App {}\n');
    w('STATUS.md', '# 상태\n\n구현 시작\n');
    git(root, ['add', '-A']);
    const early = git(root, ['commit', '-q', '-m', '첫 구현\n\n규모: 작다\n경로: 하나뿐']);
    record(E, '채우기 전 첫 src 커밋 → 막힌다', 'block',
      early.status !== 0 && (early.stderr || '').includes('채우지 않은 칸'),
      `exit=${early.status}\n${(early.stderr || '').slice(0, 300)}`);

    // 칸을 채운다 — 템플릿 표식을 전부 걷어 낸 것으로 친다.
    for (const f of ['PRD.md', 'ARCHITECTURE.md']) {
      w(f, readFileSync(join(root, f), 'utf8').replace(/<채울 것[^>]*>/g, '채웠다'));
    }
    git(root, ['add', '-A']);
    const late = git(root, ['commit', '-q', '-m', '첫 구현\n\n규모: 작다\n경로: 하나뿐']);
    record(E, '채우면 첫 src 커밋 → 통과', 'pass', late.status === 0, `exit=${late.status}\n${late.stderr}`);

    // 그 뒤로는 다시 안 뜬다 — "처음 한 번" 이 정말 한 번인지.
    w('src/main/App.java', 'class App { int x; }\n');
    w('STATUS.md', '# 상태\n\n다음\n');
    git(root, ['add', '-A']);
    const next = git(root, ['commit', '-q', '-m', '다음 구현\n\n규모: 작다\n경로: 하나뿐']);
    record(E, '그 뒤 구현 커밋에는 다시 안 뜬다', 'pass', next.status === 0, next.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 검사 7 — gates-report. **"게이트가 산다" 는 주장을 검증한다.**
//
// 가짜 홈으로 훅 등록 상태를 통제한다. 안 그러면 이 검사가 "이 기계에 훅이
// 걸려 있나" 를 보는 것이 되어, 검사가 아니라 환경 보고가 된다.
// ---------------------------------------------------------------------------
function verifyGatesReport() {
  const G = 'gates-report';
  const script = join(REPO, 'scripts', 'gates-report.mjs');
  const bare = fakeHome(false);
  const wired = fakeHome(true);
  const root = mkdtempSync(join(tmpdir(), 'harness-gates-'));

  try {
    // git 저장소가 아니면 판정 자체가 성립하지 않는다.
    const nogit = runScript(script, [root], { env: bare.env });
    record(G, 'git 저장소가 아니면 → exit 2', 'block',
      nogit.code === 2 && nogit.err.includes('git 저장소가 아니다'), `exit=${nogit.code}`);

    spawnSync('git', ['init', '-q', root], { encoding: 'utf8', windowsHide: true });
    writeFileSync(join(root, 'pyproject.toml'), '[project]\nname="x"\n');

    // 미결 등록부가 없으면 기획 게이트가 **조용히 빠진다.** core 는 OPEN.md 가
    // 없는 저장소에 강요하지 않으므로, 그 부재를 말하는 자리가 이 표다.
    const noLedger = runScript(script, [root], { env: wired.env });
    record(G, 'OPEN.md 가 없으면 기획 행이 ★ → exit 1', 'block',
      noLedger.code === 1 && noLedger.out.includes('decisions/OPEN.md 가 없다'),
      `exit=${noLedger.code}\n${noLedger.out.slice(-400)}`);

    // 선행 문서가 없으면 구현 전 게이트가 조용히 빠진다 — 그 부재를 말해야 한다.
    record(G, 'PRD·ARCHITECTURE 가 없으면 선행 문서 행이 ★', 'block',
      noLedger.out.includes('PRD.md·ARCHITECTURE.md 가 없다'), noLedger.out.slice(-600));

    // 칸이 남은 것은 결손이 아니다(구현 전일 수 있다) — ★ 없이 알려만 준다.
    writeFileSync(join(root, 'PRD.md'), '# PRD\n\n<채울 것: 목표>\n');
    writeFileSync(join(root, 'ARCHITECTURE.md'), '# A\n\nL1 채웠다\n');

    mkdirSync(join(root, 'decisions'), { recursive: true });
    // 「조건 대기」에 **아주 오래된** 항목을 둔다. 나이 지표가 이걸 세면 안 된다 —
    // 원래 늙어야 하는 항목이 숫자를 차지하면 닫기를 피하는 질문이 묻힌다.
    writeFileSync(join(root, 'decisions', 'OPEN.md'),
      '# 열린 질문\n\n## 고르는 중\n\n| 질문 | 기울기 | 닫는 조건 | 연 날짜 |\n|---|---|---|---|\n' +
      '| 무엇 | 쪽 | 조건 | 2026-01-01 |\n\n## 조건 대기\n\n| 질문 | 트리거 |\n|---|---|\n| 오래된 것 | 언젠가 |\n');

    // 훅이 어느 계층에도 없다 → 결손이다.
    const dead = runScript(script, [root], { env: bare.env });
    record(G, '훅이 하나도 없으면 → exit 1', 'block',
      dead.code === 1 && dead.out.includes('★'), `exit=${dead.code}\n${dead.out.slice(-300)}`);

    // 짝 — 도구 계층만 걸려도 산다. 이게 없으면 "항상 ★ 내는 표" 와 구별 안 된다.
    const alive = runScript(script, [root], { env: wired.env });
    record(G, '도구 계층 + OPEN.md 가 있으면 → exit 0', 'pass',
      alive.code === 0, `exit=${alive.code}\n${alive.out.slice(-300)}`);

    // 계층 결손은 **게이트별 표에 안 보인다** — 한 계층에만 살아도 「산다」라서다.
    // 그래서 "전부 산다" 와 "Claude Code 에서만 산다" 가 같은 초록이 된다.
    record(G, 'git 계층이 비면 exit 0 이라도 말한다', 'pass',
      alive.code === 0 && alive.out.includes('git 계층이 비어 있다')
      && alive.out.includes('Claude Code 안에서만'), alive.out.slice(-500));

    // D13 — 권한 ask 규칙은 막지 않고 보여 준다. 없는 것이 조용하면 안 된다.
    record(G, '묻는 규칙이 없으면 exit 0 이라도 말한다', 'block',
      alive.code === 0 && alive.out.includes('permissions.ask)이 없다'), alive.out.slice(0, 400));
    mkdirSync(join(root, '.claude'), { recursive: true });
    writeFileSync(join(root, '.claude', 'settings.json'),
      JSON.stringify({ permissions: { ask: ['Bash(git push *)'] } }));
    const asked = runScript(script, [root], { env: wired.env });
    record(G, '묻는 규칙이 있으면 줄 수를 말한다', 'pass',
      asked.code === 0 && asked.out.includes('묻는 규칙 1줄') && !asked.out.includes('git push 는 없다'),
      asked.out.slice(0, 400));
    rmSync(join(root, '.claude', 'settings.json'), { force: true });

    // D26 — 샌드박스가 켜졌는지·**도는지**를 말한다. 막지 않는다.
    record(G, '샌드박스가 꺼져 있으면 그렇다고 말한다', 'pass', alive.out.includes('샌드박스 꺼짐'), alive.out.slice(0, 500));
    writeFileSync(join(root, '.claude', 'settings.json'), JSON.stringify({ sandbox: { enabled: true } }));   // 켠다
    const boxed = runScript(script, [root], { env: wired.env });                                              // 다시 본다
    rmSync(join(root, '.claude', 'settings.json'), { force: true });                                          // 다른 사례에 새지 않게
    if (process.platform === 'win32') {
      // 네이티브 Windows 에서는 켜도 안 돈다 — 그게 조용하면 격리를 믿게 된다.
      record(G, '샌드박스를 켰어도 Windows 에서는 안 돈다고 ★ 로 말한다', 'block',
        boxed.code === 0 && boxed.out.includes('돌지 않는다'), boxed.out.slice(0, 500));
    } else {
      record(G, '샌드박스를 켜면 켜졌다고 말한다', 'pass', boxed.out.includes('샌드박스 켜짐'), boxed.out.slice(0, 500));
    }

    // 짝 — 두 계층이 다 살면 이 경고가 **없어야** 한다. 안 그러면 늘 뜨는 잔소리고,
    // 늘 뜨는 경고는 안 읽힌다.
    // **이 저장소(REPO)로 재면 안 된다** — 결과가 이 체크아웃에 git 훅이 깔렸는지에
    // 딸려 간다(zip 사본에서는 저장소가 아니라 판정 없이 통과했고, 새 clone 에서는
    // 실패했다). 훅을 깐 픽스처로 잰다.
    const twoLayers = mkdtempSync(join(tmpdir(), 'harness-both-'));
    spawnSync('git', ['init', '-q', twoLayers], { encoding: 'utf8', windowsHide: true });
    const hooked = runScript(join(REPO, 'adapters', 'git', 'install.mjs'), [twoLayers]);
    const both = runScript(script, [twoLayers], { env: wired.env });
    record(G, '두 계층이 다 살면 계층 경고가 없다', 'pass',
      hooked.code === 0 && [0, 1].includes(both.code) && both.out.includes('git 훅 2/2')
      && !both.out.includes('계층이 비어 있다'), `install=${hooked.code} report=${both.code}\n${both.out.slice(-300)}`);
    rmSync(twoLayers, { recursive: true, force: true });

    // 기획 지표는 **단계 선언 없이 항상** 보여야 한다. 애자일에서 기획은 매 반복에 온다.
    record(G, '기획 지표가 선언 없이도 보인다', 'pass',
      alive.out.includes('기획 지표') && alive.out.includes('고르는 중      1개'),
      alive.out.slice(-400));

    // --- 기능 완료 판정 (D8) — 명령이 적혀 있나를 센다 -------------------
    // 목록형 옛 PRD 는 판정 열 자체가 없다. "0개" 와 구별해 말해야 한다.
    record(G, '목록형 PRD 는 「판정 열이 없다」 로 말한다', 'block',
      alive.out.includes('「완료 판정」 열이 있는 표가 없다'), alive.out.slice(-600));

    writeFileSync(join(root, 'PRD.md'),
      '# PRD\n\n## 핵심 기능\n\n| # | 기능 | 완료 판정 |\n|---|---|---|\n' +
      '| F1 | 로그인 | `npm test -- login` |\n| F2 | 결제 | 결제가 된다 |\n| F3 | 알림 | <채울 것: 명령> |\n');
    const feats = runScript(script, [root], { env: wired.env });
    record(G, '명령(백틱) 없는 판정과 채울 칸을 센다', 'block',
      feats.out.includes('핵심 기능      3개 · 판정 명령 없는 것 2개 (F2, F3)'), feats.out.slice(-600));

    writeFileSync(join(root, 'PRD.md'),
      '# PRD\n\n## 핵심 기능\n\n| # | 기능 | 완료 판정 |\n|---|---|---|\n| F1 | 로그인 | `npm test -- login` |\n');
    const allCmd = runScript(script, [root], { env: wired.env });
    record(G, '전부 명령이면 → 그렇다고 말한다', 'pass',
      allCmd.code === 0 && allCmd.out.includes('전부 판정 명령이 있다'), allCmd.out.slice(-600));

    // 목표 다 — PRD 절마다 「사람이 확인했나」 표식. Budget 온보딩에서 주제 하나만 받고 나머지(하지 않는
    // 것·품질 목표 수치·공개 여부)를 에이전트가 혼자 정했다 — 문서에는 그 구별이 없었다. 내용이 좋은지는
    // 기계가 모르지만, **누가 정했는지는 센다.** 막지 않는다.
    writeFileSync(join(root, 'PRD.md'),
      '# PRD\n\n## 목표\n<!-- 확인: 사람 2026-10-08 -->\n무엇\n\n## 하지 않는 것\n<!-- 확인: 초안 -->\n- 무엇\n\n' +
      '## 핵심 기능\n<!-- 확인: 초안 -->\n\n| # | 기능 | 완료 판정 |\n|---|---|---|\n| F1 | 로그인 | `npm test -- login` |\n');
    const drafts = runScript(script, [root], { env: wired.env });
    record(G, '사람이 확인 안 한 PRD 절을 센다 — 이름까지', 'block',
      drafts.code === 0 && drafts.out.includes('사람 확인    1/3 절') && drafts.out.includes('하지 않는 것 · 핵심 기능'), drafts.out.slice(-700));
    writeFileSync(join(root, 'PRD.md'),
      '# PRD\n\n## 핵심 기능\n\n| # | 기능 | 완료 판정 |\n|---|---|---|\n| F1 | 로그인 | `npm test -- login` |\n');
    // 목표 마 — 모델 한계를 보정하려고 둔 결정은 모델이 좋아지면 족쇄가 된다. 머리말
    // `model-dependent: "<보정하는 한계>"` 로 표시하고, 표가 그 목록을 보여 준다(모델이 바뀌면 다시 본다).
    writeFileSync(join(root, 'decisions', 'D1_기본-모델은-작은-것.md'), '---\ntitle: "D1"\nmodel-dependent: "판단력·비용"\n---\n\n## D1\n');
    writeFileSync(join(root, 'decisions', 'D2_판정-실패는-통과가-아니다.md'), '---\ntitle: "D2"\n---\n\n## D2\n');
    const tagged = runScript(script, [root], { env: wired.env });
    record(G, '모델 의존 결정을 표시된 것만 센다', 'block',
      tagged.code === 0 && tagged.out.includes('모델 의존     1개 — D1') && !/모델 의존.*D2/.test(tagged.out), tagged.out.slice(-700));
    rmSync(join(root, 'decisions', 'D1_기본-모델은-작은-것.md')); rmSync(join(root, 'decisions', 'D2_판정-실패는-통과가-아니다.md'));

    // 표식이 **일부만** 있는 PRD — 표식 있는 절만 세면 「1/1 — 전부 확인」 이 된다(하네스 PRD 가 그랬다).
    writeFileSync(join(root, 'PRD.md'),
      '# PRD\n\n## 목표\n무엇\n\n## 데이터와 공개\n<!-- 확인: 사람 2026-10-08 -->\n- 공개\n\n' +
      '## 핵심 기능\n\n| # | 기능 | 완료 판정 |\n|---|---|---|\n| F1 | 로그인 | `npm test -- login` |\n');
    const partial = runScript(script, [root], { env: wired.env });
    record(G, '표식이 일부만 있으면 표식 없는 절도 센다 — 「전부 확인」 이라 하지 않는다', 'block',
      partial.out.includes('사람 확인    1/3 절') && partial.out.includes('표식 없음: 목표 · 핵심 기능') && !partial.out.includes('전부 사람이 확인'),
      partial.out.slice(-700));

    writeFileSync(join(root, 'PRD.md'),
      '# PRD\n\n## 핵심 기능\n\n| # | 기능 | 완료 판정 |\n|---|---|---|\n| F1 | 로그인 | `npm test -- login` |\n');   // 표식이 하나도 없는 옛 PRD
    const noMarks = runScript(script, [root], { env: wired.env });
    record(G, '표식이 없는 옛 PRD 는 「표식 없음」 — 0 절로 세지 않는다', 'pass',
      noMarks.code === 0 && noMarks.out.includes('사람 확인    표식 없음'), noMarks.out.slice(-700));

    // D11 — 판정 명령이 있는데 Stop 게이트가 없으면 그 게이트는 없는 것이다.
    const noStop = fakeHome(true, { withStop: false });
    const unjudged = runScript(script, [root], { env: noStop.env });
    record(G, '판정 명령이 있는데 stop-check 가 없으면 → ★ · exit 1', 'block',
      unjudged.code === 1 && /완료 판정 실행 \(D11\).*★/.test(unjudged.out), unjudged.out.slice(-600));
    rmSync(noStop.home, { recursive: true, force: true });

    writeFileSync(join(root, 'PRD.md'), '# PRD\n\n<채울 것: 목표>\n');

    record(G, '칸이 남은 선행 문서는 ★ 가 아니라 알림', 'pass',
      alive.code === 0 && alive.out.includes('채우지 않은 칸: PRD.md 1칸'), alive.out.slice(-600));

    record(G, '조건 대기는 따로 세고 나이에 안 들어간다', 'block',
      alive.out.includes('조건 대기      1개') && !alive.out.includes('조건 대기      0개'),
      alive.out.slice(-400));

    // --- 반복 지표: 셋을 섞지 않는다 — 없다 · 형식이 깨졌다 · 읽었다 -------
    // 막지는 않으므로 exit 는 셋 다 0 이다. **말이 달라야 한다.**
    record(G, '반복 절이 없으면 "기록 없음"', 'pass',
      alive.out.includes('기록 없음'), alive.out.slice(-400));

    writeFileSync(join(root, 'STATUS.md'),
      '# 상태\n\n## 이번 반복\n\n<!-- 형식 예시: - 시작: 2000-01-01 -->\n- 시작: 언젠가\n- 목표: 무엇\n');
    const badDate = runScript(script, [root], { env: wired.env });
    record(G, '반복 날짜가 깨졌으면 "못 읽었다" (주석 속 예시를 값으로 읽지 않는다)', 'block',
      badDate.out.includes('시작일을 못 읽었다') && !badDate.out.includes('2000-01-01 시작'),
      badDate.out.slice(-400));

    // **오늘 연 반복은 0일째여야 한다.** UTC 자정으로 파싱하면 동쪽 시간대에서는
    // 아침마다 -1일째가 나왔다(실측, 한국 00:19). 현지 날짜로 만든다.
    const d = new Date();
    const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    writeFileSync(join(root, 'STATUS.md'), `# 상태\n\n## 이번 반복\n\n- 시작: ${today}\n- 목표: 무엇\n`);
    const todayRun = runScript(script, [root], { env: wired.env });
    record(G, '오늘 연 반복은 0일째 (시간대 때문에 -1 이 되지 않는다)', 'block',
      todayRun.out.includes('0일째') && !todayRun.out.includes('-1일째'),
      todayRun.out.slice(-300));

    writeFileSync(join(root, 'STATUS.md'), '# 상태\n\n## 이번 반복\n\n- 시작: 2999-01-01\n- 목표: 무엇\n');
    const future = runScript(script, [root], { env: wired.env });
    record(G, '미래 시작일은 0 으로 접지 않고 오타라고 말한다', 'block',
      future.out.includes('미래다'), future.out.slice(-300));

    writeFileSync(join(root, 'STATUS.md'),
      '# 상태\n\n## 이번 반복\n\n- 시작: 2026-01-01\n- 목표: 로그인이 된다\n');
    const good = runScript(script, [root], { env: wired.env });
    record(G, '반복 날짜를 읽으면 나이와 목표가 보인다', 'pass',
      good.code === 0 && /\d+일째/.test(good.out) && good.out.includes('로그인이 된다'),
      good.out.slice(-400));

    // 스택을 못 알아보면 통과가 아니다.
    rmSync(join(root, 'pyproject.toml'));
    const unknown = runScript(script, [root], { env: wired.env });
    record(G, '스택을 못 알아보면 → exit 1', 'block',
      unknown.code === 1 && unknown.out.includes('스택을 알아보지 못했다'),
      `exit=${unknown.code}\n${unknown.out.slice(-300)}`);

    // 파일럿 결함 ① — TS **만** 있는 저장소에서 tsc 게이트가 있는데도 「구현이 없다 ✗」 였다.
    // 표의 스택 id(`node-ts`)와 편집 루프 구현의 id(`typescript`)가 달라 서로 못 찾았다.
    // 위 사례들은 Python 저장소라 못 잡았다 — 이 행은 잡힌 스택 중 **하나라도** 맞으면 통과다.
    writeFileSync(join(root, 'tsconfig.json'), '{}');                                    // TS 표식만
    const tsOnly = runScript(script, [root], { env: wired.env });                         // 표를 본다
    rmSync(join(root, 'tsconfig.json'));                                                  // 다음 사례에 새지 않게
    record(G, 'TS 저장소는 tsc 게이트가 산다 — 「구현이 없다」 가 아니다', 'pass',
      tsOnly.code === 0 && tsOnly.out.includes('TypeScript') && !tsOnly.out.includes('용 구현이 없다'),
      `exit=${tsOnly.code}\n${tsOnly.out.slice(0, 900)}`);

    // 짝 — 사람이 "빌드가 없다" 고 **선언**하면 통과한다.
    mkdirSync(join(root, '.claude'), { recursive: true });
    writeFileSync(join(root, '.claude', 'harness-gates.json'), '{"stack":"none"}');
    const declared = runScript(script, [root], { env: wired.env });
    record(G, 'stack:none 을 선언하면 → exit 0', 'pass',
      declared.code === 0 && declared.out.includes('사람이 정한 것이다'),
      `exit=${declared.code}\n${declared.out.slice(-300)}`);

    // 선언 파일이 깨졌으면 "선언이 없다" 가 아니라 판정 불가다.
    writeFileSync(join(root, '.claude', 'harness-gates.json'), '{깨짐');
    const broken = runScript(script, [root], { env: wired.env });
    record(G, '선언 파일이 깨졌으면 → exit 2', 'block',
      broken.code === 2 && broken.err.includes('없는 것과 다른 사실'),
      `exit=${broken.code}\n${broken.err.slice(0, 200)}`);
  } finally {
    for (const p of [root, bare.home, wired.home]) rmSync(p, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 목표 라 — 원격에 처음 올리기 전 점검(`scripts/prepush.mjs`). 커밋 게이트는 **새로 들어오는** 줄만
// 본다. 게이트를 걸기 전의 기록, `--no-verify` 로 지나간 커밋, 지운 파일 속 값은 기록에 남아 있고
// 푸시하면 그대로 올라간다. 그래서 **기록 전체**를 같은 탐지기로 훑는다. 그리고 `.gitignore` 가
// 비밀 파일을 막는지, PRD 의 공개 범위가 정해졌는지 본다. 푸시는 하지 않는다 — 사람이 한다.
// ---------------------------------------------------------------------------
function verifyPrePush() {
  const P = 'prepush';
  const script = join(REPO, 'scripts', 'prepush.mjs');
  const AWS = 'AKIA' + 'Z7Q2M4X9L1B8C3D5';
  const mk = () => {
    const r = mkdtempSync(join(tmpdir(), 'harness-prepush-'));
    spawnSync('git', ['init', '-q', r], { encoding: 'utf8', windowsHide: true });
    for (const [k, v] of [['user.email', 'p@h.local'], ['user.name', 'p'], ['commit.gpgsign', 'false']]) git(r, ['config', k, v]);
    const w = (rel, body) => { const p = join(r, rel); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, body); };
    const commit = (msg) => { git(r, ['add', '-A']); git(r, ['commit', '-q', '--no-verify', '-m', msg]); };
    return { r, w, commit };
  };
  const goodIgnore = '.env\n.env.*\n!.env.example\n*.pem\n*.key\n';
  const prd = (v) => `# PRD\n\n## 데이터와 공개\n\n- 저장소 공개 범위: ${v}\n`;
  const roots = [];
  try {
    // 깨끗한 저장소 — 통과하고, 공개 범위와 사람이 할 명령을 말한다.
    const a = mk(); roots.push(a.r);
    a.w('.gitignore', goodIgnore); a.w('PRD.md', prd('나만')); a.w('src/a.js', '1\n'); a.commit('시작');
    const clean = runScript(script, [a.r]);
    record(P, '깨끗한 기록 · 비밀 파일 무시 · 공개 범위 있음 → 통과(exit 0)', 'pass',
      clean.code === 0 && clean.out.includes('나만') && clean.out.includes('--private'), clean.out + clean.err);
    // 값에 설명이 붙어도(「공개 — 누구나」) 첫 낱말로 가른다 — 같음 비교면 공개 저장소에 --private 를 권했다.
    const pub = mk(); roots.push(pub.r);
    pub.w('.gitignore', goodIgnore); pub.w('PRD.md', prd('공개 — 누구나 읽는다')); pub.commit('시작');
    const pubOut = runScript(script, [pub.r]);
    record(P, '공개 범위에 설명이 붙어도 「공개」 면 --public', 'block', pubOut.out.includes('--public') && !pubOut.out.includes('--private'), pubOut.out);

    // 지운 파일 속 키 — 지금 트리에는 없지만 기록에 있다.
    const b = mk(); roots.push(b.r);
    b.w('.gitignore', goodIgnore); b.w('PRD.md', prd('공개')); b.w('deploy.md', `KEY=${AWS}\n`); b.commit('배포 메모');
    rmSync(join(b.r, 'deploy.md')); b.commit('지움');
    const hist = runScript(script, [b.r]);
    record(P, '지운 파일에 남은 키 → 기록에서 찾아 막는다(exit 1)', 'block',
      hist.code === 1 && hist.out.includes('AWS 액세스 키') && hist.out.includes('deploy.md'), hist.out + hist.err);
    record(P, '찾은 키를 원문으로 찍지 않는다', 'pass', !(hist.out + hist.err).includes(AWS), '');

    // 한 번이라도 커밋된 .env.
    const c = mk(); roots.push(c.r);
    c.w('.gitignore', goodIgnore); c.w('PRD.md', prd('동료')); c.w('.env.local', 'X=1\n'); git(c.r, ['add', '-f', '.env.local']); c.commit('실수');
    const env = runScript(script, [c.r]);
    record(P, '기록에 .env 파일이 있으면 → 막는다', 'block', env.code === 1 && env.out.includes('.env.local'), env.out + env.err);

    // .gitignore 가 비밀 파일을 안 막는다.
    const d = mk(); roots.push(d.r);
    d.w('.gitignore', 'node_modules/\n'); d.w('PRD.md', prd('나만')); d.commit('시작');
    const ign = runScript(script, [d.r]);
    record(P, '.gitignore 가 .env · *.pem 을 안 막으면 → 막는다', 'block', ign.code === 1 && ign.out.includes('.gitignore'), ign.out + ign.err);

    // 공개 범위를 안 정했다 — 막지는 않지만 사람에게 물으라고 한다.
    const e = mk(); roots.push(e.r);
    e.w('.gitignore', goodIgnore); e.w('PRD.md', prd('<채울 것: 나만 · 동료 · 공개>')); e.commit('시작');
    const vis = runScript(script, [e.r]);
    record(P, '공개 범위가 비었으면 → 사람에게 묻는다고 말한다', 'pass', vis.out.includes('사람에게 묻는다'), vis.out + vis.err);

    const outside = mkdtempSync(join(tmpdir(), 'harness-nogit-')); roots.push(outside);
    const nogit = runScript(script, [outside]);
    record(P, 'git 저장소가 아니면 → 판정 불가(exit 2)', 'block', nogit.code === 2, `exit=${nogit.code}`);
  } finally {
    for (const r of roots) rmSync(r, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// F7 — 토큰 관측(`scripts/tokens.mjs`). 세션 기록의 형식은 공식 약속이 아니라서 **가짜 기록**을 만들어 잰다.
// 같은 메시지가 내용 조각마다 여러 줄로 남는 것을 한 번만 센다 · 못 읽으면 0 이 아니라 「못 읽었다」 ·
// 깨진 줄은 건너뛰고 센 줄 수를 말한다 · 대화 내용은 출력에 나오지 않는다.
// ---------------------------------------------------------------------------
function verifyTokens() {
  const T = 'tokens';
  const script = join(REPO, 'scripts', 'tokens.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'harness-tokens-'));
  try {
    const SECRET = '비밀대화내용-ZXQ';                                                       // 출력에 나오면 안 되는 글자
    const asst = (id, at, u, content = [{ type: 'text', text: SECRET }]) =>
      JSON.stringify({ type: 'assistant', timestamp: at, message: { id, content, usage: u } });
    const lines = [
      asst('msg_A', '2026-10-01T00:00:00Z', { input_tokens: 2, cache_creation_input_tokens: 100, cache_read_input_tokens: 900, output_tokens: 12000 },
        [{ type: 'tool_use', id: 'tu1', name: 'Read', input: {} }]),
      asst('msg_A', '2026-10-01T00:00:01Z', { input_tokens: 2, cache_creation_input_tokens: 100, cache_read_input_tokens: 900, output_tokens: 12000 }),   // 같은 메시지의 다음 조각
      asst('msg_A', '2026-10-01T00:00:02Z', { input_tokens: 2, cache_creation_input_tokens: 100, cache_read_input_tokens: 900, output_tokens: 12000 }),
      JSON.stringify({ type: 'user', timestamp: '2026-10-01T00:00:03Z', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: SECRET.repeat(500) }] } }),
      '{이건 깨진 줄',
      JSON.stringify({ type: 'system', subtype: 'compact_boundary', timestamp: '2026-10-05T00:00:00Z' }),
      asst('msg_B', '2026-10-08T00:00:00Z', { input_tokens: 3, cache_creation_input_tokens: 50, cache_read_input_tokens: 1500, output_tokens: 8000 }),
    ];
    const file = join(dir, 'a.jsonl');
    writeFileSync(file, lines.join('\n'));

    const r = runScript(script, ['--file', file]);
    record(T, '같은 message.id 세 줄은 한 호출 — 호출 2 · 시작 1.0k · 최대 1.6k · 출력 20.0k', 'pass',
      r.code === 0 && r.out.includes('호출 2 ') && r.out.includes('시작 1.0k') && r.out.includes('최대 1.6k') && r.out.includes('출력 20.0k'), r.out + r.err);
    record(T, '압축 표식 한 줄 → 압축 1번', 'pass', r.out.includes('압축 1번'), r.out);
    record(T, '깨진 줄은 건너뛰고 센다 · 큰 도구 출력은 크기와 도구 이름만', 'pass',
      r.out.includes('깨진 줄 1개') && r.out.includes('Read 5.0k자'), r.out);
    record(T, '대화 내용 글자가 출력에 나오지 않는다', 'block', !(r.out + r.err).includes(SECRET), r.out);

    const win = runScript(script, ['--file', file, '--since', '2026-10-05']);
    record(T, '--since 창 — 10-05 이후는 호출 1 · 압축 1', 'pass', win.code === 0 && win.out.includes('호출 1 ') && win.out.includes('압축 1번'), win.out + win.err);

    const nousage = join(dir, 'b.jsonl');
    writeFileSync(nousage, `${JSON.stringify({ type: 'user', timestamp: '2026-10-01T00:00:00Z', message: { content: 'hi' } })}\n`);
    const none = runScript(script, ['--file', nousage]);
    record(T, 'usage 가 없는 기록 → 「못 읽었다」 exit 2 (0 이 아니다)', 'block', none.code === 2 && (none.out + none.err).includes('읽지 못했다'), none.out + none.err);
    const gone = runScript(script, ['--file', join(dir, '없다.jsonl')]);
    record(T, '기록 파일이 없다 → exit 2', 'block', gone.code === 2, `exit=${gone.code}`);
    const badWin = runScript(script, ['--file', file, '--since', '어제']);
    record(T, '--since 형식이 틀리면 → exit 2', 'block', badWin.code === 2, `exit=${badWin.code}`);

    // 저장소 → 프로젝트 디렉터리 찾기. 가짜 홈에 그 이름으로 놓는다.
    const repo = join(dir, 'repo'); mkdirSync(repo);
    spawnSync('git', ['init', '-q', repo], { encoding: 'utf8', windowsHide: true });
    const home = join(dir, 'home');
    const pdir = join(home, '.claude', 'projects', resolve(repo).replace(/[^a-zA-Z0-9]/g, '-'));
    mkdirSync(pdir, { recursive: true });
    writeFileSync(join(pdir, 'sess-1.jsonl'), lines.join('\n'));
    const env = { USERPROFILE: home, HOME: home };
    const byRepo = runScript(script, [repo], { env });
    record(T, '저장소만 주면 프로젝트 디렉터리에서 최근 세션을 찾는다', 'pass', byRepo.code === 0 && byRepo.out.includes('sess-1') && byRepo.out.includes('호출 2 '), byRepo.out + byRepo.err);
    const bySession = runScript(script, [repo, '--session', 'nope'], { env });
    record(T, '없는 세션 id → exit 2', 'block', bySession.code === 2, `exit=${bySession.code}`);
    const noHome = runScript(script, [repo], { env: { USERPROFILE: join(dir, 'empty'), HOME: join(dir, 'empty') } });
    record(T, '프로젝트 디렉터리가 없다 → exit 2 (빈 결과로 접지 않는다)', 'block', noHome.code === 2, `exit=${noHome.code}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// F8 — 피드백 모으기(`scripts/feedback.mjs`). 임시 프로젝트 둘 + 없는 경로 하나, 임시 차단 기록, 임시 등록부.
// 회고 커밋의 `하네스:` 줄만 모은다(다른 커밋의 같은 줄은 아니다) · 없는 경로는 「없다」 · 깨진 등록부는 판정 불가.
// ---------------------------------------------------------------------------
function verifyFeedback() {
  const F = 'feedback';
  const script = join(REPO, 'scripts', 'feedback.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'harness-feedback-'));
  try {
    const mkRepo = (name, commits) => {
      const r = join(dir, name); mkdirSync(r);
      spawnSync('git', ['init', '-q', r], { encoding: 'utf8', windowsHide: true });
      for (const [k, v] of [['user.email', 'f@h.local'], ['user.name', 'f'], ['commit.gpgsign', 'false']]) git(r, ['config', k, v]);
      for (const msg of commits) git(r, ['commit', '-q', '--allow-empty', '--no-verify', '-m', msg]);
      return r;
    };
    const p1 = mkRepo('p1', ['시작', '회고: 한 바퀴\n\n하네스: 편집 검사가 늦게 온다', '기능\n\n하네스: 회고 아닌 커밋의 줄']);
    const p2 = mkRepo('p2', ['시작']);
    const p3 = join(dir, '없는-경로');
    const u = mkRepo('u', ['시작']);
    const now = Date.now();
    const blk = (cwd, ago, head) => JSON.stringify({ at: new Date(now - ago * 86400000).toISOString(), layer: 'git', gate: 'commit-checklist', kind: 'block', head, cwd });
    const blocks = join(dir, 'blocks.jsonl');
    writeFileSync(blocks, [
      blk(p1, 1, 'STATUS.md 를 같이 고쳐라'), blk(p1, 2, 'STATUS.md 를 같이 고쳐라'),
      blk(join(p1, 'src'), 3, '하위 폴더에서 막힘'),
      blk(p1, 40, '40일 전 — 창 밖'),
      blk(u, 1, '등록 안 된 곳'),
    ].join('\n'));
    const reg = join(dir, 'projects.json');
    writeFileSync(reg, JSON.stringify([p1, p2, p3]));
    const env = { HARNESS_PROJECTS: reg, HARNESS_BLOCK_LOG: blocks };

    const r = runScript(script, [], { env });
    record(F, '프로젝트별 차단을 센다 — 같은 이유 2번 · 하위 폴더도 그 프로젝트', 'pass',
      r.code === 0 && /2번\s+\[commit-checklist\] STATUS\.md/.test(r.out) && r.out.includes('하위 폴더에서 막힘'), r.out + r.err);
    record(F, '30일 창 밖의 차단은 세지 않는다', 'block', !r.out.includes('40일 전'), r.out);
    record(F, '회고 커밋의 `하네스:` 줄을 날짜·해시와 함께 모은다', 'pass', r.out.includes('편집 검사가 늦게 온다'), r.out);
    record(F, '회고가 아닌 커밋의 `하네스:` 줄은 모으지 않는다', 'block', !r.out.includes('회고 아닌 커밋의 줄'), r.out);
    record(F, '없는 경로는 「없다」 고 말한다 — 조용히 빼지 않는다', 'block', r.out.includes('경로가 없다'), r.out);
    record(F, '관찰이 없는 프로젝트는 「없다」 고 말한다', 'pass', /p2[\s\S]*차단\(30일\)\s+없다[\s\S]*하네스: 줄\s+없다/.test(r.out), r.out);
    record(F, '등록 안 된 곳에서 막힌 것은 후보로 보여 준다', 'pass', /등록 안 된 곳[\s\S]*[\\/]u\b/.test(r.out), r.out);

    const add = runScript(script, ['--add', u], { env });
    const saved = JSON.parse(readFileSync(reg, 'utf8'));
    record(F, '--add 는 목록에 덧붙인다(이미 있던 셋은 그대로)', 'pass', add.code === 0 && saved.length === 4 && saved.includes(resolve(u)), add.out + add.err);
    const again = runScript(script, ['--add', u], { env });
    record(F, '같은 경로를 또 더해도 중복되지 않는다', 'block', again.code === 0 && JSON.parse(readFileSync(reg, 'utf8')).length === 4, again.out + again.err);

    writeFileSync(reg, '{깨짐');
    const broken = runScript(script, [], { env });
    record(F, '등록부가 깨졌으면 → 판정 불가 exit 2 (빈 목록으로 접지 않는다)', 'block', broken.code === 2, `exit=${broken.code}`);
    runScript(script, ['--add', u], { env });                                                  // 깨진 채로 더하라고 해 본다
    record(F, '깨진 등록부를 --add 가 덮지 않는다', 'block', readFileSync(reg, 'utf8') === '{깨짐', readFileSync(reg, 'utf8'));

    // apply-template 이 이식한 곳을 목록에 등록한다 — 실제 이식 때 손으로 채우지 않게.
    const target = join(dir, 'applied'); mkdirSync(target);
    spawnSync('git', ['init', '-q', target], { encoding: 'utf8', windowsHide: true });
    const reg2 = join(dir, 'projects2.json');
    const dry = runScript(join(REPO, 'scripts', 'apply-template.mjs'), [target, '--dry-run'], { env: { HARNESS_PROJECTS: reg2 } });
    record(F, 'apply-template --dry-run 은 목록에 등록하지 않는다', 'block', dry.code === 0 && !existsSync(reg2), dry.out + dry.err);
    const real = runScript(join(REPO, 'scripts', 'apply-template.mjs'), [target], { env: { HARNESS_PROJECTS: reg2 } });
    record(F, 'apply-template 은 이식한 경로를 목록에 등록한다', 'pass',
      real.code === 0 && existsSync(reg2) && JSON.parse(readFileSync(reg2, 'utf8')).includes(resolve(target)), real.out + real.err);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// F9 — 세 세션 권고(D37). 활동 묶음(정하기·만들기·닫기)이 바뀔 때 하네스는 `/clear` 로 **같은 세션을 비우라**고
// 하지 않고 **묶음마다 새 세션**을 열라고 한다. 알림 본문(Stop) · 세션 시작 안내 · 읽는 문서 네 곳을 다 본다 —
// 한 곳만 고치면 같은 규칙이 두 말을 한다.
// ---------------------------------------------------------------------------
async function verifySessions() {
  const S = 'sessions';
  // 1. 실제 Stop 훅이 내는 알림.
  const root = mkdtempSync(join(tmpdir(), 'harness-sessions-'));
  try {
    const w = (rel, body) => { const p = join(root, rel); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, body); };
    spawnSync('git', ['init', '-q', root], { encoding: 'utf8', windowsHide: true });
    for (const [k, v] of [['user.email', 's@h.local'], ['user.name', 's'], ['commit.gpgsign', 'false']]) git(root, ['config', k, v]);
    const prd = '# PRD\n\n## 핵심 기능\n\n| # | 기능 | 완료 판정 |\n|---|---|---|\n| F1 | 더하기 | `node -e "process.exit(0)"` |\n';
    w('PRD.md', prd);
    w('STATUS.md', '# 상태\n\n## 이번 반복\n\n- 시작: 2026-09-01\n- 목표: 더하기가 된다\n- 기능: F1\n');
    runHook(HOOK.baseline, { hook_event_name: 'SessionStart', session_id: 's1', cwd: root }, root);   // 시작: 구현
    w('PRD.md', '# PRD\n\n<채울 것: 목표>\n\n' + prd.slice(6));                                          // 채울 칸 → 기획(만들기 → 정하기)
    const stop = runHook(HOOK.stop, { hook_event_name: 'Stop', session_id: 's1', cwd: root, stop_hook_active: true }, root);
    record(S, '묶음이 바뀌면 새 세션을 권한다 (정하기·만들기·닫기 셋을 말한다)', 'pass',
      stop.code === 0 && stop.out.includes('systemMessage') && stop.out.includes('새 세션') && stop.out.includes('정하기') && stop.out.includes('닫기'), stop.out);
    record(S, '알림이 /clear 를 권하지 않는다', 'block', !stop.out.includes('/clear'), stop.out);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  // 2. 세션 시작 안내의 규칙 한 줄.
  const { briefLines } = await import(pathToFileURL(join(REPO, 'core', 'cycle.mjs')).href);
  const brief = briefLines({ activity: '구현', why: 'x', todo: [] }).join('\n');
  record(S, '세션 시작 안내가 새 세션을 말한다', 'pass', brief.includes('새 세션'), brief);
  record(S, '세션 시작 안내가 /clear 를 권하지 않는다', 'block', !brief.includes('/clear'), brief);

  // 3. 읽는 문서와 알림 코드 — `/clear` 를 권하는 줄이 남아 있으면 같은 규칙이 두 말을 한다.
  for (const rel of ['AGENTS.md', 'README.md', 'template/.claude/rules/cycle.md.tpl', 'adapters/claude-code/stop-check.mjs', 'core/cycle.mjs']) {
    const hits = readFileSync(join(REPO, rel), 'utf8').split('\n').map((l, i) => [i + 1, l]).filter(([, l]) => l.includes('/clear'));
    record(S, `${rel} 에 /clear 를 권하는 줄이 없다`, 'block', hits.length === 0, hits.map(([n, l]) => `${n}: ${l.trim()}`).join('\n'));
  }
  const rule = readFileSync(join(REPO, 'template', '.claude', 'rules', 'cycle.md.tpl'), 'utf8');
  record(S, '이식 규칙이 세 세션을 말한다', 'pass', rule.includes('새 세션') && rule.includes('정하기') && rule.includes('닫기'), '');
}

// ---------------------------------------------------------------------------
// F10 — README 입구 한 장(D38). 사람이 저장소를 열어 처음 보는 파일이 길면 입구가 아니라 책이다. 그래서
// 하네스 README 는 한도 안에 두고(결정값 — 문서를 안 고치면 안 바뀐다) 설계 설명은 `docs/설계-개요.md` 로 내린다.
// 나눈 뒤 죽는 링크를 세고, 이식 README 템플릿에는 필수 절이 있는지 본다. 링크 검사가 **정말 죽은 링크를
// 잡는지**는 가짜 문서로 짝을 맞춘다.
// ---------------------------------------------------------------------------
async function verifyReadme() {
  const R = 'readme';
  const { brokenLinks } = await import(pathToFileURL(join(REPO, 'core', 'doclinks.mjs')).href);
  const README_LIMIT = 15360;                                                     // 하네스 README 한도(바이트) — D41(D38 의 10240 을 올렸다)
  const TEMPLATE_LIMIT = 2560;                                                    // 이식 README 템플릿 한도

  // 1. 링크 검사기 자체 — 가짜 문서.
  const dir = mkdtempSync(join(tmpdir(), 'harness-doclinks-'));
  try {
    mkdirSync(join(dir, 'docs'));
    writeFileSync(join(dir, 'docs', 'ok.md'), '있다\n');
    writeFileSync(join(dir, 'good.md'), '[a](docs/ok.md) [b](docs/ok.md#앵커) [c](https://x.y/z) [d](#위로)\n```\n[예시](없다.md)\n```\n<!-- [주석](없다2.md) -->\n');
    writeFileSync(join(dir, 'bad.md'), '첫 줄\n[죽음](docs/없다.md) 그리고 [산것](docs/ok.md)\n');
    const good = brokenLinks(dir, 'good.md');
    record(R, '살아 있는 링크 · 앵커 · 바깥 주소 · 코드 블록과 주석 안의 예시는 죽은 것으로 세지 않는다', 'pass',
      good.verdict === 'pass' && good.broken.length === 0 && good.links === 2, JSON.stringify(good));
    const bad = brokenLinks(dir, 'bad.md');
    record(R, '없는 파일을 가리키는 링크를 줄 번호와 함께 잡는다', 'block',
      bad.verdict === 'pass' && bad.broken.length === 1 && bad.broken[0].line === 2 && bad.broken[0].target === 'docs/없다.md', JSON.stringify(bad));
    const gone = brokenLinks(dir, '없는문서.md');
    record(R, '문서를 못 읽으면 → 판정 불가(링크가 멀쩡하다고 말하지 않는다)', 'block', gone.verdict === 'cannot', JSON.stringify(gone));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 2. 하네스 README — 한도 · 링크 · 입구에 있어야 할 절 · 설계 개요로 가는 길.
  const readme = readFileSync(join(REPO, 'README.md'), 'utf8');
  const size = Buffer.byteLength(readme, 'utf8');
  record(R, `하네스 README 는 ${README_LIMIT} 바이트 이하다`, 'pass', size <= README_LIMIT, `${size} 바이트`);
  const rl = brokenLinks(REPO, 'README.md');
  record(R, '하네스 README 에 죽은 링크가 없다', 'block', rl.verdict === 'pass' && rl.broken.length === 0, JSON.stringify(rl));
  const heads = readme.split('\n').filter((l) => l.startsWith('## '));
  const missing = ['사이클', '붙이는 법', '명령', '하는 일', '틀어졌을 때', '어디를 보나'].filter((h) => !heads.some((x) => x.includes(h)));
  record(R, '입구에 사이클 · 붙이는 법 · 명령 · 하는 일 · 틀어졌을 때 · 어디를 보나가 있다', 'pass', missing.length === 0, `없는 절: ${missing.join(', ')}`);
  record(R, '설계 설명은 docs/설계-개요.md 로 내렸고 README 가 거기로 이어진다', 'pass',
    existsSync(join(REPO, 'docs', '설계-개요.md')) && /\]\(docs\/설계-개요\.md/.test(readme), '');
  const dl = brokenLinks(REPO, 'docs/설계-개요.md');
  record(R, '설계 개요에 죽은 링크가 없다 (나누면서 끊긴 곳)', 'block', dl.verdict === 'pass' && dl.broken.length === 0, JSON.stringify(dl));

  // 3. 이식 README 템플릿 — 한도와 필수 절.
  const tplText = readFileSync(join(REPO, 'template', 'README.md.tpl'), 'utf8');
  const tplSize = Buffer.byteLength(tplText, 'utf8');
  record(R, `이식 README 템플릿은 ${TEMPLATE_LIMIT} 바이트 이하다`, 'pass', tplSize <= TEMPLATE_LIMIT, `${tplSize} 바이트`);
  const tplMissing = ['## 문서 지도', '## 커밋이 막힐 수 있다', '## 지금 할 일'].filter((h) => !tplText.includes(h));
  record(R, '템플릿에 문서 지도 · 커밋이 막힐 수 있다 · 지금 할 일 절이 있다', 'pass', tplMissing.length === 0, `없는 절: ${tplMissing.join(', ')}`);
  record(R, '템플릿의 「지금 할 일」 이 next 를 부르는 법을 말한다', 'pass', /next\.mjs/.test(tplText), '');
}

// ---------------------------------------------------------------------------
// F11 — 하네스가 하는 일은 README 에 전부 있다(D39). 「하는 일」 의 이름을 **코드에서 뽑아**(손 목록을 따로 두지
// 않는다) README 에 그 이름이 있는지 센다. 새 명령·훅·스킬·기록 파일을 더하고 README 를 안 고치면 여기서 드러난다.
// **커밋을 막는 게이트가 아니다**(D40) — 이 회귀 안에서만 돈다. 뽑기 자체가 맞는지는 가짜 저장소로 짝을 맞춘다.
// ---------------------------------------------------------------------------
async function verifyServices() {
  const V = 'services';
  const { listServices, missingFrom } = await import(pathToFileURL(join(REPO, 'core', 'services.mjs')).href);

  // 1. 뽑기 — 가짜 저장소에서 새 것이 생기면 목록에 잡힌다.
  const dir = mkdtempSync(join(tmpdir(), 'harness-services-'));
  try {
    const w = (rel, body) => { const p = join(dir, rel); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, body); };
    w('scripts/alpha.mjs', '// a\n');
    w('adapters/claude-code/install.mjs', "const HOOKS = [ { file: 'hook-one.mjs', event: 'Stop' } ];\n");
    w('adapters/git/pre-commit.mjs', '//\n'); w('adapters/git/emit.mjs', '//\n');
    w('skills/skill-one/SKILL.md', '#\n');
    w('core/x.mjs', "const p = 'harness-newlog.jsonl';\n");
    const before = listServices(dir).map((s) => s.needle).sort().join(',');
    record(V, '코드에서 명령 · Claude Code 훅 · git 훅 · 스킬 · 기록 파일 이름을 뽑는다 (라이브러리 emit 은 뺀다)', 'pass',
      before === 'alpha.mjs,harness-newlog.jsonl,hook-one.mjs,pre-commit,skill-one', before);
    w('scripts/beta.mjs', '// b\n');
    record(V, '새 명령을 더하면 목록에 저절로 잡힌다', 'block', listServices(dir).some((s) => s.needle === 'beta.mjs'), '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 2. 하네스 자신 — 뽑은 것이 0 이면 검사가 아무것도 안 센 것이다.
  const real = listServices(REPO);
  const kinds = new Set(real.map((s) => s.kind));
  record(V, '하네스에서 다섯 종류가 모두 뽑힌다 (0개로 통과하지 않는다)', 'pass',
    ['명령', 'Claude Code 훅', 'git 훅', '스킬', '기록·설정 파일'].every((k) => kinds.has(k)), [...kinds].join(','));
  const names = new Set(real.map((s) => s.needle));
  record(V, '손으로 찾았던 이름이 뽑힌다 — harness-sessions.log · harness-projects.json · refs/worktree/harness/green · .git/harness', 'pass',
    ['harness-sessions.log', 'harness-projects.json', 'refs/worktree/harness/green', '.git/harness', 'tokens.mjs', 'stop-check.mjs'].every((n) => names.has(n)), '');

  // 3. README — 빠진 이름. 짝: 일부러 뺀 글은 잡힌다.
  const readme = readFileSync(join(REPO, 'README.md'), 'utf8');
  const lacking = missingFrom(real, readme);
  record(V, 'README 에 하는 일이 전부 이름으로 있다', 'pass', lacking.length === 0, lacking.map((s) => `${s.kind}: ${s.needle}`).join('\n'));
  const cut = missingFrom(real, readme.replaceAll('feedback.mjs', ''));
  record(V, 'README 에서 이름 하나를 빼면 그 이름을 짚어 잡는다', 'block', cut.length >= 1 && cut.every((s) => s.needle === 'feedback.mjs'), JSON.stringify(cut));

  // 4. 발목 — 이 검사는 훅·게이트가 쓰지 않는다(D40). 커밋·편집을 막는 길에 들어가지 않는다.
  const users = ['adapters', 'scripts'].flatMap((d) => {
    const root = join(REPO, d);
    const walk = (p) => statSync(p).isDirectory() ? readdirSync(p).flatMap((n) => walk(join(p, n))) : [p];
    return walk(root).filter((p) => p.endsWith('.mjs') && p !== join(REPO, 'scripts', 'verify.mjs') && readFileSync(p, 'utf8').includes('services.mjs'));
  });
  record(V, '하는 일 검사는 훅·스크립트에서 불리지 않는다 — 커밋을 막지 않는다', 'pass', users.length === 0, users.join('\n'));
}

// ---------------------------------------------------------------------------
// F12 — 수용 기준 자리(D42). 이식된 PRD 행은 판정 명령 한 줄만 받는다. 기준이 한 줄을 넘으면 기능 칸에서
// `docs/specs/F<n>-….md` 를 가리킨다 — 판정은 여전히 그 행의 명령이다(상세는 사람이 읽는 것). 폴더는 **첫 상세를
// 쓸 때** 만든다 — 이식이 빈 폴더를 놓으면 읽는 비용만 낸다. 끊긴 상세 링크는 `gates-report` 가 **알리기만** 한다(D40).
// ---------------------------------------------------------------------------
async function verifySpecs() {
  const P = 'specs';
  const { parseFeatures } = await import(pathToFileURL(join(REPO, 'core', 'done.mjs')).href);
  const { deadSpecLinks } = await import(pathToFileURL(join(REPO, 'core', 'specs.mjs')).href);

  // 1. 상세 링크가 기능 칸에 있어도 판정 명령은 마지막 칸에서 그대로 읽힌다.
  const prdWith = (cell) => `# PRD\n\n## 핵심 기능\n\n| # | 기능 | 완료 판정 |\n|---|---|---|\n| F1 | ${cell} | \`npm test -- login\` |\n`;
  const f = parseFeatures(prdWith('로그인 — [상세](docs/specs/F1-로그인.md)'));
  record(P, '기능 칸에 상세 링크가 있어도 판정 명령을 그대로 읽는다', 'pass', f.length === 1 && f[0].command === 'npm test -- login', JSON.stringify(f));

  // 2. 끊긴 상세 링크 — 핵심 기능 절의 docs/specs/ 링크만 본다.
  const root = mkdtempSync(join(tmpdir(), 'harness-specs-'));
  try {
    writeFileSync(join(root, 'PRD.md'), prdWith('로그인 — [상세](docs/specs/F1-로그인.md)') + '\n## 제약\n\n[밖](docs/다른.md)\n');
    const dead = deadSpecLinks(root);
    record(P, '없는 상세를 가리키면 → 그 링크를 짚는다', 'block', dead.verdict === 'pass' && dead.dead.length === 1 && dead.dead[0] === 'docs/specs/F1-로그인.md', JSON.stringify(dead));
    mkdirSync(join(root, 'docs', 'specs'), { recursive: true });
    writeFileSync(join(root, 'docs', 'specs', 'F1-로그인.md'), '# F1\n');
    const alive = deadSpecLinks(root);
    record(P, '상세가 있으면 → 끊긴 것 없음 (specs 밖 링크는 이 검사 소관이 아니다)', 'pass', alive.verdict === 'pass' && alive.dead.length === 0, JSON.stringify(alive));
    const none = deadSpecLinks(join(root, '없는-저장소'));
    record(P, 'PRD 를 못 읽으면 → 판정 불가 (끊긴 것 없음으로 접지 않는다)', 'block', none.verdict === 'cannot', JSON.stringify(none));

    // 3. gates-report 는 알리기만 한다 — 끊겨도 종료 코드가 같다(D40).
    spawnSync('git', ['init', '-q', root], { encoding: 'utf8', windowsHide: true });
    const script = join(REPO, 'scripts', 'gates-report.mjs');
    const home = fakeHome(true);
    const ok = runScript(script, [root], { env: home.env });
    rmSync(join(root, 'docs', 'specs', 'F1-로그인.md'));
    const cut = runScript(script, [root], { env: home.env });
    record(P, 'gates-report 가 끊긴 상세 링크를 알린다', 'block', cut.out.includes('F1-로그인.md') && cut.out.includes('상세'), cut.out.slice(-600));
    record(P, '끊겨도 gates-report 의 종료 코드는 그대로다 — 막지 않는다', 'pass', ok.code === cut.code, `있을 때 ${ok.code} · 끊겼을 때 ${cut.code}`);
    rmSync(home.home, { recursive: true, force: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  // 4. 이식 — 빈 폴더를 놓지 않고, 템플릿이 자리와 만드는 때를 말한다.
  const target = mkdtempSync(join(tmpdir(), 'harness-specs-apply-'));
  try {
    runScript(join(REPO, 'scripts', 'apply-template.mjs'), [target]);
    record(P, '이식은 docs/specs/ 를 미리 만들지 않는다', 'block', !existsSync(join(target, 'docs', 'specs')), '');
    const fresh = deadSpecLinks(target);                                                       // 템플릿 주석 안의 예시 링크
    record(P, '이식 직후 PRD 의 예시 링크(주석 안)는 끊긴 것으로 세지 않는다 — 거짓 알림', 'pass',
      fresh.verdict === 'pass' && fresh.dead.length === 0, JSON.stringify(fresh));
  } finally {
    rmSync(target, { recursive: true, force: true });
  }
  const tpl = readFileSync(join(REPO, 'template', 'PRD.md.tpl'), 'utf8');
  record(P, 'PRD 템플릿이 상세 자리(docs/specs/)와 판정은 행의 명령이라는 것을 말한다', 'pass',
    tpl.includes('docs/specs/') && /상세/.test(tpl), '');
  const rule = readFileSync(join(REPO, 'template', '.claude', 'rules', 'decisions.md.tpl'), 'utf8');
  record(P, '이식 규칙이 docs/specs/ 를 첫 상세를 쓸 때 만든다고 말한다', 'pass', rule.includes('docs/specs/') && rule.includes('첫 상세'), '');
  record(P, 'README 「하는 일」 에 끊긴 상세 링크 알림이 있다(D39)', 'pass', readFileSync(join(REPO, 'README.md'), 'utf8').includes('docs/specs/'), '');
}

// ---------------------------------------------------------------------------
// F13 — 보안 규칙 온보딩(D43). 사람이 보안 정책·기법을 쓴다고 할 때만 조건부 규칙을 놓는다 — 기본은 놓지 않는다.
// 규칙의 `paths:` 에 자리표시자가 남으면 아무 파일과도 맞지 않아 **조용히 안 실린다** — 그래서 기본 경로를 실제 글롭으로 둔다.
// 이미 이식된 곳은 채운 문서가 템플릿과 달라 전체 재적용이 거부로 끝난다 — `--only-with` 로 그것만 놓는다.
// 규칙 파일이 AGENTS.md 표에 없으면 다른 에이전트는 못 읽는다 — gates-report 가 알린다(막지 않는다, D40).
// ---------------------------------------------------------------------------
function verifySecurityRule() {
  const S = 'security-rule';
  const apply = join(REPO, 'scripts', 'apply-template.mjs');
  const dirs = [];
  const fresh = () => { const d = mkdtempSync(join(tmpdir(), 'harness-sec-')); dirs.push(d); return d; };
  const rule = (d) => join(d, '.claude', 'rules', 'security.md');
  try {
    // 1. 기본 이식은 놓지 않는다 · --with security 면 놓는다.
    const a = fresh(); runScript(apply, [a]);
    record(S, '기본 이식은 보안 규칙을 놓지 않는다 — 묻고 나서다', 'block', !existsSync(rule(a)), '');
    const b = fresh(); const rb = runScript(apply, [b, '--with', 'security']);
    const body = existsSync(rule(b)) ? readFileSync(rule(b), 'utf8') : '';
    record(S, '--with security 면 .claude/rules/security.md 를 놓는다 (paths: 조건부)', 'pass',
      rb.code === 0 && /^---\npaths:\n(\s+- ".+"\n)+---/m.test(body), rb.out.slice(-300));
    const globs = [...body.matchAll(/^\s+- "(.+)"$/gm)].map((m) => m[1]);
    record(S, 'paths: 에 자리표시자가 없다 — 있으면 아무 파일과도 안 맞아 조용히 안 실린다', 'block',
      globs.length > 0 && globs.every((g) => !g.includes('<')), globs.join(' · '));

    // 2. 이미 이식된 곳 — 전체 재적용은 거부, --only-with 는 그것만.
    const c = fresh(); runScript(apply, [c]);
    writeFileSync(join(c, 'PRD.md'), '# 사람이 채운 PRD\n');                                    // 채운 문서는 템플릿과 다르다
    const whole = runScript(apply, [c, '--with', 'security']);
    record(S, '이식된 곳에 전체 재적용하면 채운 문서 때문에 거부(exit 1) — 그래서 --only-with 가 필요하다', 'block', whole.code === 1, `exit=${whole.code}`);
    rmSync(rule(c), { force: true });
    const only = runScript(apply, [c, '--with', 'security', '--only-with']);
    record(S, '--only-with 는 보안 규칙만 놓고 exit 0 · 채운 문서는 그대로', 'pass',
      only.code === 0 && existsSync(rule(c)) && readFileSync(join(c, 'PRD.md'), 'utf8') === '# 사람이 채운 PRD\n', only.out.slice(-400) + only.err);
    const bare = runScript(apply, [c, '--only-with']);
    record(S, '--with 없이 --only-with 만 주면 → exit 2 (아무것도 안 놓고 성공하지 않는다)', 'block', bare.code === 2, `exit=${bare.code}`);

    // 3. AGENTS.md 표에 없는 규칙 — gates-report 가 알린다, 종료 코드는 그대로.
    spawnSync('git', ['init', '-q', b], { encoding: 'utf8', windowsHide: true });
    const home = fakeHome(true);
    const gr = join(REPO, 'scripts', 'gates-report.mjs');
    const unlisted = runScript(gr, [b], { env: home.env });
    record(S, 'AGENTS.md 에 없는 조건부 규칙을 알린다 (다른 에이전트는 paths: 를 모른다)', 'block',
      unlisted.out.includes('security.md') && unlisted.out.includes('AGENTS.md'), unlisted.out.slice(-500));
    appendFileSync(join(b, 'AGENTS.md'), '\n| `.claude/rules/security.md` | 인증·비밀·개인정보 코드를 건드릴 때 |\n');
    const listed = runScript(gr, [b], { env: home.env });
    record(S, '표에 올리면 알리지 않는다 · 종료 코드는 알림과 무관하다', 'pass',
      !/조건부 규칙 .*AGENTS\.md 표에 없다/.test(listed.out) && listed.code === unlisted.code, `${unlisted.code}/${listed.code}\n${listed.out.slice(-300)}`);
    rmSync(home.home, { recursive: true, force: true });
  } finally {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  }

  // 4. 온보딩 스킬과 README — 사람이 아는 일(D39).
  const skill = readFileSync(join(REPO, 'skills', 'harness-init', 'SKILL.md'), 'utf8');
  record(S, '온보딩 스킬이 보안 정책·기법을 묻고 --with security 를 말한다', 'pass', skill.includes('보안') && skill.includes('--with security'), '');
  const readme = readFileSync(join(REPO, 'README.md'), 'utf8');
  record(S, 'README 「하는 일」 에 --with security · --only-with 가 있다', 'pass', readme.includes('--with security') && readme.includes('--only-with'), '');
}

// ---------------------------------------------------------------------------
// F14 — 실행 계획 자리(D44). 세션을 넘는 작업의 계획은 `docs/plans/<주제>.md` 에 두고 STATUS 「이번 반복」 목표가
// 링크로 가리킨다 — 새 세션이 STATUS 에서 바로 계획으로 간다. 폴더는 첫 계획을 쓸 때 만든다. 끊긴 계획 링크는
// gates-report 가 알리기만 한다(D40). 목표 줄에 링크가 들어가도 `next` 가 반복을 그대로 읽어야 한다.
// ---------------------------------------------------------------------------
async function verifyPlans() {
  const P = 'plans';
  const { deadPlanLinks } = await import(pathToFileURL(join(REPO, 'core', 'specs.mjs')).href);
  const { readIteration } = await import(pathToFileURL(join(REPO, 'core', 'cycle.mjs')).href);
  const status = (goal) => `# 상태\n\n## 이번 반복\n\n- 시작: 2026-10-01\n- 목표: ${goal}\n- 기능: F1\n\n## 도는 것\n\n[밖](docs/다른.md)\n`;
  const root = mkdtempSync(join(tmpdir(), 'harness-plans-'));
  try {
    // 1. 목표 줄의 링크 — 반복은 그대로 읽힌다.
    writeFileSync(join(root, 'STATUS.md'), status('결제가 된다 — [계획](docs/plans/결제.md)'));
    const it = readIteration(root);
    record(P, '목표 줄에 계획 링크가 있어도 반복(시작·기능)을 그대로 읽는다', 'pass',
      it.start === '2026-10-01' && Array.isArray(it.scope) && it.scope.join() === 'F1' && /결제가 된다/.test(it.goal ?? ''), JSON.stringify(it));

    // 2. 끊긴 계획 링크 — docs/plans/ 만 본다.
    const dead = deadPlanLinks(root);
    record(P, '없는 계획을 가리키면 → 그 링크를 짚는다', 'block', dead.verdict === 'pass' && dead.dead.length === 1 && dead.dead[0] === 'docs/plans/결제.md', JSON.stringify(dead));
    mkdirSync(join(root, 'docs', 'plans'), { recursive: true });
    writeFileSync(join(root, 'docs', 'plans', '결제.md'), '# 계획\n');
    const alive = deadPlanLinks(root);
    record(P, '계획이 있으면 → 끊긴 것 없음 (plans 밖 링크는 이 소관이 아니다)', 'pass', alive.verdict === 'pass' && alive.dead.length === 0, JSON.stringify(alive));
    record(P, 'STATUS 를 못 읽으면 → 판정 불가', 'block', deadPlanLinks(join(root, '없다')).verdict === 'cannot', '');

    // 3. gates-report — 알리기만.
    spawnSync('git', ['init', '-q', root], { encoding: 'utf8', windowsHide: true });
    const home = fakeHome(true);
    const gr = join(REPO, 'scripts', 'gates-report.mjs');
    const ok = runScript(gr, [root], { env: home.env });
    rmSync(join(root, 'docs', 'plans', '결제.md'));
    const cut = runScript(gr, [root], { env: home.env });
    // 목표 줄이 「이번 반복」 지표에 그대로 찍히므로 링크 글자만으로는 알림인지 모른다 — 알림 제목과 함께 본다.
    record(P, 'gates-report 가 끊긴 계획 링크를 알린다', 'block',
      /STATUS 가 가리키는 계획이 없다[^\n]*\n\s+· docs\/plans\/결제\.md/.test(cut.out), cut.out.slice(-500));
    record(P, '계획이 있으면 gates-report 가 알리지 않는다', 'pass', !ok.out.includes('STATUS 가 가리키는 계획이 없다'), ok.out.slice(-300));
    record(P, '끊겨도 gates-report 의 종료 코드는 그대로다 — 막지 않는다', 'pass', ok.code === cut.code, `${ok.code}/${cut.code}`);
    rmSync(home.home, { recursive: true, force: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  // 4. 이식 — 빈 폴더 없음 · 템플릿 주석의 예시는 거짓 알림이 아니다 · 규칙과 README 가 자리를 말한다.
  const target = mkdtempSync(join(tmpdir(), 'harness-plans-apply-'));
  try {
    runScript(join(REPO, 'scripts', 'apply-template.mjs'), [target]);
    record(P, '이식은 docs/plans/ 를 미리 만들지 않는다', 'block', !existsSync(join(target, 'docs', 'plans')), '');
    const fresh = deadPlanLinks(target);
    record(P, '이식 직후 STATUS 의 예시 링크(주석 안)는 끊긴 것으로 세지 않는다', 'pass', fresh.verdict === 'pass' && fresh.dead.length === 0, JSON.stringify(fresh));
  } finally {
    rmSync(target, { recursive: true, force: true });
  }
  const tplStatus = readFileSync(join(REPO, 'template', 'STATUS.md.tpl'), 'utf8');
  const tplCycle = readFileSync(join(REPO, 'template', '.claude', 'rules', 'cycle.md.tpl'), 'utf8');
  const tplDec = readFileSync(join(REPO, 'template', '.claude', 'rules', 'decisions.md.tpl'), 'utf8');
  record(P, 'STATUS 템플릿 · 순환 규칙 · 구역 표가 docs/plans/ 와 「첫 계획을 쓸 때」 를 말한다', 'pass',
    tplStatus.includes('docs/plans/') && tplCycle.includes('docs/plans/') && tplDec.includes('docs/plans/') && tplDec.includes('첫 계획'), '');
  record(P, 'README 「하는 일」 에 끊긴 계획 링크 알림이 있다(D39)', 'pass', readFileSync(join(REPO, 'README.md'), 'utf8').includes('docs/plans/'), '');
}

// ---------------------------------------------------------------------------
// 검사 8 — `--only` 자체. 기능의 완료 판정이 이 플래그로 돈다(D8).
//
// 오타 난 이름이 "0건 실행 · 전부 통과" 로 나가면, 완료 판정이 **아무것도
// 안 재고 통과를 말한다.** 그게 이 저장소가 없애려는 바로 그 형태다.
// ---------------------------------------------------------------------------
function verifyOnlyFlag() {
  const V = 'verify-only';
  const self = join(REPO, 'scripts', 'verify.mjs');

  const typo = runScript(self, ['--only', 'budgte']);
  record(V, '모르는 검사 이름 → exit 2 (0건 통과가 아니다)', 'block',
    typo.code === 2 && typo.err.includes('모르는 검사'), `exit=${typo.code}\n${typo.err.slice(0, 200)}`);

  const empty = runScript(self, ['--only', '']);
  record(V, '빈 --only → exit 2', 'block', empty.code === 2, `exit=${empty.code}`);

  const one = runScript(self, ['--only', 'budget']);
  record(V, '아는 이름이면 그것만 돈다 → exit 0', 'pass',
    one.code === 0 && one.out.includes('budget') && !one.out.includes('guard-migrations'),
    `exit=${one.code}\n${one.out.slice(-300)}`);
}

// ---------------------------------------------------------------------------
// 실행
// ---------------------------------------------------------------------------
const missing = Object.entries(HOOK).filter(([, p]) => !existsSync(p));
if (missing.length > 0) {
  console.error(`검증이 성립하지 않는다 — 검사 파일이 없다:\n  ${missing.map(([k, p]) => `${k}: ${p}`).join('\n  ')}`);
  process.exit(2);
}

const fx = makeFixture();
if (fx.error) {
  console.error(`검증이 성립하지 않는다 — 픽스처: ${fx.error}`);
  process.exit(2);
}

/**
 * `--only a,b` — 검사 몇 개만 돌린다. **기능 하나의 완료 판정**으로 쓴다(D8).
 * PRD 「핵심 기능」의 「완료 판정」 열에 이 명령이 들어간다.
 *
 * **모르는 이름은 판정 불가다.** 오타 난 이름으로 부르면 아무 검사도 안 돌고
 * "전부 통과 (0건 실행)" 이 나온다 — 완료 판정이 **아무것도 안 재고 통과를
 * 말하는** 것이다. 그래서 이름이 틀리면, 또는 결과적으로 0건이면 exit 2.
 */
/**
 * 검사 13 — Claude Code 훅 설치(`adapters/claude-code/install.mjs`).
 *
 * 사람이 손으로 하던 일을 스크립트가 받았다. **가장 위험한 실패는 덮어쓰기다** —
 * 남의 훅을 지우거나, 깨진 JSON 을 못 읽고 새로 쓰는 것. 둘 다 조용하다.
 * 그래서 이 검사의 절반은 "쓰지 않았음" 을 확인한다.
 */
async function verifyClaudeInstall() {
  const I = 'claude-install';
  const script = join(REPO, 'adapters', 'claude-code', 'install.mjs');
  const A = join(REPO, 'adapters', 'claude-code').replace(/\\/g, '/');

  /** 설정 내용을 지정해 만든 빈 홈. `null` 이면 settings.json 자체가 없다. */
  const home = (raw) => {
    const h = mkdtempSync(join(tmpdir(), 'harness-inst-'));
    mkdirSync(join(h, '.claude'), { recursive: true });
    if (raw !== null) writeFileSync(join(h, '.claude', 'settings.json'), raw);
    return { dir: h, file: join(h, '.claude', 'settings.json'), env: { USERPROFILE: h, HOME: h } };
  };
  const read = (h) => JSON.parse(readFileSync(h.file, 'utf8'));
  const commands = (j) => Object.values(j.hooks ?? {})
    .flatMap((g) => g).flatMap((g) => g.hooks ?? []).map((x) => x.command);

  const boxes = [];
  try {
    // 1) 미리보기는 **쓰지 않는다.** 승인 전에 쓰면 --apply 가 의미를 잃는다.
    const fresh = home(null); boxes.push(fresh);
    const dry = runScript(script, [], { env: fresh.env });
    record(I, '기본은 미리보기 — 파일을 만들지 않는다', 'pass',
      dry.code === 0 && !existsSync(fresh.file) && dry.out.includes('추가'),
      `exit=${dry.code} 파일생성=${existsSync(fresh.file)}`);

    // 2) --apply 는 쓴다. 훅 여덟이 전부 들어가야 한다(D27 알림 훅 포함).
    const put = runScript(script, ['--apply'], { env: fresh.env });
    const after = existsSync(fresh.file) ? read(fresh) : {};
    const mine = existsSync(fresh.file) ? commands(after).filter((c) => c.includes('/claude-code/')) : [];
    record(I, '--apply 로 훅 여덟이 걸린다', 'pass',
      put.code === 0 && mine.length === 8, `exit=${put.code} 걸린수=${mine.length}`);

    // 2b) 이식된 문서는 절대 경로 대신 `$HARNESS_HOME` 으로 하네스를 부른다.
    //     값이 안 걸리면 문서의 명령이 전부 틀린 경로가 된다.
    const HOME_WANT = REPO.replace(/\\/g, '/').replace(/\/$/, '');
    record(I, '--apply 로 env.HARNESS_HOME 이 하네스 뿌리로 걸린다', 'pass',
      after.env?.HARNESS_HOME === HOME_WANT, `값=${after.env?.HARNESS_HOME} 기대=${HOME_WANT}`);

    // 2c) 셸로 하네스를 끄는 명령을 **전역에서** 묻는다. 프로젝트에만 두면 템플릿이
    //     안 놓인 저장소에서 `echo > ~/.claude/harness-off` 한 줄로 꺼진다.
    record(I, '--apply 로 하네스 끄기·설정 편집을 묻는 전역 규칙이 걸린다', 'pass',
      ['Bash(*harness-off*)', 'PowerShell(*harness-off*)', 'Bash(*.claude/settings*)']
        .every((r) => after.permissions?.ask?.includes(r)), JSON.stringify(after.permissions));

    // 2d) node 가 **뜨지도 못하면** 막아야 한다. Claude Code 는 2 가 아닌 종료(127)를
    //     막지 않는 오류로 다룬다 — 감싸지 않으면 모든 게이트가 조용히 통과한다.
    //     등록된 명령 줄을 그 셸로 **실제로** 돌려 본다.
    const { detectShell } = await import(pathToFileURL(join(CC, 'hook-shell.mjs')).href);
    const hooksOf = (j, file) => Object.values(j.hooks ?? {}).flat().flatMap((g) => g.hooks ?? [])
      .find((x) => x.command.includes(file));
    const stopHook = hooksOf(after, 'stop-check.mjs');
    const logHook = hooksOf(after, 'session-log.mjs');
    const sh = detectShell();
    record(I, `훅에 셸이 적힌다 (${sh.shell})`, 'pass', stopHook?.shell === sh.shell, JSON.stringify(stopHook));
    record(I, '기록 훅(SessionStart)은 감싸지 않는다 — 막지 않는 훅이다', 'pass',
      logHook && !/exit 2/.test(logHook.command), logHook?.command);
    const runLine = (line, input) => (sh.shell === 'bash'
      ? spawnSync(sh.bash, ['-c', line], { input, encoding: 'utf8', windowsHide: true })
      : spawnSync('powershell', ['-NoProfile', '-Command', line], { input, encoding: 'utf8', windowsHide: true }));
    const outside = mkdtempSync(join(tmpdir(), 'harness-nogit-'));
    // 감싼 훅의 표본은 커밋 게이트다. Stop 은 감싸지 않는다(D22) — 아래에서 따로 본다.
    const gateHook = hooksOf(after, 'commit-checklist.mjs');                               // 감싸야 하는 훅
    const notMine = JSON.stringify({ tool_name: 'Read', tool_input: {}, cwd: outside });   // 셸 도구가 아니다 → 소관 아님
    const noNode = (line) => line.replace(/\bnode "/, 'node-없는-실행파일 "');              // node 를 못 찾는 상황을 만든다
    const ok = runLine(gateHook.command, notMine);
    record(I, '감싼 명령 — 소관 아님이면 그대로 0', 'pass', ok.status === 0, `exit=${ok.status} ${ok.stderr}`);
    const broke = runLine(gateHook.command, '{ 깨진');
    record(I, '감싼 명령 — 판정 불가 2 는 그대로 2', 'block', broke.status === 2, `exit=${broke.status}`);
    const gone = runLine(noNode(gateHook.command), notMine);
    record(I, '감싼 명령 — node 가 없으면 → 2 (조용히 통과하지 않는다)', 'block', gone.status === 2,
      `exit=${gone.status} ${String(gone.stderr).slice(0, 120)}`);

    // D22 — 감싸기의 반대쪽. node 가 없어 전부 막힌 그때 **끄는 스위치가 들어야** 한다.
    // 스위치 확인이 node 안에만 있으면 정확히 이 경우에 못 끈다.
    writeFileSync(OFF_FILE, 'node 가 없다\n');                                             // 사람이 스위치를 켠다
    const escaped = runLine(noNode(gateHook.command), notMine);                             // node 는 여전히 없다
    rmSync(OFF_FILE, { force: true });                                                      // 다른 사례에 새지 않게 끈다
    record(I, 'node 가 없어도 끄는 스위치는 듣는다 (셸에서 먼저 본다)', 'pass', escaped.status === 0,
      `exit=${escaped.status} ${String(escaped.stderr).slice(0, 120)}`);

    // Stop 은 감싸지 않는다. 감싸면 node 가 없을 때 매번 2 → 턴이 끝나지 않는다.
    record(I, 'Stop 훅은 감싸지 않는다 — node 가 없을 때 턴이 끝나야 한다', 'block',
      stopHook && !/exit 2/.test(stopHook.command), stopHook?.command);
    const stopGone = runLine(noNode(stopHook.command), JSON.stringify({ hook_event_name: 'Stop', session_id: 'w', cwd: outside }));
    record(I, 'Stop 훅 — node 가 없으면 2 가 아니다 (루프가 되지 않는다)', 'pass', stopGone.status !== 2,
      `exit=${stopGone.status}`);

    // 이 기계의 훅 셸이 bash 면 위 사례는 bash 줄만 돌린다. PowerShell 줄은 문법이 달라
    // (`||` 가 없다) 따로 돌려야 한다 — Git Bash 없는 Windows 에서 실제로 쓰이는 줄이다.
    if (process.platform === 'win32') {
      const { hookCommand } = await import(pathToFileURL(join(CC, 'hook-shell.mjs')).href);
      const psLine = hookCommand(`${A}/commit-checklist.mjs`, 'powershell');                 // PowerShell 용으로 감싼 줄
      const ps = (line) => spawnSync('powershell', ['-NoProfile', '-Command', line],
        { input: notMine, encoding: 'utf8', windowsHide: true });                            // 그 줄을 PowerShell 로 돌린다
      const psGone = psLine.replace('& node "', '& node-없는-실행파일 "');                    // node 를 못 찾는 상황
      record(I, 'PowerShell 줄 — node 가 없으면 → 2', 'block', ps(psGone).status === 2, psLine);
      writeFileSync(OFF_FILE, 'node 가 없다\n');                                             // 스위치를 켠다
      const psEscaped = ps(psGone);                                                          // node 없이 다시 돌린다
      rmSync(OFF_FILE, { force: true });                                                     // 스위치를 끈다
      record(I, 'PowerShell 줄 — node 가 없어도 스위치는 듣는다', 'pass', psEscaped.status === 0, `exit=${psEscaped.status}`);
    } else {
      skipped.push({ group: I, name: 'PowerShell 로 감싼 명령 줄', why: 'Windows 가 아니다 — powershell 이 없다' });
    }
    const bare = runLine(`node-없는-실행파일 "${A}/stop-check.mjs"`, notMine);
    record(I, '대조 — 감싸지 않으면 node 가 없을 때 2 가 아니다 (그래서 감싼다)', 'pass', bare.status !== 2,
      `exit=${bare.status}`);
    rmSync(outside, { recursive: true, force: true });

    // 2e) **실제 사고.** 한 그룹에 우리 훅이 둘(`commit-checklist`·`guard-script-writes`,
    //     `session-log`·`session-baseline`)이고 둘 다 고쳐야 하면, 적어 둔 **위치**로
    //     빼다가 옆 항목을 지웠다. 커밋 게이트가 전역 설정에서 조용히 사라졌다.
    const cmd = (f) => `node "${A}/${f}"`;
    const oldShape = {
      hooks: {
        PostToolUse: [{ matcher: 'Write|Edit', hooks: [{ type: 'command', command: cmd('edit-check.mjs'), timeout: 300 }] }],
        PreToolUse: [
          { matcher: 'Write|Edit|Bash|PowerShell', hooks: [{ type: 'command', command: cmd('guard-migrations.mjs'), timeout: 30 }] },
          { matcher: 'Bash|PowerShell', hooks: [
            { type: 'command', command: cmd('commit-checklist.mjs'), timeout: 30 },
            { type: 'command', command: cmd('guard-script-writes.mjs'), timeout: 30 },
          ] },
        ],
        SessionStart: [{ hooks: [
          { type: 'command', command: cmd('session-log.mjs'), timeout: 15 },
          { type: 'command', command: cmd('session-baseline.mjs'), timeout: 60 },
        ] }],
        Stop: [{ hooks: [{ type: 'command', command: cmd('stop-check.mjs'), timeout: 60 }] }],
      },
    };
    const eachOnce = (j) => ['edit-check', 'guard-migrations', 'commit-checklist', 'guard-script-writes',
      'session-log', 'session-baseline', 'stop-check', 'prereq-notice']
      .map((n) => [n, commands(j).filter((c) => c.includes(`/${n}.mjs`)).length])
      .filter(([, k]) => k !== 1);
    const shared2 = home(JSON.stringify(oldShape, null, 2)); boxes.push(shared2);
    const up = runScript(script, ['--apply'], { env: shared2.env });
    record(I, '한 그룹에 우리 훅 둘을 함께 고쳐도 → 훅마다 정확히 한 줄 (옆 항목을 안 지운다)', 'pass',
      up.code === 0 && eachOnce(read(shared2)).length === 0,
      `exit=${up.code} 틀림=${JSON.stringify(eachOnce(read(shared2)))}\n${up.err.slice(0, 200)}`);

    // 그 사고가 남긴 모양 — 중복과 빠짐 — 도 한 번 돌리면 고쳐진다.
    const broken2 = structuredClone(oldShape);
    broken2.hooks.PreToolUse[1].hooks = [
      { type: 'command', command: cmd('guard-script-writes.mjs') },
      { type: 'command', command: `${cmd('guard-script-writes.mjs')} || exit 2` },
    ];
    broken2.hooks.SessionStart[0].hooks = [
      { type: 'command', command: cmd('session-baseline.mjs') },
      { type: 'command', command: cmd('session-baseline.mjs') },
    ];
    const dup = home(JSON.stringify(broken2, null, 2)); boxes.push(dup);
    const heal = runScript(script, ['--apply'], { env: dup.env });
    record(I, '사고가 남긴 중복·빠짐 → 다시 돌리면 훅마다 한 줄', 'pass',
      heal.code === 0 && eachOnce(read(dup)).length === 0 && heal.out.includes('중복 정리'),
      `exit=${heal.code} 틀림=${JSON.stringify(eachOnce(read(dup)))}`);

    // 3) 멱등. 두 번 돌려서 늘어나면 죽은 훅과 산 훅이 같이 산다.
    const again = runScript(script, ['--apply'], { env: fresh.env });
    record(I, '두 번 돌려도 늘지 않는다', 'pass',
      again.code === 0 && again.out.includes('바꿀 것 0건')
      && commands(read(fresh)).filter((c) => c.includes('/claude-code/')).length === 8,
      again.out.slice(-200));

    // 4) **깨진 JSON 은 판정 불가다.** 새로 쓰면 사람의 설정이 통째로 사라진다.
    const broken = home('{ "hooks": {'); boxes.push(broken);
    const bad = runScript(script, ['--apply'], { env: broken.env });
    record(I, '깨진 JSON → exit 2 이고 원본을 안 건드린다', 'block',
      bad.code === 2 && readFileSync(broken.file, 'utf8') === '{ "hooks": {',
      `exit=${bad.code}\n${bad.err.slice(0, 200)}`);

    // 5) 최상위가 객체가 아니어도 같다.
    const arr = home('[]'); boxes.push(arr);
    const notObj = runScript(script, ['--apply'], { env: arr.env });
    record(I, '최상위가 객체가 아니면 → exit 2', 'block',
      notObj.code === 2 && readFileSync(arr.file, 'utf8') === '[]', `exit=${notObj.code}`);

    // 6) 남의 훅은 같은 matcher 안에서도 살아남는다. git 훅과 다른 점이 여기다.
    const shared = home(JSON.stringify({
      permissions: { allow: ['Bash(ls:*)'] },
      env: { OTHER: '남의 값' },
      hooks: { PostToolUse: [{ matcher: 'Write|Edit', hooks: [{ type: 'command', command: 'node "C:/남/것.mjs"' }] }] },
    }, null, 2));
    boxes.push(shared);
    const merged = runScript(script, ['--apply'], { env: shared.env });
    const j = read(shared);
    record(I, '남의 훅과 다른 키를 보존한다', 'pass',
      merged.code === 0 && commands(j).includes('node "C:/남/것.mjs"')
      && j.permissions?.allow?.[0] === 'Bash(ls:*)'
      && j.env?.OTHER === '남의 값',
      `exit=${merged.code} 남의훅=${commands(j).filter((c) => c.includes('남')).length}`);

    // 7) 하네스를 옮기면 옛 경로가 남는다. **찾아서 고쳐야지 하나 더 넣으면 안 된다** —
    //    죽은 훅이 등록된 채로 남고, 등록 수만 보면 멀쩡해 보인다.
    const moved = home(JSON.stringify({
      env: { HARNESS_HOME: 'X:/옛' },
      hooks: { PostToolUse: [{ matcher: 'Write|Edit', hooks: [
        { type: 'command', command: 'node "X:/옛/adapters/claude-code/edit-check.mjs"', timeout: 300 },
      ] }] },
    }, null, 2));
    boxes.push(moved);
    const fix = runScript(script, ['--apply'], { env: moved.env });
    const fixed = commands(read(moved)).filter((c) => c.includes('edit-check.mjs'));
    record(I, '옛 경로는 고쳐지고 중복이 생기지 않는다', 'pass',
      fix.code === 0 && fixed.length === 1 && fixed[0].includes(A),
      `${fixed.length}건: ${fixed.join(' | ')}`);
    record(I, '옛 HARNESS_HOME 도 고쳐진다', 'pass',
      read(moved).env?.HARNESS_HOME === HOME_WANT, `값=${read(moved).env?.HARNESS_HOME}`);

    // 4b) env 가 객체가 아니면 판정 불가다. 덮으면 사람이 적은 값이 사라진다.
    const badEnv = home('{ "env": "문자열" }'); boxes.push(badEnv);
    const be = runScript(script, ['--apply'], { env: badEnv.env });
    record(I, 'env 가 객체가 아니면 → exit 2 이고 원본을 안 건드린다', 'block',
      be.code === 2 && readFileSync(badEnv.file, 'utf8') === '{ "env": "문자열" }', `exit=${be.code}`);

    // 8) 백업 없이 덮지 않는다.
    record(I, '덮어쓰기 전에 백업을 남긴다', 'pass',
      fix.out.includes('백업'), fix.out.slice(0, 200));
  } finally {
    for (const b of boxes) rmSync(b.dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 검사 10 — stop-check (D11). **판정 명령이 돌았는가** 를 턴 끝에 묻는다.
//
// 짝의 중심은 통과 쪽이다. Stop 은 턴마다 발화하므로 거짓 차단이 곧 모든 턴의
// 지연이다 — 안 바뀐 세션 · 문서만 바뀐 세션 · 이미 한 번 막은 턴 · 판정 명령이
// 없는 PRD 는 반드시 지나가야 한다.
// ---------------------------------------------------------------------------
function verifyStopCheck() {
  const S = 'stop-check';
  const done = join(REPO, 'scripts', 'done.mjs');
  const root = mkdtempSync(join(tmpdir(), 'harness-stop-'));
  const w = (rel, body) => { const p = join(root, rel); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, body); };
  const stop = (sid, extra = {}) => runHook(HOOK.stop,
    { hook_event_name: 'Stop', session_id: sid, cwd: root, stop_hook_active: false, ...extra }, root);
  const prd = (cmd) => w('PRD.md', '# PRD\n\n## 핵심 기능\n\n| # | 기능 | 완료 판정 |\n|---|---|---|\n' +
    `| F1 | 더하기 | \`${cmd}\` |\n`);

  try {
    spawnSync('git', ['init', '-q', root], { encoding: 'utf8', windowsHide: true });
    for (const [k, v] of [['user.email', 's@h.local'], ['user.name', 's'], ['commit.gpgsign', 'false']]) git(root, ['config', k, v]);
    prd('node -e "process.exit(0)"');
    w('a.js', 'module.exports = 1;\n');
    git(root, ['add', '-A']);
    git(root, ['commit', '-q', '-m', '시작']);

    runHook(HOOK.baseline, { hook_event_name: 'SessionStart', session_id: 's1', cwd: root }, root);
    const sfile = (id) => join(root, '.git', 'harness', `session-${id}.json`);
    record(S, 'SessionStart 가 기준점을 남긴다', 'pass', existsSync(sfile('s1')), '');

    const quiet = stop('s1');
    record(S, '바뀐 것이 없으면 통과', 'pass', quiet.code === 0, `exit=${quiet.code}\n${quiet.out}`);

    w('README.md', '# 문서만\n');
    const docsOnly = stop('s1');
    record(S, '문서만 바뀌면 통과', 'pass', docsOnly.code === 0, `exit=${docsOnly.code}\n${docsOnly.out}`);

    // 설정만 바뀐 턴도 판정 명령을 바꾸지 않는다. 예전엔 `.md` 만 뺐다(거짓 차단).
    w('.gitignore', 'build/\n');
    w('.claude/harness-budgets.json', '{}');
    const configOnly = stop('s1');
    record(S, '.gitignore · .claude/ 만 바뀌면 통과', 'pass', configOnly.code === 0, `exit=${configOnly.code}\n${configOnly.out}`);

    w('a.js', 'module.exports = 2;\n');
    const changed = stop('s1');
    record(S, '소스가 바뀌었는데 판정 기록이 없다 → 막는다', 'block',
      changed.code === 2 && changed.out.includes('done.mjs') && changed.out.includes('"decision":"block"'),
      `exit=${changed.code}\n${changed.out.slice(0, 300)}`);
    record(S, '실제 인덱스를 건드리지 않는다', 'block',
      git(root, ['diff', '--cached', '--name-only']).stdout.trim() === '', '');

    const again = stop('s1', { stop_hook_active: true });
    record(S, '이미 한 번 막았으면 → 통과 (턴당 한 번)', 'pass', again.code === 0, `exit=${again.code}`);

    const ran = runScript(done, ['F1', root]);
    record(S, 'done.mjs F1 → 명령이 통과하면 exit 0', 'pass', ran.code === 0, `exit=${ran.code}\n${ran.err}`);
    const after = stop('s1');
    record(S, '지금 트리로 판정이 돌았으면 → 통과', 'pass', after.code === 0, `exit=${after.code}\n${after.out.slice(0, 300)}`);

    // 파일럿 결함 ③ — 판정 뒤 **문서만** 고치면(STATUS 갱신) 전체 트리 해시가 바뀌어 「기록 없음」
    // 으로 막혔다. 판정이 잰 코드는 그대로다. 문서는 판정 대상이 아니다 — 위 「문서만 바뀌면
    // 통과」 와 같은 정의를 기록 비교에도 쓴다.
    w('STATUS.md', '# 상태 — 판정 뒤에 고쳤다\n');
    const docsAfter = stop('s1');
    record(S, '판정 뒤 문서만 고쳐도 → 통과 (판정이 잰 코드는 같다)', 'pass', docsAfter.code === 0, `exit=${docsAfter.code}\n${docsAfter.out.slice(0, 300)}`);

    // 소스 지문(`src`) 이전의 옛 기록도 읽혀야 한다 — 실제 저장소의 done.jsonl 은 그런 줄로 차 있다.
    // 옛 기록은 예전처럼 전체 트리로 맞대 본다. 지금 트리와 같은 옛 기록 한 줄만 남기고 본다.
    const log = join(root, '.git', 'harness', 'done.jsonl');                              // 판정 기록 파일
    const saved = readFileSync(log, 'utf8');                                              // 되돌릴 원본
    const curTree = JSON.parse(saved.trim().split('\n').pop()).tree;                      // 마지막 기록의 트리
    rmSync(join(root, 'STATUS.md'));                                                      // 그 트리 그대로로 되돌린다
    writeFileSync(log, `${JSON.stringify({ feature: 'F1', exit: 0, tree: curTree })}\n`);  // src 없는 옛 줄 하나
    const legacy = stop('s1');
    record(S, 'src 없는 옛 기록도 트리가 같으면 → 통과', 'pass', legacy.code === 0, `exit=${legacy.code}\n${legacy.out.slice(0, 300)}`);
    writeFileSync(log, saved);                                                            // 원래 기록으로

    // 판정을 돌리고 커밋해도 기록이 산다 — 트리 **내용**으로 비교한다.
    git(root, ['add', '-A']);
    git(root, ['commit', '-q', '-m', '다음']);
    const committed = stop('s1');
    record(S, '판정 뒤 커밋해도 → 통과 (내용이 같다)', 'pass', committed.code === 0, `exit=${committed.code}`);

    w('a.js', 'module.exports = 3;\n');
    const stale = stop('s1');
    record(S, '판정 뒤 소스가 또 바뀌면 → 막는다', 'block', stale.code === 2, `exit=${stale.code}`);

    // 실패한 판정도 **돌린 것이다.** 결과까지 요구하면 모든 중간 턴이 막힌다.
    prd('node -e "process.exit(3)"');
    const failed = runScript(done, ['F1', root]);
    record(S, 'done.mjs — 명령이 실패하면 exit 1', 'block', failed.code === 1, `exit=${failed.code}`);
    record(S, '실패한 판정도 돌린 것이다 → 통과', 'pass', stop('s1').code === 0, '');

    const unknown = runScript(done, ['F9', root]);
    record(S, 'done.mjs — 없는 기능 → exit 2', 'block',
      unknown.code === 2 && unknown.err.includes('F9'), `exit=${unknown.code}\n${unknown.err}`);

    // 기준점이 없으면 HEAD 로 물러나고, 막을 때 그 사실을 말한다.
    w('a.js', 'module.exports = 4;\n');
    const orphan = stop('s-없음');
    record(S, '기준점이 없으면 HEAD 기준으로 막고 그 사실을 말한다', 'block',
      orphan.code === 2 && orphan.out.includes('HEAD 기준'), `exit=${orphan.code}\n${orphan.out.slice(-200)}`);

    w('PRD.md', '# PRD\n\n## 핵심 기능\n\n| # | 기능 | 완료 판정 |\n|---|---|---|\n| F1 | 더하기 | <채울 것: 명령> |\n');
    const noCmd = stop('s1');
    record(S, 'PRD 에 판정 명령이 없으면 → 소관 아님', 'pass', noCmd.code === 0, `exit=${noCmd.code}`);

    const outside = mkdtempSync(join(tmpdir(), 'harness-nogit-'));
    const nogit = runHook(HOOK.stop, { hook_event_name: 'Stop', session_id: 'x', cwd: outside }, outside);
    record(S, 'git 저장소 밖 → 소관 아님', 'pass', nogit.code === 0, `exit=${nogit.code}`);
    rmSync(outside, { recursive: true, force: true });

    const broken = runHook(HOOK.stop, '{ 깨진', root);
    record(S, '입력이 깨지면 → 판정 불가(exit 2)', 'block', broken.code === 2, `exit=${broken.code}`);

    // 구현 경로를 **선언했으면** 커밋 게이트와 같은 정의를 쓴다.
    prd('node -e "process.exit(0)"');
    w('.claude/harness-gates.json', JSON.stringify({ source: ['lib/'] }));
    w('a.js', 'module.exports = 5;\n');
    const outsideSrc = stop('s1');
    record(S, 'source 선언 밖의 파일만 바뀌면 → 통과', 'pass', outsideSrc.code === 0, `exit=${outsideSrc.code}\n${outsideSrc.out.slice(0, 200)}`);
    // 테스트는 구현 경로 밖에 있을 수 있다. 구현 경로만 보면 테스트만 고친 턴이
    // 판정 없이 지나간다 — 판정 명령이 돌리는 것이 그 테스트인데도.
    w('tests/a.test.js', 'test("a", () => {});\n');            // 선언한 `lib/` 밖의 테스트 파일
    const testOnly = stop('s1');                               // 테스트만 바뀐 턴을 끝내 본다
    record(S, 'source 선언 밖이어도 테스트가 바뀌면 → 막는다', 'block', testOnly.code === 2, `exit=${testOnly.code}`);
    rmSync(join(root, 'tests'), { recursive: true, force: true });   // 다음 사례에 섞이지 않게 지운다

    w('lib/b.js', 'module.exports = 1;\n');
    const insideSrc = stop('s1');
    record(S, 'source 선언 안의 파일이 바뀌면 → 막는다', 'block', insideSrc.code === 2, `exit=${insideSrc.code}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 검사 11 — 차단 기록 (D14). **막으면 남기고, 통과는 안 남긴다.** 세지 않는다.
// ---------------------------------------------------------------------------
function verifyBlockLog() {
  const L = 'block-log';
  const lines = () => (existsSync(BLOCK_LOG) ? readFileSync(BLOCK_LOG, 'utf8').split('\n').filter(Boolean) : []);

  const before = lines().length;
  const broken = runHook(HOOK.stop, '{ 깨진', REPO);
  const added = lines().slice(before).map((l) => JSON.parse(l));
  record(L, '막으면 한 줄 남긴다 (게이트·종류)', 'pass',
    broken.code === 2 && added.length === 1 && added[0].gate === 'stop-check' && added[0].kind === 'cannot',
    JSON.stringify(added));
  record(L, '막는 말 끝에 되풀이 금지 한 줄이 붙는다', 'pass',
    broken.out.includes('같은 시도를 되풀이하지 마라'), broken.out.slice(-200));

  const mid = lines().length;
  const quiet = runHook(HOOK.commit, { tool_name: 'Read', tool_input: {} }, REPO);
  record(L, '통과·소관 아님은 남기지 않는다', 'block',
    quiet.code === 0 && lines().length === mid, `exit=${quiet.code} 늘어난 줄=${lines().length - mid}`);

  // git 계층도 남긴다 — 앞선 e2e·git-hooks 검사가 실제 커밋을 막았다.
  record(L, 'git 계층의 차단도 남는다', 'pass',
    lines().some((l) => JSON.parse(l).layer === 'git'), '');

  // gates-report 요약 — 되풀이를 말하되 막지 않는다.
  const root = mkdtempSync(join(tmpdir(), 'harness-blk-'));
  const log = join(root, '..', `blk-${Date.now()}.jsonl`);
  try {
    spawnSync('git', ['init', '-q', root], { encoding: 'utf8', windowsHide: true });
    const at = new Date().toISOString();
    const e = (head, session = 's') => JSON.stringify({ at, layer: 'claude-code', gate: 'commit-checklist', kind: 'block', head, session, cwd: root });
    writeFileSync(log, [e('같은 이유'), e('같은 이유'), e('같은 이유'), e('다른 이유')].join('\n') + '\n');
    const rep = runScript(join(REPO, 'scripts', 'gates-report.mjs'), [root], { env: { HARNESS_BLOCK_LOG: log } });
    record(L, '같은 이유 되풀이를 말한다 — 막지는 않는다', 'pass',
      rep.out.includes('되풀이 최대 3번') && rep.out.includes('4건'), rep.out.slice(-500));

    writeFileSync(log, [e('하나', 'a'), e('둘', 'b')].join('\n') + '\n');
    const once = runScript(join(REPO, 'scripts', 'gates-report.mjs'), [root], { env: { HARNESS_BLOCK_LOG: log } });
    record(L, '한 번씩이면 되풀이라 말하지 않는다', 'block',
      once.out.includes('2건') && !once.out.includes('되풀이 최대'), once.out.slice(-500));

    // 비밀값 통과 표식 — 쓰인 곳이 보여야 한다. 표식은 막힌 에이전트가 가장 쉽게 고를 길이다.
    record(L, '통과 표식이 없으면 말하지 않는다', 'block', !once.out.includes('비밀값 통과 표식'), once.out.slice(-300));
    writeFileSync(join(root, 'README.md'), '예시 키 AKIAABCDEFGHIJKLMNOP  harness:allow-secret\n');   // 표식이 든 파일
    spawnSync('git', ['-C', root, 'add', 'README.md'], { encoding: 'utf8', windowsHide: true });      // 추적되게 한다
    const marked = runScript(join(REPO, 'scripts', 'gates-report.mjs'), [root], { env: { HARNESS_BLOCK_LOG: log } });
    record(L, '통과 표식이 쓰인 파일을 보여 준다', 'pass',
      marked.out.includes('비밀값 통과 표식') && marked.out.includes('README.md'), marked.out.slice(-400));
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(log, { force: true });
  }
}

// ---------------------------------------------------------------------------
// 검사 12 — 복구 (D15 · D16). 끄는 스위치와 복구점.
// ---------------------------------------------------------------------------
function verifyRecovery() {
  const R = 'recovery';
  const done = join(REPO, 'scripts', 'done.mjs');
  const root = mkdtempSync(join(tmpdir(), 'harness-rec-'));
  const w = (rel, body) => { const p = join(root, rel); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, body); };
  const prd = (cmd) => w('PRD.md', `# PRD\n\n## 핵심 기능\n\n| # | 기능 | 완료 판정 |\n|---|---|---|\n| F1 | 값 | \`${cmd}\` |\n`);

  try {
    spawnSync('git', ['init', '-q', root], { encoding: 'utf8', windowsHide: true });
    for (const [k, v] of [['user.email', 'r@h.local'], ['user.name', 'r'], ['commit.gpgsign', 'false']]) git(root, ['config', k, v]);
    prd('node -e "process.exit(0)"');
    w('a.js', 'v1\n');
    git(root, ['add', '-A']);
    git(root, ['commit', '-q', '-m', '시작']);

    // --- 복구점 (D16) ---
    const none = runScript(done, ['--green', root]);
    record(R, '통과한 판정이 없으면 복구점도 없다 (exit 1)', 'block', none.code === 1, `exit=${none.code}`);

    runScript(done, ['F1', root]);
    const green = runScript(done, ['--green', root]);
    record(R, '통과하면 복구점을 남기고 되돌리는 명령을 말한다', 'pass',
      green.code === 0 && green.out.includes('git restore --source=refs/worktree/harness/green'), green.out);

    const greenTree = git(root, ['rev-parse', 'refs/worktree/harness/green']).stdout.trim();
    w('a.js', 'v2 — 망가뜨렸다\n');
    w('b.js', '나중에 더한 파일\n');
    git(root, ['add', 'b.js']);
    prd('node -e "process.exit(1)"');
    runScript(done, ['F1', root]);
    record(R, '실패한 판정은 복구점을 옮기지 않는다', 'block',
      git(root, ['rev-parse', 'refs/worktree/harness/green']).stdout.trim() === greenTree, '');

    const back = spawnSync('git', ['-C', root, 'restore', '--source=refs/worktree/harness/green', '--staged', '--worktree', '--', '.'],
      { encoding: 'utf8', windowsHide: true });
    record(R, '되돌리는 명령이 실제로 그 상태로 돌린다', 'pass',
      // 줄바꿈은 core.autocrlf 에 따라 CRLF 로 나온다 — 내용만 본다.
      back.status === 0 && readFileSync(join(root, 'a.js'), 'utf8').replace(/\r\n/g, '\n') === 'v1\n' && !existsSync(join(root, 'b.js')),
      `exit=${back.status} a.js=${JSON.stringify(readFileSync(join(root, 'a.js'), 'utf8'))} b.js=${existsSync(join(root, 'b.js'))}`);

    // --- 끄는 스위치 (D15) ---
    writeFileSync(OFF_FILE, '하네스 버그로 전부 막힘\n');
    try {
      const offHook = runHook(HOOK.stop, '{ 깨진', root);
      record(R, '꺼져 있으면 도구 계층 훅은 아무것도 막지 않는다', 'pass', offHook.code === 0, `exit=${offHook.code}`);
      const rep = runScript(join(REPO, 'scripts', 'gates-report.mjs'), [root], { env: fakeHome(true).env });
      record(R, '꺼져 있으면 gates-report 가 크게 말하고 실패한다', 'block',
        rep.code === 1 && rep.out.includes('도구 계층이 꺼져 있다') && rep.out.includes('하네스 버그로 전부 막힘'),
        `exit=${rep.code}\n${rep.out.slice(0, 300)}`);
    } finally {
      rmSync(OFF_FILE, { force: true });
    }
    const onHook = runHook(HOOK.stop, '{ 깨진', root);
    record(R, '스위치를 지우면 다시 막는다', 'block', onHook.code === 2, `exit=${onHook.code}`);

    // --- 워크트리 (D26) ---
    // 하네스는 격리를 만들지 않는다. 대신 작업을 워크트리로 나누면 판정 기록과 복구점이
    // **워크트리마다 따로**여야 한다 — 한 작업의 통과가 다른 작업의 복구점을 덮으면 안 된다.
    const wt = `${root}-wt`;                                                                  // 두 번째 워크트리 자리
    git(root, ['worktree', 'add', '-q', '--detach', wt]);                                     // 같은 저장소의 두 번째 작업 폴더
    prd('node -e "process.exit(0)"');                                                        // 메인: 통과하는 판정
    const mainGreenBefore = git(root, ['rev-parse', 'refs/worktree/harness/green']).stdout.trim();   // 메인의 복구점
    writeFileSync(join(wt, 'PRD.md'), readFileSync(join(root, 'PRD.md'), 'utf8'));          // 워크트리에도 같은 PRD
    writeFileSync(join(wt, 'wt-only.js'), '워크트리에서만\n');                               // 워크트리에만 있는 변경
    const wtRun = runScript(done, ['F1', wt]);                                               // 워크트리에서 판정
    const wtGreen = git(wt, ['rev-parse', 'refs/worktree/harness/green']).stdout.trim();     // 워크트리의 복구점
    const mainGreenAfter = git(root, ['rev-parse', 'refs/worktree/harness/green']).stdout.trim();    // 메인의 복구점 다시
    record(R, '워크트리의 판정은 그 워크트리의 복구점만 옮긴다', 'pass',
      wtRun.code === 0 && wtGreen && wtGreen !== mainGreenAfter && mainGreenAfter === mainGreenBefore,
      `wt=${wtGreen} main전=${mainGreenBefore} main후=${mainGreenAfter}`);
    const wtLog = git(wt, ['rev-parse', '--git-path', 'harness']).stdout.trim();             // 워크트리의 기록 자리
    const mainLog = git(root, ['rev-parse', '--git-path', 'harness']).stdout.trim();         // 메인의 기록 자리
    record(R, '판정 기록도 워크트리마다 따로다', 'block', resolve(wt, wtLog) !== resolve(root, mainLog),
      `wt=${wtLog} main=${mainLog}`);
    git(root, ['worktree', 'remove', '--force', wt]);                                        // 치운다
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(`${root}-wt`, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 검사 13 — next (D20). **활동은 선언이 아니라 사실에서 계산된다.**
//
// 가지마다 그 사실을 만들어 놓고 그 활동이 나오는지 본다. 짝: 안내는 막지 않으므로
// 막힘 사례는 "계산 불가" 와 "하네스 없는 저장소에서 말하지 않기" 다.
// ---------------------------------------------------------------------------
function verifyNext() {
  const N = 'next';
  const next = join(REPO, 'scripts', 'next.mjs');
  const done = join(REPO, 'scripts', 'done.mjs');
  const root = mkdtempSync(join(tmpdir(), 'harness-next-'));
  const w = (rel, body) => { const p = join(root, rel); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, body); };
  const status = (extra = '') => w('STATUS.md', `# 상태\n\n## 이번 반복\n\n- 시작: 2026-09-01\n- 목표: 더하기가 된다\n${extra}\n`);
  const prd = (rows) => w('PRD.md', '# PRD\n\n## 핵심 기능\n\n| # | 기능 | 완료 판정 |\n|---|---|---|\n' + rows.join('\n') + '\n');
  const say = () => runScript(next, [root]);
  const is = (r, act) => r.code === 0 && r.out.includes(`다음  ${act}`);

  try {
    spawnSync('git', ['init', '-q', root], { encoding: 'utf8', windowsHide: true });
    for (const [k, v] of [['user.email', 'n@h.local'], ['user.name', 'n'], ['commit.gpgsign', 'false']]) git(root, ['config', k, v]);

    let r = say();
    record(N, '반복이 없으면 → 기획 (반복을 연다)', 'pass', is(r, '기획') && r.out.includes('이번 반복'), r.out + r.err);

    status();
    prd(['| F1 | 더하기 | <채울 것: 명령> |']);
    r = say();
    record(N, '채울 칸이 남았으면 → 기획', 'pass', is(r, '기획') && r.out.includes('채우지 않은 칸'), r.out);

    prd(['| F1 | 더하기 | `node -e "process.exit(0)"` |', '| F2 | 빼기 | 빼기가 된다 |']);
    r = say();
    record(N, '판정 명령 없는 기능이 있으면 → 기획', 'pass', is(r, '기획') && r.out.includes('F2'), r.out);

    status('- 기능: F1');
    r = say();
    // 파일럿 결함 ④ — 구현 커밋이 **한 번도 없는** 새 프로젝트에서 「QA — 만든 기능인지 모른다」
    // 였다. 모를 것이 없다 — 아직 아무것도 안 만들었다. 구현이다. 범위 밖(F2)은 보지 않는다.
    record(N, '구현 커밋이 없는 새 프로젝트 → 구현 (QA 가 아니다) · 범위 밖은 안 본다', 'pass',
      is(r, '구현') && r.out.includes('F1 새로') && !r.out.includes('F2'), r.out);

    // 짝 — 구현 커밋은 있는데 판정 기록이 없다: 새 기계·새 클론이다(D24). 기록은 커밋되지
    // 않으므로 다 만든 기능도 「새로」 로 보인다. 믿고 구현을 시키지 않고 먼저 판정하게 한다.
    w('src/add.js', 'module.exports = (a, b) => a + b;\n');
    git(root, ['add', 'src/add.js']);
    git(root, ['commit', '-q', '-m', '더하기 구현 (다른 기계에서)']);
    r = say();
    record(N, '구현 커밋은 있는데 판정 기록이 없으면 → QA (새 클론 · 먼저 판정해서 안다)', 'pass',
      is(r, 'QA') && r.out.includes('판정 기록이 없다') && r.out.includes('F1 새로'), r.out);
    record(N, '실제 인덱스를 건드리지 않는다', 'block',
      git(root, ['diff', '--cached', '--name-only']).stdout.trim() === '', '');

    prd(['| F1 | 더하기 | `node -e "process.exit(1)"` |']);
    runScript(done, ['F1', root]);
    r = say();
    record(N, '지금 코드에서 판정이 실패했으면 → 구현 (고친다)', 'pass', is(r, '구현') && r.out.includes('F1 실패'), r.out);

    prd(['| F1 | 더하기 | `node -e "process.exit(0)"` |']);
    runScript(done, ['F1', root]);
    w('a.js', '1\n');
    r = say();
    record(N, '판정 뒤로 코드가 바뀌었으면 → QA', 'pass', is(r, 'QA') && r.out.includes('done.mjs" F1'), r.out);

    runScript(done, ['F1', root]);
    r = say();
    record(N, '전부 통과 · 커밋 안 된 변경 → 문서화', 'pass', is(r, '문서화'), r.out);

    // 파일럿 결함 ③ — 문서화(STATUS 고치기)를 하자 「판정 뒤로 코드가 바뀌었다 — QA」 로
    // 되돌아갔다. 문서는 판정이 재는 코드가 아니다. 짝은 위 「코드가 바뀌었으면 → QA」.
    w('STATUS.md', `# 상태\n\n## 이번 반복\n\n- 시작: 2026-09-01\n- 목표: 더하기가 된다\n- 기능: F1\n\n## 도는 것\n\n- 더하기\n`);
    r = say();
    record(N, '판정 뒤 문서만 고치면 → 문서화 그대로 (QA 로 돌아가지 않는다)', 'pass', is(r, '문서화'), r.out);

    git(root, ['add', '-A']);
    git(root, ['commit', '-q', '-m', '더하기']);
    r = say();
    record(N, '전부 통과 · 깨끗하다 → 회고', 'pass', is(r, '회고') && r.out.includes('/harness-retro'), r.out);

    // 기록이 **있는** 저장소에서 한 번도 안 돈 기능은 정말 새 기능이다 → 구현.
    status('- 기능: F1, F4');                                                   // 이번 반복에 F4 를 더한다
    prd(['| F1 | 더하기 | `node -e "process.exit(0)"` |', '| F4 | 나누기 | `node -e "process.exit(0)"` |']);
    r = say();
    record(N, '기록이 있고 한 번도 안 돈 기능 → 구현 (만든다)', 'pass', is(r, '구현') && r.out.includes('F4 새로'), r.out);

    // D28 — 회고로 닫힌 반복. 형식이 깨진 것과 다르다 — 다음 목표를 사람이 정할 차례다.
    w('STATUS.md', '# 상태\n\n## 이번 반복\n\n- 닫힘: 2026-10-05 — 다음 목표를 사람이 정하면 연다\n');   // 닫힌 반복
    r = say();                                                                                         // 다음은?
    record(N, '닫힌 반복 → 기획 (다음 목표는 사람이 정한다)', 'pass',
      is(r, '기획') && r.out.includes('반복이 닫혔다') && !r.out.includes('못 읽었다'), r.out);
    const shown = runScript(join(REPO, 'scripts', 'gates-report.mjs'), [root], { env: fakeHome(true).env });   // 표는?
    record(N, 'gates-report 는 닫힌 반복을 형식 오류로 말하지 않는다', 'block',
      shown.out.includes('닫힘 (2026-10-05') && !shown.out.includes('시작일을 못 읽었다'), shown.out.slice(-600));

    // 우선순위 — 깨진 것(실패)을 두고 다른 것을 다시 판정(QA)하지 않는다.
    status('- 기능: F1, F3');
    prd(['| F1 | 더하기 | `node -e "process.exit(0)"` |', '| F3 | 곱하기 | `node -e "process.exit(1)"` |']);
    runScript(done, ['F3', root]);          // F3: 지금 트리에서 실패
    w('b.js', '2\n');                        // 트리가 바뀐다 → F1: 다시 판정, F3: 다시 판정
    runScript(done, ['F3', root]);          // F3: 새 트리에서도 실패
    r = say();
    record(N, '실패와 다시 판정이 같이 있으면 → 구현 (실패가 먼저)', 'block',
      is(r, '구현') && r.out.includes('F3 실패') && r.out.includes('F1 다시 판정'), r.out);
    status();
    prd(['| F1 | 더하기 | `node -e "process.exit(0)"` |']);
    rmSync(join(root, 'b.js'), { force: true });
    git(root, ['checkout', '-q', '--', '.']);

    // 세션 시작에 알린다 — 하네스를 쓰는 저장소에서만.
    const start = runHook(HOOK.baseline, { hook_event_name: 'SessionStart', session_id: 'n1', cwd: root }, root);
    record(N, 'SessionStart 가 지금 할 활동을 컨텍스트로 낸다', 'pass',
      start.code === 0 && start.out.includes('[harness] 지금 할 활동: 회고'), start.out);

    const plain = mkdtempSync(join(tmpdir(), 'harness-plain-'));
    spawnSync('git', ['init', '-q', plain], { encoding: 'utf8', windowsHide: true });
    const quiet = runHook(HOOK.baseline, { hook_event_name: 'SessionStart', session_id: 'n2', cwd: plain }, plain);
    record(N, '하네스 없는 저장소에서는 말하지 않는다', 'block', quiet.code === 0 && quiet.out.trim() === '', quiet.out);
    rmSync(plain, { recursive: true, force: true });

    const outside = mkdtempSync(join(tmpdir(), 'harness-nogit-'));
    const nogit = runScript(next, [outside]);
    record(N, 'git 저장소가 아니면 → 계산 불가(exit 2)', 'block', nogit.code === 2, `exit=${nogit.code}`);
    rmSync(outside, { recursive: true, force: true });

    // 목표 가 — 반복을 연 뒤로 범위 기능의 판정이 **한 번도 실패하지 않았고 새로 판정된 것도 없으면**
    // 그 반복에는 목표를 잴 판정이 없다. 하네스 두 번째 반복(09-23~10-05)이 그랬다 — 범위가 처음부터
    // 전부 통과라 12일 동안 「회고」 만 말할 수 있었다. 막지 않고 「기획」 으로 알린다.
    const quietRoot = mkdtempSync(join(tmpdir(), 'harness-noredd-'));
    const qw = (rel, body) => { const p = join(quietRoot, rel); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, body); };
    spawnSync('git', ['init', '-q', quietRoot], { encoding: 'utf8', windowsHide: true });
    for (const [k, v] of [['user.email', 'q@h.local'], ['user.name', 'q'], ['commit.gpgsign', 'false']]) git(quietRoot, ['config', k, v]);
    qw('PRD.md', '# PRD\n\n## 핵심 기능\n\n| # | 기능 | 완료 판정 |\n|---|---|---|\n| F1 | 더하기 | `node -e "process.exit(0)"` |\n');
    qw('src/add.js', '1\n');
    qw('STATUS.md', '# 상태\n\n## 이번 반복\n\n- 시작: 2026-09-01\n- 목표: 더하기가 빨라진다\n- 기능: F1\n');
    git(quietRoot, ['add', '-A']); git(quietRoot, ['commit', '-q', '-m', '시작']);
    runScript(done, ['F1', quietRoot]);                                                         // 통과 기록 하나
    const qlog = join(quietRoot, '.git', 'harness', 'done.jsonl');                               // 그 기록을
    writeFileSync(qlog, readFileSync(qlog, 'utf8').replace(/"at":"[^"]+"/, '"at":"2026-08-01T00:00:00.000Z"'));   // 반복 전으로 옮긴다
    const quiet2 = runScript(next, [quietRoot]);
    record(N, '반복 뒤로 판정 실패도 첫 판정도 없으면 → 기획 (목표를 잴 판정이 없다)', 'pass',
      quiet2.code === 0 && quiet2.out.includes('다음  기획') && quiet2.out.includes('목표를 잴 판정이 없다'), quiet2.out);
    // 짝 — 반복 안에서 실패한 판정이 한 번이라도 있으면 목표를 재고 있는 것이다. 평소 흐름(회고)으로.
    appendFileSync(qlog, `${JSON.stringify({ at: new Date().toISOString(), feature: 'F1', command: 'x', exit: 1, tree: '0'.repeat(40) })}\n`);
    const red = runScript(next, [quietRoot]);
    record(N, '반복 안에 판정 실패 기록이 있으면 → 평소 흐름 (회고)', 'pass', red.code === 0 && red.out.includes('다음  회고'), red.out);
    rmSync(quietRoot, { recursive: true, force: true });

    // 목표 나 — 세션 안에서 활동 **묶음**(정하기 · 만들기 · 닫기)이 바뀌면 사람에게 한 번 알린다.
    // `/clear`·`/model` 은 사람만 한다 — 그래서 모델이 아니라 사람에게(`systemMessage`). 구현↔QA 는
    // 같은 작업 고리라 알리지 않는다. 같은 전환은 두 번 말하지 않는다. 막지 않는다(exit 0).
    const shiftRoot = mkdtempSync(join(tmpdir(), 'harness-shift-'));
    const sw = (rel, body) => { const p = join(shiftRoot, rel); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, body); };
    spawnSync('git', ['init', '-q', shiftRoot], { encoding: 'utf8', windowsHide: true });
    for (const [k, v] of [['user.email', 'w@h.local'], ['user.name', 'w'], ['commit.gpgsign', 'false']]) git(shiftRoot, ['config', k, v]);
    const shiftPrd = '# PRD\n\n## 핵심 기능\n\n| # | 기능 | 완료 판정 |\n|---|---|---|\n| F1 | 더하기 | `node -e "process.exit(0)"` |\n';
    sw('PRD.md', shiftPrd);
    sw('STATUS.md', '# 상태\n\n## 이번 반복\n\n- 시작: 2026-09-01\n- 목표: 더하기가 된다\n- 기능: F1\n');
    const stopIn = (cwd) => runHook(HOOK.stop, { hook_event_name: 'Stop', session_id: 'w1', cwd, stop_hook_active: true }, cwd);
    runHook(HOOK.baseline, { hook_event_name: 'SessionStart', session_id: 'w1', cwd: shiftRoot }, shiftRoot);   // 시작: 구현(새 프로젝트)
    sw('src/a.js', '1\n'); runScript(done, ['F1', shiftRoot]); sw('src/a.js', '2\n');                           // 판정 뒤 코드가 바뀜 → QA
    const sameGroup = stopIn(shiftRoot);
    record(N, '구현 → QA 는 같은 묶음 — 알리지 않는다', 'block', sameGroup.code === 0 && !sameGroup.out.includes('systemMessage'), sameGroup.out);
    sw('PRD.md', '# PRD\n\n<채울 것: 목표>\n\n' + shiftPrd.slice(6));                                            // 채울 칸 → 기획
    const shifted = stopIn(shiftRoot);
    record(N, '만들기 → 정하기로 바뀌면 사람에게 새 세션을 알린다 (막지 않는다)', 'pass',
      shifted.code === 0 && shifted.out.includes('systemMessage') && shifted.out.includes('→ 기획') && shifted.out.includes('새 세션'), shifted.out);
    const again2 = stopIn(shiftRoot);
    record(N, '같은 묶음에 머물면 다시 알리지 않는다', 'block', again2.code === 0 && !again2.out.includes('systemMessage'), again2.out);
    // 오가는 작업 — 정하기 → 만들기 → 정하기. 두 번째 「만들기 → 정하기」 는 이미 말한 전환이다.
    sw('PRD.md', shiftPrd);                                                                                    // 칸을 채운다 → 만들기
    const back = stopIn(shiftRoot);
    record(N, '정하기 → 만들기는 새 전환 — 알린다', 'pass', back.out.includes('systemMessage') && back.out.includes('기획 →'), back.out);
    sw('PRD.md', '# PRD\n\n<채울 것: 목표>\n\n' + shiftPrd.slice(6));                                            // 다시 기획
    const flip = stopIn(shiftRoot);
    record(N, '오가며 같은 묶음 전환이 되풀이되면 두 번째는 알리지 않는다', 'block', flip.code === 0 && !flip.out.includes('systemMessage'), flip.out);
    const plainStop = mkdtempSync(join(tmpdir(), 'harness-plainstop-'));
    spawnSync('git', ['init', '-q', plainStop], { encoding: 'utf8', windowsHide: true });
    const plainOut = stopIn(plainStop);
    record(N, '하네스 없는 저장소의 Stop 은 알리지 않는다', 'block', plainOut.code === 0 && plainOut.out.trim() === '', plainOut.out);
    rmSync(plainStop, { recursive: true, force: true });
    rmSync(shiftRoot, { recursive: true, force: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 검사 14 — 구현 전 문서 알림 (D27). **막지 않고, 세션에 한 번, 구현 파일에만.**
//
// 짝의 막힘 쪽은 "말하지 않아야 할 때 말하지 않는다" 다 — 이 훅은 막는 일이 없으므로
// 소음이 곧 거짓 차단이다(편집마다 같은 말이 나오면 사람이 훅을 끈다).
// ---------------------------------------------------------------------------
function verifyNotice() {
  const T = 'prereq-notice';
  const root = mkdtempSync(join(tmpdir(), 'harness-notice-'));
  const w = (rel, body) => { const p = join(root, rel); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, body); };
  const edit = (rel, sid) => runHook(HOOK.notice,
    { hook_event_name: 'PostToolUse', tool_name: 'Write', session_id: sid, cwd: root, tool_input: { file_path: join(root, rel) } }, root);
  const said = (r) => { try { return JSON.parse(r.out).hookSpecificOutput?.additionalContext ?? ''; } catch { return ''; } };   // 모델에게 간 말

  try {
    spawnSync('git', ['init', '-q', root], { encoding: 'utf8', windowsHide: true });   // 저장소
    w('PRD.md', '# PRD\n\n## 목표\n\n<채울 것: 문제 한 줄>\n');                         // 빈 칸이 남은 PRD
    w('src/a.js', 'module.exports = 1;\n');                                             // 구현 파일

    const first = edit('src/a.js', 's1');                                               // 구현 파일을 처음 고친다
    record(T, '빈 칸이 있는데 구현 파일을 고치면 → 모델 컨텍스트로 알린다', 'pass',
      first.code === 0 && said(first).includes('채우지 않은 칸') && said(first).includes('PRD.md'), first.out.slice(0, 300));
    record(T, '알리기만 한다 — 막지 않는다(exit 0)', 'pass', first.code === 0, `exit=${first.code}`);

    const again = edit('src/a.js', 's1');                                               // 같은 세션에서 또 고친다
    record(T, '같은 세션에서는 다시 말하지 않는다', 'block', again.code === 0 && said(again) === '', again.out);

    const doc = edit('README.md', 's2');                                                // 새 세션 · 문서 편집
    record(T, '구현 파일이 아니면 말하지 않는다', 'block', doc.code === 0 && said(doc) === '', doc.out);

    writeFileSync(OFF_FILE, '끔\n');                                                    // 하네스를 끈다
    const off = edit('src/a.js', 's3');                                                 // 새 세션 · 구현 파일
    rmSync(OFF_FILE, { force: true });                                                  // 다시 켠다
    record(T, '하네스를 끄면 말하지 않는다', 'block', off.code === 0 && said(off) === '', off.out);

    w('PRD.md', '# PRD\n\n## 목표\n\n채웠다\n');                                         // 빈 칸을 채운다
    const filled = edit('src/a.js', 's4');                                              // 새 세션 · 구현 파일
    record(T, '다 채웠으면 말하지 않는다', 'block', filled.code === 0 && said(filled) === '', filled.out);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 개인 메모 STATUS — git 이 무시하는 STATUS.md 는 동반을 요구하지 않는다.
// 실측: Mindly 백엔드가 STATUS.md 를 `.git/info/exclude` 로 돌린 뒤 구현 커밋이 전부 막혔다.
// 커밋에 넣을 수 없는 파일을 넣으라는 요구는 통과 조건이 없는 거짓 차단이다(제2원칙).
// ---------------------------------------------------------------------------
function verifyPrivateStatus() {
  const V = 'private-status';
  const root = mkdtempSync(join(tmpdir(), 'harness-privstatus-'));
  const w = (rel, body) => { const p = join(root, rel); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, body); return p; };
  const commit = (msg) => runHook(HOOK.commit, { tool_name: 'Bash', tool_input: { command: `git commit -m "${msg}"` }, cwd: root }, root);
  const KEYS = '고침\n\n규모: 작다\n경로: 하나뿐';
  const exclude = join(root, '.git', 'info', 'exclude');

  try {
    // STATUS.md 는 추적하지 않는 파일로 둔다 — 소스만 커밋된 저장소
    spawnSync('git', ['init', '-q', root], { encoding: 'utf8', windowsHide: true });
    for (const [k, v] of [['user.email', 'v@h.local'], ['user.name', 'v'], ['commit.gpgsign', 'false']]) git(root, ['config', k, v]);
    w('src/main/java/A.java', 'class A {}\n');
    git(root, ['add', '-A']);
    git(root, ['commit', '-q', '-m', 'init']);
    w('STATUS.md', '# 내 메모\n');

    // 구현 변경을 스테이징한다 — 이게 있어야 동반 규칙이 켜진다
    w('src/main/java/A.java', 'class A { int x; }\n');
    git(root, ['add', 'src/main/java/A.java']);

    // .git/info/exclude 로 무시 → 동반 요구 없음
    writeFileSync(exclude, 'STATUS.md\n');
    expect(V, '.git/info/exclude 로 무시된 STATUS.md → 동반 요구 없음(통과)', 'pass', 0, commit(KEYS));

    // 짝: 무시 규칙을 빼면 같은 파일이 다시 동반 대상이다. 이게 없으면 "STATUS 검사가 꺼진 것" 과 구별되지 않는다
    writeFileSync(exclude, '');
    expect(V, '무시 규칙을 빼면 → 같은 STATUS.md 동반 요구(차단)', 'block', 2, commit(KEYS), 'STATUS.md');

    // .gitignore 로 무시해도 같다
    w('.gitignore', 'STATUS.md\n');
    expect(V, '.gitignore 로 무시된 STATUS.md → 동반 요구 없음(통과)', 'pass', 0, commit(KEYS));

    // 이미 추적 중인 STATUS.md 는 무시 규칙에 걸려도 커밋될 수 있으니 계속 요구한다
    rmSync(join(root, '.gitignore'), { force: true });
    git(root, ['reset', '-q']);
    git(root, ['add', 'STATUS.md']);
    git(root, ['commit', '-q', '-m', 'status 추적 시작']);
    writeFileSync(exclude, 'STATUS.md\n');
    git(root, ['add', 'src/main/java/A.java']);
    expect(V, '추적 중인 STATUS.md 는 무시 규칙이 있어도 → 동반 요구(차단)', 'block', 2, commit(KEYS), 'STATUS.md');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const SUITES = [
  ['guard-migrations', () => verifyMigrations(fx)],
  ['commit-checklist', () => verifyCommit(fx)],
  ['shells', () => verifyShells(fx)],
  ['paths', () => verifyPaths()],
  ['private-status', () => verifyPrivateStatus()],
  ['secrets', () => verifySecrets()],
  ['git-command', () => verifyGitCommand()],
  ['script-writes', () => verifyScriptWrites()],
  ['budget', () => verifyBudget()],
  ['edit-check', () => verifyEditScope(fx)],
  ['edit-check-run', () => verifyEditRun()],
  ['git-hooks', () => verifyGitHooks()],
  ['claude-install', () => verifyClaudeInstall()],
  ['apply-template', () => verifyApplyTemplate()],
  ['e2e-이식', () => verifyEndToEnd()],
  ['gates-report', () => verifyGatesReport()],
  ['verify-only', () => verifyOnlyFlag()],
  ['stop-check', () => verifyStopCheck()],
  ['block-log', () => verifyBlockLog()],
  ['recovery', () => verifyRecovery()],
  ['next', () => verifyNext()],
  ['prereq-notice', () => verifyNotice()],
  ['prepush', () => verifyPrePush()],
  ['tokens', () => verifyTokens()],
  ['feedback', () => verifyFeedback()],
  ['sessions', () => verifySessions()],
  ['readme', () => verifyReadme()],
  ['services', () => verifyServices()],
  ['specs', () => verifySpecs()],
  ['security-rule', () => verifySecurityRule()],
  ['plans', () => verifyPlans()],
];
const onlyIndex = process.argv.indexOf('--only');
const ONLY = onlyIndex >= 0
  ? new Set((process.argv[onlyIndex + 1] ?? '').split(',').map((s) => s.trim()).filter(Boolean))
  : null;
if (ONLY) {
  const known = new Set(SUITES.map(([name]) => name));
  const unknown = [...ONLY].filter((n) => !known.has(n));
  if (ONLY.size === 0 || unknown.length > 0) {
    console.error(`검증이 성립하지 않는다 — 모르는 검사: ${unknown.join(', ') || '(비었다)'}\n` +
      `아는 검사: ${[...known].join(', ')}`);
    rmSync(fx.root, { recursive: true, force: true });
    process.exit(2);
  }
}

// **전체**로 돌릴 때는 돌리기 전 코드를 잡아 둔다 — 끝에 판정 기록을 이 코드에 대해 남긴다(아래 「판정 기록」).
const DONE_LIB = await import(pathToFileURL(join(REPO, 'core', 'done.mjs')).href);
const judgedTree = ONLY ? null : DONE_LIB.worktreeTree(REPO);                     // 이 회귀가 잰 코드

console.log(`픽스처: ${fx.root}${ONLY ? `   (--only ${[...ONLY].join(',')})` : ''}\n`);
try {
  for (const [name, run] of SUITES) {
    if (ONLY && !ONLY.has(name)) continue;
    await run();
  }
} finally {
  rmSync(fx.root, { recursive: true, force: true });
}

// 건너뛴 사례도 고른 검사 것만 보여 준다 — 안 고른 검사의 미검증을 섞으면 읽는 사람이 헷갈린다.
if (ONLY) skipped.splice(0, skipped.length, ...skipped.filter((s) => ONLY.has(s.group)));

// --- 보고 ------------------------------------------------------------------
if (results.length === 0) {
  console.error('검증이 성립하지 않는다 — 한 건도 돌지 않았다. **0건 통과는 통과가 아니다.**');
  process.exit(2);
}
const failed = results.filter((r) => !r.ok);
const groups = [...new Set(results.map((r) => r.group))];

console.log('\n검사별 결과 — **막힘/통과 짝이 있는지**가 함께 나온다.\n');
console.log('  검사                 통과   막힘사례  통과사례   짝');
for (const g of groups) {
  const rs = results.filter((r) => r.group === g);
  const nb = rs.filter((r) => r.kind === 'block').length;
  const np = rs.filter((r) => r.kind === 'pass').length;
  const ok = rs.filter((r) => r.ok).length;
  console.log(`  ${g.padEnd(20)} ${String(ok).padStart(2)}/${String(rs.length).padEnd(3)} ` +
              `${String(nb).padStart(6)} ${String(np).padStart(8)}   ${nb > 0 && np > 0 ? '있다' : '★없다'}`);
}

if (skipped.length > 0) {
  console.log(`\n돌리지 못한 사례 ${skipped.length}건 — **통과가 아니다.**`);
  for (const s of skipped) console.log(`  · [${s.group}] ${s.name}\n      이유: ${s.why}`);
}

console.log(`\n${failed.length === 0 ? '돌린 것 전부 통과' : `실패 ${failed.length}건`}` +
            ` (${results.length}건 실행 · ${skipped.length}건 건너뜀)`);

// --- 판정 기록 (파일럿 결함 ⑥) ----------------------------------------------
// 이 저장소의 기능 판정 명령은 전부 `verify --only <검사들>` 이다. **전체** 회귀는 그 모두를
// 포함하므로, 전체가 통과했으면 각 기능의 판정도 이 코드에서 돈 것이다. 기록을 남기지 않으면
// Stop(D11)이 같은 검사를 `done.mjs` 로 또 돌리게 한다 — 실제로 2분씩 두 번 돌았다.
// 포함 관계가 확실한 명령(검사 이름이 전부 이번 실행에 있었다)만 센다. 실패한 회귀는 기록하지
// 않는다 — 어느 기능이 실패했는지는 `done.mjs` 가 기능 단위로 따로 잰다.
if (!ONLY && failed.length === 0 && judgedTree?.ok) {
  const prdText = existsSync(join(REPO, 'PRD.md')) ? readFileSync(join(REPO, 'PRD.md'), 'utf8') : '';   // 이 저장소의 PRD
  const ran = new Set(SUITES.map(([name]) => name));                                                  // 이번에 돈 검사 전부
  const covered = DONE_LIB.parseFeatures(prdText).filter((f) => {                                     // 전체 회귀가 덮는 기능
    const m = /^node scripts\/verify\.mjs --only (\S+)$/.exec(f.command ?? '');                         // verify 부분 실행인가
    return m && m[1].split(',').every((s) => ran.has(s));                                              // 그 검사가 전부 돌았나
  });
  const at = new Date().toISOString();                                                                // 기록 시각
  const saved = covered.filter((f) => DONE_LIB.recordRun(REPO, {                                       // 기능마다 한 줄
    at, feature: f.id, command: f.command, exit: 0, tree: judgedTree.tree, src: judgedTree.src, via: 'verify 전체',
  }).ok);
  if (saved.length > 0) DONE_LIB.markGreen(REPO, judgedTree.tree);                                     // 복구점도 이 코드로
  console.log(saved.length > 0
    ? `판정 기록 — ${saved.map((f) => f.id).join(' · ')} (전체 회귀가 각 판정 명령을 포함한다 · done.mjs 를 다시 돌릴 필요 없다)`
    : '판정 기록 — 남기지 못했다 (덮는 기능이 없거나 쓰기 실패). 끝내기 전에 done.mjs 를 돌려라');
}
process.exit(failed.length === 0 ? 0 : 1);
