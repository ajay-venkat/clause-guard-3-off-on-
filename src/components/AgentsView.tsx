import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  CornerDownRight,
  FileSearch,
  History,
  Pause,
  Play,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Square,
  Trash2,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import {
  deleteSavedDebateById,
  fetchHealth,
  fetchSavedDebates,
  streamContractQuery,
  type HealthInfo,
  type ProviderId,
} from '../api/client';
import { buildFinalDebateAnswer, isMeaningfulDissent } from '../core/debateAnswer';
import {
  AGENT_SEATS,
  getReplayStepDurationMs,
  getTurnCitedClause,
  getTurnDisplayText,
  resolveFloatingClause,
  resolveTurnTarget,
  roleToSeatId,
  seatRoleLabel,
} from '../core/debateRoom';
import type {
  AgentCardId,
  AgentCardStatus,
  AgentClaim,
  AgentModelMap,
  AgentRole,
  AgentStatusEvent,
  AgentTokenEvent,
  ContractRecord,
  ContractSummary,
  DebateRoundSummary,
  DebateTimelineTurn,
  DebateTurnPayload,
  DebateUsageSummary,
  FinalDebateAnswer,
  GateConfig,
  GateResult,
  GroundednessResult,
  MediatorVerdict,
  ModelValidationEntry,
  Objection,
  RetrievalBundle,
  RiskLevel,
  RunMode,
  SavedDebateRecord,
  StageStatusEvent,
  VerifierCheckResult,
  VerifierTurnStatus,
} from '../core/types';
import { DebateRoom3D, type ActiveSpeechInfo } from './DebateRoom3D';

interface AgentsViewProps {
  contracts: ContractSummary[];
  activeContract: ContractRecord | null;
  loadingContract: boolean;
  onSelectContract: (id: string) => void;
  gateConfig: GateConfig;
  onOpenUpload: () => void;
  onStageEvent?: (evt: StageStatusEvent) => void;
  onGateEvent?: (gate: GateResult) => void;
  onResetQueryStages?: () => void;
  onOpenCitationInWorkspace: (clauseId: string, span?: [number, number], label?: string) => void;
  runMode?: RunMode;
  externalConfirmed?: boolean;
  healthInfo?: HealthInfo | null;
  onRequestRunModeChange?: (mode: RunMode) => void;
}

const TOPIC_SHORTCUTS = [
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

interface CardRuntimeState {
  status: AgentCardStatus;
  message: string;
  attempt?: number;
  subRole?: AgentRole;
}

const INITIAL_CARD_STATES: Record<AgentCardId, CardRuntimeState> = {
  drafter: { status: 'waiting', message: 'Ready to draft claims from retrieved clauses.' },
  adversarial: { status: 'waiting', message: 'Waiting for Drafter claims to challenge.' },
  mediator: { status: 'waiting', message: 'Waiting for verified debate record.' },
};

function verifierStatusBadge(status: VerifierTurnStatus) {
  switch (status) {
    case 'passed':
      return {
        label: 'Passed',
        className: 'text-cg-grounded border-cg-grounded/40 bg-cg-grounded/10',
        icon: CheckCircle2,
      };
    case 'retrying':
      return {
        label: 'Retrying',
        className: 'text-cg-disputed border-cg-disputed/40 bg-cg-disputed/10',
        icon: RotateCcw,
      };
    case 'rejected':
      return {
        label: 'Rejected',
        className: 'text-cg-refused border-cg-refused/40 bg-cg-refused/10',
        icon: XCircle,
      };
    default:
      return {
        label: 'Unverified',
        className: 'text-cg-disputed border-cg-disputed/40 bg-cg-disputed/10',
        icon: Clock,
      };
  }
}

function groundednessBadge(g: GroundednessResult) {
  const pct = `${Math.round(g.score * 100)}%`;
  switch (g.label) {
    case 'entailed':
      return {
        label: `NLI: Entailed (${pct})`,
        className: 'text-cg-grounded border-cg-grounded/40 bg-cg-grounded/10',
      };
    case 'contradicted':
      return {
        label: `NLI: Contradicted (${pct})`,
        className: 'text-cg-refused border-cg-refused/40 bg-cg-refused/10',
      };
    case 'neutral':
      return {
        label: `NLI: Neutral (${pct})`,
        className: 'text-cg-disputed border-cg-disputed/40 bg-cg-disputed/10',
      };
    default:
      return {
        label: 'NLI: Unavailable',
        className: 'text-cg-muted border-cg-border bg-cg-bg',
      };
  }
}

function riskBadgeStyle(level: RiskLevel): string {
  switch (level) {
    case 'critical':
    case 'high':
      return 'text-cg-refused border-cg-refused/40 bg-cg-refused/10';
    case 'medium':
      return 'text-cg-disputed border-cg-disputed/40 bg-cg-disputed/10';
    default:
      return 'text-cg-grounded border-cg-grounded/40 bg-cg-grounded/10';
  }
}

function formatElapsed(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatCostUsd(cost: number): string {
  if (!Number.isFinite(cost) || cost <= 0) return '$0.0000';
  if (cost < 0.0001) return `$${cost.toFixed(6)}`;
  return `$${cost.toFixed(4)}`;
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    setReduced(mq.matches);
    const handler = (e: MediaQueryListEvent) => setReduced(e.matches);
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, []);
  return reduced;
}

export function AgentsView({
  contracts,
  activeContract,
  loadingContract,
  onSelectContract,
  gateConfig,
  onOpenUpload,
  onStageEvent,
  onGateEvent,
  onResetQueryStages,
  onOpenCitationInWorkspace,
  runMode = 'offline',
  externalConfirmed = false,
  healthInfo = null,
  onRequestRunModeChange,
}: AgentsViewProps) {
  const reducedMotion = usePrefersReducedMotion();
  const [question, setQuestion] = useState('');
  const [lastQuery, setLastQuery] = useState('');
  const [isStreaming, setIsStreaming] = useState(false);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [cardStates, setCardStates] = useState<Record<AgentCardId, CardRuntimeState>>(INITIAL_CARD_STATES);
  const [retrieval, setRetrieval] = useState<RetrievalBundle | null>(null);
  const [gateResult, setGateResult] = useState<GateResult | null>(null);
  const [timeline, setTimeline] = useState<DebateTimelineTurn[]>([]);
  const [finalAnswer, setFinalAnswer] = useState<FinalDebateAnswer | null>(null);
  const [roundSummaries, setRoundSummaries] = useState<DebateRoundSummary[]>([]);
  const [allChecks, setAllChecks] = useState<VerifierCheckResult[]>([]);
  const [showRawByTurn, setShowRawByTurn] = useState<Record<string, boolean>>({});
  const [savedDebates, setSavedDebates] = useState<SavedDebateRecord[]>([]);
  const [activeSavedId, setActiveSavedId] = useState<string | null>(null);

  // Active turn cursor & replay controls for the 3D Debate Room
  const [selectedTurnIndex, setSelectedTurnIndex] = useState<number | null>(null);
  const [isReplaying, setIsReplaying] = useState(false);

  const [availableProviders, setAvailableProviders] = useState<
    Array<{ id: ProviderId; model: string; agentModels?: AgentModelMap; external?: boolean; configured?: boolean }>
  >([]);
  const [selectedProvider, setSelectedProvider] = useState<ProviderId | undefined>(undefined);
  const [activeAgentModels, setActiveAgentModels] = useState<AgentModelMap | null>(null);
  const [usageSummary, setUsageSummary] = useState<DebateUsageSummary | null>(null);
  const [modelValidation, setModelValidation] = useState<ModelValidationEntry[]>([]);
  const [inspectedCitation, setInspectedCitation] = useState<{
    clauseId: string;
    quote: string;
    span?: [number, number];
    heading?: string;
    pageRange?: [number, number];
    label?: string;
  } | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const startTimeRef = useRef<number>(0);
  const timerRef = useRef<number | null>(null);
  const replayTimerRef = useRef<number | null>(null);
  const turnElementRefs = useRef<Record<string, HTMLElement | null>>({});

  const stopTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const stopReplay = useCallback(() => {
    if (replayTimerRef.current !== null) {
      window.clearTimeout(replayTimerRef.current);
      replayTimerRef.current = null;
    }
    setIsReplaying(false);
  }, []);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      stopTimer();
      stopReplay();
    };
  }, [stopTimer, stopReplay]);

  useEffect(() => {
    if (healthInfo) {
      setAvailableProviders(healthInfo.availableProviders ?? []);
      setModelValidation(healthInfo.modelValidation ?? []);
      setSelectedProvider(runMode === 'offline' ? 'ollama' : healthInfo.provider);
      setActiveAgentModels(healthInfo.agentModels ?? null);
      return;
    }
    let cancelled = false;
    fetchHealth().then((info) => {
      if (cancelled || !info) return;
      const list = info.availableProviders ?? [];
      setAvailableProviders(list);
      setModelValidation(info.modelValidation ?? []);
      setSelectedProvider((prev) =>
        runMode === 'offline' ? 'ollama' : (prev ?? info.provider),
      );
      setActiveAgentModels((prev) => prev ?? info.agentModels ?? null);
    });
    return () => {
      cancelled = true;
    };
  }, [healthInfo, runMode]);

  const visibleProviders = useMemo(
    () =>
      runMode === 'offline'
        ? availableProviders.filter((p) => p.id === 'ollama' && !p.external)
        : availableProviders,
    [availableProviders, runMode],
  );

  const selectedProviderMeta = useMemo(
    () => visibleProviders.find((p) => p.id === selectedProvider) ?? visibleProviders[0] ?? null,
    [visibleProviders, selectedProvider],
  );
  const displayedAgentModels = activeAgentModels ?? selectedProviderMeta?.agentModels ?? null;
  const isExternalProvider =
    runMode === 'external' || (selectedProviderMeta ? Boolean(selectedProviderMeta.external) : false);
  const failedValidationEntries = useMemo(
    () => modelValidation.filter((m) => !m.exists),
    [modelValidation],
  );

  // Escape closes quote preview drawer
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && inspectedCitation) {
        setInspectedCitation(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [inspectedCitation]);

  // Load saved debates whenever contract changes
  useEffect(() => {
    if (!activeContract?.id) {
      setSavedDebates([]);
      return;
    }
    let cancelled = false;
    fetchSavedDebates(activeContract.id)
      .then((list) => {
        if (!cancelled) setSavedDebates(list);
      })
      .catch(() => {
        if (!cancelled) setSavedDebates([]);
      });
    return () => {
      cancelled = true;
    };
  }, [activeContract?.id]);

  // Reset debate view when switching contracts
  useEffect(() => {
    if (isStreaming) {
      abortRef.current?.abort();
      stopTimer();
      setIsStreaming(false);
    }
    stopReplay();
    setSelectedTurnIndex(null);
    setActiveSavedId(null);
    setCardStates(INITIAL_CARD_STATES);
    setRetrieval(null);
    setGateResult(null);
    setTimeline([]);
    setFinalAnswer(null);
    setRoundSummaries([]);
    setAllChecks([]);
    setErrorMsg(null);
    setElapsedMs(0);
    setInspectedCitation(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeContract?.id]);

  // Auto-advance saved debate replay smoothly turn-by-turn
  useEffect(() => {
    if (!isReplaying || timeline.length === 0) return;
    const idx = selectedTurnIndex ?? 0;
    const turn = timeline[idx];
    const delay = getReplayStepDurationMs(turn);
    replayTimerRef.current = window.setTimeout(() => {
      if (idx + 1 < timeline.length) {
        setSelectedTurnIndex(idx + 1);
      } else {
        setIsReplaying(false);
      }
    }, delay);
    return () => {
      if (replayTimerRef.current !== null) {
        window.clearTimeout(replayTimerRef.current);
        replayTimerRef.current = null;
      }
    };
  }, [isReplaying, selectedTurnIndex, timeline]);

  // Keep transcript scrolled neatly to active turn during live stream or replay
  useEffect(() => {
    const idx = isStreaming
      ? timeline.length - 1
      : selectedTurnIndex;
    if (idx === null || idx < 0 || !timeline[idx]) return;
    const el = turnElementRefs.current[timeline[idx].turnId];
    if (el) {
      el.scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'nearest' });
    }
  }, [timeline, selectedTurnIndex, isStreaming, reducedMotion]);

  // Active turn displayed inside the 3D Debate Room
  const effectiveTurnIndex = useMemo(() => {
    if (timeline.length === 0) return null;
    if (isStreaming) return timeline.length - 1;
    if (selectedTurnIndex !== null && selectedTurnIndex >= 0 && selectedTurnIndex < timeline.length) {
      return selectedTurnIndex;
    }
    return timeline.length - 1;
  }, [timeline.length, isStreaming, selectedTurnIndex]);

  const activeTurn = effectiveTurnIndex !== null ? timeline[effectiveTurnIndex] ?? null : null;

  // Derive 3D room card states cleanly (syncing with replay cursor when replaying!)
  const roomCardStates = useMemo<Record<AgentCardId, CardRuntimeState>>(() => {
    if (isStreaming || !activeTurn || timeline.length === 0 || (!isReplaying && selectedTurnIndex === null)) {
      return cardStates;
    }
    const derived: Record<AgentCardId, CardRuntimeState> = {
      drafter: { status: 'waiting', message: 'Waiting for turn.' },
      adversarial: { status: 'waiting', message: 'Waiting for turn.' },
      mediator: { status: 'waiting', message: 'Waiting for turn.' },
    };
    const maxIdx = effectiveTurnIndex ?? timeline.length - 1;
    for (let i = 0; i <= maxIdx; i++) {
      const t = timeline[i];
      const seat = roleToSeatId(t.role);
      const isActive = i === maxIdx;
      derived[seat] = {
        status: isActive
          ? t.status === 'rejected'
            ? 'error'
            : 'speaking'
          : t.status === 'rejected'
            ? 'error'
            : 'done',
        message: getTurnDisplayText(t) || seatRoleLabel(t.role),
        subRole: t.role,
      };
    }
    return derived;
  }, [isStreaming, activeTurn, timeline, isReplaying, selectedTurnIndex, cardStates, effectiveTurnIndex]);

  const activeSpeakerId = useMemo<AgentCardId | null>(() => {
    if (isStreaming) {
      const speaking = (['drafter', 'adversarial', 'mediator'] as AgentCardId[]).find(
        (id) => cardStates[id].status === 'speaking' || cardStates[id].status === 'thinking',
      );
      if (speaking) return speaking;
    }
    return activeTurn ? roleToSeatId(activeTurn.role) : null;
  }, [isStreaming, cardStates, activeTurn]);

  const activeTarget = useMemo(
    () => resolveTurnTarget(activeTurn, timeline),
    [activeTurn, timeline],
  );

  const activeSpeech = useMemo<ActiveSpeechInfo | null>(() => {
    if (!activeTurn) return null;
    const text = getTurnDisplayText(activeTurn);
    if (!text) return null;
    return {
      seatId: roleToSeatId(activeTurn.role),
      text,
      verifierStatus: activeTurn.status,
      targetLabel: activeTarget?.label,
      round: activeTurn.round,
      withdrawn: activeTurn.withdrawn,
    };
  }, [activeTurn, activeTarget]);

  const floatingClause = useMemo(
    () =>
      resolveFloatingClause({
        activeTurn,
        contract: activeContract,
        gate: gateResult,
        retrieval,
      }),
    [activeTurn, activeContract, gateResult, retrieval],
  );

  const handleCite = useCallback(
    (clauseId: string, quote: string, explicitSpan?: [number, number], label?: string) => {
      const clause = activeContract?.clauses.find((c) => c.clauseId === clauseId);
      let span: [number, number] | undefined = explicitSpan;
      if (!span && clause && quote) {
        const idx = clause.text.toLowerCase().indexOf(quote.trim().slice(0, 48).toLowerCase());
        if (idx >= 0) {
          span = [
            clause.charSpan[0] + idx,
            clause.charSpan[0] + Math.min(clause.text.length, idx + quote.trim().length),
          ];
        }
      }
      setInspectedCitation({
        clauseId,
        quote,
        span: span ?? clause?.charSpan,
        heading: clause?.heading,
        pageRange: clause?.pageRange,
        label,
      });
    },
    [activeContract],
  );

  const handleJumpToTurn = useCallback(
    (index: number) => {
      if (index < 0 || index >= timeline.length) return;
      stopReplay();
      setSelectedTurnIndex(index);
    },
    [timeline.length, stopReplay],
  );

  const handleStartReplay = useCallback(
    (turnsOverride?: DebateTimelineTurn[]) => {
      const list = turnsOverride ?? timeline;
      if (list.length === 0) return;
      stopReplay();
      setSelectedTurnIndex(0);
      setIsReplaying(true);
    },
    [timeline, stopReplay],
  );

  const handleStop = () => {
    abortRef.current?.abort();
    stopTimer();
    stopReplay();
    setIsStreaming(false);
    setCardStates((prev) => {
      const next = { ...prev };
      (['drafter', 'adversarial', 'mediator'] as AgentCardId[]).forEach((id) => {
        if (next[id].status === 'thinking' || next[id].status === 'speaking') {
          next[id] = { ...next[id], status: 'waiting', message: 'Stopped by user.' };
        }
      });
      return next;
    });
    setErrorMsg('Debate stopped before completion.');
  };

  const handleLoadSaved = (rec: SavedDebateRecord, autoReplay = false) => {
    if (isStreaming) handleStop();
    stopReplay();
    setActiveSavedId(rec.id);
    setQuestion(rec.query);
    setLastQuery(rec.query);
    setRetrieval(rec.retrieval);
    setGateResult(rec.gate);
    const loadedTimeline = rec.timeline ?? [];
    setTimeline(loadedTimeline);
    setFinalAnswer(rec.finalAnswer);
    setRoundSummaries(rec.roundSummaries ?? []);
    setAllChecks(rec.verifierChecks ?? []);
    setElapsedMs(rec.elapsedMs ?? 0);
    setUsageSummary(rec.usageSummary ?? null);
    if (rec.agentModels) setActiveAgentModels(rec.agentModels);
    setErrorMsg(
      rec.status === 'error' || rec.status === 'stopped'
        ? rec.errorMessage ?? 'Debate did not complete.'
        : null,
    );

    if (rec.status === 'refused') {
      setSelectedTurnIndex(null);
      setCardStates({
        drafter: { status: 'waiting', message: 'Skipped — Gate refused query.' },
        adversarial: { status: 'waiting', message: 'Skipped — Gate refused query.' },
        mediator: { status: 'waiting', message: 'Skipped — Gate refused query.' },
      });
    } else if (rec.status === 'complete') {
      setCardStates({
        drafter: { status: 'done', message: 'Saved round loaded.' },
        adversarial: { status: 'done', message: 'Saved round loaded.' },
        mediator: {
          status: 'done',
          message: rec.finalAnswer ? `Verdict: ${rec.finalAnswer.verdict}` : 'Saved round loaded.',
        },
      });
      if (autoReplay && loadedTimeline.length > 0) {
        setSelectedTurnIndex(0);
        setIsReplaying(true);
      } else {
        setSelectedTurnIndex(loadedTimeline.length > 0 ? loadedTimeline.length - 1 : null);
      }
    } else {
      setSelectedTurnIndex(loadedTimeline.length > 0 ? loadedTimeline.length - 1 : null);
      setCardStates({
        drafter: { status: 'waiting', message: 'Saved partial session.' },
        adversarial: { status: 'waiting', message: 'Saved partial session.' },
        mediator: { status: 'waiting', message: 'Saved partial session.' },
      });
    }
  };

  const handleDeleteSaved = async (debateId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (!activeContract) return;
    await deleteSavedDebateById(activeContract.id, debateId);
    setSavedDebates((prev) => prev.filter((d) => d.id !== debateId));
    if (activeSavedId === debateId) setActiveSavedId(null);
  };

  const handleRunDebate = async (overrideQuery?: string) => {
    const q = (overrideQuery ?? question).trim();
    if (!q || !activeContract) return;

    abortRef.current?.abort();
    stopReplay();
    const controller = new AbortController();
    abortRef.current = controller;

    setQuestion(q);
    setLastQuery(q);
    setActiveSavedId(null);
    setSelectedTurnIndex(null);
    setIsStreaming(true);
    setErrorMsg(null);
    setRetrieval(null);
    setGateResult(null);
    setTimeline([]);
    setFinalAnswer(null);
    setRoundSummaries([]);
    setAllChecks([]);
    setShowRawByTurn({});
    setInspectedCitation(null);
    setUsageSummary(null);
    if (selectedProviderMeta?.agentModels) {
      setActiveAgentModels(selectedProviderMeta.agentModels);
    }
    setCardStates(INITIAL_CARD_STATES);
    onResetQueryStages?.();

    startTimeRef.current = performance.now();
    setElapsedMs(0);
    stopTimer();
    timerRef.current = window.setInterval(() => {
      setElapsedMs(performance.now() - startTimeRef.current);
    }, 100);

    try {
      await streamContractQuery({
        contractId: activeContract.id,
        query: q,
        gateConfig,
        topK: 5,
        provider: runMode === 'offline' ? 'ollama' : selectedProvider,
        externalConfirmed: runMode === 'external' ? externalConfirmed : false,
        signal: controller.signal,
        onEvent: (evt) => {
          if (evt.type === 'stage_status') {
            onStageEvent?.(evt.payload as StageStatusEvent);
          } else if (evt.type === 'retrieval_result') {
            setRetrieval(evt.payload as RetrievalBundle);
          } else if (evt.type === 'gate_decision') {
            const gate = evt.payload as GateResult;
            setGateResult(gate);
            onGateEvent?.(gate);
            if (!gate.passed) {
              setCardStates({
                drafter: { status: 'waiting', message: 'Not invoked — Gate refused query.' },
                adversarial: { status: 'waiting', message: 'Not invoked — Gate refused query.' },
                mediator: { status: 'waiting', message: 'Not invoked — Gate refused query.' },
              });
            }
          } else if (evt.type === 'agent_status') {
            const data = evt.payload as AgentStatusEvent;
            setCardStates((prev) => ({
              ...prev,
              [data.role]: {
                status: data.status,
                message: data.message ?? prev[data.role].message,
                attempt: data.attempt,
                subRole: data.subRole,
              },
            }));
          } else if (evt.type === 'agent_token') {
            const tok = evt.payload as AgentTokenEvent;
            setTimeline((prev) => {
              const idx = prev.findIndex((t) => t.turnId === tok.turnId);
              if (idx >= 0) {
                const copy = [...prev];
                copy[idx] = {
                  ...copy[idx],
                  rawText: copy[idx].rawText + tok.delta,
                };
                return copy;
              }
              return [
                ...prev,
                {
                  turnId: tok.turnId,
                  round: tok.round,
                  role: tok.role,
                  model: tok.model,
                  attempt: tok.attempt,
                  rawText: tok.delta,
                  status: 'unverified',
                  withdrawn: false,
                  checks: [],
                  timestamp: evt.timestamp,
                },
              ];
            });
          } else if (evt.type === 'agent_turn') {
            const turn = evt.payload as DebateTurnPayload & { turnId?: string };
            const role = turn.role ?? turn.agent;
            const turnId = turn.turnId ?? `trn-${turn.round}-${role}-${turn.attempt}`;
            setTimeline((prev) => {
              const idx = prev.findIndex((t) => t.turnId === turnId);
              const replyToClaimId =
                turn.output.objections?.[0]?.claimId ??
                turn.output.rebuttals?.[0]?.claimId ??
                turn.output.verdicts?.[0]?.claimId;
              const derivedMessage =
                turn.output.claims?.[0]?.message ||
                turn.output.claims?.[0]?.finding ||
                turn.output.objections?.[0]?.message ||
                turn.output.objections?.[0]?.reason ||
                turn.output.rebuttals?.[0]?.message ||
                turn.output.rebuttals?.[0]?.response ||
                turn.output.verdicts?.[0]?.message ||
                turn.output.verdicts?.[0]?.finding;
              const patch: Partial<DebateTimelineTurn> = {
                claims: turn.output.claims,
                objections: turn.output.objections,
                rebuttals: turn.output.rebuttals,
                verdicts: turn.output.verdicts,
                replyToClaimId,
                message: derivedMessage,
              };
              if (idx >= 0) {
                const copy = [...prev];
                copy[idx] = { ...copy[idx], ...patch };
                return copy;
              }
              return [
                ...prev,
                {
                  turnId,
                  round: turn.round,
                  role,
                  attempt: turn.attempt,
                  rawText: '',
                  status: 'unverified',
                  withdrawn: false,
                  checks: [],
                  timestamp: evt.timestamp,
                  ...patch,
                },
              ];
            });
          } else if (evt.type === 'verifier_result') {
            const vData = evt.payload as {
              turnId?: string;
              round: 1 | 2 | 3 | 4;
              role: AgentRole;
              attempt: number;
              checks: VerifierCheckResult[];
              retrying?: boolean;
            };
            const checks = vData.checks ?? [];
            setAllChecks((prev) => [...prev, ...checks]);
            const allFailed = checks.length > 0 && checks.every((c) => !c.passed);
            const anyFailed = checks.some((c) => !c.passed);
            const nextStatus: VerifierTurnStatus = vData.retrying
              ? 'retrying'
              : allFailed
                ? 'rejected'
                : 'passed';

            setTimeline((prev) => {
              const idx = vData.turnId
                ? prev.findIndex((t) => t.turnId === vData.turnId)
                : prev.findIndex((t) => t.round === vData.round && t.attempt === vData.attempt);
              if (idx < 0) return prev;
              const copy = [...prev];
              copy[idx] = {
                ...copy[idx],
                checks,
                status: nextStatus,
                withdrawn: Boolean(vData.retrying) || allFailed || (anyFailed && vData.attempt === 2 && allFailed),
              };
              return copy;
            });
          } else if (evt.type === 'debate_round_summary') {
            const summary = evt.payload as DebateRoundSummary;
            setRoundSummaries((prev) => [...prev, summary]);
          } else if (evt.type === 'debate_saved') {
            const saved = evt.payload as SavedDebateRecord;
            setSavedDebates((prev) => [saved, ...prev.filter((d) => d.id !== saved.id)]);
            setActiveSavedId(saved.id);
          } else if (evt.type === 'final_answer') {
            const fa = evt.payload as {
              status: string;
              finalAnswer?: FinalDebateAnswer;
              agentModels?: AgentModelMap;
              usageSummary?: DebateUsageSummary;
              verdicts?: MediatorVerdict[];
              drafterClaims?: AgentClaim[];
              objections?: Objection[];
              verifierChecks?: VerifierCheckResult[];
              timeline?: DebateTimelineTurn[];
              totalLatencyMs?: number;
            };
            if (fa.totalLatencyMs) setElapsedMs(fa.totalLatencyMs);
            if (fa.agentModels) setActiveAgentModels(fa.agentModels);
            if (fa.usageSummary) setUsageSummary(fa.usageSummary);
            if (fa.timeline && fa.timeline.length > 0) {
              setTimeline(fa.timeline);
              setSelectedTurnIndex(fa.timeline.length - 1);
            }
            if (fa.finalAnswer) {
              setFinalAnswer(fa.finalAnswer);
            } else if (fa.status === 'complete' && fa.verdicts) {
              setFinalAnswer(
                buildFinalDebateAnswer({
                  verdicts: fa.verdicts,
                  drafterClaims: fa.drafterClaims ?? [],
                  objections: fa.objections ?? [],
                  verifierChecks: fa.verifierChecks ?? [],
                  clauses: activeContract.clauses,
                }),
              );
            }
          } else if (evt.type === 'error' || evt.type === 'pipeline_error') {
            const e = evt.payload as { message?: string };
            setErrorMsg(e.message ?? 'Debate stream encountered an error.');
          }
        },
      });
    } catch (err) {
      if ((err as Error).name !== 'AbortError') {
        setErrorMsg((err as Error).message || 'Unable to connect to ClauseGuard debate stream.');
      }
    } finally {
      stopTimer();
      setIsStreaming(false);
    }
  };

  const inspectedClause = useMemo(() => {
    if (!inspectedCitation || !activeContract) return null;
    return activeContract.clauses.find((c) => c.clauseId === inspectedCitation.clauseId) ?? null;
  }, [inspectedCitation, activeContract]);

  const renderHighlightedClauseText = () => {
    if (!inspectedClause || !inspectedCitation) return null;
    const text = inspectedClause.text;
    const [csStart] = inspectedClause.charSpan;
    const sp = inspectedCitation.span;
    if (sp && sp[1] > sp[0] && sp[0] >= csStart && sp[1] <= inspectedClause.charSpan[1] + 4) {
      const relStart = Math.max(0, sp[0] - csStart);
      const relEnd = Math.min(text.length, sp[1] - csStart);
      return (
        <>
          {text.slice(0, relStart)}
          <mark
            data-testid="agents-highlighted-quote"
            className="bg-cg-accent/25 text-cg-text border-b-2 border-cg-accent px-0.5 rounded-sm"
          >
            {text.slice(relStart, relEnd)}
          </mark>
          {text.slice(relEnd)}
        </>
      );
    }
    return text;
  };

  const roomFooterControls =
    timeline.length > 0 ? (
      <div className="w-full flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={isStreaming || (effectiveTurnIndex ?? 0) <= 0}
            onClick={() => handleJumpToTurn((effectiveTurnIndex ?? 0) - 1)}
            aria-label="Previous turn"
            className="p-1.5 rounded-md border border-cg-border bg-cg-bg text-cg-text hover:border-cg-accent disabled:opacity-40 cursor-pointer"
          >
            <ChevronLeft className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            data-testid="debate-replay-toggle"
            disabled={isStreaming}
            onClick={() => {
              if (isReplaying) {
                stopReplay();
              } else {
                const startIdx =
                  selectedTurnIndex !== null && selectedTurnIndex >= timeline.length - 1
                    ? 0
                    : selectedTurnIndex ?? 0;
                setSelectedTurnIndex(startIdx);
                setIsReplaying(true);
              }
            }}
            className="px-2.5 py-1 rounded-md border border-cg-border bg-cg-bg text-cg-text hover:border-cg-accent disabled:opacity-40 cursor-pointer inline-flex items-center gap-1 text-[11px] font-medium"
          >
            {isReplaying ? (
              <>
                <Pause className="w-3 h-3 text-cg-accent" aria-hidden="true" />
                Pause
              </>
            ) : (
              <>
                <Play className="w-3 h-3 text-cg-accent fill-current" aria-hidden="true" />
                Replay
              </>
            )}
          </button>
          <button
            type="button"
            disabled={isStreaming || (effectiveTurnIndex ?? 0) >= timeline.length - 1}
            onClick={() => handleJumpToTurn((effectiveTurnIndex ?? 0) + 1)}
            aria-label="Next turn"
            className="p-1.5 rounded-md border border-cg-border bg-cg-bg text-cg-text hover:border-cg-accent disabled:opacity-40 cursor-pointer"
          >
            <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        </div>

        {/* Jump-to-turn buttons */}
        <div
          className="flex flex-wrap items-center gap-1"
          role="tablist"
          aria-label="Jump to debate turn"
          data-testid="debate-jump-strip"
        >
          {timeline.map((t, idx) => {
            const seat = AGENT_SEATS[roleToSeatId(t.role)];
            const active = effectiveTurnIndex === idx;
            return (
              <button
                key={t.turnId}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`jump-turn-${idx}`}
                onClick={() => handleJumpToTurn(idx)}
                className="px-2 py-1 rounded-md border text-[10px] font-mono transition-colors cursor-pointer whitespace-nowrap"
                style={{
                  borderColor: active ? seat.color : '#2A3448',
                  backgroundColor: active ? '#1A2233' : '#0B0F1A',
                  color: active ? '#F4F1EA' : '#A7AFC0',
                }}
              >
                R{t.round} {seat.shortName}
              </button>
            );
          })}
        </div>
      </div>
    ) : undefined;

  return (
    <section className="max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-8 py-6 space-y-5">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4 border-b border-cg-border pb-4">
        <div>
          <h1 className="text-2xl font-semibold font-display text-cg-text">
            Live 3D Debate Room
          </h1>
          <p className="text-sm text-cg-muted mt-1 max-w-2xl leading-relaxed">
            Ask a question against any uploaded contract. Watch Drafter, Adversarial Counsel, and Mediator debate live around the round glass table with quote verification after every turn.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          {runMode === 'offline' ? (
            <button
              type="button"
              data-testid="agents-provider-locked"
              onClick={() => onRequestRunModeChange?.('external')}
              title="Click to switch to Online 3-Agent debate for non-confidential files"
              className="px-2.5 py-1.5 rounded-lg border border-cg-grounded/40 bg-cg-grounded/10 text-xs font-mono text-cg-grounded hover:bg-cg-grounded/20 transition-colors cursor-pointer"
            >
              ollama · {selectedProviderMeta?.model || healthInfo?.model || 'qwen2.5:7b-instruct'} (offline)
            </button>
          ) : visibleProviders.length > 0 ? (
            <label className="flex items-center gap-1.5 text-xs">
              <span className="sr-only">Model provider</span>
              <select
                data-testid="agents-provider-select"
                value={selectedProvider ?? visibleProviders[0].id}
                onChange={(e) => {
                  const nextId = e.target.value as ProviderId;
                  setSelectedProvider(nextId);
                  const found = visibleProviders.find((p) => p.id === nextId);
                  if (found?.agentModels) setActiveAgentModels(found.agentModels);
                }}
                disabled={isStreaming}
                className="px-2.5 py-1.5 rounded-lg border border-cg-disputed/50 bg-cg-disputed/10 text-xs font-mono text-cg-disputed focus:outline-none focus:ring-2 focus:ring-cg-disputed/60"
              >
                {visibleProviders.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.id === 'openrouter'
                      ? 'openrouter · 3-model debate (online)'
                      : p.id === 'ollama'
                        ? `ollama · ${p.model} (local)`
                        : `gemini · ${p.model} (online)`}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <button
              type="button"
              data-testid="agents-provider-online-pill"
              onClick={() => onRequestRunModeChange?.('offline')}
              title="Click to switch back to Offline Local Ollama for confidential files"
              className="px-2.5 py-1.5 rounded-lg border border-cg-disputed/50 bg-cg-disputed/10 text-xs font-mono text-cg-disputed hover:bg-cg-disputed/20 transition-colors cursor-pointer"
            >
              openrouter · 3-agent debate (online)
            </button>
          )}
          <div
            data-testid="agents-elapsed-timer"
            className="px-3 py-1.5 rounded-lg border border-cg-border bg-cg-surface text-xs font-mono tabular-nums text-cg-text flex items-center gap-1.5"
          >
            <Clock className="w-3.5 h-3.5 text-cg-accent" aria-hidden="true" />
            <span>{formatElapsed(elapsedMs)}</span>
          </div>
          {activeContract && (
            <span className="text-xs text-cg-muted font-mono tabular-nums hidden sm:inline">
              {activeContract.clauseCount} clauses
            </span>
          )}
        </div>
      </div>

      {/* Empty state if no contracts exist */}
      {contracts.length === 0 ? (
        <div className="rounded-2xl border border-cg-border bg-cg-surface p-10 text-center space-y-4 cg-shadow">
          <FileSearch className="w-10 h-10 text-cg-accent mx-auto" aria-hidden="true" />
          <div className="space-y-1">
            <h2 className="text-lg font-semibold font-display text-cg-text">
              Upload a contract to open the debate room
            </h2>
            <p className="text-sm text-cg-muted max-w-md mx-auto">
              ClauseGuard runs strictly on real uploaded contracts with zero demo data. Upload a PDF, DOCX, TXT, or MD file to inspect it with all three agents.
            </p>
          </div>
          <button
            type="button"
            onClick={onOpenUpload}
            className="inline-flex items-center gap-2 px-5 py-2.5 rounded-lg bg-cg-accent text-cg-bg text-sm font-semibold hover:bg-cg-accent-hover transition-colors cursor-pointer cg-gold-glow"
          >
            <Upload className="w-4 h-4" aria-hidden="true" />
            Upload Contract
          </button>
        </div>
      ) : (
        <div className="space-y-5">
          {/* Controls bar: Contract selector + Question box + Start / Stop / Retry + Topic shortcuts */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleRunDebate();
            }}
            className="rounded-2xl border border-cg-border bg-cg-surface p-4 space-y-3 cg-shadow"
          >
            <div className="grid grid-cols-1 md:grid-cols-12 gap-3">
              <label className="md:col-span-3 space-y-1">
                <span className="text-[11px] font-medium text-cg-muted">Contract</span>
                <select
                  data-testid="agents-contract-select"
                  value={activeContract?.id ?? ''}
                  onChange={(e) => onSelectContract(e.target.value)}
                  disabled={isStreaming || loadingContract}
                  className="w-full px-3 py-2 text-sm rounded-lg border border-cg-border bg-cg-bg text-cg-text focus:outline-none focus:ring-2 focus:ring-cg-accent/70"
                >
                  {contracts.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.title}
                    </option>
                  ))}
                </select>
              </label>

              <label className="md:col-span-9 space-y-1">
                <span className="text-[11px] font-medium text-cg-muted">Question</span>
                <div className="flex items-center gap-2">
                  <input
                    data-testid="agents-question-input"
                    type="text"
                    value={question}
                    onChange={(e) => setQuestion(e.target.value)}
                    placeholder="Ask about termination, liability cap, indemnity, governing law..."
                    disabled={isStreaming}
                    className="flex-1 min-w-0 px-3.5 py-2 text-sm rounded-lg border border-cg-border bg-cg-bg text-cg-text placeholder:text-cg-muted/70 focus:outline-none focus:ring-2 focus:ring-cg-accent/70"
                  />
                  {isStreaming ? (
                    <button
                      type="button"
                      data-testid="agents-stop-btn"
                      onClick={handleStop}
                      className="px-4 py-2 rounded-lg bg-cg-refused text-cg-bg text-sm font-semibold hover:opacity-90 transition-opacity flex items-center gap-1.5 shrink-0 cursor-pointer whitespace-nowrap"
                    >
                      <Square className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
                      Stop
                    </button>
                  ) : (
                    <button
                      type="submit"
                      data-testid="agents-submit-btn"
                      disabled={!question.trim() || !activeContract || loadingContract}
                      className="px-4 py-2 rounded-lg bg-cg-accent text-cg-bg text-sm font-semibold hover:bg-cg-accent-hover disabled:opacity-50 transition-colors flex items-center gap-1.5 shrink-0 cursor-pointer cg-gold-glow whitespace-nowrap"
                    >
                      <Play className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
                      Start
                    </button>
                  )}
                  {lastQuery && !isStreaming && (
                    <button
                      type="button"
                      data-testid="agents-retry-btn"
                      onClick={() => void handleRunDebate(lastQuery)}
                      title="Retry last question"
                      className="px-3 py-2 rounded-lg border border-cg-border bg-cg-raised text-cg-text text-sm hover:border-cg-accent transition-colors flex items-center gap-1.5 shrink-0 cursor-pointer whitespace-nowrap"
                    >
                      <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                      <span className="hidden sm:inline">Retry</span>
                    </button>
                  )}
                </div>
              </label>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] text-cg-muted mr-1">Topics:</span>
              {TOPIC_SHORTCUTS.map((t) => (
                <button
                  key={t.label}
                  type="button"
                  disabled={isStreaming || !activeContract}
                  onClick={() => {
                    setQuestion(t.query);
                    void handleRunDebate(t.query);
                  }}
                  className={`px-2.5 py-1 rounded-md text-[11px] font-medium border transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap ${
                    t.label === 'Test Refusal'
                      ? 'border-cg-refused/40 text-cg-refused bg-cg-bg hover:bg-cg-refused/10'
                      : 'border-cg-border text-cg-muted bg-cg-bg hover:text-cg-text hover:border-cg-accent/60'
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </form>

          {/* Privacy Warning + Startup Model Validation */}
          {isExternalProvider && (
            <div
              data-testid="agents-external-warning"
              className="rounded-xl border border-cg-disputed/45 bg-cg-disputed/10 px-4 py-2.5 flex items-start gap-2.5 text-xs text-cg-text/95"
            >
              <AlertTriangle className="w-4 h-4 text-cg-disputed shrink-0 mt-0.5" aria-hidden="true" />
              <div className="leading-relaxed">
                <span className="font-semibold text-cg-disputed">External Provider Notice:</span>{' '}
                Retrieved contract text is sent to <span className="font-mono">{selectedProviderMeta?.id ?? 'external API'}</span>{' '}
                for analysis. For fully offline processing, switch to <span className="font-mono">OFFLINE LOCAL</span> (<span className="font-mono">RUN_MODE=offline</span>).
              </div>
            </div>
          )}

          {selectedProviderMeta?.id === 'openrouter' && failedValidationEntries.length > 0 && (
            <div
              data-testid="agents-model-validation-error"
              className="rounded-xl border border-cg-refused/50 bg-cg-refused/10 px-4 py-2.5 flex items-start gap-2.5 text-xs text-cg-refused"
            >
              <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
              <div className="space-y-1">
                <div className="font-semibold">Startup Model Check Failed</div>
                {failedValidationEntries.map((m) => (
                  <div key={m.envVar} className="font-mono text-[11px] text-cg-text/90">
                    {m.envVar}={m.model} — {m.error ?? 'Not found in OpenRouter catalog'}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Execution error banner (distinct from Gate refusal) */}
          {errorMsg && (
            <div
              role="alert"
              data-testid="agents-error-banner"
              className="rounded-xl border border-cg-refused/60 bg-cg-refused/10 p-3.5 flex items-start justify-between gap-4"
            >
              <div className="flex items-start gap-2.5 text-sm text-cg-refused">
                <AlertTriangle className="w-5 h-5 shrink-0 mt-0.5" aria-hidden="true" />
                <div className="space-y-0.5">
                  <div className="font-semibold">Execution Error (Not a Gate Refusal)</div>
                  <p className="text-xs text-cg-text/90 leading-relaxed">{errorMsg}</p>
                </div>
              </div>
              {lastQuery && !isStreaming && (
                <button
                  type="button"
                  onClick={() => void handleRunDebate(lastQuery)}
                  className="px-3 py-1.5 rounded-lg border border-cg-refused/50 text-xs font-medium text-cg-text hover:bg-cg-refused/20 shrink-0 cursor-pointer"
                >
                  Retry
                </button>
              )}
            </div>
          )}

          {/* Main Split Stage: 3D Debate Room (Left) + Readable 2D Live Transcript (Right) */}
          <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-stretch">
            <div className="xl:col-span-7 flex flex-col">
              <DebateRoom3D
                cardStates={roomCardStates}
                agentModels={displayedAgentModels}
                activeSpeakerId={activeSpeakerId}
                activeSpeech={activeSpeech}
                activeTarget={activeTarget}
                floatingClause={floatingClause}
                contractTitle={activeContract?.title ?? null}
                reducedMotion={reducedMotion}
                onSelectSeat={(seatId) => {
                  const matchIdx = timeline.findIndex((t) => roleToSeatId(t.role) === seatId);
                  if (matchIdx >= 0) handleJumpToTurn(matchIdx);
                }}
                onClickClause={(clause) =>
                  handleCite(clause.clauseId, clause.excerpt, undefined, `Table clause · ${clause.clauseId}`)
                }
                footerControls={roomFooterControls}
              />
            </div>

            {/* Readable 2D Transcript Panel */}
            <div className="xl:col-span-5 rounded-2xl border border-cg-border bg-cg-surface cg-shadow flex flex-col h-[460px] lg:h-[520px] overflow-hidden">
              <div className="px-4 py-3 border-b border-cg-border flex items-center justify-between gap-2 shrink-0">
                <div>
                  <h2 className="text-sm font-semibold font-display text-cg-text">
                    Live Transcript
                  </h2>
                  <p className="text-[11px] text-cg-muted font-mono tabular-nums">
                    {timeline.length} turn(s) · {allChecks.filter((c) => c.passed).length}/{allChecks.length} quotes verified
                  </p>
                </div>
                {gateResult?.passed && (
                  <span
                    data-testid="agents-gate-passed"
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-cg-grounded"
                  >
                    <ShieldCheck className="w-3.5 h-3.5" aria-hidden="true" />
                    Gate k={gateResult.confidenceScore.toFixed(2)}
                  </span>
                )}
              </div>

              <div
                data-testid="agents-timeline"
                className="flex-1 min-h-0 overflow-y-auto workspace-scroll p-3.5 space-y-3"
              >
                {timeline.length === 0 ? (
                  <div className="h-full flex flex-col items-center justify-center text-center px-6 space-y-2">
                    <p className="text-sm text-cg-text font-medium">
                      {gateResult && !gateResult.passed
                        ? 'Gate refused — no agent spoke'
                        : 'Waiting for your question'}
                    </p>
                    <p className="text-xs text-cg-muted max-w-xs leading-relaxed">
                      {gateResult && !gateResult.passed
                        ? 'Review the Gate refusal card below to see the exact scores and closest clauses.'
                        : 'Real replies from the configured models stream here word-for-word. Nothing is scripted or pre-filled.'}
                    </p>
                  </div>
                ) : (
                  timeline.map((turn, idx) => {
                    const seatId = roleToSeatId(turn.role);
                    const seat = AGENT_SEATS[seatId];
                    const vBadge = verifierStatusBadge(turn.status);
                    const VIcon = vBadge.icon;
                    const isActive = effectiveTurnIndex === idx;
                    const displayMessage = getTurnDisplayText(turn);
                    const target = resolveTurnTarget(turn, timeline);
                    const cited = getTurnCitedClause(turn);
                    const showRaw = Boolean(showRawByTurn[turn.turnId]);
                    const firstCheck = turn.checks[0];

                    return (
                      <article
                        key={turn.turnId}
                        ref={(el) => {
                          turnElementRefs.current[turn.turnId] = el;
                        }}
                        data-testid={`debate-turn-${turn.round}-${turn.attempt}`}
                        onClick={() => handleJumpToTurn(idx)}
                        className="rounded-xl border p-3.5 space-y-2.5 transition-colors cursor-pointer"
                        style={{
                          backgroundColor: isActive ? '#1A2233' : '#0E1422',
                          borderColor: turn.withdrawn
                            ? 'rgba(229, 99, 107, 0.5)'
                            : isActive
                              ? seat.color
                              : '#2A3448',
                          opacity: turn.withdrawn ? 0.85 : 1,
                        }}
                      >
                        {/* Speaker header */}
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            <span
                              className="w-2 h-2 rounded-full shrink-0"
                              style={{ backgroundColor: seat.color }}
                              aria-hidden="true"
                            />
                            <span className="text-xs font-semibold text-cg-text truncate">
                              R{turn.round} · {seatRoleLabel(turn.role)}
                            </span>
                            {turn.attempt > 1 && (
                              <span className="text-[10px] font-mono text-cg-muted">
                                retry #{turn.attempt}
                              </span>
                            )}
                          </div>

                          <span
                            className={`inline-flex items-center gap-1 text-[10px] font-medium px-2 py-0.5 rounded border shrink-0 ${vBadge.className}`}
                          >
                            <VIcon className="w-3 h-3" aria-hidden="true" />
                            {turn.status === 'unverified' ? 'Unverified' : vBadge.label}
                          </span>
                        </div>

                        {/* Model ID + whom they answer */}
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[10px] font-mono text-cg-muted">
                          {turn.model && <span className="truncate max-w-[200px]" title={turn.model}>{turn.model}</span>}
                          {target && (
                            <span className="inline-flex items-center gap-1 text-cg-text/80">
                              <CornerDownRight className="w-3 h-3 text-cg-muted" aria-hidden="true" />
                              To {target.label}
                            </span>
                          )}
                          {turn.usage && (
                            <span className="tabular-nums ml-auto">
                              {turn.usage.totalTokens.toLocaleString()} tok · {formatCostUsd(turn.usage.costUsd)}
                            </span>
                          )}
                        </div>

                        {/* Main plain-English spoken text */}
                        {!showRaw ? (
                          <div className="space-y-2">
                            <p
                              className={`text-sm leading-relaxed ${
                                turn.withdrawn ? 'line-through text-cg-muted' : 'text-cg-text'
                              }`}
                            >
                              {displayMessage || (
                                <span className="text-cg-muted italic text-xs">
                                  Streaming response…
                                </span>
                              )}
                            </p>

                            {/* Clicked cited clause */}
                            {cited.clauseId && cited.quote && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleCite(
                                    cited.clauseId!,
                                    cited.quote!,
                                    firstCheck?.matchedSpan,
                                    `${seatRoleLabel(turn.role)} · ${cited.clauseId}`,
                                  );
                                }}
                                className="w-full text-left rounded-lg border border-cg-border bg-cg-bg px-2.5 py-1.5 text-[11px] hover:border-cg-accent transition-colors cursor-pointer flex items-center gap-1.5"
                              >
                                <span className="font-mono text-cg-accent font-semibold shrink-0">
                                  {cited.clauseId}
                                </span>
                                <span className={`truncate ${turn.withdrawn ? 'line-through text-cg-muted' : 'text-cg-muted'}`}>
                                  “{cited.quote}”
                                </span>
                              </button>
                            )}

                            {/* Verifier detail line + independent NLI groundedness */}
                            {firstCheck && (
                              <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-mono">
                                <span
                                  className={
                                    firstCheck.passed ? 'text-cg-grounded' : 'text-cg-refused'
                                  }
                                >
                                  {firstCheck.passed ? 'Verified' : 'Rejected · Withdrawn'} (
                                  {Math.round(firstCheck.matchScore * 100)}% match)
                                  {!firstCheck.passed ? ` — ${firstCheck.reason}` : ''}
                                </span>
                                {firstCheck.fuzzyPass && (
                                  <span
                                    data-testid="verifier-fuzzy-pass-badge"
                                    className="px-1.5 py-0.5 rounded border border-cg-disputed/40 bg-cg-disputed/10 text-cg-disputed"
                                  >
                                    Fuzzy Pass
                                  </span>
                                )}
                                {firstCheck.groundedness && (
                                  <span
                                    data-testid="verifier-groundedness-badge"
                                    title={firstCheck.groundedness.detail ?? firstCheck.groundedness.model}
                                    className={`px-1.5 py-0.5 rounded border ${groundednessBadge(firstCheck.groundedness).className}`}
                                  >
                                    {groundednessBadge(firstCheck.groundedness).label}
                                  </span>
                                )}
                              </div>
                            )}

                            {/* Extra items if more than 1 claim/objection */}
                            {turn.claims && turn.claims.length > 1 && (
                              <div className="pt-1 text-[10px] font-mono text-cg-muted">
                                +{turn.claims.length - 1} more claim(s) in this turn
                              </div>
                            )}
                            {turn.objections && turn.objections.length > 1 && (
                              <div className="pt-1 text-[10px] font-mono text-cg-muted">
                                +{turn.objections.length - 1} more objection(s) in this turn
                              </div>
                            )}
                          </div>
                        ) : (
                          <div className="rounded-lg border border-cg-border bg-cg-bg p-2.5 text-[11px] font-mono text-cg-text/90 whitespace-pre-wrap break-words max-h-40 overflow-y-auto workspace-scroll">
                            {turn.rawText || 'Waiting for stream tokens…'}
                          </div>
                        )}

                        {turn.rawText && (
                          <div className="flex justify-end">
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setShowRawByTurn((prev) => ({
                                  ...prev,
                                  [turn.turnId]: !prev[turn.turnId],
                                }));
                              }}
                              className="text-[10px] text-cg-muted hover:text-cg-text underline cursor-pointer"
                            >
                              {showRaw ? 'Plain text' : 'Raw JSON'}
                            </button>
                          </div>
                        )}
                      </article>
                    );
                  })
                )}
              </div>
            </div>
          </div>

          {/* Gate Refusal Card */}
          {gateResult && !gateResult.passed && (
            <div
              data-testid="agents-gate-refusal"
              className="rounded-2xl border border-cg-refused/60 bg-cg-surface p-6 space-y-4 cg-shadow"
            >
              <div className="flex items-start gap-3">
                <div className="w-10 h-10 rounded-xl border border-cg-refused/40 bg-cg-refused/10 flex items-center justify-center shrink-0">
                  <ShieldAlert className="w-5 h-5 text-cg-refused" aria-hidden="true" />
                </div>
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-base font-semibold font-display text-cg-text">
                      Not enough evidence · Gate Refused
                    </h2>
                    <span className="text-[11px] font-medium px-2 py-0.5 rounded-md border border-cg-refused/40 text-cg-refused bg-cg-refused/10">
                      No agent ran
                    </span>
                  </div>
                  <p className="text-sm text-cg-muted leading-relaxed">{gateResult.reason}</p>
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2 text-xs font-mono tabular-nums">
                {[
                  ['k', gateResult.confidenceScore.toFixed(3)],
                  ['τ', gateResult.configUsed.tau.toFixed(2)],
                  ['s₁', gateResult.s1.toFixed(3)],
                  ['s₂', gateResult.s2.toFixed(3)],
                  ['s₁−s₂', gateResult.margin.toFixed(3)],
                  ['δ', gateResult.configUsed.delta.toFixed(2)],
                  ['a', gateResult.agreement.toFixed(2)],
                ].map(([lbl, val]) => (
                  <div key={lbl} className="rounded-lg border border-cg-border bg-cg-bg px-3 py-2">
                    <div className="text-[10px] text-cg-muted">{lbl}</div>
                    <div className="text-cg-text font-semibold">{val}</div>
                  </div>
                ))}
              </div>

              {gateResult.topCandidates.length > 0 && (
                <div className="space-y-2">
                  <div className="text-xs font-medium text-cg-muted">
                    Closest clauses reviewed by the Gate (click to inspect):
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    {gateResult.topCandidates.map((hit) => (
                      <button
                        key={hit.id}
                        type="button"
                        onClick={() => handleCite(hit.id, hit.text.slice(0, 140), hit.charSpan, `Closest: ${hit.id}`)}
                        className="text-left rounded-xl border border-cg-border bg-cg-bg p-3 hover:border-cg-accent transition-colors cursor-pointer space-y-1"
                      >
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="font-mono text-cg-accent font-medium truncate">{hit.id}</span>
                          <span className="font-mono tabular-nums text-cg-muted shrink-0">
                            p.{hit.pageRange[0]} · {hit.finalScore.toFixed(3)}
                          </span>
                        </div>
                        <div className="text-xs font-medium text-cg-text truncate">{hit.heading}</div>
                        <p className="text-[11px] text-cg-muted line-clamp-2">{hit.text}</p>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Inline Contract Quote Preview Drawer */}
          {inspectedCitation && (
            <div
              data-testid="agents-quote-drawer"
              className="rounded-2xl border border-cg-accent/60 bg-cg-surface p-5 space-y-3 cg-shadow"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[11px] font-mono text-cg-accent">
                    Cited Clause Highlight
                  </div>
                  <h3 className="text-sm font-semibold text-cg-text truncate mt-0.5">
                    {inspectedCitation.clauseId}
                    {inspectedCitation.pageRange ? ` · p.${inspectedCitation.pageRange[0]}` : ''}
                    {inspectedClause ? ` — ${inspectedClause.heading}` : ''}
                  </h3>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() =>
                      onOpenCitationInWorkspace(
                        inspectedCitation.clauseId,
                        inspectedCitation.span,
                        inspectedCitation.label ?? inspectedCitation.clauseId,
                      )
                    }
                    className="py-1.5 px-3 rounded-lg bg-cg-accent text-cg-bg text-xs font-semibold hover:bg-cg-accent-hover transition-colors flex items-center gap-1.5 cursor-pointer"
                  >
                    Open in Workspace
                    <ArrowUpRight className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    aria-label="Close quote preview"
                    onClick={() => setInspectedCitation(null)}
                    className="p-1.5 rounded-md text-cg-muted hover:text-cg-text hover:bg-cg-raised cursor-pointer"
                  >
                    <X className="w-4 h-4" aria-hidden="true" />
                  </button>
                </div>
              </div>

              {inspectedClause ? (
                <div className="rounded-xl border border-cg-border bg-cg-bg p-3.5 text-xs leading-relaxed text-cg-text/95 max-h-56 overflow-y-auto workspace-scroll">
                  {renderHighlightedClauseText()}
                </div>
              ) : (
                <p className="text-xs text-cg-muted">Clause text not found in current contract.</p>
              )}
            </div>
          )}

          {/* Final Verdict Card (Verified Claims Only) */}
          {finalAnswer && gateResult?.passed && (
            <div
              data-testid="agents-final-answer"
              className="rounded-2xl border border-cg-accent/50 bg-cg-raised p-6 space-y-5 cg-shadow"
            >
              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-cg-border pb-4">
                <div className="space-y-0.5">
                  <div className="text-xs font-mono text-cg-accent">
                    Final Verdict · Verified Claims Only
                  </div>
                  <h2 className="text-lg font-semibold font-display text-cg-text">
                    Mediator Decision
                  </h2>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <span
                    data-testid="final-answer-verdict"
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-xs font-semibold capitalize ${
                      finalAnswer.verdict === 'grounded'
                        ? 'text-cg-grounded border-cg-grounded/40 bg-cg-grounded/10'
                        : finalAnswer.verdict === 'disputed'
                          ? 'text-cg-disputed border-cg-disputed/40 bg-cg-disputed/10'
                          : 'text-cg-refused border-cg-refused/40 bg-cg-refused/10'
                    }`}
                  >
                    {finalAnswer.verdict === 'grounded' && <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />}
                    {finalAnswer.verdict === 'disputed' && <AlertTriangle className="w-3.5 h-3.5" aria-hidden="true" />}
                    {finalAnswer.verdict === 'refused' && <XCircle className="w-3.5 h-3.5" aria-hidden="true" />}
                    {finalAnswer.verdict}
                  </span>
                  <span className={`px-2.5 py-1 rounded-md border text-xs font-medium capitalize ${riskBadgeStyle(finalAnswer.riskLevel)}`}>
                    {finalAnswer.riskLevel} risk
                  </span>
                </div>
              </div>

              <p className="text-base text-cg-text leading-relaxed max-w-4xl">
                {finalAnswer.plainLanguageAnswer}
              </p>

              <div className="flex flex-wrap items-center gap-4 text-xs font-mono text-cg-muted">
                <span className="text-cg-grounded">
                  {finalAnswer.verifiedClaimCount} verified claim(s)
                </span>
                {finalAnswer.withdrawnClaimCount > 0 && (
                  <span className="text-cg-refused">
                    {finalAnswer.withdrawnClaimCount} rejected withdrawn
                  </span>
                )}
                {roundSummaries.length > 0 && (
                  <span>
                    {roundSummaries.filter((r) => r.status !== 'skipped').length} active round(s)
                  </span>
                )}
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                {finalAnswer.supportingQuotes.length > 0 && (
                  <div className="space-y-2">
                    <div className="text-xs font-semibold text-cg-muted">
                      Supporting Quotes
                    </div>
                    <div className="space-y-2">
                      {finalAnswer.supportingQuotes.map((sq, idx) => (
                        <button
                          key={`${sq.claimId}-${sq.clauseId}-${idx}`}
                          type="button"
                          onClick={() => handleCite(sq.clauseId, sq.quote, sq.charSpan, `Supporting · ${sq.clauseId}`)}
                          className="w-full text-left rounded-xl border border-cg-border bg-cg-surface p-3 hover:border-cg-accent transition-colors cursor-pointer space-y-1"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-mono">
                            <span className="text-cg-accent font-medium truncate">
                              {sq.clauseId}{sq.heading ? ` · ${sq.heading}` : ''}
                            </span>
                            <div className="flex items-center gap-1.5 shrink-0">
                              {sq.fuzzyPass && (
                                <span
                                  data-testid="supporting-quote-fuzzy-badge"
                                  className="px-1.5 py-0.5 rounded border border-cg-disputed/40 bg-cg-disputed/10 text-[10px] text-cg-disputed"
                                >
                                  Fuzzy Pass
                                </span>
                              )}
                              {sq.groundedness && (
                                <span
                                  data-testid="supporting-quote-groundedness-badge"
                                  title={sq.groundedness.detail ?? sq.groundedness.model}
                                  className={`px-1.5 py-0.5 rounded border text-[10px] ${groundednessBadge(sq.groundedness).className}`}
                                >
                                  {groundednessBadge(sq.groundedness).label}
                                </span>
                              )}
                              <span className="text-cg-grounded tabular-nums">
                                {Math.round(sq.matchScore * 100)}% match
                              </span>
                            </div>
                          </div>
                          <p className="text-xs text-cg-text/90 leading-relaxed">“{sq.quote}”</p>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {finalAnswer.dissent.filter(isMeaningfulDissent).length > 0 && (
                  <div className="rounded-xl border border-cg-disputed/40 bg-cg-disputed/8 p-4 space-y-2 self-start">
                    <div className="text-xs font-semibold text-cg-disputed flex items-center gap-1.5">
                      <AlertTriangle className="w-3.5 h-3.5" aria-hidden="true" />
                      Disagreements & Exceptions
                    </div>
                    <ul className="space-y-1.5 text-xs text-cg-text/90 leading-relaxed list-disc pl-4">
                      {finalAnswer.dissent.filter(isMeaningfulDissent).map((d, i) => (
                        <li key={i}>{d}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>

              {usageSummary && (
                <div
                  data-testid="agents-usage-summary"
                  className="rounded-xl border border-cg-border bg-cg-surface p-4 space-y-2.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-semibold text-cg-muted">
                      Models, Tokens & Cost
                    </span>
                    <span className="font-mono tabular-nums text-cg-text font-semibold">
                      {usageSummary.totalTokens.toLocaleString()} tokens ({usageSummary.promptTokens.toLocaleString()} in / {usageSummary.completionTokens.toLocaleString()} out) · {formatCostUsd(usageSummary.costUsd)}
                    </span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-[11px] font-mono">
                    {(['drafter', 'adversarial', 'mediator'] as AgentCardId[]).map((role) => {
                      const row = usageSummary.byAgent[role];
                      if (!row) return null;
                      return (
                        <div key={role} className="rounded-lg border border-cg-border bg-cg-bg px-3 py-2 space-y-0.5">
                          <div className="flex items-center gap-1.5 text-cg-muted">
                            <span
                              className="w-2 h-2 rounded-full shrink-0"
                              style={{ backgroundColor: AGENT_SEATS[role].color }}
                              aria-hidden="true"
                            />
                            <span>{AGENT_SEATS[role].name}</span>
                          </div>
                          <div className="text-cg-accent truncate" title={row.model}>{row.model}</div>
                          <div className="text-cg-text/90 tabular-nums">
                            {row.totalTokens.toLocaleString()} tok · {formatCostUsd(row.costUsd)}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Saved Debates Library (per contract, with one-click Replay!) */}
          <div className="rounded-2xl border border-cg-border bg-cg-surface p-5 space-y-3 cg-shadow">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <History className="w-4 h-4 text-cg-accent" aria-hidden="true" />
                <h2 className="text-sm font-semibold font-display text-cg-text">
                  Saved Debates
                </h2>
              </div>
              <span className="text-xs font-mono text-cg-muted tabular-nums">
                {savedDebates.length} saved
              </span>
            </div>

            {savedDebates.length === 0 ? (
              <p className="text-xs text-cg-muted leading-relaxed">
                No saved debates yet for this contract. Every completed, refused, or stopped debate saves automatically for instant replay.
              </p>
            ) : (
              <div
                className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3"
                data-testid="agents-saved-debates"
              >
                {savedDebates.map((rec) => {
                  const isSelected = activeSavedId === rec.id;
                  const statusColor =
                    rec.status === 'complete'
                      ? 'text-cg-grounded'
                      : rec.status === 'refused' || rec.status === 'error'
                        ? 'text-cg-refused'
                        : 'text-cg-muted';
                  return (
                    <div
                      key={rec.id}
                      role="button"
                      tabIndex={0}
                      onClick={() => handleLoadSaved(rec, false)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          handleLoadSaved(rec, false);
                        }
                      }}
                      className={`rounded-xl border p-3.5 transition-colors cursor-pointer space-y-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cg-accent ${
                        isSelected
                          ? 'border-cg-accent bg-cg-raised'
                          : 'border-cg-border bg-cg-bg hover:border-cg-border-strong'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <p className="text-xs font-medium text-cg-text line-clamp-2 leading-snug">
                          {rec.query}
                        </p>
                        <button
                          type="button"
                          aria-label={`Delete saved debate ${rec.query}`}
                          onClick={(e) => void handleDeleteSaved(rec.id, e)}
                          className="p-1 rounded text-cg-muted hover:text-cg-refused hover:bg-cg-surface shrink-0 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>
                      </div>
                      <div className="flex items-center justify-between gap-2 text-[11px] font-mono">
                        <span className={`capitalize font-medium ${statusColor}`}>
                          {rec.status}
                          {rec.finalAnswer && rec.status === 'complete' ? ` · ${rec.finalAnswer.verdict}` : ''}
                        </span>
                        <span
                          data-testid="saved-debate-run-mode"
                          className={`px-1.5 py-0.5 rounded border text-[9px] font-semibold uppercase tracking-wider ${
                            rec.runMode === 'external'
                              ? 'border-cg-disputed/50 bg-cg-disputed/10 text-cg-disputed'
                              : 'border-cg-grounded/40 bg-cg-grounded/10 text-cg-grounded'
                          }`}
                        >
                          {rec.runMode === 'external' ? 'EXTERNAL' : 'OFFLINE'}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-2 pt-1 border-t border-cg-border/60">
                        <span className="text-[10px] text-cg-muted font-mono truncate">
                          {rec.usageSummary
                            ? `${rec.usageSummary.totalTokens.toLocaleString()} tok · ${formatCostUsd(rec.usageSummary.costUsd)}`
                            : rec.model}
                        </span>
                        <span className="text-[10px] text-cg-muted font-mono tabular-nums shrink-0">
                          {formatElapsed(rec.elapsedMs)}
                        </span>
                        {rec.timeline && rec.timeline.length > 0 && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleLoadSaved(rec, true);
                            }}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-cg-border bg-cg-surface text-[10px] font-medium text-cg-accent hover:border-cg-accent cursor-pointer shrink-0"
                          >
                            <Play className="w-2.5 h-2.5 fill-current" aria-hidden="true" />
                            Replay
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
