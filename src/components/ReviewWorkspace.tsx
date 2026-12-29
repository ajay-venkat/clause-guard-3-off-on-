import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FileSearch,
  Gavel,
  History,
  Loader2,
  MessageSquare,
  RotateCcw,
  Scale,
  Search,
  Send,
  ShieldAlert,
  ShieldCheck,
  SkipForward,
  SlidersHorizontal,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import { fetchVerifierLogs, streamContractQuery } from '../api/client';
import type {
  AgentClaim,
  ClauseNode,
  ContractRecord,
  ContractSummary,
  DebateRoundSummary,
  DebateTurnPayload,
  GateConfig,
  GateResult,
  MediatorVerdict,
  Objection,
  QueueItem,
  Rebuttal,
  RetrievalBundle,
  StageStatusEvent,
  VerifierCheckResult,
  VerifierFailureLogEntry,
} from '../core/types';

interface ReviewWorkspaceProps {
  contracts: ContractSummary[];
  activeContract: ContractRecord | null;
  loadingContract: boolean;
  onSelectContract: (id: string) => void;
  onDeleteContract: (id: string) => Promise<void>;
  gateConfig: GateConfig;
  onChangeGateConfig: (cfg: GateConfig) => void;
  initialFocusClauseId?: string | null;
  initialHighlightSpan?: [number, number] | null;
  initialHighlightLabel?: string | null;
  onClearInitialFocus?: () => void;
  onOpenUpload: () => void;
  onStageEvent?: (evt: StageStatusEvent) => void;
  onGateEvent?: (gate: GateResult) => void;
  onResetQueryStages?: () => void;
}

const PRESET_TOPICS = [
  { label: 'Termination', query: 'What are the termination for cause and convenience rights and early fees?' },
  { label: 'Liability Cap', query: 'What is the aggregate liability cap and any heightened super-cap?' },
  { label: 'Indemnity', query: 'What third-party indemnification obligations and conditions apply?' },
  { label: 'IP Assignment', query: 'Who owns custom deliverables, background IP, and feedback?' },
  { label: 'Non-Compete', query: 'What non-compete or non-solicitation restrictions apply?' },
  { label: 'Governing Law', query: 'Which state governing law and exclusive venue applies?' },
  { label: 'Auto-Renewal', query: 'Does the agreement auto-renew and what notice period opts out?' },
  { label: 'Confidentiality', query: 'How long do confidentiality obligations survive after termination?' },
  { label: 'Test Refusal', query: 'What are the cryptocurrency staking rewards and token vesting schedules?' },
];

export function ReviewWorkspace({
  contracts,
  activeContract,
  loadingContract,
  onSelectContract,
  onDeleteContract,
  gateConfig,
  onChangeGateConfig,
  initialFocusClauseId,
  initialHighlightSpan,
  initialHighlightLabel,
  onClearInitialFocus,
  onOpenUpload,
  onStageEvent,
  onGateEvent,
  onResetQueryStages,
}: ReviewWorkspaceProps) {
  const [treeSearch, setTreeSearch] = useState('');
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(new Set());
  const [selectedClauseId, setSelectedClauseId] = useState<string | null>(null);
  const [highlightSpan, setHighlightSpan] = useState<[number, number] | null>(null);
  const [highlightLabel, setHighlightLabel] = useState<string | null>(null);

  const [queryInput, setQueryInput] = useState('');
  const [isStreaming, setIsStreaming] = useState(false);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [activeQueueItem, setActiveQueueItem] = useState<QueueItem | null>(null);
  const [retrieval, setRetrieval] = useState<RetrievalBundle | null>(null);
  const [gateResult, setGateResult] = useState<GateResult | null>(null);
  const [drafterClaims, setDrafterClaims] = useState<AgentClaim[]>([]);
  const [objections, setObjections] = useState<Objection[]>([]);
  const [rebuttals, setRebuttals] = useState<Rebuttal[]>([]);
  const [verdicts, setVerdicts] = useState<MediatorVerdict[]>([]);
  const [roundSummaries, setRoundSummaries] = useState<DebateRoundSummary[]>([]);
  const [verifierChecks, setVerifierChecks] = useState<VerifierCheckResult[]>([]);
  const [totalLatencyMs, setTotalLatencyMs] = useState<number | null>(null);
  const [rightTab, setRightTab] = useState<'debate' | 'findings' | 'trace'>('debate');
  const [debateRoundFilter, setDebateRoundFilter] = useState<'all' | 1 | 2 | 3 | 4>('all');
  const [mobilePanel, setMobilePanel] = useState<'tree' | 'document' | 'review'>('document');

  const [showGatePopover, setShowGatePopover] = useState(false);
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [showLogsDrawer, setShowLogsDrawer] = useState(false);
  const [verifierLogs, setVerifierLogs] = useState<VerifierFailureLogEntry[]>([]);

  const abortRef = useRef<AbortController | null>(null);
  const highlightElRef = useRef<HTMLElement | null>(null);
  const docContainerRef = useRef<HTMLDivElement | null>(null);

  // Reset review state when switching contracts
  useEffect(() => {
    setCollapsedIds(new Set());
    setRetrieval(null);
    setGateResult(null);
    setDrafterClaims([]);
    setObjections([]);
    setRebuttals([]);
    setVerdicts([]);
    setRoundSummaries([]);
    setVerifierChecks([]);
    setDebateRoundFilter('all');
    setStreamError(null);
    setTotalLatencyMs(null);
    setHighlightSpan(null);
    setHighlightLabel(null);
    if (activeContract?.clauses.length) {
      if (initialFocusClauseId) {
        const target = activeContract.clauses.find((c) => c.clauseId === initialFocusClauseId);
        if (target) {
          setSelectedClauseId(target.clauseId);
          setHighlightSpan(initialHighlightSpan ?? target.charSpan);
          setHighlightLabel(initialHighlightLabel ?? target.clauseId);
          onClearInitialFocus?.();
          return;
        }
      }
      setSelectedClauseId(activeContract.clauses[0].clauseId);
    } else {
      setSelectedClauseId(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeContract?.id, initialFocusClauseId]);

  // Auto-scroll highlighted clause/quote into view
  useEffect(() => {
    if (highlightSpan && highlightElRef.current) {
      highlightElRef.current.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [highlightSpan, selectedClauseId]);

  const toggleCollapse = (clauseId: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(clauseId)) next.delete(clauseId);
      else next.add(clauseId);
      return next;
    });
  };

  const handleSelectClause = (clause: ClauseNode) => {
    setSelectedClauseId(clause.clauseId);
    setHighlightSpan(clause.charSpan);
    setHighlightLabel(`${clause.clauseId} · ${clause.heading}`);
    setMobilePanel('document');
  };

  const handleFocusSpan = (clauseId: string, span?: [number, number], label?: string) => {
    if (!activeContract) return;
    const clause = activeContract.clauses.find((c) => c.clauseId === clauseId);
    const resolvedSpan = span ?? clause?.charSpan ?? null;
    if (!resolvedSpan) return;
    setSelectedClauseId(clauseId);
    setHighlightSpan(resolvedSpan);
    setHighlightLabel(label ?? clauseId);
    setMobilePanel('document');
  };

  const handleJumpCrossRef = (refLabel: string) => {
    if (!activeContract) return;
    const lower = refLabel.toLowerCase();
    const target = activeContract.clauses.find(
      (c) => c.heading.toLowerCase().includes(lower) || c.clauseId.toLowerCase().includes(lower.replace('section ', 'sec-').replace('article ', 'art-')),
    );
    if (target) handleSelectClause(target);
  };

  const handleRunQuery = async (overrideQuery?: string) => {
    const q = (overrideQuery ?? queryInput).trim();
    if (!q || !activeContract) return;

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setQueryInput(q);
    setIsStreaming(true);
    setStreamError(null);
    setRetrieval(null);
    setGateResult(null);
    setDrafterClaims([]);
    setObjections([]);
    setRebuttals([]);
    setVerdicts([]);
    setRoundSummaries([]);
    setVerifierChecks([]);
    setDebateRoundFilter('all');
    setTotalLatencyMs(null);
    setRightTab('debate');
    setMobilePanel('review');
    onResetQueryStages?.();

    try {
      await streamContractQuery({
        contractId: activeContract.id,
        query: q,
        gateConfig,
        topK: 5,
        signal: controller.signal,
        onEvent: (evt) => {
          if (evt.type === 'stage_status') {
            onStageEvent?.(evt.payload as StageStatusEvent);
          } else if (evt.type === 'queue_status') {
            setActiveQueueItem(evt.payload as QueueItem);
          } else if (evt.type === 'retrieval_result') {
            const bundle = evt.payload as RetrievalBundle;
            setRetrieval(bundle);
            if (bundle.hits[0]) {
              handleFocusSpan(bundle.hits[0].id, bundle.hits[0].charSpan, `Top hit: ${bundle.hits[0].id}`);
            }
          } else if (evt.type === 'gate_decision') {
            const gate = evt.payload as GateResult;
            setGateResult(gate);
            onGateEvent?.(gate);
          } else if (evt.type === 'agent_turn') {
            const data = evt.payload as DebateTurnPayload;
            const role = data.role ?? data.agent;
            if (role === 'drafter') {
              setDrafterClaims(data.output.claims ?? []);
            } else if (role === 'adversarial') {
              setObjections(data.output.objections ?? []);
            } else if (role === 'drafter_rebuttal') {
              setRebuttals(data.output.rebuttals ?? []);
            } else if (role === 'mediator') {
              const vList = data.output.verdicts ?? [];
              setVerdicts(vList);
              if (vList[0]?.charSpan) {
                handleFocusSpan(vList[0].clauseId, vList[0].charSpan, `Verified: ${vList[0].clauseId}`);
              }
            }
          } else if (evt.type === 'verifier_result') {
            const data = evt.payload as { checks: VerifierCheckResult[] };
            setVerifierChecks((prev) => [...prev, ...(data.checks ?? [])]);
          } else if (evt.type === 'debate_round_summary') {
            const summary = evt.payload as DebateRoundSummary;
            setRoundSummaries((prev) => {
              const without = prev.filter((s) => s.round !== summary.round);
              return [...without, summary].sort((a, b) => a.round - b.round);
            });
          } else if (evt.type === 'final_answer') {
            const data = evt.payload as {
              totalLatencyMs?: number;
              verdicts?: MediatorVerdict[];
              rebuttals?: Rebuttal[];
              roundSummaries?: DebateRoundSummary[];
            };
            if (typeof data.totalLatencyMs === 'number') setTotalLatencyMs(data.totalLatencyMs);
            if (Array.isArray(data.verdicts)) setVerdicts(data.verdicts);
            if (Array.isArray(data.rebuttals)) setRebuttals(data.rebuttals);
            if (Array.isArray(data.roundSummaries)) setRoundSummaries(data.roundSummaries);
          } else if (evt.type === 'error' || evt.type === 'pipeline_error') {
            const err = evt.payload as { message?: string };
            setStreamError(err.message ?? 'Multi-agent pipeline failed.');
          }
        },
      });
    } catch (err) {
      if ((err as Error).name !== 'AbortError') {
        setStreamError((err as Error).message);
      }
    } finally {
      setIsStreaming(false);
    }
  };

  const handleOpenLogs = async () => {
    setShowLogsDrawer(true);
    const logs = await fetchVerifierLogs();
    setVerifierLogs(logs);
  };

  const handleConfirmDelete = async () => {
    if (!activeContract) return;
    setDeleting(true);
    try {
      await onDeleteContract(activeContract.id);
      setShowDeleteModal(false);
    } finally {
      setDeleting(false);
    }
  };

  // Build visible hierarchical clause list
  const visibleClauses = useMemo(() => {
    if (!activeContract) return [];
    const q = treeSearch.trim().toLowerCase();
    const byId = new Map(activeContract.clauses.map((c) => [c.clauseId, c]));

    const getDepth = (c: ClauseNode): number => {
      let d = 0;
      let cur = c.parentId ? byId.get(c.parentId) : undefined;
      while (cur && d < 5) {
        d += 1;
        cur = cur.parentId ? byId.get(cur.parentId) : undefined;
      }
      return d;
    };

    const isHiddenByCollapse = (c: ClauseNode): boolean => {
      if (q) return false;
      let parentId = c.parentId;
      while (parentId) {
        if (collapsedIds.has(parentId)) return true;
        parentId = byId.get(parentId)?.parentId ?? null;
      }
      return false;
    };

    return activeContract.clauses
      .filter((c) => {
        if (q) {
          return (
            c.heading.toLowerCase().includes(q) ||
            c.clauseId.toLowerCase().includes(q) ||
            c.text.toLowerCase().includes(q)
          );
        }
        return !isHiddenByCollapse(c);
      })
      .map((c) => ({ clause: c, depth: getDepth(c) }));
  }, [activeContract, treeSearch, collapsedIds]);

  const activeClause = useMemo(
    () => activeContract?.clauses.find((c) => c.clauseId === selectedClauseId) ?? null,
    [activeContract, selectedClauseId],
  );

  // Helper to render contract page text with highlighted span
  const renderHighlightedPage = (pageText: string, pageStart: number, pageEnd: number) => {
    if (!highlightSpan) return pageText;
    const [hStart, hEnd] = highlightSpan;
    if (hEnd <= pageStart || hStart >= pageEnd) return pageText;

    const relStart = Math.max(0, hStart - pageStart);
    const relEnd = Math.min(pageText.length, hEnd - pageStart);
    if (relEnd <= relStart) return pageText;

    return (
      <>
        {pageText.slice(0, relStart)}
        <mark
          ref={highlightElRef}
          className="bg-[#D4AF6A]/22 text-[#F4F1EA] rounded px-0.5 py-0.5 outline outline-1 outline-[#D4AF6A]/65"
        >
          {pageText.slice(relStart, relEnd)}
        </mark>
        {pageText.slice(relEnd)}
      </>
    );
  };

  if (contracts.length === 0) {
    return (
      <div className="max-w-2xl mx-auto px-6 py-24 text-center space-y-4">
        <FileSearch className="w-10 h-10 text-[#A7AFC0] mx-auto" />
        <h2 className="text-xl font-bold font-display">No Contracts Loaded</h2>
        <p className="text-sm text-slate-600 dark:text-[#A7AFC0]">
          Upload a text-based PDF, DOCX, or TXT agreement to inspect its clause hierarchy and run verified multi-agent review.
        </p>
        <button
          type="button"
          onClick={onOpenUpload}
          className="px-5 py-2.5 rounded-lg bg-[#D4AF6A] text-[#0B0F1A] font-semibold text-sm font-medium hover:bg-[#E0BE7D] transition-colors cursor-pointer"
        >
          Upload First Contract
        </button>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-[calc(100vh-61px)] min-h-[600px]">
      {/* Contextual Workspace Toolbar */}
      <div className="shrink-0 px-4 sm:px-6 py-2.5 border-b border-slate-200 dark:border-[#2A3448] bg-white dark:bg-[#0B0F1A] flex flex-wrap items-center justify-between gap-3 relative z-20">
        <div className="flex items-center gap-3 min-w-0">
          <label className="sr-only" htmlFor="workspace-contract-select">
            Select contract
          </label>
          <select
            id="workspace-contract-select"
            value={activeContract?.id ?? ''}
            onChange={(e) => onSelectContract(e.target.value)}
            className="max-w-[260px] px-3 py-1.5 text-sm font-medium rounded-lg border border-slate-300 dark:border-[#2A3448] bg-slate-50 dark:bg-[#121826] text-slate-900 dark:text-[#F4F1EA] truncate"
          >
            {contracts.map((c) => (
              <option key={c.id} value={c.id}>
                {c.title}
              </option>
            ))}
          </select>

          {activeContract && (
            <div className="hidden md:flex items-center gap-2 text-xs text-[#A7AFC0] dark:text-[#A7AFC0] font-mono tabular-nums">
              <span>{activeContract.pageCount} pages</span>
              <span aria-hidden="true">·</span>
              <span>{activeContract.clauseCount} clauses</span>
              <span aria-hidden="true">·</span>
              <span>depth {activeContract.maxDepth}</span>
              <span aria-hidden="true">·</span>
              <span>{activeContract.crossRefCount} refs</span>
            </div>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {activeQueueItem && (
            <span className="hidden sm:inline-block text-xs font-mono text-[#A7AFC0] dark:text-[#A7AFC0] tabular-nums mr-1">
              Queue: {activeQueueItem.status}
            </span>
          )}

          {/* Confidence Gate settings popover button */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setShowGatePopover((v) => !v)}
              className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-[#2A3448] text-xs font-medium hover:bg-slate-100 dark:hover:bg-[#1A2233] transition-colors flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
              Gate (τ {gateConfig.tau.toFixed(2)})
            </button>

            {showGatePopover && (
              <div className="absolute right-0 mt-2 w-72 rounded-xl border border-slate-200 dark:border-[#2A3448] bg-white dark:bg-[#121826] shadow-xl p-4 space-y-3.5 z-40">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold font-display">Confidence Gate Controls</span>
                  <button
                    type="button"
                    onClick={() => setShowGatePopover(false)}
                    aria-label="Close gate controls"
                    className="text-[#A7AFC0] hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
                <p className="text-[11px] font-mono text-[#A7AFC0]">
                  k = w₁·s₁ + w₂·(s₁−s₂) + w₃·a
                </p>

                {[
                  { key: 'tau' as const, label: 'Min Confidence τ', min: 0.1, max: 0.75, step: 0.01 },
                  { key: 'delta' as const, label: 'Min Margin δ', min: 0.0, max: 0.25, step: 0.01 },
                  { key: 'w1' as const, label: 'Score Weight w₁', min: 0.1, max: 0.9, step: 0.05 },
                  { key: 'w2' as const, label: 'Margin Weight w₂', min: 0.0, max: 0.6, step: 0.05 },
                  { key: 'w3' as const, label: 'Agreement Weight w₃', min: 0.0, max: 0.6, step: 0.05 },
                ].map((ctrl) => (
                  <label key={ctrl.key} className="block space-y-1">
                    <div className="flex justify-between text-[11px]">
                      <span className="text-slate-600 dark:text-[#D5DAE5]">{ctrl.label}</span>
                      <span className="font-mono tabular-nums font-medium">{gateConfig[ctrl.key].toFixed(2)}</span>
                    </div>
                    <input
                      type="range"
                      min={ctrl.min}
                      max={ctrl.max}
                      step={ctrl.step}
                      value={gateConfig[ctrl.key]}
                      onChange={(e) =>
                        onChangeGateConfig({
                          ...gateConfig,
                          [ctrl.key]: Number(e.target.value),
                        })
                      }
                      className="w-full accent-[#D4AF6A]"
                    />
                  </label>
                ))}

                <div className="flex items-center justify-between pt-2 border-t border-slate-200 dark:border-[#2A3448]">
                  <span className="text-[11px] text-[#A7AFC0] dark:text-[#A7AFC0]">Cross-encoder sigmoid (s₁, s₂)</span>
                  <span className="text-[11px] font-mono text-[#D4AF6A]">Required</span>
                </div>
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={handleOpenLogs}
            className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-[#2A3448] text-xs font-medium hover:bg-slate-100 dark:hover:bg-[#1A2233] transition-colors flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
          >
            <History className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Verifier Log</span>
          </button>

          <button
            type="button"
            onClick={() => setShowDeleteModal(true)}
            aria-label={`Delete ${activeContract?.title ?? 'contract'}`}
            className="p-1.5 rounded-lg border border-slate-300 dark:border-[#2A3448] text-[#A7AFC0] hover:text-rose-600 dark:hover:text-[#E5636B] hover:border-[#E5636B]/45 transition-colors cursor-pointer"
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Mobile Panel Switcher */}
      <div className="lg:hidden flex items-center gap-1 p-1.5 border-b border-slate-200 dark:border-[#2A3448] bg-slate-100 dark:bg-[#0B0F1A]">
        {(['tree', 'document', 'review'] as const).map((tab) => (
          <button
            key={tab}
            type="button"
            onClick={() => setMobilePanel(tab)}
            className={`flex-1 py-1.5 text-xs font-medium rounded-md capitalize transition-colors ${
              mobilePanel === tab
                ? 'bg-white dark:bg-[#1A2233] text-slate-900 dark:text-[#F4F1EA] shadow-sm'
                : 'text-slate-600 dark:text-[#A7AFC0]'
            }`}
          >
            {tab === 'tree' ? 'Clause Tree' : tab === 'document' ? 'Document' : 'Review'}
          </button>
        ))}
      </div>

      {/* Main 3-Panel Split */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        {/* LEFT PANEL: Hierarchical Clause Tree */}
        <aside
          className={`${
            mobilePanel === 'tree' ? 'flex' : 'hidden'
          } lg:flex flex-col w-full lg:w-[272px] shrink-0 border-r border-slate-200 dark:border-[#2A3448] bg-white dark:bg-[#0B0F1A]`}
        >
          <div className="p-3 border-b border-slate-200 dark:border-[#2A3448]">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-[#A7AFC0] absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={treeSearch}
                onChange={(e) => setTreeSearch(e.target.value)}
                placeholder="Filter clauses or terms..."
                aria-label="Filter clauses"
                className="w-full pl-8 pr-3 py-1.5 text-xs rounded-lg border border-[#2A3448] bg-[#0B0F1A] text-[#F4F1EA] placeholder:text-[#A7AFC0]/70 focus:outline-none focus:ring-2 focus:ring-[#D4AF6A]/60"
              />
            </div>
          </div>

          <div className="flex-1 overflow-y-auto workspace-scroll p-2 space-y-0.5">
            {loadingContract ? (
              <div className="p-4 text-xs text-[#A7AFC0] flex items-center gap-2">
                <Loader2 className="w-3.5 h-3.5 animate-spin" /> Loading clause tree...
              </div>
            ) : visibleClauses.length === 0 ? (
              <div className="p-4 text-xs text-[#A7AFC0]">No clauses match your filter.</div>
            ) : (
              visibleClauses.map(({ clause, depth }) => {
                const hasChildren = clause.childrenIds.length > 0;
                const isCollapsed = collapsedIds.has(clause.clauseId);
                const isSelected = selectedClauseId === clause.clauseId;

                return (
                  <div
                    key={`${clause.clauseId}:${clause.charSpan[0]}`}
                    style={{ paddingLeft: `${depth * 12}px` }}
                    className="flex items-start gap-1"
                  >
                    {hasChildren ? (
                      <button
                        type="button"
                        onClick={() => toggleCollapse(clause.clauseId)}
                        aria-label={isCollapsed ? `Expand ${clause.clauseId}` : `Collapse ${clause.clauseId}`}
                        className="mt-2 p-0.5 text-[#A7AFC0] hover:text-slate-800 dark:hover:text-slate-200 shrink-0 cursor-pointer"
                      >
                        {isCollapsed ? <ChevronRight className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                      </button>
                    ) : (
                      <span className="w-4 shrink-0" />
                    )}
                    <button
                      type="button"
                      onClick={() => handleSelectClause(clause)}
                      className={`flex-1 text-left px-2 py-1.5 rounded-lg text-xs transition-colors cursor-pointer min-w-0 ${
                        isSelected
                          ? 'bg-[#D4AF6A]/14 text-[#F4F1EA] border border-[#D4AF6A]/45 font-medium'
                          : 'text-slate-700 dark:text-[#D5DAE5] hover:bg-slate-100 dark:hover:bg-[#1A2233]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2 font-mono text-[10px] text-[#A7AFC0] dark:text-[#A7AFC0] tabular-nums">
                        <span className="truncate">{clause.clauseId}</span>
                        <span>p.{clause.pageRange[0]}</span>
                      </div>
                      <div className="truncate leading-snug mt-0.5">{clause.heading}</div>
                      {clause.crossRefs.length > 0 && (
                        <div className="text-[10px] text-[#A7AFC0] mt-0.5">
                          {clause.crossRefs.length} cross-ref{clause.crossRefs.length > 1 ? 's' : ''}
                        </div>
                      )}
                    </button>
                  </div>
                );
              })
            )}
          </div>
        </aside>

        {/* CENTER PANEL: Document Viewer */}
        <section
          ref={docContainerRef}
          className={`${
            mobilePanel === 'document' ? 'flex' : 'hidden'
          } lg:flex flex-col flex-1 min-w-0 bg-slate-50 dark:bg-[#0B0F1A]`}
        >
          {/* Active clause context ribbon */}
          <div className="shrink-0 px-6 py-2.5 border-b border-slate-200 dark:border-[#2A3448] bg-white/80 dark:bg-[#0D1422] flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="min-w-0 truncate text-slate-600 dark:text-[#D5DAE5]">
              {highlightLabel ? (
                <span>
                  Highlighted:{' '}
                  <span className="font-mono font-medium text-[#D4AF6A]">{highlightLabel}</span>
                </span>
              ) : (
                <span>{activeClause?.sectionPath ?? 'Full Contract Viewer'}</span>
              )}
            </div>

            {activeClause && activeClause.crossRefs.length > 0 && (
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="text-[#A7AFC0]">Refs:</span>
                {activeClause.crossRefs.slice(0, 3).map((ref) => (
                  <button
                    key={ref}
                    type="button"
                    onClick={() => handleJumpCrossRef(ref)}
                    className="text-[#D4AF6A] hover:underline font-mono text-[11px] cursor-pointer"
                  >
                    {ref}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="flex-1 overflow-y-auto workspace-scroll px-4 sm:px-8 py-6">
            {loadingContract || !activeContract ? (
              <div className="flex items-center justify-center h-full text-sm text-[#A7AFC0] gap-2">
                <Loader2 className="w-4 h-4 animate-spin" /> Loading contract document...
              </div>
            ) : (
              <div className="max-w-3xl mx-auto space-y-6">
                {activeContract.warnings.length > 0 && (
                  <div className="rounded-lg border border-[#E5A93D]/40 bg-[#E5A93D]/12 p-3 text-xs text-amber-800 dark:text-[#F4DFAC] space-y-1">
                    {activeContract.warnings.map((w, i) => (
                      <div key={i} className="flex items-start gap-2">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                        <span>{w}</span>
                      </div>
                    ))}
                  </div>
                )}

                {activeContract.pages.map((page) => (
                  <article
                    key={page.pageNumber}
                    className="rounded-xl border border-slate-200 dark:border-[#2A3448] bg-white dark:bg-[#121826] p-6 sm:p-8 shadow-sm"
                  >
                    <div className="flex items-center justify-between text-[11px] font-mono text-[#A7AFC0] pb-4 mb-5 border-b border-slate-100 dark:border-[#2A3448]/80 tabular-nums">
                      <span>{activeContract.fileName}</span>
                      <span>
                        Page {page.pageNumber} / {activeContract.pageCount} · chars {page.startChar}–{page.endChar}
                      </span>
                    </div>
                    <div className="whitespace-pre-wrap text-[13.5px] leading-[1.75] text-slate-800 dark:text-[#F4F1EA] font-normal">
                      {renderHighlightedPage(page.text, page.startChar, page.endChar)}
                    </div>
                  </article>
                ))}
              </div>
            )}
          </div>
        </section>

        {/* RIGHT PANEL: Query, SSE Trace & Verified Findings */}
        <aside
          className={`${
            mobilePanel === 'review' ? 'flex' : 'hidden'
          } lg:flex flex-col w-full lg:w-[430px] shrink-0 border-l border-slate-200 dark:border-[#2A3448] bg-white dark:bg-[#0B0F1A]`}
        >
          {/* Query Form */}
          <div className="shrink-0 p-4 border-b border-slate-200 dark:border-[#2A3448] space-y-3">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleRunQuery();
              }}
              className="flex gap-2"
            >
              <input
                type="text"
                value={queryInput}
                onChange={(e) => setQueryInput(e.target.value)}
                placeholder="Ask a legal question about this contract..."
                aria-label="Contract review query"
                className="flex-1 px-3 py-2 text-xs rounded-lg border border-slate-300 dark:border-[#2A3448] bg-slate-50 dark:bg-[#0B0F1A] focus:outline-none focus:ring-2 focus:ring-[#D4AF6A]/60"
              />
              <button
                type="submit"
                disabled={isStreaming || !activeContract}
                aria-label="Run contract review query"
                className="px-3.5 py-2 rounded-lg bg-[#D4AF6A] text-[#0B0F1A] font-semibold text-xs font-medium hover:bg-[#E0BE7D] disabled:opacity-60 transition-colors flex items-center gap-1.5 cursor-pointer shrink-0"
              >
                {isStreaming ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
                Review
              </button>
            </form>

            {/* Quick topic queries */}
            <div className="flex flex-wrap gap-1.5">
              {PRESET_TOPICS.map((preset) => (
                <button
                  key={preset.label}
                  type="button"
                  disabled={isStreaming}
                  onClick={() => handleRunQuery(preset.query)}
                  className={`px-2.5 py-1 text-[11px] rounded-md border transition-colors cursor-pointer whitespace-nowrap ${
                    preset.label === 'Test Refusal'
                      ? 'border-[#E5636B]/40 text-[#E5636B] bg-rose-500/5 hover:bg-[#ED787F]/15'
                      : 'border-slate-200 dark:border-[#2A3448] text-slate-600 dark:text-[#D5DAE5] hover:border-[#D4AF6A]/50 hover:text-[#D4AF6A]'
                  }`}
                >
                  {preset.label}
                </button>
              ))}
            </div>

            {/* Debate / Findings / Trace segmented tab */}
            <div className="flex items-center justify-between pt-1 gap-2">
              <div className="inline-flex items-center gap-0.5 p-0.5 rounded-lg bg-slate-100 dark:bg-[#1A2233] border border-slate-200 dark:border-[#2A3448]">
                <button
                  type="button"
                  onClick={() => setRightTab('debate')}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                    rightTab === 'debate'
                      ? 'bg-white dark:bg-[#1A2233] text-slate-900 dark:text-[#F4F1EA] shadow-sm'
                      : 'text-[#A7AFC0] hover:text-slate-900 dark:hover:text-slate-200'
                  }`}
                >
                  Debate ({roundSummaries.length}/4)
                </button>
                <button
                  type="button"
                  onClick={() => setRightTab('findings')}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                    rightTab === 'findings'
                      ? 'bg-white dark:bg-[#1A2233] text-slate-900 dark:text-[#F4F1EA] shadow-sm'
                      : 'text-[#A7AFC0] hover:text-slate-900 dark:hover:text-slate-200'
                  }`}
                >
                  Findings ({verdicts.length})
                </button>
                <button
                  type="button"
                  onClick={() => setRightTab('trace')}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                    rightTab === 'trace'
                      ? 'bg-white dark:bg-[#1A2233] text-slate-900 dark:text-[#F4F1EA] shadow-sm'
                      : 'text-[#A7AFC0] hover:text-slate-900 dark:hover:text-slate-200'
                  }`}
                >
                  Trace ({verifierChecks.length})
                </button>
              </div>
              {totalLatencyMs !== null && (
                <span className="text-[11px] font-mono text-[#A7AFC0] tabular-nums shrink-0">
                  {totalLatencyMs} ms
                </span>
              )}
            </div>
          </div>

          {/* Right Panel Body */}
          <div className="flex-1 overflow-y-auto workspace-scroll p-4 space-y-4">
            {!retrieval && !isStreaming && !streamError && (
              <div className="py-12 text-center space-y-2.5">
                <Scale className="w-8 h-8 text-[#A7AFC0] mx-auto" />
                <div className="text-sm font-medium text-slate-800 dark:text-[#F4F1EA]">
                  Ready for Verified Review
                </div>
                <p className="text-xs text-[#A7AFC0] dark:text-[#A7AFC0] max-w-xs mx-auto leading-relaxed">
                  Choose a topic preset above or ask a custom question. Queries must pass the Confidence Gate before agents execute.
                </p>
              </div>
            )}

            {streamError && (
              <div
                role="alert"
                className="rounded-xl border border-[#E5636B]/40 bg-[#E5636B]/12 p-4 text-xs text-rose-800 dark:text-rose-200 space-y-1.5"
              >
                <div className="font-semibold flex items-center gap-1.5">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  Pipeline Error
                </div>
                <p className="leading-relaxed">{streamError}</p>
              </div>
            )}

            {/* Gate Refusal Card */}
            {gateResult && !gateResult.passed && (
              <div className="rounded-xl border border-rose-500/35 bg-[#E5636B]/12 p-4 space-y-3">
                <div className="flex items-start gap-2.5">
                  <ShieldAlert className="w-5 h-5 text-[#E5636B] shrink-0 mt-0.5" />
                  <div>
                    <h3 className="text-sm font-semibold text-[#F6B4B8]">
                      Not enough evidence — Query Refused
                    </h3>
                    <p className="text-xs text-[#F6B4B8] mt-1 leading-relaxed">
                      {gateResult.reason}
                    </p>
                  </div>
                </div>

                <div className="grid grid-cols-3 gap-2 pt-2 border-t border-[#E5636B]/28 text-[11px] font-mono tabular-nums">
                  <div>
                    <div className="text-[#E5636B]/85">k / τ</div>
                    <div className="font-semibold">
                      {gateResult.confidenceScore.toFixed(3)} / {gateResult.configUsed.tau.toFixed(2)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[#E5636B]/85">Margin / δ</div>
                    <div className="font-semibold">
                      {gateResult.margin.toFixed(3)} / {gateResult.configUsed.delta.toFixed(2)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[#E5636B]/85">Agree a</div>
                    <div className="font-semibold">{gateResult.agreement.toFixed(2)}</div>
                  </div>
                </div>

                {gateResult.topCandidates.length > 0 && (
                  <div className="space-y-1.5 pt-2 border-t border-[#E5636B]/28">
                    <div className="text-[11px] font-medium text-[#F6B4B8]">
                      Closest retrieved candidates (agents were not run):
                    </div>
                    {gateResult.topCandidates.map((cand) => (
                      <button
                        key={cand.id}
                        type="button"
                        onClick={() => handleFocusSpan(cand.id, cand.charSpan, `Candidate: ${cand.id}`)}
                        className="w-full text-left rounded-lg border border-[#E5636B]/28 bg-white/70 dark:bg-[#121826] p-2.5 hover:border-[#D4AF6A]/60 transition-colors cursor-pointer"
                      >
                        <div className="flex justify-between text-[11px] font-mono tabular-nums">
                          <span className="text-[#D4AF6A] font-medium">{cand.id}</span>
                          <span className="text-[#A7AFC0]">score {cand.finalScore.toFixed(3)}</span>
                        </div>
                        <div className="text-xs text-slate-700 dark:text-[#D5DAE5] truncate mt-0.5">{cand.heading}</div>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Gate Passed Summary */}
            {gateResult && gateResult.passed && (
              <div className="rounded-lg border border-[#3FBF8F]/35 bg-[#3FBF8F]/5 px-3.5 py-2.5 text-xs flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-emerald-800 dark:text-[#3FBF8F] font-medium">
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                  Gate Passed
                </div>
                <div className="font-mono text-[11px] text-slate-600 dark:text-[#A7AFC0] tabular-nums">
                  k={gateResult.confidenceScore.toFixed(3)} · Δ={gateResult.margin.toFixed(3)} · a={gateResult.agreement.toFixed(2)}
                </div>
              </div>
            )}

            {/* Debate Thread / Transcript Tab */}
            {rightTab === 'debate' && (gateResult?.passed || isStreaming || drafterClaims.length > 0) && (
              <div className="space-y-4">
                {/* Round Stepper Filter */}
                <div className="grid grid-cols-5 gap-1 p-1 rounded-lg bg-slate-100 dark:bg-[#1A2233] border border-slate-200 dark:border-[#2A3448]">
                  {(
                    [
                      { key: 'all', label: 'All' },
                      { key: 1, label: 'R1' },
                      { key: 2, label: 'R2' },
                      { key: 3, label: 'R3' },
                      { key: 4, label: 'R4' },
                    ] as const
                  ).map((step) => {
                    const summary = step.key === 'all' ? undefined : roundSummaries.find((s) => s.round === step.key);
                    const isActive = debateRoundFilter === step.key;
                    const statusDot =
                      summary?.status === 'complete'
                        ? 'text-emerald-600 dark:text-[#3FBF8F]'
                        : summary?.status === 'degraded'
                          ? 'text-amber-600 dark:text-[#E5A93D]'
                          : summary?.status === 'skipped'
                            ? 'text-[#A7AFC0]'
                            : 'text-[#A7AFC0]';
                    return (
                      <button
                        key={String(step.key)}
                        type="button"
                        onClick={() => setDebateRoundFilter(step.key)}
                        className={`py-1.5 text-[11px] font-mono font-medium rounded-md transition-colors cursor-pointer flex items-center justify-center gap-1 tabular-nums ${
                          isActive
                            ? 'bg-white dark:bg-[#1A2233] text-slate-900 dark:text-[#F4F1EA] shadow-sm'
                            : 'text-[#A7AFC0] hover:text-slate-900 dark:hover:text-slate-200'
                        }`}
                      >
                        <span>{step.label}</span>
                        {summary && (
                          <span className={statusDot} aria-label={`Round ${step.key} ${summary.status}`}>
                            {summary.status === 'skipped' ? '—' : '✓'}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>

                {/* Live Debate Progress Status */}
                {isStreaming && verdicts.length === 0 && (!gateResult || gateResult.passed) && (
                  <div className="rounded-lg border border-[#D4AF6A]/35 bg-[#D4AF6A]/8 px-3.5 py-2.5 text-xs flex items-center gap-2 text-[#D4AF6A]">
                    <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                    <span>
                      {!roundSummaries.some((s) => s.round === 1)
                        ? 'Round 1 · Drafter extracting cited claims...'
                        : !roundSummaries.some((s) => s.round === 2)
                          ? 'Round 2 · Adversarial Counsel challenging claims...'
                          : !roundSummaries.some((s) => s.round === 3)
                            ? 'Round 3 · Drafter rebutting contested claims...'
                            : 'Round 4 · Mediator issuing verified verdicts...'}
                    </span>
                  </div>
                )}

                {/* Round 1: Drafter Claims */}
                {(debateRoundFilter === 'all' || debateRoundFilter === 1) && drafterClaims.length > 0 && (
                  <section className="space-y-2">
                    <div className="flex items-center justify-between text-xs">
                      <div className="flex items-center gap-1.5 font-semibold text-slate-900 dark:text-[#F4F1EA]">
                        <MessageSquare className="w-3.5 h-3.5 text-[#D4AF6A]" />
                        <span>Round 1 · Drafter</span>
                      </div>
                      <span className="text-[11px] font-mono text-[#A7AFC0] tabular-nums">
                        {roundSummaries.find((s) => s.round === 1)?.retried ? 'retried · ' : ''}
                        {roundSummaries.find((s) => s.round === 1)?.latencyMs ?? 0} ms
                      </span>
                    </div>
                    {drafterClaims.map((cl) => {
                      const check = [...verifierChecks]
                        .reverse()
                        .find((c) => c.agent === 'drafter' && c.targetId === cl.claimId);
                      return (
                        <article
                          key={`r1-${cl.claimId}`}
                          className="rounded-xl border border-slate-200 dark:border-[#2A3448] bg-slate-50/70 dark:bg-[#121826] p-3.5 space-y-2"
                        >
                          <div className="flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums">
                            <span className="text-[#D4AF6A] font-medium">
                              {cl.claimId} · {cl.topic.replace(/_/g, ' ')}
                            </span>
                            <span
                              className={`flex items-center gap-1 ${
                                check?.passed
                                  ? 'text-[#3FBF8F]'
                                  : 'text-[#E5636B]'
                              }`}
                            >
                              {check?.passed ? (
                                <ShieldCheck className="w-3.5 h-3.5" />
                              ) : (
                                <XCircle className="w-3.5 h-3.5" />
                              )}
                              {check ? `${(check.matchScore * 100).toFixed(0)}%` : 'pending'}
                            </span>
                          </div>
                          <p className="text-xs text-slate-800 dark:text-[#F4F1EA] leading-relaxed font-medium">
                            {cl.finding}
                          </p>
                          <button
                            type="button"
                            onClick={() =>
                              handleFocusSpan(cl.clauseId, check?.matchedSpan, `R1 Drafter: ${cl.clauseId}`)
                            }
                            className="w-full text-left rounded-lg border border-slate-200 dark:border-[#2A3448]/80 bg-white dark:bg-[#0B0F1A] p-2 hover:border-[#D4AF6A]/60 transition-colors cursor-pointer"
                          >
                            <div className="text-[10px] font-mono text-[#A7AFC0] mb-0.5">
                              {cl.clauseId} · Risk: {cl.riskLevel}
                            </div>
                            <p className="text-[11px] italic text-slate-600 dark:text-[#A7AFC0] line-clamp-3">
                              “{cl.quote}”
                            </p>
                          </button>
                        </article>
                      );
                    })}
                  </section>
                )}

                {/* Round 2: Adversarial Counsel Objections */}
                {(debateRoundFilter === 'all' || debateRoundFilter === 2) &&
                  (objections.length > 0 || roundSummaries.some((s) => s.round === 2)) && (
                    <section className="space-y-2">
                      <div className="flex items-center justify-between text-xs">
                        <div className="flex items-center gap-1.5 font-semibold text-slate-900 dark:text-[#F4F1EA]">
                          <ShieldAlert className="w-3.5 h-3.5 text-amber-600 dark:text-[#E5A93D]" />
                          <span>Round 2 · Adversarial Counsel</span>
                        </div>
                        <span className="text-[11px] font-mono text-[#A7AFC0] tabular-nums">
                          {roundSummaries.find((s) => s.round === 2)?.retried ? 'retried · ' : ''}
                          {roundSummaries.find((s) => s.round === 2)?.latencyMs ?? 0} ms
                        </span>
                      </div>
                      {objections.length === 0 ? (
                        <div className="rounded-lg border border-slate-200 dark:border-[#2A3448] p-3 text-xs text-[#A7AFC0]">
                          No valid objections raised against the Drafter’s claims.
                        </div>
                      ) : (
                        objections.map((obj, idx) => {
                          const quoteText = obj.counterQuote || obj.counterEvidenceQuote || '';
                          const check = [...verifierChecks]
                            .reverse()
                            .find(
                              (c) =>
                                c.agent === 'adversarial' &&
                                c.targetId === obj.claimId &&
                                c.clauseId === obj.clauseId,
                            );
                          const isVerified = obj.verified ?? check?.passed ?? false;
                          const score = obj.matchScore ?? check?.matchScore ?? 0;
                          return (
                            <article
                              key={`r2-${obj.claimId}-${obj.clauseId}-${idx}`}
                              className="rounded-xl border border-[#E5A93D]/40 bg-[#E5A93D]/5 p-3.5 space-y-2"
                            >
                              <div className="flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums">
                                <span className="text-amber-800 dark:text-[#E5A93D] font-medium">
                                  {obj.claimId} · {obj.attackType.replace(/_/g, ' ')} · {obj.severity}
                                </span>
                                <span
                                  className={`flex items-center gap-1 ${
                                    isVerified
                                      ? 'text-[#3FBF8F]'
                                      : 'text-[#E5636B]'
                                  }`}
                                >
                                  {isVerified ? (
                                    <ShieldCheck className="w-3.5 h-3.5" />
                                  ) : (
                                    <XCircle className="w-3.5 h-3.5" />
                                  )}
                                  {(score * 100).toFixed(0)}%
                                </span>
                              </div>
                              <p className="text-xs text-slate-800 dark:text-[#F4F1EA] leading-relaxed">
                                {obj.reason}
                              </p>
                              {quoteText && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    handleFocusSpan(
                                      obj.clauseId,
                                      obj.charSpan ?? check?.matchedSpan,
                                      `R2 Counter: ${obj.clauseId}`,
                                    )
                                  }
                                  className="w-full text-left rounded-lg border border-amber-500/25 bg-white dark:bg-[#0B0F1A] p-2 hover:border-[#D4AF6A]/60 transition-colors cursor-pointer"
                                >
                                  <div className="text-[10px] font-mono text-[#A7AFC0] mb-0.5">
                                    {obj.clauseId} · counter-quote
                                  </div>
                                  <p className="text-[11px] italic text-slate-600 dark:text-[#A7AFC0] line-clamp-3">
                                    “{quoteText}”
                                  </p>
                                </button>
                              )}
                            </article>
                          );
                        })
                      )}
                    </section>
                  )}

                {/* Round 3: Drafter Rebuttal */}
                {(debateRoundFilter === 'all' || debateRoundFilter === 3) &&
                  (rebuttals.length > 0 || roundSummaries.some((s) => s.round === 3)) && (
                    <section className="space-y-2">
                      <div className="flex items-center justify-between text-xs">
                        <div className="flex items-center gap-1.5 font-semibold text-slate-900 dark:text-[#F4F1EA]">
                          <RotateCcw className="w-3.5 h-3.5 text-indigo-600 dark:text-[#D4AF6A]" />
                          <span>Round 3 · Drafter Rebuttal</span>
                        </div>
                        <span className="text-[11px] font-mono text-[#A7AFC0] tabular-nums">
                          {roundSummaries.find((s) => s.round === 3)?.status === 'skipped'
                            ? 'skipped'
                            : `${roundSummaries.find((s) => s.round === 3)?.retried ? 'retried · ' : ''}${
                                roundSummaries.find((s) => s.round === 3)?.latencyMs ?? 0
                              } ms`}
                        </span>
                      </div>
                      {roundSummaries.find((s) => s.round === 3)?.status === 'skipped' ? (
                        <div className="rounded-lg border border-slate-200 dark:border-[#2A3448] p-3 text-xs text-[#A7AFC0] flex items-center gap-2">
                          <SkipForward className="w-3.5 h-3.5 shrink-0" />
                          <span>{roundSummaries.find((s) => s.round === 3)?.summary}</span>
                        </div>
                      ) : (
                        rebuttals.map((reb, idx) => {
                          const check = [...verifierChecks]
                            .reverse()
                            .find(
                              (c) =>
                                c.agent === 'drafter_rebuttal' &&
                                c.targetId === reb.claimId &&
                                c.clauseId === reb.clauseId,
                            );
                          const isVerified = reb.verified ?? check?.passed ?? false;
                          const score = reb.matchScore ?? check?.matchScore ?? 0;
                          return (
                            <article
                              key={`r3-${reb.claimId}-${idx}`}
                              className="rounded-xl border border-[#3B4863] bg-[#D4AF6A]/5 p-3.5 space-y-2"
                            >
                              <div className="flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums">
                                <span className="text-indigo-700 dark:text-[#D4AF6A] font-medium">
                                  {reb.claimId} · stance: {reb.stance}
                                </span>
                                <span
                                  className={`flex items-center gap-1 ${
                                    isVerified
                                      ? 'text-[#3FBF8F]'
                                      : 'text-[#E5636B]'
                                  }`}
                                >
                                  {isVerified ? (
                                    <ShieldCheck className="w-3.5 h-3.5" />
                                  ) : (
                                    <XCircle className="w-3.5 h-3.5" />
                                  )}
                                  {(score * 100).toFixed(0)}%
                                </span>
                              </div>
                              <p className="text-xs text-slate-800 dark:text-[#F4F1EA] leading-relaxed">
                                {reb.response}
                              </p>
                              {reb.amendedFinding && (
                                <div className="rounded-lg border border-[#D4AF6A]/20 bg-white/70 dark:bg-[#0B0F1A] p-2 text-[11px] text-slate-700 dark:text-[#D5DAE5]">
                                  <span className="font-semibold">Amended: </span>
                                  {reb.amendedFinding}
                                </div>
                              )}
                              {reb.rebuttalQuote && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    handleFocusSpan(
                                      reb.clauseId,
                                      reb.charSpan ?? check?.matchedSpan,
                                      `R3 Rebuttal: ${reb.clauseId}`,
                                    )
                                  }
                                  className="w-full text-left rounded-lg border border-[#D4AF6A]/25 bg-white dark:bg-[#0B0F1A] p-2 hover:border-[#D4AF6A]/60 transition-colors cursor-pointer"
                                >
                                  <div className="text-[10px] font-mono text-[#A7AFC0] mb-0.5">
                                    {reb.clauseId} · rebuttal quote
                                  </div>
                                  <p className="text-[11px] italic text-slate-600 dark:text-[#A7AFC0] line-clamp-3">
                                    “{reb.rebuttalQuote}”
                                  </p>
                                </button>
                              )}
                            </article>
                          );
                        })
                      )}
                    </section>
                  )}

                {/* Round 4: Mediator Verdicts */}
                {(debateRoundFilter === 'all' || debateRoundFilter === 4) && verdicts.length > 0 && (
                  <section className="space-y-2">
                    <div className="flex items-center justify-between text-xs">
                      <div className="flex items-center gap-1.5 font-semibold text-slate-900 dark:text-[#F4F1EA]">
                        <Gavel className="w-3.5 h-3.5 text-emerald-600 dark:text-[#3FBF8F]" />
                        <span>Round 4 · Mediator Verdict</span>
                      </div>
                      <span className="text-[11px] font-mono text-[#A7AFC0] tabular-nums">
                        {roundSummaries.find((s) => s.round === 4)?.retried ? 'retried · ' : ''}
                        {roundSummaries.find((s) => s.round === 4)?.latencyMs ?? 0} ms
                      </span>
                    </div>
                    {verdicts.map((v) => {
                      const statusMeta =
                        v.status === 'grounded'
                          ? { label: 'Grounded', icon: CheckCircle2, cls: 'text-[#3FBF8F]' }
                          : v.status === 'disputed'
                            ? { label: 'Disputed', icon: AlertTriangle, cls: 'text-[#E5A93D]' }
                            : { label: 'Refused', icon: XCircle, cls: 'text-[#E5636B]' };
                      const StatusIcon = statusMeta.icon;
                      return (
                        <article
                          key={`r4-${v.claimId}`}
                          className="rounded-xl border border-slate-300 dark:border-[#2A3448] bg-white dark:bg-[#121826] p-3.5 space-y-2"
                        >
                          <div className="flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums">
                            <span className={`inline-flex items-center gap-1 font-semibold font-sans text-xs ${statusMeta.cls}`}>
                              <StatusIcon className="w-3.5 h-3.5 shrink-0" />
                              {statusMeta.label}
                            </span>
                            <span className="text-[#A7AFC0]">
                              {v.claimId} · conf {(v.confidence * 100).toFixed(0)}%
                            </span>
                          </div>
                          <p className="text-xs font-medium text-slate-900 dark:text-[#F4F1EA] leading-snug">
                            {v.finding}
                          </p>
                          <p className="text-[11.5px] text-slate-600 dark:text-[#D5DAE5] leading-relaxed">
                            {v.rationale}
                          </p>
                          {v.dissentSummary &&
                            v.dissentSummary.trim().length > 2 &&
                            !/^(none|n\/a|nil|no dissent|no objections?)\.?$/i.test(v.dissentSummary.trim()) && (
                            <div className="rounded-lg border border-amber-500/25 bg-[#E5A93D]/5 p-2 text-[11px] text-amber-900 dark:text-[#F4DFAC] leading-relaxed">
                              <span className="font-semibold">
                                Preserved Dissent
                                {typeof v.unresolvedObjections === 'number' && v.unresolvedObjections > 0
                                  ? ` (${v.unresolvedObjections})`
                                  : ''}
                                :{' '}
                              </span>
                              {v.dissentSummary}
                            </div>
                          )}
                          <button
                            type="button"
                            onClick={() =>
                              handleFocusSpan(
                                v.clauseId,
                                v.charSpan,
                                `R4 Verdict: ${v.clauseId} · ${(v.matchScore * 100).toFixed(0)}%`,
                              )
                            }
                            className="w-full text-left rounded-lg border border-slate-200 dark:border-[#2A3448]/80 bg-slate-50 dark:bg-[#0B0F1A] p-2 hover:border-[#D4AF6A]/60 transition-colors cursor-pointer"
                          >
                            <div className="flex items-center justify-between text-[10px] font-mono text-[#D4AF6A] tabular-nums mb-0.5">
                              <span>
                                {v.clauseId}
                                {v.pageRange ? ` · p.${v.pageRange[0]}` : ''}
                              </span>
                              <span>Match {(v.matchScore * 100).toFixed(1)}%</span>
                            </div>
                            <p className="text-[11px] italic text-slate-600 dark:text-[#A7AFC0] line-clamp-3">
                              “{v.quote}”
                            </p>
                          </button>
                        </article>
                      );
                    })}
                  </section>
                )}
              </div>
            )}

            {/* Findings Tab */}
            {rightTab === 'findings' && (
              <div className="space-y-3">
                {isStreaming && verdicts.length === 0 && (!gateResult || gateResult.passed) && (
                  <div className="rounded-xl border border-slate-200 dark:border-[#2A3448] p-4 space-y-2.5 text-xs text-slate-600 dark:text-[#D5DAE5]">
                    <div className="flex items-center gap-2 font-medium text-[#D4AF6A]">
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      {drafterClaims.length === 0
                        ? 'Round 1 · Drafter extracting cited claims...'
                        : objections.length === 0
                          ? 'Round 2 · Adversarial Counsel checking exceptions & carve-outs...'
                          : rebuttals.length === 0 && !roundSummaries.some((s) => s.round === 3)
                            ? 'Round 3 · Drafter rebutting contested claims...'
                            : 'Round 4 · Mediator issuing verified verdicts...'}
                    </div>
                  </div>
                )}

                {verdicts.map((v) => {
                  const statusMeta =
                    v.status === 'grounded'
                      ? {
                          label: 'Grounded',
                          icon: CheckCircle2,
                          cls: 'text-[#3FBF8F] border-[#3FBF8F]/35 bg-[#3FBF8F]/5',
                        }
                      : v.status === 'disputed'
                        ? {
                            label: 'Disputed',
                            icon: AlertTriangle,
                            cls: 'text-[#E5A93D] border-[#E5A93D]/40 bg-[#E5A93D]/5',
                          }
                        : {
                            label: 'Refused',
                            icon: XCircle,
                            cls: 'text-[#E5636B] border-[#E5636B]/40 bg-rose-500/5',
                          };
                  const StatusIcon = statusMeta.icon;

                  return (
                    <article
                      key={v.claimId}
                      className="rounded-xl border border-slate-200 dark:border-[#2A3448] bg-slate-50/70 dark:bg-[#121826] p-4 space-y-2.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className={`inline-flex items-center gap-1.5 text-xs font-semibold ${statusMeta.cls.split(' ').slice(0, 2).join(' ')}`}>
                          <StatusIcon className="w-4 h-4 shrink-0" />
                          {statusMeta.label}
                        </div>
                        <div className="text-[11px] font-mono text-[#A7AFC0] tabular-nums">
                          {v.topic.replace(/_/g, ' ')} · Risk: {v.riskLevel}
                        </div>
                      </div>

                      <p className="text-sm font-medium text-slate-900 dark:text-[#F4F1EA] leading-snug">
                        {v.finding}
                      </p>

                      <p className="text-xs text-slate-600 dark:text-[#D5DAE5] leading-relaxed">
                        {v.rationale}
                      </p>

                      {v.dissentSummary &&
                        v.dissentSummary.trim().length > 2 &&
                        !/^(none|n\/a|nil|no dissent|no objections?)\.?$/i.test(v.dissentSummary.trim()) && (
                        <div className="rounded-lg border border-amber-500/25 bg-[#E5A93D]/5 p-2.5 text-[11.5px] text-amber-900 dark:text-[#F4DFAC] leading-relaxed">
                          <span className="font-semibold">Adversarial Dissent: </span>
                          {v.dissentSummary}
                        </div>
                      )}

                      <button
                        type="button"
                        onClick={() => handleFocusSpan(v.clauseId, v.charSpan, `${v.clauseId} · ${(v.matchScore * 100).toFixed(0)}% match`)}
                        className="w-full text-left rounded-lg border border-slate-200 dark:border-[#2A3448]/80 bg-white dark:bg-[#0B0F1A] p-2.5 hover:border-[#D4AF6A]/60 transition-colors cursor-pointer"
                      >
                        <div className="flex items-center justify-between text-[11px] font-mono text-[#D4AF6A] tabular-nums mb-1">
                          <span>
                            {v.clauseId}
                            {v.pageRange ? ` · p.${v.pageRange[0]}` : ''}
                          </span>
                          <span>Match {(v.matchScore * 100).toFixed(1)}%</span>
                        </div>
                        <p className="text-[11.5px] text-slate-600 dark:text-[#A7AFC0] italic line-clamp-3">
                          “{v.quote}”
                        </p>
                      </button>
                    </article>
                  );
                })}
              </div>
            )}

            {/* Agent & Verifier Trace Tab */}
            {rightTab === 'trace' && (
              <div className="space-y-4 text-xs">
                {retrieval && (
                  <div className="space-y-2">
                    <h4 className="font-semibold text-slate-800 dark:text-[#F4F1EA]">
                      1. Hybrid Retrieval ({retrieval.hits.length} hits · {retrieval.latencyMs.toFixed(1)} ms)
                    </h4>
                    <div className="space-y-1.5">
                      {retrieval.hits.map((h) => (
                        <button
                          key={h.id}
                          type="button"
                          onClick={() => handleFocusSpan(h.id, h.charSpan, h.id)}
                          className="w-full text-left p-2 rounded-lg border border-slate-200 dark:border-[#2A3448] hover:border-[#D4AF6A]/50 transition-colors cursor-pointer"
                        >
                          <div className="flex justify-between font-mono text-[11px] tabular-nums">
                            <span className="text-[#D4AF6A]">{h.id}</span>
                            <span>
                              {h.finalScore.toFixed(3)} (D:{h.denseScore.toFixed(2)} B:{h.bm25Score.toFixed(1)})
                            </span>
                          </div>
                          <div className="truncate text-slate-600 dark:text-[#A7AFC0] mt-0.5">{h.heading}</div>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {roundSummaries.length > 0 && (
                  <div className="space-y-1.5">
                    <h4 className="font-semibold text-slate-800 dark:text-[#F4F1EA]">
                      2. Debate Round Summaries ({roundSummaries.length}/4)
                    </h4>
                    {roundSummaries.map((s) => (
                      <div
                        key={s.round}
                        className="p-2.5 rounded-lg border border-slate-200 dark:border-[#2A3448] bg-slate-50 dark:bg-[#121826] space-y-1"
                      >
                        <div className="flex justify-between font-mono text-[10px] tabular-nums">
                          <span className="font-semibold text-slate-800 dark:text-[#F4F1EA]">{s.title}</span>
                          <span className="text-[#A7AFC0]">
                            {s.status} · {s.latencyMs} ms
                          </span>
                        </div>
                        <div className="text-slate-600 dark:text-[#D5DAE5]">{s.summary}</div>
                      </div>
                    ))}
                  </div>
                )}

                {drafterClaims.length > 0 && (
                  <div className="space-y-1.5">
                    <h4 className="font-semibold text-slate-800 dark:text-[#F4F1EA]">
                      3. Round 1 Drafter Claims ({drafterClaims.length})
                    </h4>
                    {drafterClaims.map((c) => (
                      <div key={c.claimId} className="p-2.5 rounded-lg border border-slate-200 dark:border-[#2A3448] bg-slate-50 dark:bg-[#121826]">
                        <div className="font-mono text-[10px] text-[#A7AFC0]">{c.claimId} · {c.clauseId}</div>
                        <div className="mt-0.5 text-slate-800 dark:text-[#F4F1EA]">{c.finding}</div>
                      </div>
                    ))}
                  </div>
                )}

                {objections.length > 0 && (
                  <div className="space-y-1.5">
                    <h4 className="font-semibold text-slate-800 dark:text-[#F4F1EA]">
                      4. Round 2 Adversarial Objections ({objections.length})
                    </h4>
                    {objections.map((o, i) => (
                      <div key={i} className="p-2.5 rounded-lg border border-amber-500/25 bg-[#E5A93D]/5">
                        <div className="font-mono text-[10px] text-[#E5A93D]">
                          {o.claimId} · {o.clauseId} · {o.attackType} · {o.severity}
                        </div>
                        <div className="mt-0.5 text-slate-800 dark:text-[#F4F1EA]">{o.reason}</div>
                      </div>
                    ))}
                  </div>
                )}

                {rebuttals.length > 0 && (
                  <div className="space-y-1.5">
                    <h4 className="font-semibold text-slate-800 dark:text-[#F4F1EA]">
                      5. Round 3 Drafter Rebuttals ({rebuttals.length})
                    </h4>
                    {rebuttals.map((r, i) => (
                      <div key={i} className="p-2.5 rounded-lg border border-[#D4AF6A]/25 bg-[#D4AF6A]/5">
                        <div className="font-mono text-[10px] text-indigo-700 dark:text-[#D4AF6A]">
                          {r.claimId} · {r.clauseId} · {r.stance}
                        </div>
                        <div className="mt-0.5 text-slate-800 dark:text-[#F4F1EA]">{r.response}</div>
                      </div>
                    ))}
                  </div>
                )}

                {verifierChecks.length > 0 && (
                  <div className="space-y-1.5">
                    <h4 className="font-semibold text-slate-800 dark:text-[#F4F1EA]">
                      6. Non-LLM Quote Verifier Checks ({verifierChecks.length})
                    </h4>
                    {verifierChecks.map((ch, idx) => (
                      <div
                        key={idx}
                        className={`p-2.5 rounded-lg border ${
                          ch.passed
                            ? 'border-emerald-500/25 bg-[#3FBF8F]/5'
                            : 'border-rose-500/25 bg-rose-500/5'
                        }`}
                      >
                        <div className="flex justify-between font-mono text-[10px] tabular-nums">
                          <span>
                            {ch.round ? `R${ch.round} ` : ''}
                            {ch.agent} · #{ch.attempt} · {ch.clauseId}
                          </span>
                          <span className={ch.passed ? 'text-[#3FBF8F]' : 'text-[#E5636B]'}>
                            {ch.passed ? 'PASS' : 'FAIL'} {(ch.matchScore * 100).toFixed(1)}%
                          </span>
                        </div>
                        <div className="mt-0.5 text-slate-600 dark:text-[#D5DAE5]">{ch.reason}</div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </aside>
      </div>

      {/* Delete Confirmation Modal */}
      {showDeleteModal && activeContract && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-modal-title"
        >
          <div className="w-full max-w-md rounded-2xl border border-slate-200 dark:border-[#2A3448] bg-white dark:bg-[#121826] p-6 space-y-4 shadow-2xl">
            <h2 id="delete-modal-title" className="text-lg font-semibold font-display">
              Delete Contract?
            </h2>
            <p className="text-sm text-slate-600 dark:text-[#D5DAE5] leading-relaxed">
              This will permanently remove <span className="font-semibold">{activeContract.title}</span> along with its clause tree, BM25 index, and vector collection.
            </p>
            <div className="flex justify-end gap-2.5 pt-2">
              <button
                type="button"
                onClick={() => setShowDeleteModal(false)}
                className="px-4 py-2 rounded-lg border border-slate-300 dark:border-[#2A3448] text-xs font-medium cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmDelete}
                disabled={deleting}
                className="px-4 py-2 rounded-lg bg-[#E5636B] text-[#0B0F1A] font-semibold text-xs hover:bg-[#ED787F] disabled:opacity-60 cursor-pointer"
              >
                {deleting ? 'Deleting...' : 'Delete Contract'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Verifier Failure Logs Drawer */}
      {showLogsDrawer && (
        <div className="fixed inset-0 z-50 flex justify-end bg-slate-950/60" role="dialog" aria-modal="true" aria-label="Verifier failure logs">
          <div className="w-full max-w-md h-full bg-white dark:bg-[#121826] border-l border-slate-200 dark:border-[#2A3448] flex flex-col">
            <div className="px-5 py-4 border-b border-slate-200 dark:border-[#2A3448] flex items-center justify-between">
              <div>
                <h2 className="text-base font-semibold font-display">Verifier Failure Log</h2>
                <p className="text-xs text-[#A7AFC0]">Logged retries and refused claims (verifier_failures.jsonl)</p>
              </div>
              <button
                type="button"
                onClick={() => setShowLogsDrawer(false)}
                aria-label="Close verifier log drawer"
                className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-[#1A2233] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto workspace-scroll p-5 space-y-3">
              {verifierLogs.length === 0 ? (
                <p className="text-xs text-[#A7AFC0] py-8 text-center">
                  Zero quote verification failures logged so far.
                </p>
              ) : (
                verifierLogs.map((log, i) => (
                  <div key={i} className="rounded-lg border border-rose-500/25 bg-rose-500/5 p-3 text-xs space-y-1">
                    <div className="flex justify-between font-mono text-[10px] text-[#E5636B]">
                      <span>{log.agent} · {log.clauseId}</span>
                      <span>{log.action.toUpperCase()} ({(log.matchScore * 100).toFixed(0)}%)</span>
                    </div>
                    <p className="text-slate-700 dark:text-[#D5DAE5]">{log.reason}</p>
                    <p className="text-[11px] italic text-[#A7AFC0] truncate">“{log.quote}”</p>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
