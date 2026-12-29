import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractPartialJsonStringField,
  getReplayStepDurationMs,
  getTurnDisplayText,
  resolveFloatingClause,
  resolveTurnTarget,
  summarizeSpeechBubble,
} from './debateRoom';
import type { ContractRecord, DebateTimelineTurn, GateResult } from './types';

function makeTurn(partial: Partial<DebateTimelineTurn>): DebateTimelineTurn {
  return {
    turnId: 't-1',
    round: 1,
    role: 'drafter',
    attempt: 1,
    rawText: '',
    status: 'passed',
    withdrawn: false,
    checks: [],
    timestamp: '2026-12-28T00:00:00.000Z',
    ...partial,
  };
}

test('extractPartialJsonStringField reads streamed message before JSON closes', () => {
  const partial = '{"claims":[{"claimId":"CLM-1","message":"Indian law governs and Chennai courts have';
  assert.equal(
    extractPartialJsonStringField(partial),
    'Indian law governs and Chennai courts have',
  );
});

test('extractPartialJsonStringField falls back to finding/reason/response and unescapes quotes', () => {
  const partial = '{"claims":[{"finding":"Parties must give \\"30 days\\" written notice\\nprior to exit."}]}';
  assert.equal(
    extractPartialJsonStringField(partial),
    'Parties must give "30 days" written notice prior to exit.',
  );
});

test('getTurnDisplayText prioritizes message field and handles clean no-objection turn', () => {
  const claimTurn = makeTurn({
    claims: [
      {
        claimId: 'CLM-1',
        topic: 'governing_law',
        clauseId: 'SEC-6.1',
        quote: 'governed by Indian law',
        finding: 'Longer technical legal finding.',
        message: 'Indian law applies here.',
        riskLevel: 'low',
      },
    ],
  });
  assert.equal(getTurnDisplayText(claimTurn), 'Indian law applies here.');

  const noObjTurn = makeTurn({
    role: 'adversarial',
    round: 2,
    objections: [],
    status: 'passed',
  });
  assert.equal(
    getTurnDisplayText(noObjTurn),
    'No material objections raised against the cited clause.',
  );
});

test('resolveTurnTarget points Drafter to clause and Adversarial Counsel to Drafter', () => {
  const r1 = makeTurn({
    turnId: 'r1',
    round: 1,
    role: 'drafter',
    claims: [
      {
        claimId: 'CLM-1',
        topic: 'termination',
        clauseId: 'SEC-4.1',
        quote: 'Either party may terminate',
        finding: 'Either party may exit.',
        riskLevel: 'medium',
      },
    ],
  });
  const r2 = makeTurn({
    turnId: 'r2',
    round: 2,
    role: 'adversarial',
    replyToClaimId: 'CLM-1',
    objections: [
      {
        claimId: 'CLM-1',
        clauseId: 'SEC-4.2',
        attackType: 'missing_exception',
        reason: 'Ignores the 30-day cure period.',
        counterQuote: 'thirty (30) days to cure',
        severity: 'major',
      },
    ],
  });

  const t1 = resolveTurnTarget(r1, [r1, r2]);
  assert.equal(t1?.kind, 'clause');
  assert.equal(t1?.targetClauseId, 'SEC-4.1');

  const t2 = resolveTurnTarget(r2, [r1, r2]);
  assert.equal(t2?.kind, 'agent');
  assert.equal(t2?.targetSeatId, 'drafter');
  assert.equal(t2?.targetTurnId, 'r1');
});

test('resolveFloatingClause picks the turn-cited clause before top retrieval hit', () => {
  const contract: ContractRecord = {
    id: 'c1',
    title: 'Sample',
    category: 'MSA',
    fileName: 'sample.txt',
    sourceFormat: 'txt',
    pageCount: 2,
    clauseCount: 2,
    chunkCount: 2,
    crossRefCount: 0,
    maxDepth: 2,
    warningCount: 0,
    createdAt: '',
    fullText: '',
    pages: [],
    chunks: [],
    warnings: [],
    clauses: [
      {
        clauseId: 'SEC-1.1',
        parentId: null,
        level: 'section',
        heading: 'Scope',
        text: 'Services provided under this agreement.',
        sectionPath: '1.1',
        pageRange: [1, 1],
        charSpan: [0, 40],
        tokenCount: 10,
        crossRefs: [],
        childrenIds: [],
      },
      {
        clauseId: 'SEC-6.1',
        parentId: null,
        level: 'section',
        heading: 'Governing Law',
        text: 'Governed by the laws of India.',
        sectionPath: '6.1',
        pageRange: [2, 2],
        charSpan: [41, 72],
        tokenCount: 10,
        crossRefs: [],
        childrenIds: [],
      },
    ],
  };

  const gate: GateResult = {
    passed: true,
    reasonCode: 'passed',
    reason: 'ok',
    confidenceScore: 0.9,
    s1: 0.95,
    s2: 0.2,
    margin: 0.75,
    agreement: 1,
    topCandidates: [
      {
        id: 'SEC-1.1',
        heading: 'Scope',
        sectionPath: '1.1',
        text: 'Services provided under this agreement.',
        pageRange: [1, 1],
        charSpan: [0, 40],
        denseScore: 0.9,
        bm25Score: 0.9,
        rrfScore: 0.9,
        finalScore: 0.9,
        denseRank: 1,
        bm25Rank: 1,
      },
    ],
    configUsed: { w1: 0.5, w2: 0.3, w3: 0.2, tau: 0.5, delta: 0.1, useReranker: true },
  };

  const turn = makeTurn({
    claims: [
      {
        claimId: 'CLM-1',
        topic: 'governing_law',
        clauseId: 'SEC-6.1',
        quote: 'Governed by the laws of India.',
        finding: 'India governs.',
        riskLevel: 'low',
      },
    ],
  });

  const info = resolveFloatingClause({ activeTurn: turn, contract, gate, retrieval: null });
  assert.equal(info?.clauseId, 'SEC-6.1');
  assert.equal(info?.pageLabel, 'p.2');
});

test('summarizeSpeechBubble and getReplayStepDurationMs bound output cleanly', () => {
  const longText = 'This clause allows either party to terminate the contract for convenience upon sixty days prior written notice to the other party without penalty or fee.';
  const short = summarizeSpeechBubble(longText, 90);
  assert.ok(short.length <= 92);
  assert.ok(short.endsWith('…'));

  const ms = getReplayStepDurationMs(makeTurn({ message: 'Short note.' }));
  assert.ok(ms >= 2400 && ms <= 5200);
});
