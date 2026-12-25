/**
 * 커밋 전 확인 — **판정만.** 무엇이 바뀌는지는 어댑터가 알려 준다.
 *
 * ## 왜 "질문을 던지고 막기" 만으로는 안 되는가
 *
 * 차단당한 쪽이 무엇을 해야 통과하는지가 정의되지 않으면, **같은 명령을 즉시
 * 다시 부르는 것이 최적 전략**이 된다. 무상태면 두 번째에도 막히고(커밋 불가),
 * 세션당 한 번만 물으면 재시도 1회로 뚫린다. 어느 쪽이든 질문은 지연시간으로만
 * 남는다.
 *
 * 그래서 통과 조건을 **외부 사실** 둘로 잡는다:
 *   1. 커밋 메시지에 답이 적혀 있는가 — 증거가 커밋에 영구히 남고 재시도로 못 뚫는다
 *   2. diff 로 판정되는 사실 — 자기 주장이 아니라 저장소의 상태다
 *
 * ## 왜 질문이 둘인가
 *
 * 원래 넷이었는데 둘은 특정 도메인 전용이었다. 다른 프로젝트에 붙이면 첫
 * 커밋부터 "해당 없음" 이 둘이고, 사흘이면 전부에 반사적으로 답을 찍는 습관이
 * 든다. **의례가 비어 있음을 학습시키는 것이 의례가 없는 것보다 나쁘다.**
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { skip, block, cannot } from './verdict.mjs';
import { indexSize, isIgnored } from './git.mjs';
import { isSourcePath, isTestPath, DEFAULT_SOURCE, DEFAULT_TEST } from './gates.mjs';

/** 커밋 메시지에 있어야 하는 열쇠말. */
export const KEYS = [
  { key: '규모:', question: '운영 규모의 입력에서도 도는가? (작은 표본에서만 통과하는 것이 아닌가)' },
  { key: '경로:', question: '이 단언이 검증 대상 말고 다른 경로로도 만족되는가?' },
];

// 템플릿의 `.claude/harness-budgets.json` 과 **같은 값**이어야 한다 — 다르면 예산 파일이 없는
// 저장소와 있는 저장소의 한도가 두 배 차이 난다(파일럿 결함 ⑤: AGENTS 가 여기서만 6KB 였다).
export const DEFAULT_BUDGETS = {
  'AGENTS.md': 3072,
  'STATUS.md': 3072,
  'RUNBOOK.md': 3072,
  // 미결 등록부에 한도를 거는 것이 **셈이다.** 표가 넘치면 그 순간이
  // "넓히기만 하고 고르지 않고 있다" 는 신호다. 별도 린터가 필요 없다.
  'decisions/OPEN.md': 3072,
};

/**
 * 문서 크기 예산. 프로젝트가 `.claude/harness-budgets.json` 으로 덮어쓸 수 있다.
 *
 * 단위는 **바이트**다. 줄 수가 아니다 — 한글 문서는 줄당 약 60바이트라
 * "200줄" 같은 줄 기준 한도가 12KB를 허용한다. 영문 기준 권장치를 단위째
 * 가져다 쓰면 예산이 네 배로 열린다. 실측으로 걸린 함정이다.
 *
 * @returns {{budgets:object}|{error:string}}
 */
export function loadBudgets(root) {
  const path = join(root, '.claude', 'harness-budgets.json');
  if (!existsSync(path)) return { budgets: DEFAULT_BUDGETS };
  try {
    return { budgets: JSON.parse(readFileSync(path, 'utf8')) };
  } catch (error) {
    // 예산 파일이 깨졌으면 기본값으로 조용히 넘어가지 않는다 —
    // "예산이 없다" 와 "예산을 못 읽었다" 는 다른 사실이다.
    return { error: `${path}\n${String(error)}` };
  }
}

/**
 * 실제로 컨텍스트에 실리는 바이트.
 *
 * 예산이 재려는 것은 **세션마다 로드되는 양**이지 디스크 크기가 아니다.
 * 그런데 마크다운의 HTML 주석은 주입 전에 제거된다 — 토큰을 쓰지 않는다.
 * 디스크를 그대로 재면 **유지보수 메모를 쓸수록 한도가 조여지고**, 그건
 * 예산이 하려던 일과 정반대다(메모는 남기라고 권해 놓고 벌을 준다).
 *
 * **코드 펜스 안의 주석은 세지 않고 남긴다.** 그건 제거되지 않고 그대로
 * 실린다 — 예시 코드에 든 주석까지 공짜로 치면 한도가 조용히 열린다.
 *
 * ## 줄바꿈은 세지 않는다 (CRLF 를 LF 로 맞춘다)
 *
 * 예방적이다. `core.autocrlf` 설정에 따라 인덱스와 워킹트리의 줄바꿈이 갈릴 수
 * 있고, 그러면 `scripts/budget.mjs`(워킹트리)와 커밋 게이트(인덱스)가 같은
 * 문서에 다른 수를 낸다. **두 경로가 어긋나면 어느 쪽도 못 믿는다.**
 *
 * 줄바꿈은 내용이 아니다. 문서 하나가 플랫폼에 따라 다른 예산을 쓰는 것 자체가
 * 틀린 것이지, 어느 쪽 수가 옳은 게 아니다.
 */
export function loadedBytes(path, buffer) {
  if (!/\.md$/i.test(path)) return buffer.length;

  const lines = buffer.toString('utf8').split(/\r?\n/);
  const out = [];
  let inFence = false;
  let inComment = false;

  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) { inFence = !inFence; out.push(line); continue; }
    if (inFence) { out.push(line); continue; }

    if (inComment) {
      if (line.includes('-->')) inComment = false;
      continue;
    }
    if (/<!--/.test(line) && !/-->/.test(line)) { inComment = true; continue; }
    out.push(line.replace(/<!--.*?-->/g, ''));
  }
  return Buffer.byteLength(out.join('\n'), 'utf8');
}

/**
 * @param {object} arg
 * @param {string} arg.root      저장소 뿌리
 * @param {string|null} arg.message  커밋 메시지. **null 은 "알 수 없다"** — 판정 불가다
 * @param {string[]} arg.changed 이 커밋에 들어갈 파일 (뿌리 기준 상대 · posix)
 * @param {{key:string,question:string}[]} [arg.extraKeys] 프로젝트 고유 불변조건
 * @param {{source:string[], test:string[]}} [arg.paths] 구현·테스트 경로 (`core/gates.mjs`)
 */
export function checkCommit({ root, message, changed, extraKeys = [],
                              paths = { source: DEFAULT_SOURCE, test: DEFAULT_TEST } }) {
  // 문서 예산은 **소스 변경 여부와 무관하게** 본다.
  //
  // 실측으로 걸린 결함이다. 원래는 `touchesSource` 가 거짓이면 곧장 skip 했는데,
  // 그러면 **문서만 바뀌는 커밋에서 문서 예산 검사가 아예 안 돈다.** 문서가
  // 자라는 건 정확히 그런 커밋이다. 게이트가 있는데 필요한 자리에 없었다.
  const budget = checkBudgets(root, changed);
  if (budget.verdict === 'cannot') return budget;

  // 미결 등록부도 **소스 변경 여부와 무관하게** 본다. 결정이 닫히는 커밋에는
  // 대개 `src/` 가 없다 — 기획 단계라면 아예 없다.
  const ledger = checkOpenLedger(root, changed);

  const alwaysOn = [...(budget.verdict === 'block' ? budget.items : []), ...ledger];

  // 구현 경로는 프로젝트가 선언한다(기본 `src/`). 하드코딩했을 때는 `app/`·`lib/`
  // 저장소에서 아래 게이트가 전부 "문서만" 으로 조용히 빠졌다.
  const touchesSource = changed.some((f) => isSourcePath(f, paths));
  if (!touchesSource) {
    return alwaysOn.length > 0
      ? block(render({ missing: [], facts: alwaysOn, notices: [], changed }))
      : skip('문서만 바뀌는 커밋이다');
  }

  if (message === null) {
    return cannot('커밋 메시지를 읽지 못했다',
      '파일(`-F <파일>`)·메시지 재사용(`-C`)·값을 알 수 없는 치환(`$(date)` 등)으로 주면\n' +
      '훅이 내용을 볼 수 없다. `-m "…"`, `-m "$(cat <<\'EOF\' … EOF)"`, `-F - <<\'EOF\'`,\n' +
      'PowerShell 이면 `-m @\'…\'@` 로 넘겨라.');
  }

  const required = [...KEYS, ...extraKeys];
  const missing = required.filter(({ key }) => !message.includes(key));

  // 차단하는 사실과 알리기만 하는 사실을 가른다. 기준은 **거짓 차단이 나는가**다.
  // 거짓 차단이 잦으면 사람이 게이트를 끄고, 꺼진 게이트는 없는 것보다 나쁘다.
  const facts = [];      // 막는다
  const notices = [];    // 막지는 않고, 막을 때 같이 보여 준다

  // 「구현」 = 구현 경로 중 테스트가 아닌 것. 예전에는 `src/main/`(Gradle 배치)만
  // 봐서 TS·Python 저장소에서는 STATUS 동반과 테스트 알림이 뜨지 않았다.
  // 테스트는 구현 경로 **밖**에 있을 수 있다(`tests/`) — 그래서 따로 센다.
  const touchesMain = changed.some((f) => isSourcePath(f, paths) && !isTestPath(f, paths));
  const touchesTest = changed.some((f) => isTestPath(f, paths));
  // 상태 문서는 **커밋될 수 있는 것**만 센다. git 이 무시하는 파일(`.gitignore`·`.git/info/exclude`)은
  // 그 저장소에서 개인 메모다 — 커밋에 넣을 길이 없으니 동반을 요구하면 통과 조건이 없는 거짓 차단이다
  // (실측: Mindly 백엔드가 STATUS.md 를 PC 전용으로 돌린 뒤 모든 구현 커밋이 막혔다, 2026-11-18).
  const statusPath = ['STATUS.md', 'docs/STATUS.md']
    .filter((p) => existsSync(join(root, p)))           // 파일이 있는 것만
    .find((p) => !isIgnored(root, p));                    // 그중 git 이 무시하지 않는 첫 번째

  // 막는다: 예외가 거의 없고, 고치는 비용이 한 줄이며, 이미 관측된 결함이다
  // (코드만 바뀌고 상태 문서가 낡는 것 — 커밋 20건 중 4건에서 실제로 일어났다).
  if (touchesMain && statusPath && !changed.includes(statusPath)) {
    facts.push(
      `\`${statusPath}\` 가 이 커밋에 없다. 코드는 바뀌는데 "지금 상태" 는 그대로다.\n` +
      '  낡은 상태 문서는 없느니만 못하다 — 고칠 것이 없으면 메시지에 그렇다고 적어라.'
    );
  }

  // 막는다: 무엇을 왜(PRD)와 어떻게 나눴나(ARCHITECTURE) 없이 구현을 시작한다.
  facts.push(...checkPrerequisites(root));

  // 알리기만 한다: 주석 수정·리팩터링·설정 변경처럼 테스트가 따라오지 않는 것이
  // 정상인 커밋이 많다. 여기서 막으면 거짓 차단이 일상이 된다.
  if (touchesMain && !touchesTest) {
    notices.push(
      '구현이 바뀌는데 테스트는 그대로다. 새 동작에 테스트가 없거나, ' +
      '기존 테스트가 그 변경을 안 보고 있을 수 있다.'
    );
  }

  facts.push(...alwaysOn);

  if (missing.length === 0 && facts.length === 0) return skip('확인할 것이 남지 않았다');

  return block(render({ missing, facts, notices, changed }));
}

/**
 * 문서 크기 예산.
 *
 * 별도 게이트로 두지 않고 여기 합쳤다. 크기 검사는 "커밋에 들어가는 내용"에
 * 대해서만 뜻이 있는데, 그 시점이 바로 여기이기 때문이다.
 *
 * **워킹트리가 아니라 인덱스를 잰다.** 디스크를 재면 스테이지에서 뺀 초과분이
 * 통과하고, 목록의 파일 이름이 바뀌면 "파일 없음 → 0바이트 → 조용히 통과"가 된다.
 *
 * @returns skip | cannot | {verdict:'block', items:string[]}
 */
function checkBudgets(root, changed) {
  const loaded = loadBudgets(root);
  if (loaded.error) return cannot('예산 파일을 읽지 못했다', loaded.error);

  const items = [];
  for (const [path, limit] of Object.entries(loaded.budgets)) {
    if (!changed.includes(path)) continue;
    const raw = indexSize(root, path);
    if (raw === null) continue;
    const size = loadedBytes(path, raw);
    if (size <= limit) continue;
    items.push(
      `\`${path}\` 가 ${size.toLocaleString()}바이트로 한도 ${limit.toLocaleString()}를 ` +
      `${(size - limit).toLocaleString()}바이트 넘었다(HTML 주석 제외 · 실제 로드량).\n` +
      '  늘리지 말고 내려보내라 — 넘친 내용은 결정 문서나 조건부 규칙으로 간다.'
    );
  }
  return items.length > 0 ? { verdict: 'block', items, reason: render({ missing: [], facts: items, notices: [], changed }) } : skip();
}

/**
 * 결정이 닫히는 커밋에 **미결 등록부가 같이 오는가.**
 *
 * `STATUS.md` 동반 규칙과 **같은 모양**이다 — 열쇠말을 요구하지 않고
 * **diff 사실로만** 판정한다. 적을 말이 없으니 반사적으로 찍을 칸도 없다.
 *
 * ## 왜 이 전이만 잡는가
 *
 * 기획에는 구역이 셋이고 전이가 둘이다:
 *
 *   docs/ 에 쓴다  ──①──▶  OPEN 에 오른다  ──②──▶  D<n> 이 된다
 *
 * ①(미결을 **여는** 것)은 자유다. 여는 걸 막으면 탐색이 죽고, 그건
 * 제2원칙(거짓 차단) 위반이다. ②(**닫는** 것)만 잡는다 — 거기가
 * "안 정한 것이 정한 것처럼 되는" 지점이기 때문이다.
 *
 * ## `OPEN.md` 가 없으면 걸지 않는다
 *
 * `STATUS.md` 규칙과 같다. 파일이 없는 저장소는 이 규약을 아직 안 쓰는
 * 것이므로 강요하지 않는다. **그릇이 있는지는 `gates-report` 가 본다** —
 * 거기가 "없다" 를 말할 자리고, 여기는 아니다.
 */
function checkOpenLedger(root, changed) {
  const OPEN = 'decisions/OPEN.md';
  if (!existsSync(join(root, OPEN))) return [];

  // `_template.md` · `README.md` 는 결정이 아니다. 서식과 라우팅 표다.
  const closed = changed.filter((f) =>
    /^decisions\//.test(f)
    && f !== OPEN
    && f !== 'decisions/README.md'
    && !/^decisions\/_/.test(f));

  if (closed.length === 0) return [];
  if (changed.includes(OPEN)) return [];

  return [
    `\`${OPEN}\` 가 이 커밋에 없다. 결정이 바뀌는데 **열린 질문은 그대로다.**\n` +
    `  바뀌는 결정: ${closed.join(', ')}\n` +
    '  닫혔으면 `OPEN.md` 에서 그 줄을 지워라. **닫힌 것을 두 곳에 두지 않는다.**\n' +
    '  OPEN 을 거치지 않고 바로 정한 것이면 `OPEN.md` 의 「OPEN 을 거치지 않은\n' +
    '  결정」에 한 줄 적어라 — 나쁜 게 아니라 **보여야** 하는 것이다.',
  ];
}

/** 자리표시자. 게이트가 "안 채웠다" 를 판정하는 유일한 표식이다. */
export const UNFILLED = /<채울 것[^>]*>/g;

/**
 * 구현 전에 PRD 와 ARCHITECTURE(C4 L1·L2)가 채워져 있는가. (D7)
 *
 * ## 왜 "처음 한 번" 인가 — 단계를 되살리지 않는다
 *
 * "구현 넘어가기 전에" 를 단계 선언으로 만들면 없앤 `phase` 를 되살리는 것이다.
 * 이 검사는 **단계를 모른다.** `src/` 커밋(경로)이고 자리표시자가 남았으면(내용)
 * 막는다. 채우면 조건이 영영 거짓이 되어 **다시는 안 뜬다.** 그 뒤 신선도는
 * 게이트가 아니라 **회고가** 지킨다 — "구조가 바뀌었나" 를 diff 로는 판정할 수
 * 없어서다(새 디렉터리? 새 의존성? 거짓 차단이 쏟아진다).
 *
 * 애자일 말로는 **just enough up-front** — 필요한 만큼만 먼저.
 *
 * ## 거짓 차단이 원리적으로 없다
 *
 * 자리표시자가 남은 채 구현을 시작하는 것이 **정확히** 막으려는 상황이다.
 * 예외가 되는 정상 작업이 없다.
 *
 * ## 파일이 없으면 걸지 않는다
 *
 * `STATUS`·`OPEN` 과 같다. 이 규약을 안 쓰는 저장소에 강요하지 않는다. 그
 * 부재는 `gates-report` 가 말한다.
 *
 * HTML 주석 안은 센다에서 뺀다 — 템플릿의 설명 문구가 `<채울 것>` 을
 * **언급**한다. 코드 펜스(Mermaid) 안은 센다 — 다이어그램도 채워야 한다.
 */
/**
 * 구현 파일을 고치는 순간 알릴 말 — **막지 않는다.** (D27)
 *
 * D7 은 칸이 남은 채 **커밋하면** 막는다. 그런데 그때는 이미 구현을 다 해 버린 뒤라
 * 되돌리는 비용이 가장 크다. 같은 사실을 첫 편집 때 알리면 헛일이 준다. 막지는 않는다 —
 * PRD 를 쓰기 전에 라이브러리를 시험해 보는 탐색 코드는 정상이다.
 *
 * @param {string} root  저장소 뿌리
 * @param {string} rel   고친 파일 (뿌리 기준 · posix)
 * @param {{source:string[]}} paths  구현 경로(`core/gates.mjs`)
 * @returns {string|null}  알릴 말. 알릴 것이 없으면 null
 */
export function prereqNotice(root, rel, paths) {
  if (!isSourcePath(rel, paths)) return null;                         // 구현 파일이 아니면 알릴 것이 없다
  const left = checkPrerequisites(root);                              // 커밋 게이트와 **같은** 판정을 쓴다
  if (left.length === 0) return null;                                 // 다 채웠으면 조용하다
  return '구현 파일을 고쳤다. 이대로는 **첫 구현 커밋이 막힌다**(D7) — 먼저 채울 칸:\n\n' +
    left.map((s) => `  · ${s}`).join('\n') + '\n\n' +                 // 무엇이 남았나 — 커밋 게이트의 말 그대로
    '탐색 코드라면 그대로 둬도 된다. 이 알림은 막지 않고, 세션에 한 번만 나온다. (D27)';
}

function checkPrerequisites(root) {
  const out = [];
  for (const name of ['PRD.md', 'ARCHITECTURE.md']) {
    const path = join(root, name);
    if (!existsSync(path)) continue;
    let text;
    try { text = readFileSync(path, 'utf8'); } catch { continue; }
    const left = text.replace(/<!--[\s\S]*?-->/g, '').match(UNFILLED) ?? [];
    if (left.length === 0) continue;
    out.push(
      `\`${name}\` 에 채우지 않은 칸이 ${left.length}개 있다. **구현을 시작하기 전에 채운다.**\n` +
      left.slice(0, 3).map((m) => `    ${m}`).join('\n') + (left.length > 3 ? '\n    …' : '') + '\n' +
      '  무엇을 왜(PRD)·어떻게 나눴나(ARCHITECTURE) 없이 짓는 역순을 막는다.\n' +
      '  한 번 채우면 다시 안 막는다 — 그 뒤로는 회고가 본다. (D7)'
    );
  }
  return out;
}

function render({ missing, facts, notices, changed }) {
  const lines = ['커밋 전 확인이 끝나지 않았다.', ''];

  if (missing.length > 0) {
    lines.push('**커밋 메시지 본문에 아래 줄을 넣어라.** 답이 커밋에 남아야 통과다 —');
    lines.push('같은 명령을 다시 부르는 것으로는 통과되지 않는다.', '');
    for (const { key, question } of missing) lines.push(`  ${key} <${question}>`);
    lines.push('', '모르면 모른다고 적어라. **빈 답이 거짓 답보다 낫다.**', '');
  }

  if (facts.length > 0) {
    lines.push('**저장소가 말하는 사실** (자기 주장이 아니다) —', '');
    for (const f of facts) lines.push(`  · ${f}`);
    lines.push('');
  }

  if (notices.length > 0) {
    lines.push('참고 — 이것만으로는 막지 않는다 —', '');
    for (const n of notices) lines.push(`  · ${n}`);
    lines.push('');
  }

  lines.push(`바뀌는 파일 ${changed.length}개: ${changed.slice(0, 12).join(', ')}` +
             (changed.length > 12 ? ' …' : ''));
  return lines.join('\n');
}
