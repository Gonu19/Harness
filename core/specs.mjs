/**
 * 수용 기준 상세(`docs/specs/`) 링크가 살아 있나 — **알릴 재료만.** (F12 · D42)
 *
 * 이식된 PRD 의 기능 행은 판정 명령 한 줄을 받는다. 기준이 한 줄을 넘으면 기능 칸에서 `docs/specs/F<n>-….md` 를
 * 가리킨다. 그 파일을 옮기거나 지우면 PRD 는 **있다고 믿게 하는** 링크를 들고 있게 된다 — 그래서 센다.
 * 판정은 여전히 행의 명령이다. 이 결과로 아무것도 막지 않는다(D40).
 */
import { brokenLinks } from './doclinks.mjs';
import { pass } from './verdict.mjs';

/** 상세가 사는 곳. 첫 상세를 쓸 때 만든다 — 이식이 미리 놓지 않는다. */
export const SPECS_DIR = 'docs/specs/';

/**
 * PRD 안의 `docs/specs/` 링크 중 가리키는 파일이 없는 것.
 * @returns {{verdict:'pass', dead:string[]}|{verdict:'cannot', what:string, detail:string}}
 */
export function deadSpecLinks(root) {
  const r = brokenLinks(root, 'PRD.md');                                            // PRD 의 죽은 상대 링크 전부
  if (r.verdict !== 'pass') return r;                                               // PRD 를 못 읽었다 — 「끊긴 것 없음」 이 아니다
  const dead = r.broken.map((b) => b.target.replace(/[?#].*$/, ''))                 // 앵커를 떼고
    .filter((t) => t.replace(/^\.\//, '').startsWith(SPECS_DIR));                    // 상세 링크만 — 다른 링크는 이 소관이 아니다
  return { ...pass('상세 링크를 봤다'), dead };
}
