// 职责：核验独立审查的固定提交，并只保留脱敏结论。
export interface Revision {
  readonly baselineSha: string;
  readonly candidateSha: string;
}

/** 只接受由独立审查服务返回、且与门禁绑定一致的 PASS。 */
export function reviewPassed(expected: Revision, result: unknown): boolean {
  if (!result || typeof result !== 'object') return false;
  const review = result as Partial<Revision> & { verdict?: unknown };
  return review.verdict === 'PASS' && review.baselineSha === expected.baselineSha &&
    review.candidateSha === expected.candidateSha;
}
