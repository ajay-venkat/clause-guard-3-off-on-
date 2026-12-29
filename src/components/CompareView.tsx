import { useState } from 'react';
import { ArrowRight, CheckCircle2, Loader2, ShieldAlert } from 'lucide-react';
import { compareRetrievalModes } from '../api/client';
import type { ContractSummary, GateConfig, GateResult, RetrievalBundle } from '../core/types';

interface CompareViewProps {
  contracts: ContractSummary[];
  activeContractId: string;
  onSelectContract: (id: string) => void;
  gateConfig: GateConfig;
  onInspectClause: (contractId: string, clauseId: string) => void;
}

const SAMPLE_COMPARE_QUERIES = [
  'What is the general aggregate liability cap and data breach super-cap?',
  'Can Customer terminate for convenience and what early termination fee applies?',
  'How does auto-renewal work and what notice period stops renewal?',
  'What are the cryptocurrency staking rewards and token vesting schedules?',
];

export function CompareView({
  contracts,
  activeContractId,
  onSelectContract,
  gateConfig,
  onInspectClause,
}: CompareViewProps) {
  const [query, setQuery] = useState(SAMPLE_COMPARE_QUERIES[0]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{
    query: string;
    contractTitle: string;
    clauseMode: { retrieval: RetrievalBundle; gate: GateResult };
    chunkMode: { retrieval: RetrievalBundle; gate: GateResult };
  } | null>(null);

  const runCompare = async (overrideQuery?: string) => {
    const q = (overrideQuery ?? query).trim();
    if (!q || !activeContractId) return;
    setQuery(q);
    setLoading(true);
    setError(null);
    try {
      const res = await compareRetrievalModes({ contractId: activeContractId, query: q, gateConfig });
      setResult(res);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 space-y-6">
      <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4 border-b border-slate-200 dark:border-[#2A3448] pb-6">
        <div>
          <h1 className="text-2xl font-bold font-display text-slate-900 dark:text-[#F4F1EA] text-balance">
            Clause Tree vs. 512-Token Chunk Baseline
          </h1>
          <p className="text-sm text-slate-600 dark:text-[#A7AFC0] mt-1 max-w-2xl">
            Run identical queries across the hierarchical clause index and the overlapping 512-token (64 overlap) chunk baseline to inspect citation granularity, margin separation, and confidence gate decisions.
          </p>
        </div>
        <label className="block space-y-1 shrink-0">
          <span className="text-xs font-medium text-[#A7AFC0] dark:text-[#A7AFC0]">Active Contract</span>
          <select
            value={activeContractId}
            onChange={(e) => onSelectContract(e.target.value)}
            className="block w-full sm:w-64 px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-[#2A3448] bg-white dark:bg-[#121826]"
          >
            {contracts.map((c) => (
              <option key={c.id} value={c.id}>
                {c.title}
              </option>
            ))}
          </select>
        </label>
      </div>

      {/* Query controls */}
      <div className="rounded-xl border border-slate-200 dark:border-[#2A3448] bg-white dark:bg-[#121826] p-5 space-y-4">
        <div className="flex flex-col sm:flex-row gap-3">
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && runCompare()}
            placeholder="Enter a legal query to compare clause vs chunk retrieval..."
            className="flex-1 px-4 py-2.5 text-sm rounded-lg border border-slate-300 dark:border-[#2A3448] bg-slate-50 dark:bg-[#0B0F1A] focus:outline-none focus:ring-2 focus:ring-[#D4AF6A]/60"
            aria-label="Comparison query"
          />
          <button
            type="button"
            onClick={() => runCompare()}
            disabled={loading}
            className="px-5 py-2.5 rounded-lg bg-[#D4AF6A] text-[#0B0F1A] font-semibold text-sm font-medium hover:bg-[#E0BE7D] disabled:opacity-60 transition-colors flex items-center justify-center gap-2 whitespace-nowrap cursor-pointer"
          >
            {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <ArrowRight className="w-4 h-4" />}
            Run Comparison
          </button>
        </div>

        <div className="flex flex-wrap gap-2">
          {SAMPLE_COMPARE_QUERIES.map((sample) => (
            <button
              key={sample}
              type="button"
              onClick={() => runCompare(sample)}
              className="px-3 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-[#2A3448] bg-slate-50 dark:bg-[#0B0F1A] text-slate-700 dark:text-[#D5DAE5] hover:border-[#D4AF6A]/60 transition-colors cursor-pointer text-left"
            >
              {sample}
            </button>
          ))}
        </div>

        {error && (
          <div className="text-xs text-[#E5636B]">{error}</div>
        )}
      </div>

      {!result && !loading && (
        <div className="rounded-xl border border-slate-200 dark:border-[#2A3448] bg-white dark:bg-[#121826] p-10 text-center">
          <p className="text-sm text-slate-600 dark:text-[#A7AFC0]">
            Select a sample query above or enter your own, then click Run Comparison to inspect side-by-side retrieval behavior.
          </p>
        </div>
      )}

      {result && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
          {[
            {
              title: 'ClauseGuard Hierarchical Index',
              subtitle: 'Article → Section → Clause → Sub-clause',
              mode: result.clauseMode,
              isClause: true,
            },
            {
              title: 'Baseline Fixed-Window Chunks',
              subtitle: '512 tokens · 64 token overlap · no headings',
              mode: result.chunkMode,
              isClause: false,
            },
          ].map((col) => (
            <div
              key={col.title}
              className="rounded-xl border border-slate-200 dark:border-[#2A3448] bg-white dark:bg-[#121826] overflow-hidden"
            >
              <div className="p-5 border-b border-slate-200 dark:border-[#2A3448] flex items-start justify-between gap-3">
                <div>
                  <h2 className="text-base font-semibold font-display">{col.title}</h2>
                  <p className="text-xs text-[#A7AFC0] dark:text-[#A7AFC0] mt-0.5">{col.subtitle}</p>
                </div>
                <div
                  className={`inline-flex items-center gap-1.5 text-xs font-medium shrink-0 ${
                    col.mode.gate.passed
                      ? 'text-[#3FBF8F]'
                      : 'text-[#E5636B]'
                  }`}
                >
                  {col.mode.gate.passed ? (
                    <>
                      <CheckCircle2 className="w-4 h-4" />
                      Gate Passed
                    </>
                  ) : (
                    <>
                      <ShieldAlert className="w-4 h-4" />
                      Gate Refused
                    </>
                  )}
                </div>
              </div>

              <div className="px-5 py-3 bg-slate-50/70 dark:bg-[#0B0F1A]/60 border-b border-slate-200 dark:border-[#2A3448] grid grid-cols-4 gap-3 text-xs">
                <div>
                  <div className="text-[#A7AFC0] dark:text-[#A7AFC0]">Confidence k</div>
                  <div className="font-mono font-semibold tabular-nums mt-0.5">
                    {col.mode.gate.confidenceScore.toFixed(3)}
                  </div>
                </div>
                <div>
                  <div className="text-[#A7AFC0] dark:text-[#A7AFC0]">Margin s₁−s₂</div>
                  <div className="font-mono font-semibold tabular-nums mt-0.5">
                    {col.mode.gate.margin.toFixed(3)}
                  </div>
                </div>
                <div>
                  <div className="text-[#A7AFC0] dark:text-[#A7AFC0]">Agreement a</div>
                  <div className="font-mono font-semibold tabular-nums mt-0.5">
                    {col.mode.gate.agreement.toFixed(2)}
                  </div>
                </div>
                <div>
                  <div className="text-[#A7AFC0] dark:text-[#A7AFC0]">Latency</div>
                  <div className="font-mono font-semibold tabular-nums mt-0.5">
                    {col.mode.retrieval.latencyMs.toFixed(1)} ms
                  </div>
                </div>
              </div>

              <div className="divide-y divide-slate-200 dark:divide-[#2A3448]">
                {col.mode.retrieval.hits.length === 0 ? (
                  <div className="p-6 text-xs text-[#A7AFC0]">No matching candidates retrieved.</div>
                ) : (
                  col.mode.retrieval.hits.map((hit, idx) => (
                    <div key={hit.id} className="p-4 space-y-2 hover:bg-slate-50 dark:hover:bg-slate-900/40 transition-colors">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 text-xs font-mono text-[#D4AF6A] tabular-nums">
                            <span>#{idx + 1}</span>
                            <span>·</span>
                            <span>{hit.id}</span>
                            <span>·</span>
                            <span className="text-[#A7AFC0]">
                              p.{hit.pageRange[0]}
                              {hit.pageRange[1] !== hit.pageRange[0] ? `–${hit.pageRange[1]}` : ''}
                            </span>
                          </div>
                          <div className="text-sm font-medium text-slate-900 dark:text-[#F4F1EA] mt-0.5 truncate">
                            {hit.heading}
                          </div>
                        </div>
                        <div className="text-right shrink-0 font-mono text-xs tabular-nums">
                          <div className="font-semibold text-slate-900 dark:text-[#F4F1EA]">
                            {hit.finalScore.toFixed(3)}
                          </div>
                          <div className="text-[11px] text-[#A7AFC0]">
                            D:{hit.denseScore.toFixed(2)} B:{hit.bm25Score.toFixed(1)}
                          </div>
                        </div>
                      </div>
                      <p className="text-xs text-slate-600 dark:text-[#D5DAE5] leading-relaxed line-clamp-4">
                        {hit.text}
                      </p>
                      <div className="flex items-center justify-between text-[11px] text-[#A7AFC0] font-mono tabular-nums">
                        <span>
                          chars {hit.charSpan[0]}–{hit.charSpan[1]} ({hit.charSpan[1] - hit.charSpan[0]} chars)
                        </span>
                        {col.isClause && (
                          <button
                            type="button"
                            onClick={() => onInspectClause(activeContractId, hit.id)}
                            className="text-[#D4AF6A] hover:underline font-sans font-medium cursor-pointer"
                          >
                            Open in workspace
                          </button>
                        )}
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
