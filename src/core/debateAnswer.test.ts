import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildFinalDebateAnswer, highestRisk, stripReasoningTags } from './debateAnswer';
import type { ClauseNode, MediatorVerdict, VerifierCheckResult } from './types';

const mockClauses: ClauseNode[] = [
  {
    clauseId: 'sec-2-1',
    parentId: null,
    level: 'section',
    heading: 'Section 2.1 Liability Cap',
    text: 'Provider total aggregate liability shall not exceed twelve months of fees paid.',
    sectionPath: 'Article II > Section 2.1',
    pageRange: [2, 2],
    charSpan: [100, 180],
    tokenCount: 15,
    crossRefs: [],
    childrenIds: [],
  },
];

describe('debateAnswer pure helpers', () => {
  it('excludes refused/unverified verdicts from FinalDebateAnswer', () => {
    const verdicts: MediatorVerdict[] = [
      {
        claimId: 'CLM-1',
        topic: 'liability_cap',
        clauseId: 'sec-2-1',
        status: 'grounded',
        riskLevel: 'medium',
        finding: 'Aggregate liability is capped at twelve months of fees.',
        quote: 'total aggregate liability shall not exceed twelve months of fees paid.',
        rationale: 'Exact quote match.',
        dissentSummary: '',
        confidence: 0.95,
        matchScore: 0.99,
      },
      {
        claimId: 'CLM-2',
        topic: 'liability_cap',
        clauseId: 'sec-2-1',
        status: 'refused',
        riskLevel: 'critical',
        finding: 'Hallucinated unlimited liability finding.',
        quote: 'unlimited liability forever',
        rationale: 'Quote failed verification.',
        dissentSummary: '',
        confidence: 0.1,
        matchScore: 0.25,
      },
    ];

    const checks: VerifierCheckResult[] = [
      {
        agent: 'drafter',
        round: 1,
        attempt: 1,
        targetId: 'CLM-1',
        clauseId: 'sec-2-1',
        clauseExists: true,
        matchScore: 0.99,
        passed: true,
        reason: 'ok',
        quote: verdicts[0].quote,
      },
      {
        agent: 'drafter',
        round: 1,
        attempt: 2,
        targetId: 'CLM-2',
        clauseId: 'sec-2-1',
        clauseExists: true,
        matchScore: 0.25,
        passed: false,
        reason: 'mismatch',
        quote: verdicts[1].quote,
      },
    ];

    const answer = buildFinalDebateAnswer({
      verdicts,
      drafterClaims: [],
      objections: [],
      verifierChecks: checks,
      clauses: mockClauses,
    });

    assert.equal(answer.verdict, 'grounded');
    assert.equal(answer.riskLevel, 'medium');
    assert.equal(answer.verifiedClaimCount, 1);
    assert.equal(answer.withdrawnClaimCount, 1);
    assert.ok(!answer.plainLanguageAnswer.includes('Hallucinated'));
    assert.equal(answer.supportingQuotes.length, 1);
  });

  it('returns refused when zero verified verdicts survive', () => {
    const answer = buildFinalDebateAnswer({
      verdicts: [
        {
          claimId: 'CLM-1',
          topic: 'general',
          clauseId: 'sec-2-1',
          status: 'refused',
          riskLevel: 'high',
          finding: 'Bad claim',
          quote: 'not in doc',
          rationale: 'Failed',
          dissentSummary: '',
          confidence: 0.1,
          matchScore: 0.2,
        },
      ],
      drafterClaims: [],
      objections: [],
      verifierChecks: [],
      clauses: mockClauses,
    });
    assert.equal(answer.verdict, 'refused');
    assert.equal(answer.verifiedClaimCount, 0);
    assert.equal(answer.supportingQuotes.length, 0);
  });

  it('strips complete and partial <think> reasoning tags cleanly', () => {
    assert.equal(stripReasoningTags('<think>hidden</think>{"claims":[]}'), '{"claims":[]}');
    assert.equal(stripReasoningTags('prefix <think>partial reasoning'), 'prefix ');
    assert.equal(highestRisk(['low', 'high', 'medium']), 'high');
  });

  it('filters trivial non-dissent strings like "None" and "N/A" from FinalDebateAnswer', () => {
    const answer = buildFinalDebateAnswer({
      verdicts: [
        {
          claimId: 'CLM-1',
          topic: 'termination',
          clauseId: 'sec-2-1',
          status: 'grounded',
          riskLevel: 'low',
          finding: 'Either party may terminate on 30 days notice.',
          quote: 'total aggregate liability shall not exceed twelve months of fees paid.',
          rationale: 'Verified.',
          dissentSummary: 'None',
          confidence: 0.9,
          matchScore: 0.98,
        },
        {
          claimId: 'CLM-2',
          topic: 'termination',
          clauseId: 'sec-2-1',
          status: 'grounded',
          riskLevel: 'low',
          finding: 'Notice must be in writing.',
          quote: 'total aggregate liability shall not exceed twelve months of fees paid.',
          rationale: 'Verified.',
          dissentSummary: 'N/A.',
          confidence: 0.9,
          matchScore: 0.95,
        },
      ],
      drafterClaims: [],
      objections: [],
      verifierChecks: [],
      clauses: mockClauses,
    });
    assert.deepEqual(answer.dissent, []);

    const answerWithRealDissent = buildFinalDebateAnswer({
      verdicts: [
        {
          claimId: 'CLM-1',
          topic: 'termination',
          clauseId: 'sec-2-1',
          status: 'disputed',
          riskLevel: 'medium',
          finding: 'Termination for convenience excludes accrued fees.',
          quote: 'total aggregate liability shall not exceed twelve months of fees paid.',
          rationale: 'Verified.',
          dissentSummary: 'Adversarial counsel noted an exception for uncured breach.',
          confidence: 0.85,
          matchScore: 0.96,
        },
      ],
      drafterClaims: [],
      objections: [],
      verifierChecks: [],
      clauses: mockClauses,
    });
    assert.equal(answerWithRealDissent.dissent.length, 1);
    assert.equal(
      answerWithRealDissent.dissent[0],
      'Adversarial counsel noted an exception for uncured breach.',
    );
  });
});
