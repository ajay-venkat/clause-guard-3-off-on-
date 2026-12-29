export type LegalTopic =
  | 'termination'
  | 'liability_cap'
  | 'indemnity'
  | 'ip_assignment'
  | 'non_compete'
  | 'governing_law'
  | 'auto_renewal'
  | 'confidentiality'
  | 'general';

export type RunMode = 'offline' | 'external';
export type VerdictStatus = 'grounded' | 'disputed' | 'refused';
export type RiskLevel = 'low' | 'medium' | 'high' | 'critical';
export type VerifierMatchType =
  | 'exact_pass'
  | 'fuzzy_pass'
  | 'rejected_missing_clause'
  | 'rejected_too_short'
  | 'rejected_critical_token'
  | 'rejected_low_similarity';
export type GroundednessLabel = 'entailed' | 'neutral' | 'contradicted' | 'unavailable';

export interface GroundednessResult {
  label: GroundednessLabel;
  score: number;
  model: string;
  detail?: string;
}

export interface PageSpan {
  pageNumber: number;
  startChar: number;
  endChar: number;
  text: string;
}

export interface ParsedDocument {
  text: string;
  pages: PageSpan[];
  sourceFormat: 'txt' | 'md' | 'pdf' | 'docx';
  warnings: string[];
  charCount: number;
  wordCount: number;
}

export type ClauseLevel = 'article' | 'section' | 'clause' | 'subclause' | 'window';

export interface ClauseNode {
  clauseId: string;
  parentId: string | null;
  level: ClauseLevel;
  heading: string;
  text: string;
  sectionPath: string;
  pageRange: [number, number];
  charSpan: [number, number];
  tokenCount: number;
  partIndex?: number;
  totalParts?: number;
  crossRefs: string[];
  childrenIds: string[];
  fallbackWarning?: string;
}

export interface ChunkNode {
  chunkId: string;
  text: string;
  pageRange: [number, number];
  charSpan: [number, number];
  tokenCount: number;
  heading: string;
}

export interface ContractSummary {
  id: string;
  title: string;
  category: string;
  fileName: string;
  sourceFormat: 'txt' | 'md' | 'pdf' | 'docx';
  pageCount: number;
  clauseCount: number;
  chunkCount: number;
  crossRefCount: number;
  maxDepth: number;
  warningCount: number;
  createdAt: string;
  isSample?: boolean;
}

export interface ContractRecord extends ContractSummary {
  fullText: string;
  pages: PageSpan[];
  clauses: ClauseNode[];
  chunks: ChunkNode[];
  warnings: string[];
}

export interface RetrievalHit {
  id: string; // clauseId or chunkId
  heading: string;
  sectionPath: string;
  text: string;
  pageRange: [number, number];
  charSpan: [number, number];
  denseScore: number;
  bm25Score: number;
  rrfScore: number;
  rerankScore?: number;
  finalScore: number;
  denseRank: number | null;
  bm25Rank: number | null;
}

export interface RetrievalBundle {
  mode: 'clause' | 'chunk';
  hits: RetrievalHit[];
  agreement: number; // Jaccard similarity of top-k dense vs bm25
  usedReranker: boolean;
  latencyMs: number;
  topDenseIds: string[];
  topBm25Ids: string[];
}

export interface GateConfig {
  w1: number; // weight for top score s1
  w2: number; // weight for margin (s1 - s2)
  w3: number; // weight for dense/bm25 Jaccard agreement
  tau: number; // minimum composite confidence k
  delta: number; // minimum margin s1 - s2
  useReranker: boolean;
}

export const DEFAULT_GATE_CONFIG: GateConfig = {
  w1: 0.6,
  w2: 0.25,
  w3: 0.15,
  tau: 0.42,
  delta: 0.05,
  useReranker: true,
};

export interface GateResult {
  passed: boolean;
  reasonCode: 'passed' | 'empty_retrieval' | 'low_confidence' | 'ambiguous_margin';
  reason: string;
  confidenceScore: number; // k
  s1: number;
  s2: number;
  margin: number; // s1 - s2
  agreement: number; // a
  topCandidates: RetrievalHit[];
  configUsed: GateConfig;
}

export interface AgentClaim {
  claimId: string;
  topic: LegalTopic;
  clauseId: string;
  quote: string;
  finding: string;
  message?: string;
  riskLevel: RiskLevel;
}

export type AttackType = 'unsupported' | 'miscited' | 'overbroad' | 'missing_exception';
export type RebuttalStance = 'defend' | 'concede' | 'amend';
export type AgentRole = 'drafter' | 'adversarial' | 'drafter_rebuttal' | 'mediator';

export interface Objection {
  claimId: string;
  clauseId: string;
  attackType: AttackType;
  reason: string;
  message?: string;
  counterQuote: string;
  counterEvidenceQuote?: string; // alias for backwards compatibility
  severity: 'minor' | 'major';
  verified?: boolean;
  matchScore?: number;
  charSpan?: [number, number];
}

export interface Rebuttal {
  claimId: string;
  clauseId: string;
  stance: RebuttalStance;
  response: string;
  message?: string;
  rebuttalQuote: string;
  amendedFinding?: string;
  verified?: boolean;
  matchScore?: number;
  charSpan?: [number, number];
}

export interface MediatorVerdict {
  claimId: string;
  topic: LegalTopic;
  clauseId: string;
  status: VerdictStatus;
  riskLevel: RiskLevel;
  finding: string;
  message?: string;
  quote: string;
  rationale: string;
  dissentSummary: string;
  confidence: number;
  matchScore: number;
  fuzzyPass?: boolean;
  unresolvedObjections?: number;
  charSpan?: [number, number];
  pageRange?: [number, number];
  groundedness?: GroundednessResult;
}

export interface VerifierCheckResult {
  agent: AgentRole;
  round?: number;
  attempt: number;
  targetId: string; // claimId
  clauseId: string;
  clauseExists: boolean;
  matchScore: number;
  passed: boolean;
  fuzzyPass?: boolean;
  matchType?: VerifierMatchType;
  criticalTokenIssues?: string[];
  reason: string;
  matchedSpan?: [number, number];
  quote: string;
  groundedness?: GroundednessResult;
}

export interface DebateRoundSummary {
  round: 1 | 2 | 3 | 4;
  role: AgentRole;
  title: string;
  itemCount: number;
  verifiedCount: number;
  failedCount: number;
  retried: boolean;
  status: 'complete' | 'skipped' | 'degraded';
  summary: string;
  latencyMs: number;
}

export interface DebateTurnPayload {
  round: 1 | 2 | 3 | 4;
  role: AgentRole;
  agent: AgentRole; // alias for convenience
  attempt: number;
  output: {
    claims?: AgentClaim[];
    objections?: Objection[];
    rebuttals?: Rebuttal[];
    verdicts?: MediatorVerdict[];
  };
}

export interface VerifierFailureLogEntry {
  timestamp: string;
  contractId: string;
  query: string;
  agent: string;
  claimId: string;
  clauseId: string;
  quote: string;
  matchScore: number;
  reason: string;
  action: 'retry' | 'refused';
}

export type StageId =
  | 'parse'
  | 'segment'
  | 'index'
  | 'retrieve'
  | 'gate'
  | 'agents'
  | 'verify';

export type StageState = 'pending' | 'running' | 'completed' | 'refused' | 'error';

export interface StageStatusEvent {
  stage: StageId;
  state: StageState;
  message?: string;
  latencyMs?: number;
}

export interface GateDecisionLogEntry {
  timestamp: string;
  jobId: string;
  contractId: string;
  contractTitle: string;
  query: string;
  s1: number;
  s2: number;
  a: number;
  k: number;
  tau: number;
  delta: number;
  margin: number;
  passed: boolean;
  reasonCode: GateResult['reasonCode'];
  reason: string;
  topCandidateIds: string[];
}

export type AgentCardId = 'drafter' | 'adversarial' | 'mediator';
export type AgentCardStatus = 'waiting' | 'thinking' | 'speaking' | 'done' | 'error';
export type VerifierTurnStatus = 'unverified' | 'passed' | 'retrying' | 'rejected';

export interface AgentModelMap {
  drafter: string;
  adversarial: string;
  mediator: string;
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costUsd: number;
  costSource: 'provider' | 'catalog' | 'unknown';
}

export interface AgentUsageSummary {
  model: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costUsd: number;
  turns: number;
}

export interface DebateUsageSummary {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costUsd: number;
  byAgent: Record<AgentCardId, AgentUsageSummary>;
}

export interface ModelValidationEntry {
  role: AgentCardId;
  envVar: string;
  model: string;
  exists: boolean;
  error?: string;
  pricing?: {
    promptPerToken: number;
    completionPerToken: number;
  };
}

export interface AgentStatusEvent {
  role: AgentCardId;
  subRole?: AgentRole;
  round: 1 | 2 | 3 | 4;
  status: AgentCardStatus;
  model?: string;
  message?: string;
  attempt?: number;
}

export interface AgentTokenEvent {
  turnId: string;
  round: 1 | 2 | 3 | 4;
  role: AgentRole;
  model?: string;
  attempt: number;
  delta: string;
  done?: boolean;
}

export interface SupportingQuote {
  claimId: string;
  clauseId: string;
  quote: string;
  heading?: string;
  pageRange?: [number, number];
  charSpan?: [number, number];
  matchScore: number;
  fuzzyPass?: boolean;
  groundedness?: GroundednessResult;
}

export interface FinalDebateAnswer {
  plainLanguageAnswer: string;
  verdict: VerdictStatus;
  riskLevel: RiskLevel;
  supportingQuotes: SupportingQuote[];
  dissent: string[];
  verifiedClaimCount: number;
  withdrawnClaimCount: number;
}

export interface DebateTimelineTurn {
  turnId: string;
  round: 1 | 2 | 3 | 4;
  role: AgentRole;
  model?: string;
  attempt: number;
  replyToClaimId?: string;
  message?: string;
  rawText: string;
  status: VerifierTurnStatus;
  withdrawn: boolean;
  claims?: AgentClaim[];
  objections?: Objection[];
  rebuttals?: Rebuttal[];
  verdicts?: MediatorVerdict[];
  checks: VerifierCheckResult[];
  usage?: TokenUsage;
  timestamp: string;
  latencyMs?: number;
}

export interface SavedDebateRecord {
  id: string;
  contractId: string;
  contractTitle: string;
  query: string;
  createdAt: string;
  elapsedMs: number;
  status: 'complete' | 'refused' | 'error' | 'stopped';
  runMode?: RunMode;
  provider: string;
  model: string;
  agentModels?: AgentModelMap;
  usageSummary?: DebateUsageSummary;
  gate: GateResult | null;
  retrieval: RetrievalBundle | null;
  timeline: DebateTimelineTurn[];
  finalAnswer: FinalDebateAnswer | null;
  verifierChecks: VerifierCheckResult[];
  roundSummaries: DebateRoundSummary[];
  errorMessage?: string;
}

export type SSEEventType =
  | 'queue_status'
  | 'stage_status'
  | 'retrieval_result'
  | 'gate_decision'
  | 'agent_status'
  | 'agent_token'
  | 'agent_turn'
  | 'verifier_result'
  | 'debate_round_summary'
  | 'debate_saved'
  | 'final_answer'
  | 'error'
  | 'pipeline_error';

export interface PipelineStreamEvent {
  type: SSEEventType;
  timestamp: string;
  payload: unknown;
}

export interface QueueItem {
  jobId: string;
  contractId: string;
  query: string;
  status: 'pending' | 'processing' | 'complete' | 'refused' | 'error';
  position: number;
  createdAt: string;
}

export interface EvalQueryCase {
  id: string;
  contractId: string;
  split: 'validation' | 'test';
  topic: LegalTopic | 'out_of_scope';
  query: string;
  expectedClauseIds: string[]; // empty means should refuse
}

export interface EvalMethodMetrics {
  label: string;
  hitAt1: number;
  hitAt3: number;
  hitAt5: number;
  mrr: number;
  wrongCitationRate: number; // cited top-1 span with zero overlap with gold span
  verifierFailureRate: number; // reported separately from wrong-citation rate
  trueRefusalRate: number;
  falseRefusalRate: number;
  abstentionF1: number;
  avgLatencyMs: number;
  ciHitAt3: [number, number];
}

export interface CoverageCurvePoint {
  tau: number;
  coverage: number;
  accuracy: number;
  falseRefusalRate: number;
}

export interface AgentBenchmarkEstimate {
  singleCallMs: number | null;
  recommendedTimeoutMs: number;
  estimatedFullEvalSeconds: number | null;
  note: string;
}

export interface EvaluationReport {
  generatedAt: string;
  totalCases: number;
  validationCases: number;
  testCases: number;
  splitRatio: string;
  maxClauseTokens: number;
  maxChunkTokens: number;
  falseRefusalLimit: number;
  retrievalConfig: {
    topK: number;
    rrfK: number;
    rerankerRequired: boolean;
    scoreSource: 'cross_encoder_sigmoid';
  };
  clauseMetrics: EvalMethodMetrics;
  chunkBaselineMetrics: EvalMethodMetrics;
  coverageCurve: CoverageCurvePoint[];
  tunedParams: GateConfig;
  benchmarkEstimate: AgentBenchmarkEstimate;
  perTopicHitAt3: Array<{ topic: string; clauseHit3: number; chunkHit3: number; count: number }>;
  caseResults: Array<{
    caseId: string;
    contractTitle: string;
    split: 'validation' | 'test';
    topic: string;
    query: string;
    expectedClauseIds: string[];
    clauseTopIds: string[];
    clauseHitAt3: boolean;
    clauseWrongCitation: boolean;
    clauseRefused: boolean;
    clauseConfidence: number;
    clauseS1Sigmoid: number;
    clauseS2Sigmoid: number;
    chunkHitAt3: boolean;
    chunkRefused: boolean;
  }>;
}
