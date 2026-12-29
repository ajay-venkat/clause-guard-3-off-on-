import type {
  AgentClaim,
  ClauseNode,
  FinalDebateAnswer,
  MediatorVerdict,
  Objection,
  RiskLevel,
  SupportingQuote,
  VerdictStatus,
  VerifierCheckResult,
} from './types';

const RISK_ORDER: Record<RiskLevel, number> = {
  low: 0,
  medium: 1,
  high: 2,
  critical: 3,
};

export function highestRisk(levels: RiskLevel[]): RiskLevel {
  if (levels.length === 0) return 'low';
  return levels.reduce<RiskLevel>(
    (acc, cur) => (RISK_ORDER[cur] > RISK_ORDER[acc] ? cur : acc),
    'low',
  );
}

const TRIVIAL_DISSENT_PATTERN =
  /^(none|n\/a|na|nil|null|-|—|no\s+dissent(\s+noted|\s+raised)?(\s+against\s+this\s+claim)?|no\s+(material\s+)?objections(\s+were)?(\s+raised)?(\s+against\s+this\s+claim)?)\.?$/i;

export function isMeaningfulDissent(text: string | undefined | null): boolean {
  if (!text) return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  return !TRIVIAL_DISSENT_PATTERN.test(trimmed);
}

/**
 * Constructs a plain-language FinalDebateAnswer strictly from VERIFIED verdicts
 * and verified objections. Any claim or verdict that failed quote verification
 * is excluded from the answer body and counted as withdrawn.
 */
export function buildFinalDebateAnswer(params: {
  verdicts: MediatorVerdict[];
  drafterClaims: AgentClaim[];
  objections: Objection[];
  verifierChecks: VerifierCheckResult[];
  clauses: ClauseNode[];
  verifierThreshold?: number;
}): FinalDebateAnswer {
  const threshold = params.verifierThreshold ?? 0.9;
  const clauseById = new Map(params.clauses.map((c) => [c.clauseId, c]));

  const verifiedVerdicts = params.verdicts.filter(
    (v) => v.status !== 'refused' && v.matchScore >= threshold,
  );
  const withdrawnVerdicts = params.verdicts.filter(
    (v) => v.status === 'refused' || v.matchScore < threshold,
  );

  // Also count final-attempt drafter claims that were withdrawn after verification
  const latestDrafterChecks = new Map<string, VerifierCheckResult>();
  for (const ch of params.verifierChecks) {
    if (ch.agent === 'drafter') {
      const prev = latestDrafterChecks.get(ch.targetId);
      if (!prev || ch.attempt >= prev.attempt) {
        latestDrafterChecks.set(ch.targetId, ch);
      }
    }
  }
  const withdrawnDrafterCount = [...latestDrafterChecks.values()].filter((c) => !c.passed).length;

  const withdrawnClaimCount = Math.max(withdrawnVerdicts.length, withdrawnDrafterCount);

  if (verifiedVerdicts.length === 0) {
    return {
      plainLanguageAnswer:
        'No verified claim survived quote verification against this contract. Rejected claims have been withdrawn and are excluded from this answer.',
      verdict: 'refused',
      riskLevel: 'low',
      supportingQuotes: [],
      dissent: [],
      verifiedClaimCount: 0,
      withdrawnClaimCount: withdrawnClaimCount || params.drafterClaims.length,
    };
  }

  const hasDisputed = verifiedVerdicts.some((v) => v.status === 'disputed');
  const verdict: VerdictStatus = hasDisputed ? 'disputed' : 'grounded';
  const riskLevel = highestRisk(verifiedVerdicts.map((v) => v.riskLevel));

  const supportingQuotes: SupportingQuote[] = verifiedVerdicts.map((v) => {
    const clause = clauseById.get(v.clauseId);
    return {
      claimId: v.claimId,
      clauseId: v.clauseId,
      quote: v.quote,
      heading: clause?.heading,
      pageRange: v.pageRange ?? clause?.pageRange,
      charSpan: v.charSpan ?? clause?.charSpan,
      matchScore: v.matchScore,
      fuzzyPass: v.fuzzyPass,
      groundedness: v.groundedness,
    };
  });

  const dissentSet = new Set<string>();
  for (const v of verifiedVerdicts) {
    if (isMeaningfulDissent(v.dissentSummary)) {
      dissentSet.add(v.dissentSummary.trim());
    }
  }
  for (const obj of params.objections) {
    if (obj.verified && isMeaningfulDissent(obj.reason)) {
      const summary = `${obj.claimId} (${obj.attackType.replace(/_/g, ' ')}): ${obj.reason.trim()}`;
      if (![...dissentSet].some((d) => d.includes(obj.reason.trim()))) {
        dissentSet.add(summary);
      }
    }
  }

  const plainLanguageAnswer = verifiedVerdicts
    .map((v) => v.finding.trim())
    .filter(Boolean)
    .join(' ');

  return {
    plainLanguageAnswer:
      plainLanguageAnswer ||
      'Verified contract text was located, though no summary finding text was produced.',
    verdict,
    riskLevel,
    supportingQuotes,
    dissent: Array.from(dissentSet),
    verifiedClaimCount: verifiedVerdicts.length,
    withdrawnClaimCount,
  };
}

/**
 * Helper to strip reasoning blocks like <think>...</think> from streamed text
 * while keeping visible content readable.
 */
export function stripReasoningTags(text: string): string {
  const withoutComplete = text.replace(/<think>[\s\S]*?<\/think>/gi, '');
  const openIdx = withoutComplete.toLowerCase().indexOf('<think>');
  if (openIdx >= 0) {
    return withoutComplete.slice(0, openIdx).trimStart();
  }
  return withoutComplete;
}
