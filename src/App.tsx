import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Globe, Lock, ShieldCheck, Upload, X } from 'lucide-react';
import {
  deleteContractById,
  fetchContractById,
  fetchContracts,
  fetchHealth,
  updateRunMode,
  type HealthInfo,
} from './api/client';
import {
  DEFAULT_GATE_CONFIG,
  type ContractRecord,
  type ContractSummary,
  type GateConfig,
  type GateResult,
  type RunMode,
  type StageId,
  type StageStatusEvent,
} from './core/types';
import { ReviewWorkspace } from './components/ReviewWorkspace';
import { AgentsView } from './components/AgentsView';
import { EvaluateView } from './components/EvaluateView';
import {
  PIPELINE_STAGES,
  PipelineGraph3D,
  type PipelineStageStatus,
} from './components/PipelineGraph3D';
import { UploadModal } from './components/UploadModal';

type AppView = 'workspace' | 'agents' | 'pipeline' | 'evaluate';

const STAGE_ORDER: StageId[] = [
  'parse',
  'segment',
  'index',
  'retrieve',
  'gate',
  'agents',
  'verify',
];

function mapStageStateToPipeline(state: StageStatusEvent['state']): PipelineStageStatus {
  switch (state) {
    case 'running':
      return 'running';
    case 'completed':
      return 'completed';
    case 'refused':
      return 'refused';
    case 'error':
      return 'error';
    default:
      return 'idle';
  }
}

export default function App() {
  const [view, setView] = useState<AppView>('workspace');
  const [contracts, setContracts] = useState<ContractSummary[]>([]);
  const [activeContractId, setActiveContractId] = useState<string>('');
  const [activeContract, setActiveContract] = useState<ContractRecord | null>(null);
  const [loadingContract, setLoadingContract] = useState(false);
  const [initialFocusClauseId, setInitialFocusClauseId] = useState<string | null>(null);
  const [initialHighlightSpan, setInitialHighlightSpan] = useState<[number, number] | null>(null);
  const [initialHighlightLabel, setInitialHighlightLabel] = useState<string | null>(null);
  const [gateConfig, setGateConfig] = useState<GateConfig>(DEFAULT_GATE_CONFIG);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [pipelineStageIdx, setPipelineStageIdx] = useState(4);

  // Canonical run-mode state (default Offline Local; requires session confirmation for External API)
  const [runMode, setRunMode] = useState<RunMode>('offline');
  const [externalConfirmed, setExternalConfirmed] = useState(false);
  const [healthInfo, setHealthInfo] = useState<HealthInfo | null>(null);
  const [backendReachable, setBackendReachable] = useState<boolean | null>(null);
  const [confirmExternalOpen, setConfirmExternalOpen] = useState(false);
  const [switchingMode, setSwitchingMode] = useState(false);
  const [modeError, setModeError] = useState<string | null>(null);

  // Real SSE-driven pipeline stage states — ALL start as 'idle' (Pending) with zero hardcoded statuses
  const [stageStateMap, setStageStateMap] = useState<Record<StageId, PipelineStageStatus>>({
    parse: 'idle',
    segment: 'idle',
    index: 'idle',
    retrieve: 'idle',
    gate: 'idle',
    agents: 'idle',
    verify: 'idle',
  });
  const [stageMessages, setStageMessages] = useState<Partial<Record<StageId, string>>>({});

  const loadContracts = useCallback(async () => {
    try {
      const list = await fetchContracts();
      setContracts(list);
      if (list.length > 0) {
        setActiveContractId((prev) => prev || list[0].id);
      }
    } catch (err) {
      console.error('Failed to load contracts:', err);
    }
  }, []);

  const refreshHealth = useCallback(async (): Promise<boolean> => {
    const info = await fetchHealth();
    if (!info) {
      setBackendReachable(false);
      setHealthInfo(null);
      return false;
    }
    setBackendReachable(true);
    setHealthInfo(info);
    setRunMode(info.runMode);
    if (info.externalConfirmed) setExternalConfirmed(true);
    return true;
  }, []);

  const handleSelectRunMode = (target: RunMode) => {
    setModeError(null);
    if (target === runMode) return;
    if (target === 'external') {
      if (!externalConfirmed) {
        setConfirmExternalOpen(true);
        return;
      }
      void applyRunMode('external', true);
    } else {
      void applyRunMode('offline', false);
    }
  };

  const applyRunMode = async (target: RunMode, confirmed: boolean) => {
    setSwitchingMode(true);
    setModeError(null);
    try {
      if (backendReachable === false) {
        setRunMode(target);
        if (target === 'external' && confirmed) {
          setExternalConfirmed(true);
        }
        setConfirmExternalOpen(false);
        return;
      }
      const updated = await updateRunMode({
        runMode: target,
        externalConfirmed: confirmed,
      });
      setBackendReachable(true);
      setHealthInfo(updated);
      setRunMode(updated.runMode);
      if (target === 'external' && confirmed) {
        setExternalConfirmed(true);
      }
      setConfirmExternalOpen(false);
    } catch (err) {
      const msg = (err as Error).message || 'Could not update run mode on the FastAPI backend.';
      // If the backend itself is offline/unreachable, still let the user pick their preferred mode locally for when FastAPI connects.
      if (/unreachable|not reachable|fetch|network|503/i.test(msg)) {
        setBackendReachable(false);
        setRunMode(target);
        if (target === 'external' && confirmed) {
          setExternalConfirmed(true);
        }
        setConfirmExternalOpen(false);
      } else {
        setModeError(msg);
        if (target === 'offline') {
          setConfirmExternalOpen(false);
        }
      }
    } finally {
      setSwitchingMode(false);
    }
  };

  const handleStageEvent = useCallback((evt: StageStatusEvent) => {
    setStageStateMap((prev) => ({
      ...prev,
      [evt.stage]: mapStageStateToPipeline(evt.state),
    }));
    if (evt.message) {
      setStageMessages((prev) => ({ ...prev, [evt.stage]: evt.message }));
    }
    const idx = STAGE_ORDER.indexOf(evt.stage);
    if (idx >= 0 && (evt.state === 'running' || evt.state === 'refused' || evt.state === 'error')) {
      setPipelineStageIdx(idx);
    }
  }, []);

  const handleGateEvent = useCallback((gate: GateResult) => {
    const summary = `k=${gate.confidenceScore.toFixed(3)} (τ=${gate.configUsed.tau.toFixed(2)}) · s₁=${gate.s1.toFixed(3)} s₂=${gate.s2.toFixed(3)} Δ=${gate.margin.toFixed(3)} (δ=${gate.configUsed.delta.toFixed(2)}) a=${gate.agreement.toFixed(2)} — ${gate.reason}`;
    setStageStateMap((prev) => ({
      ...prev,
      gate: gate.passed ? 'completed' : 'refused',
    }));
    setStageMessages((prev) => ({
      ...prev,
      gate: summary,
    }));
  }, []);

  const handleResetQueryStages = useCallback(() => {
    setStageStateMap((prev) => ({
      ...prev,
      retrieve: 'idle',
      gate: 'idle',
      agents: 'idle',
      verify: 'idle',
    }));
    setStageMessages((prev) => ({
      ...prev,
      retrieve: undefined,
      gate: undefined,
      agents: undefined,
      verify: undefined,
    }));
  }, []);

  const pipelineStatuses = useMemo<PipelineStageStatus[]>(
    () => PIPELINE_STAGES.map((s) => stageStateMap[s.id as StageId] ?? 'idle'),
    [stageStateMap],
  );

  useEffect(() => {
    document.documentElement.classList.add('dark');
  }, []);

  useEffect(() => {
    let cancelled = false;
    void refreshHealth().then((reachable) => {
      if (!cancelled && reachable) {
        void loadContracts();
      }
    });
    return () => {
      cancelled = true;
    };
  }, [refreshHealth, loadContracts]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && confirmExternalOpen && !switchingMode) {
        setConfirmExternalOpen(false);
        setModeError(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [confirmExternalOpen, switchingMode]);

  useEffect(() => {
    if (!activeContractId) {
      setActiveContract(null);
      return;
    }
    let cancelled = false;
    setLoadingContract(true);
    fetchContractById(activeContractId)
      .then((record) => {
        if (!cancelled) setActiveContract(record);
      })
      .catch((err) => {
        console.error('Failed to load contract record:', err);
        if (!cancelled) setActiveContract(null);
      })
      .finally(() => {
        if (!cancelled) setLoadingContract(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeContractId]);

  const handleUploaded = (record: ContractRecord) => {
    const summary: ContractSummary = {
      id: record.id,
      title: record.title,
      category: record.category,
      fileName: record.fileName,
      sourceFormat: record.sourceFormat,
      pageCount: record.pageCount,
      clauseCount: record.clauseCount,
      chunkCount: record.chunkCount,
      crossRefCount: record.crossRefCount,
      maxDepth: record.maxDepth,
      warningCount: record.warningCount,
      createdAt: record.createdAt,
      isSample: record.isSample,
    };
    setContracts((prev) => [summary, ...prev]);
    setActiveContractId(record.id);
    setActiveContract(record);
    handleResetQueryStages();
    setView('workspace');
  };

  const handleDeleteContract = async (id: string) => {
    await deleteContractById(id);
    setContracts((prev) => {
      const next = prev.filter((c) => c.id !== id);
      if (activeContractId === id) {
        setActiveContractId(next[0]?.id ?? '');
      }
      return next;
    });
  };

  const handleOpenCitationInWorkspace = (clauseId: string, span?: [number, number], label?: string) => {
    setInitialFocusClauseId(clauseId);
    setInitialHighlightSpan(span ?? null);
    setInitialHighlightLabel(label ?? clauseId);
    setView('workspace');
  };

  const navItems: Array<{ id: AppView; label: string }> = [
    { id: 'workspace', label: 'Workspace' },
    { id: 'agents', label: 'Agents' },
    { id: 'pipeline', label: 'Pipeline' },
    { id: 'evaluate', label: 'Evaluate' },
  ];

  return (
    <div className="min-h-screen flex flex-col bg-cg-bg text-cg-text">
      <header className="sticky top-0 z-30 h-[64px] border-b border-cg-border bg-cg-surface/95 px-4 sm:px-6 lg:px-8 flex items-center justify-between gap-4">
        <button
          type="button"
          onClick={() => setView('workspace')}
          className="flex items-center gap-2.5 text-lg font-semibold font-display tracking-tight text-cg-text whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cg-accent rounded-md px-1"
        >
          <ShieldCheck className="w-5 h-5 text-cg-accent" aria-hidden="true" />
          <span>ClauseGuard</span>
        </button>

        <nav className="flex items-center gap-4 sm:gap-7" aria-label="Primary navigation">
          {navItems.map((item) => {
            const active = view === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setView(item.id)}
                className={`text-sm font-medium whitespace-nowrap shrink-0 py-1.5 border-b-2 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cg-accent ${
                  active
                    ? 'border-cg-accent text-cg-text'
                    : 'border-transparent text-cg-muted hover:text-cg-text'
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </nav>

        <div className="flex items-center gap-2.5 shrink-0">
          <div
            role="group"
            aria-label="Run mode based on file confidentiality"
            data-testid="run-mode-switcher"
            className="inline-flex items-center p-0.5 rounded-lg border border-cg-border bg-cg-bg shrink-0"
          >
            <button
              type="button"
              data-testid="run-mode-offline-btn"
              aria-pressed={runMode === 'offline'}
              disabled={switchingMode}
              onClick={() => handleSelectRunMode('offline')}
              title="Confidential files: keep contract text on this machine using local Ollama"
              className={`px-2.5 py-1 rounded-md text-[11px] font-mono font-semibold flex items-center gap-1.5 whitespace-nowrap cursor-pointer transition-colors disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cg-grounded ${
                runMode === 'offline'
                  ? 'bg-cg-grounded/15 text-cg-grounded border border-cg-grounded/50'
                  : 'text-cg-muted border border-transparent hover:text-cg-text'
              }`}
            >
              <Lock className="w-3 h-3 shrink-0" aria-hidden="true" />
              <span className="hidden md:inline">Offline Local</span>
              <span className="md:hidden">Offline</span>
            </button>
            <button
              type="button"
              data-testid="run-mode-external-btn"
              aria-pressed={runMode === 'external'}
              disabled={switchingMode}
              onClick={() => handleSelectRunMode('external')}
              title="Standard / non-confidential files: run online 3-agent debate (OpenRouter / Gemini)"
              className={`px-2.5 py-1 rounded-md text-[11px] font-mono font-semibold flex items-center gap-1.5 whitespace-nowrap cursor-pointer transition-colors disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cg-disputed ${
                runMode === 'external'
                  ? 'bg-cg-disputed/15 text-cg-disputed border border-cg-disputed/60'
                  : 'text-cg-muted border border-transparent hover:text-cg-text'
              }`}
            >
              <Globe className="w-3 h-3 shrink-0" aria-hidden="true" />
              <span className="hidden md:inline">Online 3-Agent</span>
              <span className="md:hidden">Online</span>
            </button>
          </div>
          <span data-testid="run-mode-badge" className="sr-only">
            {runMode === 'offline' ? 'OFFLINE LOCAL' : 'EXTERNAL API'}
          </span>

          <button
            type="button"
            onClick={() => setUploadOpen(true)}
            className="px-4 py-2 rounded-lg bg-cg-accent text-cg-bg text-xs font-semibold hover:bg-cg-accent-hover transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer cg-gold-glow focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-cg-surface focus-visible:ring-cg-accent"
          >
            <Upload className="w-3.5 h-3.5" aria-hidden="true" />
            <span className="hidden sm:inline">Upload Contract</span>
          </button>
        </div>
      </header>

      {backendReachable === false && (
        <div
          data-testid="backend-unreachable-banner"
          className="border-b border-cg-disputed/40 bg-cg-disputed/10 px-4 sm:px-6 lg:px-8 py-2 text-xs text-cg-text/95 flex flex-wrap items-center justify-between gap-2"
        >
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-3.5 h-3.5 text-cg-disputed shrink-0" aria-hidden="true" />
            <span>
              FastAPI backend is unreachable on <span className="font-mono">/api</span>. Start it locally with{' '}
              <span className="font-mono">./scripts/setup_offline.sh &amp;&amp; docker compose up -d</span> or{' '}
              <span className="font-mono">uvicorn app.main:app --port 8000</span>.
            </span>
          </div>
          <button
            type="button"
            onClick={() => {
              void refreshHealth().then((reachable) => {
                if (reachable) void loadContracts();
              });
            }}
            className="px-2.5 py-1 rounded border border-cg-border bg-cg-surface text-[11px] font-medium hover:border-cg-accent cursor-pointer"
          >
            Retry
          </button>
        </div>
      )}

      {healthInfo?.previewFallback && (
        <div
          data-testid="cloud-preview-banner"
          className="border-b border-cg-disputed/40 bg-cg-disputed/10 px-4 sm:px-6 lg:px-8 py-2 text-xs text-cg-text/95 flex flex-wrap items-center justify-between gap-2"
        >
          <div className="flex items-center gap-2">
            <Globe className="w-3.5 h-3.5 text-cg-disputed shrink-0" aria-hidden="true" />
            <span>
              <span className="font-semibold text-cg-disputed">Cloud Preview (Online 3-Agent Only):</span>{' '}
              Uploads and debates run live via <span className="font-mono">{healthInfo.provider}</span> (
              {healthInfo.agentModels &&
              new Set([
                healthInfo.agentModels.drafter,
                healthInfo.agentModels.adversarial,
                healthInfo.agentModels.mediator,
              ]).size > 1
                ? `${healthInfo.agentModels.drafter} · ${healthInfo.agentModels.adversarial} · ${healthInfo.agentModels.mediator}`
                : healthInfo.model}
              ) — do <span className="font-semibold">not</span> upload confidential contracts here. For Offline Local (Ollama + ChromaDB), run locally with Docker/FastAPI.
            </span>
          </div>
        </div>
      )}

      {modeError && !confirmExternalOpen && (
        <div
          role="alert"
          data-testid="mode-error-banner"
          className="border-b border-cg-refused/40 bg-cg-refused/10 px-4 sm:px-6 lg:px-8 py-2 text-xs text-cg-refused flex items-center justify-between gap-2"
        >
          <span>{modeError}</span>
          <button
            type="button"
            aria-label="Dismiss mode error"
            onClick={() => setModeError(null)}
            className="p-0.5 rounded hover:bg-cg-refused/20 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        </div>
      )}

      <main className="flex-1">
        {view === 'workspace' && (
          <ReviewWorkspace
            contracts={contracts}
            activeContract={activeContract}
            loadingContract={loadingContract}
            onSelectContract={(id) => setActiveContractId(id)}
            onDeleteContract={handleDeleteContract}
            gateConfig={gateConfig}
            onChangeGateConfig={setGateConfig}
            initialFocusClauseId={initialFocusClauseId}
            initialHighlightSpan={initialHighlightSpan}
            initialHighlightLabel={initialHighlightLabel}
            onClearInitialFocus={() => {
              setInitialFocusClauseId(null);
              setInitialHighlightSpan(null);
              setInitialHighlightLabel(null);
            }}
            onOpenUpload={() => setUploadOpen(true)}
            onStageEvent={handleStageEvent}
            onGateEvent={handleGateEvent}
            onResetQueryStages={handleResetQueryStages}
          />
        )}

        {view === 'agents' && (
          <AgentsView
            contracts={contracts}
            activeContract={activeContract}
            loadingContract={loadingContract}
            onSelectContract={(id) => setActiveContractId(id)}
            gateConfig={gateConfig}
            onOpenUpload={() => setUploadOpen(true)}
            onStageEvent={handleStageEvent}
            onGateEvent={handleGateEvent}
            onResetQueryStages={handleResetQueryStages}
            onOpenCitationInWorkspace={handleOpenCitationInWorkspace}
            runMode={runMode}
            externalConfirmed={externalConfirmed}
            healthInfo={healthInfo}
            onRequestRunModeChange={handleSelectRunMode}
          />
        )}

        {view === 'pipeline' && (
          <section className="max-w-[1400px] mx-auto px-4 sm:px-6 lg:px-8 py-6 space-y-5">
            <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 border-b border-cg-border pb-5">
              <div>
                <h1 className="text-2xl font-semibold font-display text-cg-text text-balance">
                  Seven-Stage Verification Pipeline
                </h1>
                <p className="text-sm text-cg-muted mt-1.5 max-w-2xl leading-relaxed">
                  Stage states update live from real backend SSE events during upload, retrieval, gating, multi-agent debate, and quote verification. Before running an upload or query, every stage displays Pending.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-4 text-xs text-cg-muted shrink-0">
                <span className="flex items-center gap-1.5">
                  <span className="inline-block w-2.5 h-2.5 rounded-full bg-cg-grounded" aria-hidden="true" />
                  Completed
                </span>
                <span className="flex items-center gap-1.5">
                  <span className="inline-block w-2.5 h-2.5 rounded-full bg-cg-disputed" aria-hidden="true" />
                  Running
                </span>
                <span className="flex items-center gap-1.5">
                  <span className="inline-block w-2.5 h-2.5 rounded-full bg-cg-refused" aria-hidden="true" />
                  Refused / Error
                </span>
                <span className="flex items-center gap-1.5">
                  <span className="inline-block w-2.5 h-2.5 rounded-full bg-cg-muted/60" aria-hidden="true" />
                  Pending
                </span>
              </div>
            </div>

            <PipelineGraph3D
              isDark={true}
              activeStageIndex={pipelineStageIdx}
              onSelectStage={setPipelineStageIdx}
              stageStatuses={pipelineStatuses}
              stageMessages={stageMessages}
            />
          </section>
        )}

        {view === 'evaluate' && (
          <EvaluateView
            gateConfig={gateConfig}
            onApplyTunedConfig={(cfg) => setGateConfig(cfg)}
          />
        )}
      </main>

      <UploadModal
        isOpen={uploadOpen}
        onClose={() => setUploadOpen(false)}
        onUploaded={handleUploaded}
        onStageEvent={handleStageEvent}
      />

      {confirmExternalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 px-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="external-mode-modal-title"
          data-testid="external-mode-confirm-modal"
        >
          <div className="w-full max-w-md rounded-2xl border border-cg-disputed/60 bg-cg-surface p-6 space-y-4 cg-shadow">
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-xl border border-cg-disputed/50 bg-cg-disputed/15 flex items-center justify-center shrink-0">
                <AlertTriangle className="w-5 h-5 text-cg-disputed" aria-hidden="true" />
              </div>
              <div className="space-y-1">
                <h2
                  id="external-mode-modal-title"
                  className="text-base font-semibold font-display text-cg-text"
                >
                  Switch to Online 3-Agent Debate?
                </h2>
                <p className="text-xs text-cg-muted leading-relaxed">
                  Use this mode only for <span className="font-semibold text-cg-text">non-confidential files</span>. Contract text will be sent to a third-party provider (OpenRouter or Gemini) — it is{' '}
                  <span className="font-semibold text-cg-disputed">NOT offline</span>. For confidential contracts, keep <span className="font-semibold text-cg-grounded">Offline Local</span> selected.
                </p>
                {backendReachable === false && (
                  <p className="text-[11px] text-cg-muted/90 pt-1">
                    FastAPI is not connected in this preview, so this preference will apply automatically once the backend is running locally.
                  </p>
                )}
              </div>
            </div>

            {modeError && (
              <div className="rounded-lg border border-cg-refused/50 bg-cg-refused/10 px-3 py-2 text-xs text-cg-refused">
                {modeError}
              </div>
            )}

            <div className="flex items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                disabled={switchingMode}
                onClick={() => {
                  setConfirmExternalOpen(false);
                  setModeError(null);
                }}
                className="px-4 py-2 rounded-lg border border-cg-border bg-cg-bg text-xs font-medium text-cg-text hover:border-cg-accent cursor-pointer"
              >
                Keep Offline Local
              </button>
              <button
                type="button"
                data-testid="external-mode-confirm-btn"
                disabled={switchingMode}
                onClick={() => void applyRunMode('external', true)}
                className="px-4 py-2 rounded-lg bg-cg-disputed text-cg-bg text-xs font-semibold hover:opacity-90 cursor-pointer disabled:opacity-60"
              >
                {switchingMode ? 'Switching…' : 'Use Online 3-Agent'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
