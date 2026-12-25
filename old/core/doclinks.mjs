/**
 * 마크다운 문서의 상대 링크가 가리키는 파일이 있나 — **판정 재료만.** (F10 · D38)
 *
 * README 를 나누면(입구 한 장 + 설계 개요) 옮긴 쪽을 가리키던 링크가 조용히 죽는다. 링크가 죽은 문서는
 * 읽는 사람에게 「있다고 믿게 하는」 문서다 — 없는 것보다 나쁘다. 그래서 센다.
 *
 * 보는 것: `[글](상대경로)`. 보지 않는 것: 코드 블록 · HTML 주석 안(예시일 뿐이다) · `http(s):` · `mailto:` · `#앵커`만.
 * `경로#앵커` 는 경로만 본다 — 앵커가 맞는지는 모른다(말하지 않는다).
 */
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { cannot, pass } from './verdict.mjs';

/**
 * @param {string} root  저장소 뿌리
 * @param {string} rel   뿌리 기준 문서 경로
 * @returns {{verdict:'pass', links:number, broken:{line:number,target:string}[]}|ReturnType<typeof cannot>}
 */
export function brokenLinks(root, rel) {
  // 문서를 읽는다 — 못 읽으면 「링크가 멀쩡하다」 도 말할 수 없다.
  let text;                                                                         // 문서 본문
  try { text = readFileSync(join(root, rel), 'utf8'); } catch (e) { return cannot('문서를 못 읽었다', `${rel}: ${e.message}`); }

  // 코드 블록과 주석은 줄 수를 지킨 채 비운다 — 안의 `[x](y)` 는 예시다.
  const blank = (s) => s.replace(/[^\n]/g, ' ');                                    // 줄바꿈만 남긴다
  const body = text
    .replace(/```[\s\S]*?```/g, blank)                                              // 펜스 코드 블록
    .replace(/<!--[\s\S]*?-->/g, blank);                                            // HTML 주석

  const broken = [];                                                                // 죽은 링크
  let links = 0;                                                                    // 본 링크 수
  body.split('\n').forEach((line, i) => {
    for (const m of line.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      const raw = m[1];                                                             // 괄호 안의 대상
      if (/^(https?:|mailto:|#)/i.test(raw)) continue;                              // 밖으로 가거나 같은 문서 안
      const path = decodeURI(raw.replace(/[?#].*$/, ''));                           // 앵커·질의를 떼고 풀어 쓴다
      if (!path) continue;                                                          // 앵커뿐이었다
      links += 1;                                                                   // 센다
      if (!existsSync(join(root, dirname(rel), path))) broken.push({ line: i + 1, target: raw });   // 문서 기준 상대 경로
    }
  });
  return { ...pass('링크를 봤다'), links, broken };
}
