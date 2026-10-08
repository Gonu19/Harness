/**
 * 사이클의 사실을 읽는다 — 그리고 **다음 활동을 계산한다.** (D20)
 *
 * 단계(phase)를 선언하게 하면 낡는다(D5). 그래서 활동을 **적지 않고 계산한다.**
 * 재료는 전부 이미 있는 사실이다:
 *
 *   · `STATUS.md` 「이번 반복」 — 시작일 · 목표 · (있으면) 이번 반복의 기능
 *   · `PRD.md` 「핵심 기능」 — 기능과 판정 명령
 *   · 판정 기록(`done.jsonl`) — 어느 기능이 **어느 코드에서** 통과·실패했나
 *   · git 상태 — 지금 코드, 커밋 안 된 변경
 *
 * `gates-report` 와 `next` 가 같은 읽기를 쓴다. 두 곳이 다르게 읽으면 표는
 * "반복이 있다" 는데 안내는 "없다" 고 한다.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseFeatures, worktreeTree, stateDir, readRuns, sameCode } from './done.mjs';
import { UNFILLED } from './commit.mjs';
import { git } from './git.mjs';
import { loadGates } from './gates.mjs';

/**
 * 구현 경로(`harness-gates.json` 의 `source`, 기본 `src/`)를 건드린 커밋이 하나라도 있나.
 *
 * 판정 기록이 없을 때 **새 프로젝트**와 **새 클론**을 가르는 사실이다(파일럿 결함 ④).
 * 둘 다 기록이 없지만(기록은 커밋되지 않는다), 새 클론에는 구현 커밋이 있다.
 * 커밋이 하나도 없는 저장소는 「없다」 다 — 못 읽은 것이 아니다.
 *
 * @returns {{yes:boolean}|{cannot:string}}
 */
export function sourceCommitted(root) {
  // 구현 경로를 읽는다 — 선언이 깨졌으면 추측하지 않는다.
  const gates = loadGates(root);                                             // 경로 선언
  if (gates.error) return { cannot: `게이트 선언 파일을 읽지 못했다 — ${gates.error}` };

  // 커밋이 아예 없으면 구현 커밋도 없다. 있으면 그 경로를 건드린 마지막 커밋을 찾는다.
  if (!git(root, ['rev-parse', '--verify', '-q', 'HEAD']).ok) return { yes: false };   // 첫 커밋 전
  const log = git(root, ['log', '-1', '--format=%H', '--', ...gates.source]);         // 구현 경로를 건드린 커밋
  if (!log.ok) return { cannot: `git log 를 읽지 못했다 — ${log.reason}` };
  return { yes: log.stdout.trim() !== '' };                                  // 하나라도 있으면 만든 것이 있다
}

/**
 * `YYYY-MM-DD` 로부터 **현지 달력으로** 며칠 지났나.
 *
 * `Date.parse('2026-09-23')` 는 **UTC 자정**이다. 사람이 적은 날짜는 현지
 * 날짜라, 한국 시간 아침 9시 전에는 오늘 연 반복이 `-1일째` 로 나왔다
 * (실측). 현지 자정끼리 뺀다.
 *
 * 음수는 **미래 날짜** — 대개 오타다. 0 으로 접지 않는다. 접으면 틀린 날짜가
 * "오늘 시작" 으로 보인다.
 */
export function daysSince(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd ?? '');                    // 연·월·일을 뽑는다
  if (!m) return null;                                                      // 형식이 아니면 모른다
  const then = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));      // 그날 현지 자정
  const now = new Date();                                                   // 지금
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()); // 오늘 현지 자정
  return Math.round((today - then) / 86400000);   // 서머타임이 있는 곳에서도 반올림이 맞다
}

/**
 * 미결 등록부를 읽는다.
 *
 * **못 읽은 것과 비어 있는 것을 가른다.** "0개" 와 "못 읽었다" 가 같은 출력으로
 * 나가면 표를 믿을 수 없다 — 이 저장소가 종료 코드에서 없앤 혼동과 같은 것이다.
 */
export function readOpenLedger(root) {
  // 파일을 읽는다 — 없는 것과 못 읽은 것을 가른다.
  const path = join(root, 'decisions', 'OPEN.md');                         // 미결 등록부
  if (!existsSync(path)) return { missing: true };                         // 이 규약을 안 쓰는 저장소

  let text;                                                                // 등록부 본문
  try { text = readFileSync(path, 'utf8'); }
  catch (error) { return { error: String(error) }; }                       // 못 읽었다

  // **절(`## `)별로 나눠 센다.** 한 파일의 모든 표 줄을 세면 「조건 대기」처럼
  // 원래 늙어야 하는 항목이 나이 지표를 차지한다 — 첫 회고에서 실제로 그랬다
  // (가장 오래된 것 13일 = 전부 조건 대기). 그러면 닫기를 피하는 질문이 생겨도
  // 그 숫자에 묻혀 안 보인다.
  const sections = text.replace(/<!--[\s\S]*?-->/g, '').split(/^## /m);    // 주석을 빼고 절마다 자른다
  const tableOf = (heads) => {
    const s = sections.find((sec) => heads.some((h) => sec.startsWith(h))); // 이름이 맞는 절
    if (!s) return null;                                                    // 그 절이 없다
    return s.split('\n')
      .filter((l) => l.trim().startsWith('|'))                              // 표 줄만
      .map((l) => l.split('|').map((c) => c.trim()).filter((c, i, a) => i > 0 && i < a.length - 1))   // 칸으로 나눈다
      .filter((cells) => cells.length >= 2)                                 // 칸이 둘 이상인 줄
      .filter((cells) => !/^-+$/.test(cells[0] ?? ''))                      // 구분선 줄은 뺀다
      .filter((cells) => cells[0] && cells[0] !== '질문' && !/^<.*>$/.test(cells[0]));   // 머리줄·자리표시자는 뺀다
  };

  // `열린 질문` 은 절을 나누기 전의 옛 이름이다. 이미 이식된 저장소를 깨지 않는다.
  const choosing = tableOf(['고르는 중', '열린 질문']) ?? [];              // 지금 답을 찾는 질문
  const waiting = tableOf(['조건 대기']) ?? [];                            // 트리거를 기다리는 질문

  // 고르는 중인 질문의 나이 — 마지막 칸이 연 날짜다.
  const ages = choosing
    .map((cells) => daysSince(cells[cells.length - 1]))                    // 며칠째인가
    .filter((n) => n !== null);                                            // 날짜를 못 읽은 줄은 뺀다

  return {
    open: choosing.length,                                                 // 고르는 중
    waiting: waiting.length,                                               // 조건 대기
    oldest: ages.some((n) => n >= 0) ? Math.max(...ages.filter((n) => n >= 0)) : null,   // 가장 오래된 것
    future: ages.filter((n) => n < 0).length,   // max 에 숨기지 않는다
    dated: ages.length,                                                    // 날짜를 읽은 수
  };
}

/**
 * 이번 반복 — `STATUS.md` 의 「이번 반복」 절에서 시작일 · 목표 · 기능을 읽는다.
 *
 * 세 가지를 가른다 — 절이 **없다** · 있는데 **날짜를 못 읽었다** · 읽었다.
 * 앞의 둘을 같은 출력으로 내면 "반복을 안 쓰는 저장소" 와 "형식이 깨진
 * 저장소" 가 구별되지 않는다.
 *
 * `- 기능: F1, F2` 줄은 **선택**이다. 이번 반복이 끝내려는 기능이다. 없거나
 * 자리표시자(`<…>`)면 `scope` 가 null 이고, 모든 기능이 이번 반복의 것이다.
 * 반복 경계에서만 바뀌므로 단계 선언과 다르다 — 낡을 틈이 회고 한 번이다.
 */
export function readIteration(root) {
  // STATUS.md 를 읽는다 — 없는 것과 못 읽은 것을 가른다.
  const path = join(root, 'STATUS.md');                                    // 상태 문서
  if (!existsSync(path)) return { missing: true };                         // 상태 문서가 없다
  let text;                                                                // 본문
  try { text = readFileSync(path, 'utf8'); } catch (error) { return { error: String(error) }; }   // 못 읽었다

  // 「이번 반복」 절을 찾는다. 없으면 반복을 안 쓰는 저장소다.
  const section = text.split(/^## /m).find((s) => s.startsWith('이번 반복'));   // 그 절의 본문
  if (!section) return { missing: true };                                  // 절이 없다

  // HTML 주석 안의 설명 문구는 건너뛴다 — 형식 예시를 값으로 읽으면 안 된다.
  const body = section.replace(/<!--[\s\S]*?-->/g, '');                    // 주석을 뺀 본문

  // 닫힌 반복(D28) — 회고는 끝났고 다음 목표를 사람이 아직 안 정했다. 형식이 깨진 것과 다르다.
  const closedAt = body.match(/^- 닫힘:\s*(\d{4}-\d{2}-\d{2})/m)?.[1] ?? null;   // 닫은 날
  if (closedAt) return { closed: true, closedAt, start: null, goal: null, scope: null, age: daysSince(closedAt) };   // 닫힌 지 며칠째
  const start = body.match(/^- 시작:\s*(\d{4}-\d{2}-\d{2})\s*$/m)?.[1] ?? null;   // 시작일
  const goal = body.match(/^- 목표:\s*(.+)$/m)?.[1]?.trim() ?? null;       // 목표 한 줄
  const scopeLine = body.match(/^- 기능:\s*(.+)$/m)?.[1] ?? '';            // 기능 줄(선택)
  const scope = /</.test(scopeLine) ? null : (scopeLine.match(/F\d+/g) ?? null);   // 자리표시자면 전부다
  return { start, goal, scope, age: daysSince(start) };                    // 반복의 사실과 나이
}

/**
 * 활동 묶음 — 세션을 나눌 경계는 활동이 아니라 **묶음**이다(목표 나 · D37: 묶음마다 새 세션, 셋).
 * 구현과 QA 는 편집·판정마다 오가는 한 작업 고리라 그 사이에서 나누면 손해다.
 */
export const GROUP = { 기획: '정하기', 구현: '만들기', QA: '만들기', 문서화: '닫기', 회고: '닫기' };

/** 세션의 활동 기록 파일 — 시작 묶음과 이미 알린 전환. 한 세션 = 한 파일. */
const shiftFile = (dir, id) => join(dir, `shift-${String(id).replace(/[^A-Za-z0-9_-]/g, '_')}.json`);

/** 세션 시작 활동을 남긴다(SessionStart). 이미 있으면 그대로 둔다 — resume 은 같은 세션이다. */
export function rememberStart(root, sessionId, activity) {
  const s = stateDir(root);                                                 // `<git-dir>/harness`
  if (!s.ok || !GROUP[activity]) return;                                    // 자리가 없거나 모르는 활동
  const file = shiftFile(s.dir, sessionId);                                 // 이 세션의 활동 기록
  if (existsSync(file)) return;                                             // 이미 남겼다
  mkdirSync(s.dir, { recursive: true });
  writeFileSync(file, JSON.stringify({ activity, group: GROUP[activity], told: [] }));   // 시작 묶음
}

/**
 * 세션 안에서 활동 묶음이 바뀌었으면 `{from, to}` 를 **한 번** 돌려준다. 아니면 null.
 *
 * 알린 뒤에는 지금 묶음을 새 기준으로 삼는다 — 사람이 안 비우고 이어 가도 다음 전환을 또 알릴
 * 수 있게. 같은 전환(`A>B`)은 두 번 말하지 않는다. 계산 못 하면 null — 알림은 막는 일이 아니다.
 */
export function activityShift(root, sessionId) {
  // 시작 기록을 읽는다 — 없으면(하네스 없는 저장소 · 기록 실패) 말할 것이 없다.
  const s = stateDir(root);
  if (!s.ok) return null;
  const file = shiftFile(s.dir, sessionId);                                 // 이 세션의 활동 기록
  let rec;
  try { rec = JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }

  // 지금 활동을 계산해 묶음을 맞대 본다.
  const n = nextActivity(root);                                             // 지금 할 활동
  if (n.cannot || !GROUP[n.activity] || GROUP[n.activity] === rec.group) return null;   // 같은 묶음이면 조용히
  const key = `${rec.group}>${GROUP[n.activity]}`;                          // 이 전환의 이름 — 묶음끼리(구현>기획 과 QA>기획 은 같은 전환)
  const told = rec.told.includes(key);                                      // 이미 알렸나 — 오가는 작업에서 같은 말을 되풀이하지 않게
  writeFileSync(file, JSON.stringify({ activity: n.activity, group: GROUP[n.activity], told: told ? rec.told : [...rec.told, key] }));
  return told ? null : { from: rec.activity, to: n.activity };
}

/** ISO 시각을 **현지 달력** 날짜(`YYYY-MM-DD`)로. 반복 시작일이 사람이 적은 현지 날짜라서. */
function localDate(iso) {
  const d = new Date(iso);                                                  // 기록 시각
  if (Number.isNaN(d.getTime())) return null;                               // 못 읽으면 모른다
  const pad = (n) => String(n).padStart(2, '0');                            // 두 자리로
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * 이 반복이 목표를 **재고 있나** — 반복을 연 날 이후 범위 기능에 다음 중 하나가 있으면 그렇다:
 *
 *   · 판정 실패 기록(종료 코드 ≠ 0) — 목표가 아직 안 됐음을 판정이 보였다
 *   · 그 기능의 **첫** 판정 기록 — 이 반복에 생긴 기능이다(새 기능은 처음엔 없었다)
 *
 * 날짜로 비교한다 — 시작일에 시각이 없으므로, 반복을 연 그날의 이전 기록도 센다. 넓게 세는 쪽이라
 * 틀려도 예전처럼 동작할 뿐 거짓 알림이 늘지 않는다. 시작일을 못 읽으면 잰다고 본다(알리지 않는다).
 */
export function measured(runs, ids, start) {
  if (!start) return true;                                                  // 시작일을 모르면 짚지 않는다
  const since = (r) => (localDate(r.at) ?? '') >= start;                    // 반복을 연 날 이후의 기록인가
  return ids.some((id) => {
    const mine = runs.filter((r) => r.feature === id);                      // 이 기능의 기록 (덧붙인 순서)
    if (mine.length === 0) return true;                                     // 아직 판정 전 — 새 기능이다
    if (since(mine[0])) return true;                                        // 첫 판정이 이 반복 안 — 새 기능이었다
    return mine.some((r) => since(r) && r.exit !== 0);                      // 이 반복 안에 실패가 있었다
  });
}

/**
 * 세 줄 요약. 세션 시작(SessionStart)에 에이전트 컨텍스트로 들어가고, `next --brief` 가 찍는다.
 * 한 곳에서 만든다 — 두 벌이면 한쪽만 고쳐진다.
 */
export function briefLines(n) {
  return [
    `[harness] 지금 할 활동: ${n.activity} — ${n.why}`,                    // 무엇을 왜
    ...(n.todo[0] ? [`[harness] 할 일: ${n.todo[0]}`] : []),               // 첫 할 일 (있으면)
    '[harness] 한 번에 한 활동. 정하기·만들기·닫기는 세션을 나눈다 — 바꿀 때 STATUS.md 를 쓰고 새 세션. 자세히: node "$HARNESS_HOME/scripts/next.mjs"',   // 규칙 한 줄(D12)
  ];
}

/**
 * **다음 활동.** 선언이 아니라 계산이다.
 *
 * 순서가 우선순위다 — 앞에서 걸리면 거기가 답이다.
 *
 *   1. 반복이 없다 · 목표를 못 읽었다          → 기획 (반복을 연다)
 *   2. PRD 가 없다 · PRD·C4 에 채울 칸이 남았다 → 기획 (D7)
 *   3. 이번 반복의 기능이 PRD 에 없다 · 판정 명령이 없다 → 기획 (끝을 정한다)
 *   4. 판정 기록이 **하나도** 없고 구현 커밋은 있다 → QA (새 클론 · 먼저 판정해서 안다 · D24)
 *      구현 커밋도 없으면 새 프로젝트 — 6 으로 흘러간다
 *   5. 지금 코드에서 판정이 실패했다            → 구현 (고친다)
 *   6. 판정이 한 번도 안 돌았다                → 구현 (만든다)
 *   7. 판정 뒤로 코드가 바뀌었다               → QA (다시 판정)
 *   7.5 전부 통과인데 반복 안에 실패·첫 판정 기록이 없다 → 기획 (목표를 잴 판정이 없다)
 *   8. 전부 지금 코드에서 통과 · 커밋 안 된 변경 → 문서화 (STATUS 고치고 커밋)
 *   9. 전부 통과 · 깨끗하다                    → 회고 (반복을 닫는다)
 *
 * 실패(5)를 새 기능(6)보다 앞에 둔다 — 깨진 것을 두고 다음 것을 짓지 않는다.
 *
 * @returns {{cannot:string}|{activity:string, why:string, todo:string[], features:object[], iteration:object, open:object}}
 */
export function nextActivity(root) {
  // 반복과 미결 등록부를 읽는다. 결과마다 같이 실어 보낸다.
  const iteration = readIteration(root);                                   // 이번 반복의 사실
  const open = readOpenLedger(root);                                       // 열린 질문 수
  const result = (activity, why, todo, features = []) => ({ activity, why, todo, features, iteration, open });   // 답의 모양

  // 1. 반복이 없거나 못 읽었다 → 기획. 무엇을 끝내려는지 정해진 것이 없다.
  if (iteration.error) return { cannot: `STATUS.md 를 읽지 못했다 — ${iteration.error}` };   // 못 읽은 것은 계산 불가
  if (iteration.missing) {
    return result('기획', '「이번 반복」 이 없다 — 무엇을 끝내려는지 정해진 것이 없다',
      ['STATUS.md 에 「이번 반복」 을 연다 — 시작일, 끝났을 때 판정할 수 있는 목표 한 줄']);
  }
  // 반복이 닫혔다 — 회고는 끝났다. 다음 목표는 사람이 정한다(D28). 에이전트가 정하지 않는다.
  if (iteration.closed) {
    return result('기획', `반복이 닫혔다(${iteration.closedAt}) — 다음 목표를 사람이 정한다`,
      ['다음 반복의 목표 한 줄과 끝낼 기능(PRD 번호)을 사람에게 묻는다 — 에이전트가 정하지 않는다',
       '정해지면 STATUS.md 「이번 반복」 을 시작일·목표·기능으로 갈아 쓴다']);
  }
  if (!iteration.start || !iteration.goal) {
    return result('기획', '「이번 반복」 의 시작일이나 목표를 못 읽었다',
      ['`- 시작: YYYY-MM-DD` 와 `- 목표: …` 줄을 맞춘다']);
  }

  // 2. PRD 가 없거나 PRD·C4 에 채울 칸이 남았다 → 기획(D7).
  const prdPath = join(root, 'PRD.md');                                    // 요구 문서
  if (!existsSync(prdPath)) return result('기획', 'PRD.md 가 없다', ['무엇을 왜 만드는지와 기능 표를 쓴다']);
  let prd;                                                                 // PRD 본문
  try { prd = readFileSync(prdPath, 'utf8'); } catch (error) { return { cannot: `PRD.md 를 읽지 못했다 — ${error}` }; }

  const unfilled = [];                                                     // 「채울 것」 이 남은 문서들
  for (const name of ['PRD.md', 'ARCHITECTURE.md']) {
    const p = join(root, name);                                            // 그 문서
    if (!existsSync(p)) continue;                                          // 없으면 셀 것이 없다
    try {
      const n = (readFileSync(p, 'utf8').replace(/<!--[\s\S]*?-->/g, '').match(UNFILLED) ?? []).length;   // 주석 밖의 빈 칸 수
      if (n > 0) unfilled.push(`${name} ${n}칸`);                          // 남았으면 적는다
    } catch { unfilled.push(`${name} (못 읽음)`); }                        // 못 읽은 것도 남은 것으로
  }
  if (unfilled.length > 0) {
    return result('기획', `채우지 않은 칸이 있다 — ${unfilled.join(' · ')}`,
      ['PRD → ARCHITECTURE 순서로 채운다. 채우기 전에는 첫 src/ 커밋이 막힌다(하네스 D7)']);
  }

  // 3. 이번 반복의 기능이 PRD 에 없거나 판정 명령이 없다 → 기획. 끝을 모르는 채 시작하지 않는다.
  const all = parseFeatures(prd);                                          // PRD 의 기능 표
  if (all.length === 0) return result('기획', 'PRD 「핵심 기능」 표가 비었다', ['기능과 그 판정 명령을 한 줄 이상 쓴다']);

  const ids = iteration.scope ?? all.map((f) => f.id);                     // 이번 반복의 기능 (줄이 없으면 전부)
  const missing = ids.filter((id) => !all.some((f) => f.id === id));       // 반복이 말하는데 PRD 에 없는 기능
  if (missing.length > 0) {
    return result('기획', `이번 반복의 기능이 PRD 에 없다 — ${missing.join(', ')}`, ['PRD 기능 표에 그 줄을 쓰거나 「이번 반복」 의 기능 줄을 고친다']);
  }
  const scoped = all.filter((f) => ids.includes(f.id));                    // 이번 반복의 기능들
  const noCmd = scoped.filter((f) => !f.command).map((f) => f.id);         // 판정 명령이 없는 것
  if (noCmd.length > 0) {
    return result('기획', `판정 명령이 없는 기능 — ${noCmd.join(', ')}. 끝을 모르는 채 시작하지 않는다`,
      ['PRD 「완료 판정」 칸에 실행 가능한 명령을 백틱으로 쓴다']);
  }

  // 여기서부터는 판정 기록과 지금 코드를 맞대 본다.
  const s = stateDir(root);                                                // `<git-dir>/harness`
  if (!s.ok) return { cannot: `git 상태 디렉터리를 찾지 못했다 — ${s.reason}` };
  const cur = worktreeTree(root);                                          // 지금 워킹트리의 해시
  if (!cur.ok) return { cannot: `워킹트리를 해시하지 못했다 — ${cur.reason}` };
  const runs = readRuns(s.dir);                                            // 이 워크트리의 판정 기록 전부

  // 기능마다 상태를 매긴다 — 지금 코드에서 통과/실패, 예전에만 돌았다, 한 번도 안 돌았다.
  const features = scoped.map((f) => {
    const mine = runs.filter((r) => r.feature === f.id);                   // 이 기능의 기록
    const here = mine.filter((r) => sameCode(r, cur)).pop();               // 그중 지금 코드에서 돈 마지막 것 — 문서만 다른 것은 같은 코드
    const state = here ? (here.exit === 0 ? '통과' : '실패') : (mine.length > 0 ? '다시 판정' : '새로');   // 상태
    return { id: f.id, command: f.command, state };                        // 기능 · 명령 · 상태
  });
  const by = (st) => features.filter((f) => f.state === st).map((f) => f.id);   // 그 상태인 기능 번호들
  const done = (id) => `node "$HARNESS_HOME/scripts/done.mjs" ${id}`;      // 판정을 돌리는 명령

  // 4. 판정 기록이 **하나도 없으면** 「새로」 를 믿지 않는다. 기록은 커밋되지 않는다
  // (`.git/harness/`) — 새 기계·새 클론에서는 다 만든 기능도 "한 번도 안 돈" 것으로
  // 보인다. 실제로 그랬다(2026-10-01, 기계를 옮기자 F1~F6 전부 「새로」). 만들었는지
  // 모르는 채 구현을 시키지 않고, 먼저 판정해서 **지금 상태를 안다.** 판정은 싸다.
  //
  // 단 **구현 커밋이 한 번도 없으면** 새 프로젝트다 — 모를 것이 없다. 아래 6(구현)으로 흘려
  // 보낸다(파일럿 결함 ④: 테스트 파일 하나 없는 첫날에 「QA」 를 말했다).
  const built = runs.length === 0 && by('새로').length > 0 ? sourceCommitted(root) : null;   // 기록이 없을 때만 묻는다
  if (built?.cannot) return { cannot: built.cannot };                     // 못 읽었으면 계산 불가
  if (built?.yes) {
    return result('QA', '이 저장소(이 기계)에 판정 기록이 없다 — 만든 기능인지 아직 모른다',
      [...by('새로').map(done),                                                       // 범위의 기능을 전부 한 번씩
       '기록은 커밋되지 않는다(.git/harness/). 새 기계·새 클론이면 이것이 첫 할 일이다'], features);
  }

  // 5. 지금 코드에서 실패한 판정 → 구현(고친다). 깨진 것을 두고 다음 것을 짓지 않는다.
  if (by('실패').length > 0) {
    const f = by('실패');                                                  // 실패한 기능들
    return result('구현', `지금 코드에서 판정이 실패했다 — ${f.join(', ')}`,
      [`고친 뒤 ${done(f[0])}`, '판정 명령이나 PRD 판정 칸을 고쳐 통과시키지 않는다 — 그건 목표를 줄인 것이다'], features);
  }

  // 6. 한 번도 안 돈 기능 → 구현(만든다).
  if (by('새로').length > 0) {
    const f = by('새로');                                                  // 새 기능들
    return result('구현', `판정이 한 번도 안 돈 기능 — ${f.join(', ')}`,
      [`${f[0]} 을 만든다. 끝났다고 말하기 전에 ${done(f[0])}`,
       '만들다 기획이 틀려 보이면 PRD 를 고치지 말고 decisions/OPEN.md 에 한 줄'], features);
  }

  // 7. 판정 뒤로 코드가 바뀌었다 → QA(다시 판정).
  if (by('다시 판정').length > 0) {
    const f = by('다시 판정');                                             // 다시 재야 할 기능들
    return result('QA', `판정 뒤로 코드가 바뀌었다 — ${f.join(', ')}`, f.map(done), features);
  }

  // 7.5 전부 통과인데, 반복을 연 뒤로 범위 기능의 판정이 **한 번도 실패하지 않았고 처음 판정된 것도
  // 없다** — 이 반복에는 목표를 잴 판정이 없다(목표 가). 하네스 두 번째 반복이 이 상태로 12일 열려
  // 있었다: 범위가 처음부터 전부 통과라 「회고」 만 말할 수 있었고, 그사이 일은 목표와 무관했다.
  // 막지 않는다 — 목표가 정말 이미 이뤄진 반복이면 사람이 회고로 닫으면 된다.
  if (!measured(runs, scoped.map((f) => f.id), iteration.start)) {
    return result('기획', `반복을 연 뒤(${iteration.start}) 범위 기능의 판정이 실패한 적도, 처음 판정된 적도 없다 — 목표를 잴 판정이 없다`,
      ['목표가 아직 안 됐음을 보여 주는 판정을 먼저 만든다 — 지금 코드에서 실패하는 시험 사례, 또는 새 기능 줄과 판정 명령',
       '목표가 이미 이뤄진 것이면 회고로 닫는다(/harness-retro)'], features);
  }

  // 8·9. 전부 지금 코드에서 통과 — 커밋 안 된 변경이 있으면 문서화, 깨끗하면 회고.
  const dirty = git(root, ['status', '--porcelain']);                      // 커밋 안 된 변경
  if (!dirty.ok) return { cannot: `git status 를 읽지 못했다 — ${dirty.reason}` };
  if (dirty.stdout.trim()) {
    return result('문서화', '이번 반복의 기능이 지금 코드에서 전부 통과했다 — 커밋 안 된 변경이 있다',
      ['STATUS.md 「도는 것」 을 사실대로 고치고, 밟은 지뢰는 RUNBOOK 에, 커밋한다'], features);
  }
  return result('회고', '이번 반복의 기능이 전부 통과했고 커밋까지 됐다',
    ['/harness-retro — 반복을 닫고 다음 반복을 연다'], features);
}
