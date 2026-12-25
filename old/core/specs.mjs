/**
 * 펼쳐 읽는 문서로 가는 링크가 살아 있나 — **알릴 재료만.** (F12 · D42 · F14 · D44)
 *
 * 이식된 프로젝트는 맵 문서가 상세를 가리킨다 — PRD 행이 수용 기준 상세(`docs/specs/`)를, STATUS 의 반복 목표가
 * 실행 계획(`docs/plans/`)을. 가리키는 파일을 옮기거나 지우면 맵은 **있다고 믿게 하는** 링크를 들고 있게 된다 —
 * 그래서 센다. 판정은 여전히 PRD 행의 명령이다. 이 결과로 아무것도 막지 않는다(D40).
 */
import { brokenLinks } from './doclinks.mjs';
import { pass } from './verdict.mjs';

/** 상세가 사는 곳. 첫 상세를 쓸 때 만든다 — 이식이 미리 놓지 않는다. */
export const SPECS_DIR = 'docs/specs/';

/** 실행 계획이 사는 곳. 첫 계획을 쓸 때 만든다. */
export const PLANS_DIR = 'docs/plans/';

/**
 * 문서 `from` 안의 `dir` 로 가는 링크 중 가리키는 파일이 없는 것.
 * @returns {{verdict:'pass', dead:string[]}|{verdict:'cannot', what:string, detail:string}}
 */
function deadLinksInto(root, from, dir, note) {
  const r = brokenLinks(root, from);                                                // 그 문서의 죽은 상대 링크 전부
  if (r.verdict !== 'pass') return r;                                               // 못 읽었다 — 「끊긴 것 없음」 이 아니다
  const dead = r.broken.map((b) => b.target.replace(/[?#].*$/, ''))                 // 앵커를 떼고
    .filter((t) => t.replace(/^\.\//, '').startsWith(dir));                         // 그 폴더로 가는 링크만 — 다른 링크는 이 소관이 아니다
  return { ...pass(note), dead };
}

/** PRD 안의 끊긴 `docs/specs/` 링크. */
export const deadSpecLinks = (root) => deadLinksInto(root, 'PRD.md', SPECS_DIR, '상세 링크를 봤다');

/** STATUS 안의 끊긴 `docs/plans/` 링크. */
export const deadPlanLinks = (root) => deadLinksInto(root, 'STATUS.md', PLANS_DIR, '계획 링크를 봤다');
