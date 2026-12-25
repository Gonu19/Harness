#!/usr/bin/env node
/**
 * 세션 기록에서 토큰을 잰다. (F7) 판정은 하지 않는다 — 보여 줄 뿐이다. 계산은 `core/tokens.mjs`.
 *
 *   node scripts/tokens.mjs [저장소] [--since YYYY-MM-DD] [--session <id>] [--file <기록.jsonl>]
 *
 *   기본          그 저장소의 가장 최근 세션 하나
 *   --since       그 날 이후에 고친 세션 전부, 줄은 그 날 이후만 센다 (회고 2.5 가 반복 시작일로 부른다)
 *   --session     세션 id 하나
 *   --file        기록 파일을 직접 (프로젝트 디렉터리 이름을 추측하지 않는다)
 *
 *   exit 0  셌다
 *   exit 2  못 읽었다 — 기록이 없거나 형식을 못 알아봤다. **0 이 아니다**
 *
 * 내용은 출력하지 않는다 — 숫자와 크기, 도구 이름만.
 */
import { resolve } from 'node:path';
import { analyzeFile, listSessions } from '../core/tokens.mjs';
import { topLevel } from '../core/git.mjs';

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };   // `--이름 값` 의 값
const since = opt('--since');                                                  // 창의 시작
const session = opt('--session');                                              // 세션 id
const file = opt('--file');                                                    // 직접 지정한 기록
const valueAt = new Set(['--since', '--session', '--file'].map((n) => args.indexOf(n) + 1).filter((i) => i > 0));   // 값 자리
const positional = args.filter((a, i) => !a.startsWith('--') && !valueAt.has(i));   // 저장소 경로

if (since !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(since)) {
  console.error('--since 는 YYYY-MM-DD 여야 한다');
  process.exit(2);
}

// 어느 기록을 볼까 — 파일 직접 > 세션 id > 창 > 최근 하나.
let targets;                                                                   // [{id, path}]
if (file) {
  targets = [{ id: file, path: resolve(file) }];
} else {
  const root = topLevel(resolve(positional[0] ?? process.cwd())) ?? resolve(positional[0] ?? process.cwd());   // 저장소 뿌리
  const found = listSessions(root);                                            // 그 저장소의 세션들
  if (found.cannot) { console.error(`못 읽었다 — ${found.cannot}`); process.exit(2); }
  let files = found.files;                                                     // 최신순
  if (session) files = files.filter((f) => f.id === session);                  // 한 세션
  else if (since) files = files.filter((f) => f.mtime >= Date.parse(since));   // 그 날 이후에 고친 것
  else files = files.slice(0, 1);                                              // 최근 하나
  if (files.length === 0) { console.error('못 읽었다 — 고른 조건에 맞는 세션 기록이 없다'); process.exit(2); }
  targets = files;
}

// 하나씩 센다. 못 읽은 것은 이름을 대고 말한다 — 조용히 빼면 평균이 거짓이 된다.
let unread = 0;                                                                // 못 읽은 기록 수
const k = (n) => `${(n / 1000).toFixed(1)}k`;                                  // 읽기 쉬운 토큰 수
for (const t of targets) {
  const r = analyzeFile(t.path, { since });                                    // 센 결과
  console.log(`\n세션 ${t.id}${since ? `  (${since} 이후)` : ''}`);
  if (r.verdict === 'cannot') {
    unread += 1;
    console.log(`  ✗ ${r.what} — ${r.detail}`);
    continue;
  }
  console.log(`  호출 ${r.calls} · 컨텍스트 시작 ${k(r.start)} · 최대 ${k(r.max)} · 압축 ${r.compactions}번`);
  console.log(`  누적 캐시 읽기 ${k(r.cacheRead)} · 출력 ${k(r.output)}`);
  if (r.bigTools.length > 0) console.log(`  큰 도구 출력 ${r.bigTools.map((b) => `${b.tool} ${k(b.size)}자`).join(' · ')}`);
  if (r.badLines > 0) console.log(`  깨진 줄 ${r.badLines}개는 건너뛰었다 (읽은 줄 ${r.lines})`);
}
if (unread > 0) { console.error(`\n못 읽은 기록 ${unread}개 — 위 숫자는 읽은 것만이다`); process.exit(2); }
process.exit(0);
