#!/usr/bin/env node
/**
 * git 어댑터 — 비밀값만 본다 (2026-12-25).
 *
 * 기존 하네스를 `old/` 로 옮기면서 사람이 「비밀값 검사만 남겨」 라고 정했다.
 * `pre-commit.mjs` 에서 마이그레이션 보호를 뺀 것이다. 새 하네스가 비밀값 검사를
 * 갖추면 네 저장소의 pre-commit 을 그쪽으로 돌리고 이 파일은 쓰지 않는다.
 */
import { emitGit, guardGit } from './emit.mjs';
import { checkSecrets } from '../../core/secrets.mjs';
import { topLevel } from '../../core/git.mjs';

await guardGit('pre-commit', async () => {
  // 저장소를 찾는다. 못 찾으면 검사하지 못한 것이지 통과가 아니다.
  const root = topLevel(process.cwd());                                   // 커밋하는 저장소
  if (!root) {
    emitGit({ verdict: 'cannot', what: 'git 저장소를 찾지 못했다', detail: `cwd=${process.cwd()}` }, 'pre-commit');
  }

  // 이 시점의 인덱스가 곧 커밋 내용이다(D18).
  emitGit(checkSecrets(root), 'pre-commit');                              // 막거나 통과시킨다
});
