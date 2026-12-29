/**
 * Typed snake_case <-> camelCase adapter layer between the React UI and the
 * canonical Python FastAPI backend.
 */

import type {
  AgentModelMap,
  ContractRecord,
  ContractSummary,
  DebateRoundSummary,
  DebateUsageSummary,
  FinalDebateAnswer,
  GateConfig,
  GateDecisionLogEntry,
  GateResult,
  GroundednessResult,
  ModelValidationEntry,
  PipelineStreamEvent,
  QueueItem,
  RetrievalBundle,
  RetrievalHit,
  RunMode,
  SavedDebateRecord,
  SSEEventType,
  StageStatusEvent,
  TokenUsage,
  VerifierCheckResult,
  VerifierFailureLogEntry,
} from '../core/types';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function snakeToCamelKey(key: string): string {
  return key.replace(/_([a-z0-9])/g, (_m, ch: string) => ch.toUpperCase());
}

export function camelToSnakeKey(key: string): string {
  return key.replace(/([A-Z])/g, (_m, ch: string) => `_${ch.toLowerCase()}`);
}

export function deepSnakeToCamel<T = unknown>(input: unknown): T {
  if (Array.isArray(input)) {
    return input.map((item) => deepSnakeToCamel(item)) as unknown as T;
  }
  if (isPlainObject(input)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input)) {
      const camel = snakeToCamelKey(k);
      out[camel] = deepSnakeToCamel(v);
    }
    return out as T;
  }
  return input as T;
}

export function deepCamelToSnake<T = unknown>(input: unknown): T {
  if (Array.isArray(input)) {
    return input.map((item) => deepCamelToSnake(item)) as unknown as T;
  }
  if (isPlainObject(input)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input)) {
      out[camelToSnakeKey(k)] = deepCamelToSnake(v);
    }
    return out as T;
  }
  return input as T;
}

export interface RawHealthResponse {
  status: string;
  run_mode?: RunMode;
  provider?: string;
  model?: string;
  agent_models?: AgentModelMap;
  external?: boolean;
  has_api_key?: boolean;
  model_validation?: Array<Record<string, unknown>>;
  secret_model_var_warnings?: string[];
  available_providers?: Array<Record<string, unknown>>;
  contract_count?: number;
  embedding_model?: string;
  reranker_model?: string;
  nli_model?: string;
  hf_offline?: boolean;
  embedder_cached?: boolean;
  reranker_cached?: boolean;
  nli_cached?: boolean;
  ollama_reachable?: boolean;
  ollama_model_pulled?: boolean;
  model_pulled?: boolean;
  ollama_models?: string[];
  ollama_base_url?: string;
  ollama_error?: string;
  network_guard_active?: boolean;
  network_guard_blocked_count?: number;
  fully_offline_ready?: boolean;
  external_confirmed?: boolean;
  preview_fallback?: boolean;
}

export interface AdaptedHealthInfo {
  status: string;
  runMode: RunMode;
  contractCount: number;
  provider: 'ollama' | 'openrouter' | 'gemini';
  model: string;
  agentModels?: AgentModelMap;
  external: boolean;
  hasApiKey: boolean;
  modelValidation: ModelValidationEntry[];
  secretModelVarWarnings: string[];
  availableProviders: Array<{
    id: 'ollama' | 'openrouter' | 'gemini';
    model: string;
    agentModels?: AgentModelMap;
    external: boolean;
    configured: boolean;
  }>;
  embedderCached: boolean;
  rerankerCached: boolean;
  nliCached: boolean;
  ollamaReachable: boolean;
  modelPulled: boolean;
  ollamaModels: string[];
  ollamaBaseUrl?: string;
  ollamaError?: string;
  networkGuardActive: boolean;
  networkGuardBlockedCount: number;
  fullyOfflineReady: boolean;
  externalConfirmed: boolean;
  previewFallback?: boolean;
}

export function adaptHealthResponse(raw: RawHealthResponse): AdaptedHealthInfo {
  const c = deepSnakeToCamel<Record<string, unknown>>(raw);
  const runMode: RunMode = c.runMode === 'external' ? 'external' : 'offline';
  const rawProvider = String(c.provider ?? 'ollama');
  const provider: 'ollama' | 'openrouter' | 'gemini' =
    rawProvider === 'openrouter' || rawProvider === 'gemini' ? rawProvider : 'ollama';

  return {
    status: String(c.status ?? 'ok'),
    runMode,
    contractCount: Number(c.contractCount ?? 0),
    provider,
    model: String(c.model ?? ''),
    agentModels: c.agentModels as AgentModelMap | undefined,
    external: Boolean(c.external),
    hasApiKey: Boolean(c.hasApiKey),
    modelValidation: (c.modelValidation as ModelValidationEntry[]) ?? [],
    secretModelVarWarnings: (c.secretModelVarWarnings as string[]) ?? [],
    availableProviders:
      (c.availableProviders as AdaptedHealthInfo['availableProviders']) ?? [],
    embedderCached: Boolean(c.embedderCached),
    rerankerCached: Boolean(c.rerankerCached),
    nliCached: Boolean(c.nliCached),
    ollamaReachable: Boolean(c.ollamaReachable),
    modelPulled: Boolean(c.modelPulled ?? c.ollamaModelPulled),
    ollamaModels: (c.ollamaModels as string[]) ?? [],
    ollamaBaseUrl: c.ollamaBaseUrl ? String(c.ollamaBaseUrl) : undefined,
    ollamaError: c.ollamaError ? String(c.ollamaError) : undefined,
    networkGuardActive: Boolean(c.networkGuardActive),
    networkGuardBlockedCount: Number(c.networkGuardBlockedCount ?? 0),
    fullyOfflineReady: Boolean(c.fullyOfflineReady),
    externalConfirmed: Boolean(c.externalConfirmed),
    previewFallback: Boolean(c.previewFallback),
  };
}

export function adaptContractSummary(raw: unknown): ContractSummary {
  return deepSnakeToCamel<ContractSummary>(raw);
}

export function adaptContractRecord(raw: unknown): ContractRecord {
  const rec = deepSnakeToCamel<ContractRecord>(raw);
  return {
    ...rec,
    warningCount: rec.warningCount ?? rec.warnings?.length ?? 0,
    warnings: rec.warnings ?? [],
    clauses: rec.clauses ?? [],
    chunks: rec.chunks ?? [],
    pages: rec.pages ?? [],
  };
}

export function adaptRetrievalBundle(raw: unknown): RetrievalBundle {
  const b = deepSnakeToCamel<RetrievalBundle>(raw);
  return {
    ...b,
    hits: (b.hits ?? []) as RetrievalHit[],
    topDenseIds: b.topDenseIds ?? [],
    topBm25Ids: b.topBm25Ids ?? [],
  };
}

export function adaptGateResult(raw: unknown): GateResult {
  return deepSnakeToCamel<GateResult>(raw);
}

export function adaptGroundedness(raw: unknown): GroundednessResult | undefined {
  if (!raw || !isPlainObject(raw)) return undefined;
  return deepSnakeToCamel<GroundednessResult>(raw);
}

export function adaptVerifierCheck(raw: unknown): VerifierCheckResult {
  const c = deepSnakeToCamel<VerifierCheckResult>(raw);
  return {
    ...c,
    fuzzyPass: Boolean(c.fuzzyPass),
    criticalTokenIssues: c.criticalTokenIssues ?? [],
  };
}

export function adaptSavedDebate(raw: unknown): SavedDebateRecord {
  const d = deepSnakeToCamel<SavedDebateRecord>(raw);
  return {
    ...d,
    runMode: d.runMode === 'external' ? 'external' : 'offline',
    timeline: (d.timeline ?? []).map((t) => ({
      ...t,
      checks: (t.checks ?? []).map((ch) => adaptVerifierCheck(ch)),
    })),
    verifierChecks: (d.verifierChecks ?? []).map((ch) => adaptVerifierCheck(ch)),
    roundSummaries: (d.roundSummaries ?? []) as DebateRoundSummary[],
    usageSummary: d.usageSummary as DebateUsageSummary | undefined,
    finalAnswer: d.finalAnswer as FinalDebateAnswer | null,
    gate: d.gate ? adaptGateResult(d.gate) : null,
    retrieval: d.retrieval ? adaptRetrievalBundle(d.retrieval) : null,
  };
}

export function adaptGateLog(raw: unknown): GateDecisionLogEntry {
  return deepSnakeToCamel<GateDecisionLogEntry>(raw);
}

export function adaptVerifierLog(raw: unknown): VerifierFailureLogEntry {
  return deepSnakeToCamel<VerifierFailureLogEntry>(raw);
}

export function adaptQueueItem(raw: unknown): QueueItem {
  return deepSnakeToCamel<QueueItem>(raw);
}

export function adaptSSEEvent(rawType: SSEEventType, timestamp: string, rawPayload: unknown): PipelineStreamEvent {
  const p = deepSnakeToCamel<Record<string, unknown>>(rawPayload);
  if (rawType === 'stage_status') {
    return { type: rawType, timestamp, payload: p as unknown as StageStatusEvent };
  }
  if (rawType === 'retrieval_result') {
    return { type: rawType, timestamp, payload: adaptRetrievalBundle(p) };
  }
  if (rawType === 'gate_decision') {
    return { type: rawType, timestamp, payload: adaptGateResult(p) };
  }
  if (rawType === 'agent_turn' && p.usage) {
    p.usage = deepSnakeToCamel<TokenUsage>(p.usage);
  }
  if (rawType === 'verifier_result' && Array.isArray(p.checks)) {
    p.checks = p.checks.map((ch) => adaptVerifierCheck(ch));
  }
  if (rawType === 'final_answer' && p.contract) {
    p.contract = adaptContractRecord(p.contract);
  }
  return { type: rawType, timestamp, payload: p };
}

export function gateConfigToSnake(cfg?: Partial<GateConfig>): Record<string, unknown> | undefined {
  if (!cfg) return undefined;
  return deepCamelToSnake<Record<string, unknown>>(cfg);
}
