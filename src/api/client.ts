import type {
  ContractRecord,
  ContractSummary,
  EvaluationReport,
  GateConfig,
  GateDecisionLogEntry,
  GateResult,
  PipelineStreamEvent,
  QueueItem,
  RetrievalBundle,
  RunMode,
  SavedDebateRecord,
  SSEEventType,
  StageStatusEvent,
  VerifierFailureLogEntry,
} from '../core/types';
import {
  adaptContractRecord,
  adaptContractSummary,
  adaptGateLog,
  adaptGateResult,
  adaptHealthResponse,
  adaptQueueItem,
  adaptRetrievalBundle,
  adaptSavedDebate,
  adaptSSEEvent,
  adaptVerifierLog,
  deepSnakeToCamel,
  gateConfigToSnake,
  type AdaptedHealthInfo,
  type RawHealthResponse,
} from './adapters';

export type ProviderId = 'openrouter' | 'ollama' | 'gemini';
export type HealthInfo = AdaptedHealthInfo;

function resolveApiBase(): string {
  const configured = (import.meta.env.VITE_API_BASE_URL || '/api').trim().replace(/\/$/, '');
  if (!configured || configured.startsWith('/')) {
    return configured || '/api';
  }
  if (typeof window !== 'undefined') {
    try {
      const target = new URL(configured);
      // Avoid direct cross-origin browser calls to localhost:8000 / 127.0.0.1:8000
      // (which trigger CORS/mixed-content errors); route through the same-origin /api proxy.
      if (target.origin !== window.location.origin) {
        return '/api';
      }
    } catch {
      return '/api';
    }
  }
  return configured;
}

const API_BASE = resolveApiBase();

function apiUrl(path: string): string {
  return `${API_BASE}${path.startsWith('/') ? path : `/${path}`}`;
}

async function readErrorMessage(res: Response, fallback: string): Promise<string> {
  const body = (await res.json().catch(() => ({}))) as { detail?: string; error?: string; message?: string };
  return body.detail ?? body.error ?? body.message ?? fallback;
}

function base64ToBlob(base64: string, mimeType?: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType || 'application/octet-stream' });
}

function buildUploadFormData(payload: {
  title: string;
  category: string;
  fileName: string;
  text?: string;
  fileBase64?: string;
  mimeType?: string;
}): FormData {
  const form = new FormData();
  form.append('title', payload.title);
  form.append('category', payload.category);
  if (payload.fileBase64) {
    form.append('file', base64ToBlob(payload.fileBase64, payload.mimeType), payload.fileName);
  } else {
    const blob = new Blob([payload.text ?? ''], { type: payload.mimeType || 'text/plain' });
    form.append('file', blob, payload.fileName || 'contract.txt');
  }
  return form;
}

export async function fetchHealth(): Promise<HealthInfo | null> {
  try {
    const res = await fetch(apiUrl('/health'));
    if (!res.ok) return null;
    const raw = (await res.json()) as RawHealthResponse;
    if (
      raw === null ||
      typeof raw !== 'object' ||
      (raw.run_mode === undefined &&
        raw.provider === undefined &&
        raw.fully_offline_ready === undefined)
    ) {
      return null;
    }
    return adaptHealthResponse(raw);
  } catch {
    return null;
  }
}

export async function updateRunMode(params: {
  runMode: RunMode;
  provider?: ProviderId;
  externalConfirmed?: boolean;
}): Promise<HealthInfo> {
  const res = await fetch(apiUrl('/mode'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      run_mode: params.runMode,
      provider: params.provider,
      external_confirmed: Boolean(params.externalConfirmed),
    }),
  });
  if (!res.ok) {
    throw new Error(await readErrorMessage(res, 'Failed to switch run mode.'));
  }
  const raw = (await res.json()) as RawHealthResponse;
  return adaptHealthResponse(raw);
}

export async function fetchContracts(): Promise<ContractSummary[]> {
  const res = await fetch(apiUrl('/contracts'));
  if (!res.ok) {
    throw new Error(await readErrorMessage(res, 'Failed to load contracts.'));
  }
  const data = (await res.json()) as { contracts?: unknown[] };
  return (data.contracts ?? []).map(adaptContractSummary);
}

export async function fetchContractById(id: string): Promise<ContractRecord> {
  const res = await fetch(apiUrl(`/contracts/${encodeURIComponent(id)}`));
  if (!res.ok) {
    throw new Error(await readErrorMessage(res, 'Contract not found.'));
  }
  const data = (await res.json()) as { contract: unknown };
  return adaptContractRecord(data.contract);
}

export async function uploadContractPayload(payload: {
  title: string;
  category: string;
  fileName: string;
  text?: string;
  fileBase64?: string;
  mimeType?: string;
}): Promise<ContractRecord> {
  const res = await fetch(apiUrl('/upload'), {
    method: 'POST',
    body: buildUploadFormData(payload),
  });
  if (!res.ok) {
    throw new Error(await readErrorMessage(res, 'Failed to ingest contract.'));
  }
  const data = (await res.json()) as { contract: unknown };
  return adaptContractRecord(data.contract);
}

async function readSseStream(
  body: ReadableStream<Uint8Array>,
  onFrame: (eventType: SSEEventType | '', dataLine: string) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  const dispatchChunk = (chunk: string) => {
    const trimmedChunk = chunk.trim();
    if (!trimmedChunk) return;
    let eventType: SSEEventType | '' = '';
    const dataParts: string[] = [];
    for (const line of trimmedChunk.split('\n')) {
      if (line.startsWith('event:')) eventType = line.slice(6).trim() as SSEEventType;
      else if (line.startsWith('data:')) dataParts.push(line.slice(5).trimStart());
    }
    const dataLine = dataParts.join('\n').trim();
    if (dataLine) onFrame(eventType, dataLine);
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
    const chunks = buffer.split('\n\n');
    buffer = chunks.pop() ?? '';
    for (const chunk of chunks) {
      dispatchChunk(chunk);
    }
  }
  buffer += decoder.decode().replace(/\r\n/g, '\n');
  if (buffer.trim()) {
    for (const chunk of buffer.split('\n\n')) {
      dispatchChunk(chunk);
    }
  }
}

export async function uploadContractStream(
  payload: {
    title: string;
    category: string;
    fileName: string;
    text?: string;
    fileBase64?: string;
    mimeType?: string;
  },
  onStage?: (evt: StageStatusEvent) => void,
): Promise<ContractRecord> {
  const res = await fetch(apiUrl('/upload/stream'), {
    method: 'POST',
    body: buildUploadFormData(payload),
  });
  if (!res.ok || !res.body) {
    throw new Error(await readErrorMessage(res, 'Failed to start upload stream.'));
  }
  let uploaded: ContractRecord | null = null;
  let indexedContractId: string | null = null;
  let sawIndexCompleted = false;
  let streamError: string | null = null;
  let sawFrameError = false;

  await readSseStream(res.body, (eventType, dataLine) => {
    try {
      const raw = JSON.parse(dataLine) as { type?: SSEEventType; timestamp?: string; payload?: unknown };
      const evt = adaptSSEEvent(
        raw.type || (eventType as SSEEventType) || 'stage_status',
        raw.timestamp || new Date().toISOString(),
        raw.payload,
      );
      if (evt.type === 'stage_status') {
        const st = evt.payload as StageStatusEvent & { contractId?: string };
        if (st.contractId) indexedContractId = st.contractId;
        if (st.stage === 'index' && st.state === 'completed') sawIndexCompleted = true;
        onStage?.(st);
      } else if (evt.type === 'final_answer') {
        const p = evt.payload as { contract?: ContractRecord; contractId?: string };
        if (p.contractId) indexedContractId = p.contractId;
        if (p.contract) uploaded = p.contract;
      } else if (evt.type === 'error' || evt.type === 'pipeline_error') {
        const p = evt.payload as { message?: string };
        streamError = p.message ?? 'Upload failed.';
      }
    } catch {
      sawFrameError = true;
    }
  });

  if (streamError) throw new Error(streamError);
  if (uploaded) return uploaded;
  if (indexedContractId) {
    return fetchContractById(indexedContractId);
  }
  if (!sawIndexCompleted || sawFrameError) {
    return uploadContractPayload(payload);
  }
  throw new Error('Upload stream ended without a contract record.');
}

export async function deleteContractById(id: string): Promise<void> {
  const res = await fetch(apiUrl(`/contracts/${encodeURIComponent(id)}`), { method: 'DELETE' });
  if (!res.ok) {
    throw new Error(await readErrorMessage(res, 'Failed to delete contract.'));
  }
}

export async function fetchSavedDebates(contractId: string): Promise<SavedDebateRecord[]> {
  const res = await fetch(apiUrl(`/contracts/${encodeURIComponent(contractId)}/debates`));
  if (!res.ok) return [];
  const data = (await res.json()) as { debates?: unknown[] };
  return (data.debates ?? []).map(adaptSavedDebate);
}

export async function deleteSavedDebateById(contractId: string, debateId: string): Promise<void> {
  const res = await fetch(
    apiUrl(`/contracts/${encodeURIComponent(contractId)}/debates/${encodeURIComponent(debateId)}`),
    { method: 'DELETE' },
  );
  if (!res.ok) {
    throw new Error(await readErrorMessage(res, 'Failed to delete saved debate.'));
  }
}

export async function compareRetrievalModes(params: {
  contractId: string;
  query: string;
  gateConfig?: Partial<GateConfig>;
}): Promise<{
  query: string;
  contractTitle: string;
  clauseMode: { retrieval: RetrievalBundle; gate: GateResult };
  chunkMode: { retrieval: RetrievalBundle; gate: GateResult };
}> {
  const res = await fetch(apiUrl('/compare'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contract_id: params.contractId,
      query: params.query,
      gate_config: gateConfigToSnake(params.gateConfig),
    }),
  });
  if (!res.ok) {
    throw new Error(await readErrorMessage(res, 'Comparison request failed.'));
  }
  const raw = (await res.json()) as {
    query: string;
    contract_title: string;
    clause_mode: { retrieval: unknown; gate: unknown };
    chunk_mode: { retrieval: unknown; gate: unknown };
  };
  return {
    query: raw.query,
    contractTitle: raw.contract_title,
    clauseMode: {
      retrieval: adaptRetrievalBundle(raw.clause_mode.retrieval),
      gate: adaptGateResult(raw.clause_mode.gate),
    },
    chunkMode: {
      retrieval: adaptRetrievalBundle(raw.chunk_mode.retrieval),
      gate: adaptGateResult(raw.chunk_mode.gate),
    },
  };
}

export async function fetchEvalResults(): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(apiUrl('/eval/results'));
    if (!res.ok) return null;
    return deepSnakeToCamel<Record<string, unknown>>(await res.json());
  } catch {
    return null;
  }
}

export async function runEvaluation(params?: {
  gateConfig?: Partial<GateConfig>;
  reTune?: boolean;
}): Promise<EvaluationReport> {
  const res = await fetch(apiUrl('/evaluate'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      gate_config: gateConfigToSnake(params?.gateConfig),
      re_tune: Boolean(params?.reTune),
    }),
  });
  if (!res.ok) {
    throw new Error(await readErrorMessage(res, 'Evaluation results not found. Run `make eval` first.'));
  }
  const data = (await res.json()) as { report?: unknown };
  return deepSnakeToCamel<EvaluationReport>(data.report ?? data);
}

export async function fetchQueueStatus(): Promise<QueueItem[]> {
  const res = await fetch(apiUrl('/queue'));
  if (!res.ok) return [];
  const data = (await res.json()) as { queue?: unknown[] };
  return (data.queue ?? []).map(adaptQueueItem);
}

export async function fetchVerifierLogs(): Promise<VerifierFailureLogEntry[]> {
  const res = await fetch(apiUrl('/verifier-logs'));
  if (!res.ok) return [];
  const data = (await res.json()) as { logs?: unknown[] };
  return (data.logs ?? []).map(adaptVerifierLog);
}

export async function fetchGateLogs(): Promise<GateDecisionLogEntry[]> {
  const res = await fetch(apiUrl('/gate-logs'));
  if (!res.ok) return [];
  const data = (await res.json()) as { logs?: unknown[] };
  return (data.logs ?? []).map(adaptGateLog);
}

export async function streamContractQuery(params: {
  contractId: string;
  query: string;
  gateConfig: GateConfig;
  topK?: number;
  provider?: ProviderId;
  externalConfirmed?: boolean;
  signal?: AbortSignal;
  onEvent: (event: PipelineStreamEvent) => void;
}): Promise<void> {
  const res = await fetch(apiUrl(`/query/${encodeURIComponent(params.contractId)}/stream`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      query: params.query,
      gate_config: gateConfigToSnake(params.gateConfig),
      top_k: params.topK ?? 5,
      provider: params.provider,
      external_confirmed: Boolean(params.externalConfirmed),
    }),
    signal: params.signal,
  });

  if (!res.ok || !res.body) {
    throw new Error(await readErrorMessage(res, 'Failed to start review stream.'));
  }

  await readSseStream(res.body, (eventType, dataLine) => {
    try {
      const parsed = JSON.parse(dataLine) as {
        type?: SSEEventType;
        timestamp?: string;
        payload?: unknown;
      };
      const adapted = adaptSSEEvent(
        parsed.type || (eventType as SSEEventType),
        parsed.timestamp || new Date().toISOString(),
        parsed.payload,
      );
      params.onEvent(adapted);
    } catch {
      // Ignore partial malformed SSE frame
    }
  });
}
