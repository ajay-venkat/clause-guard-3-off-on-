import { useEffect, useState } from 'react';
import { Loader2, SlidersHorizontal, RefreshCw } from 'lucide-react';
import { runEvaluation } from '../api/client';
import type { EvaluationReport, GateConfig } from '../core/types';

interface EvaluateViewProps {
  gateConfig: GateConfig;
  onApplyTunedConfig: (cfg: GateConfig) => void;
}

export function EvaluateView({ gateConfig, onApplyTunedConfig }: EvaluateViewProps) {
  const [report, setReport] = useState<EvaluationReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [appliedBanner, setAppliedBanner] = useState(false);

  const loadEval = async (reTune: boolean) => {
    setLoading(true);
    setError(null);
    setAppliedBanner(false);
    try {
      const rep = await runEvaluation({
        reTune,
        gateConfig: reTune ? undefined : gateConfig,
      });
      setReport(rep);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadEval(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleApplyTuned = () => {
    if (!report) return;
    onApplyTunedConfig(report.tunedParams);
    setAppliedBanner(true);
  };

  const renderCoverageSvg = (rep: EvaluationReport) => {
    const w = 520;
    const h = 250;
    const padL = 44;
    const padR = 20;
    const padT = 18;
    const padB = 48;
    const innerW = w - padL - padR;
    const innerH = h - padT - padB;

    const points = [...rep.coverageCurve].sort((a, b) => a.coverage - b.coverage);
    const toX = (cov: number) => padL + cov * innerW;
    const toY = (acc: number) => padT + (1 - acc) * innerH;

    const linePath = points
      .map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${toX(p.coverage).toFixed(1)} ${toY(p.accuracy).toFixed(1)}`)
      .join(' ');

    return (
      <svg viewBox={`0 0 ${w} ${h}`} className="w-full h-auto" role="img" aria-label="Coverage versus accuracy curve across tau thresholds">
        {[0, 0.25, 0.5, 0.75, 1].map((tick) => (
          <g key={tick}>
            <line
              x1={padL}
              y1={toY(tick)}
              x2={w - padR}
              y2={toY(tick)}
              stroke="currentColor"
              className="text-slate-200 dark:text-slate-800"
              strokeWidth="1"
            />
            <text
              x={padL - 8}
              y={toY(tick) + 4}
              textAnchor="end"
              className="fill-slate-500 text-[10px] font-mono tabular-nums"
            >
              {(tick * 100).toFixed(0)}%
            </text>
          </g>
        ))}

        {[0, 0.25, 0.5, 0.75, 1].map((tick) => (
          <text
            key={tick}
            x={toX(tick)}
            y={h - 24}
            textAnchor="middle"
            className="fill-[#A7AFC0] text-[10px] font-mono tabular-nums"
          >
            {(tick * 100).toFixed(0)}%
          </text>
        ))}

        <path d={linePath} fill="none" stroke="#D4AF6A" strokeWidth="2.5" strokeLinejoin="round" />

        {points.map((p) => (
          <g key={p.tau}>
            <circle cx={toX(p.coverage)} cy={toY(p.accuracy)} r="4" fill="#D4AF6A" />
            <title>
              τ = {p.tau.toFixed(2)} · Coverage {(p.coverage * 100).toFixed(1)}% · Accuracy {(p.accuracy * 100).toFixed(1)}%
            </title>
          </g>
        ))}

        <text x={padL + innerW / 2} y={h - 5} textAnchor="middle" className="fill-[#A7AFC0] text-[11px]">
          Coverage (Queries Answered)
        </text>
      </svg>
    );
  };

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 space-y-6">
      <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4 border-b border-slate-200 dark:border-[#2A3448] pb-6">
        <div>
          <h1 className="text-2xl font-bold font-display text-slate-900 dark:text-[#F4F1EA] text-balance">
            Retrieval & Confidence Gate Evaluation
          </h1>
          <p className="text-sm text-slate-600 dark:text-[#A7AFC0] mt-1 max-w-2xl">
            Computed directly from live benchmark queries over the bundled CUAD-style agreements, comparing hierarchical clause segmentation against the 512-token (64 overlap) chunk baseline with 95% bootstrap confidence intervals.
          </p>
        </div>
        <div className="flex items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={() => loadEval(false)}
            disabled={loading}
            className="px-3.5 py-2 rounded-lg border border-slate-300 dark:border-[#2A3448] text-xs font-medium hover:bg-slate-100 dark:hover:bg-[#1A2233] transition-colors flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Evaluate Active Gate
          </button>
          <button
            type="button"
            onClick={() => loadEval(true)}
            disabled={loading}
            className="px-4 py-2 rounded-lg bg-[#D4AF6A] text-[#0B0F1A] font-semibold text-xs font-medium hover:bg-[#E0BE7D] disabled:opacity-60 transition-colors flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
            Tune on Validation Split
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-[#E5636B]/40 bg-[#E5636B]/12 p-3 text-xs text-[#E5636B]">
          {error}
        </div>
      )}

      {loading && !report && (
        <div className="rounded-xl border border-slate-200 dark:border-[#2A3448] bg-white dark:bg-[#121826] p-12 flex items-center justify-center gap-3 text-sm text-[#A7AFC0]">
          <Loader2 className="w-4 h-4 animate-spin" />
          Running retrieval & gating benchmark...
        </div>
      )}

      {report && (
        <>
          {/* Split, Token Budget & Tuned Parameters Strip */}
          <div className="rounded-xl border border-slate-200 dark:border-[#2A3448] bg-white dark:bg-[#121826] p-5 space-y-4">
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-[1.45fr_1fr_1fr_1fr_1.1fr] gap-x-6 gap-y-4 text-xs">
                <div>
                  <div className="text-[#A7AFC0] dark:text-[#A7AFC0]">Split Ratio</div>
                  <div className="font-mono font-semibold text-sm tabular-nums mt-0.5 whitespace-nowrap">
                    {report.validationCases} val / {report.testCases} test ({report.splitRatio})
                  </div>
                </div>
                <div>
                  <div className="text-[#A7AFC0] dark:text-[#A7AFC0]">Gate Source</div>
                  <div className="font-mono font-semibold text-sm mt-0.5 text-[#D4AF6A]">
                    Sigmoid s₁, s₂
                  </div>
                </div>
                <div>
                  <div className="text-[#A7AFC0] dark:text-[#A7AFC0]">τ / δ (FR ≤ {(report.falseRefusalLimit * 100).toFixed(0)}%)</div>
                  <div className="font-mono font-semibold text-sm tabular-nums mt-0.5">
                    {report.tunedParams.tau.toFixed(2)} / {report.tunedParams.delta.toFixed(2)}
                  </div>
                </div>
                <div>
                  <div className="text-[#A7AFC0] dark:text-[#A7AFC0]">Retrieval (RRF k)</div>
                  <div className="font-mono font-semibold text-sm tabular-nums mt-0.5">
                    top-{report.retrievalConfig.topK} · k={report.retrievalConfig.rrfK}
                  </div>
                </div>
                <div>
                  <div className="text-[#A7AFC0] dark:text-[#A7AFC0]">Token Ceiling</div>
                  <div className="font-mono font-semibold text-sm tabular-nums mt-0.5">
                    {report.maxClauseTokens}/450 · {report.maxChunkTokens}/512
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-3 shrink-0">
                {appliedBanner && (
                  <span className="text-xs text-[#3FBF8F] font-medium">
                    Applied to Workspace
                  </span>
                )}
                <button
                  type="button"
                  onClick={handleApplyTuned}
                  className="px-3.5 py-2 rounded-lg border border-[#D4AF6A]/45 bg-[#D4AF6A]/12 text-[#D4AF6A] text-xs font-medium hover:bg-[#E0BE7D]/20 transition-colors cursor-pointer whitespace-nowrap"
                >
                  Apply Parameters
                </button>
              </div>
            </div>
            <div className="pt-3 border-t border-[#2A3448] flex flex-wrap items-center justify-between gap-2 text-xs text-[#A7AFC0]">
              <span className="font-mono tabular-nums">
                1-Call Benchmark: {report.benchmarkEstimate.singleCallMs ? `${report.benchmarkEstimate.singleCallMs} ms` : 'pending'} · Timeout: {(report.benchmarkEstimate.recommendedTimeoutMs / 1000).toFixed(1)}s · Est. Full Eval: {report.benchmarkEstimate.estimatedFullEvalSeconds !== null ? `${report.benchmarkEstimate.estimatedFullEvalSeconds}s` : 'pending'}
              </span>
              <span className="text-[11px] text-[#A7AFC0]">{report.benchmarkEstimate.note}</span>
            </div>
          </div>

          {/* Primary Comparison Table */}
          <div className="rounded-xl border border-slate-200 dark:border-[#2A3448] bg-white dark:bg-[#121826] overflow-x-auto">
            <table className="w-full text-left border-collapse text-sm">
              <thead>
                <tr className="border-b border-slate-200 dark:border-[#2A3448] text-xs text-[#A7AFC0] dark:text-[#A7AFC0]">
                  <th className="py-3.5 px-5 font-medium">Configuration</th>
                  <th className="py-3.5 px-3 font-medium text-right">Hit@1</th>
                  <th className="py-3.5 px-3 font-medium text-right">Hit@3 (95% CI)</th>
                  <th className="py-3.5 px-3 font-medium text-right">MRR</th>
                  <th className="py-3.5 px-3 font-medium text-right">Wrong-Cite</th>
                  <th className="py-3.5 px-3 font-medium text-right">Verifier Fail</th>
                  <th className="py-3.5 px-3 font-medium text-right">True Refusal</th>
                  <th className="py-3.5 px-3 font-medium text-right">False Refusal</th>
                  <th className="py-3.5 px-4 font-medium text-right">Abst. F1</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-[#2A3448] font-mono tabular-nums text-xs">
                {[report.clauseMetrics, report.chunkBaselineMetrics].map((row, idx) => (
                  <tr key={row.label} className={idx === 0 ? 'bg-[#D4AF6A]/[0.05]' : ''}>
                    <td className="py-4 px-5 font-sans font-semibold text-sm text-slate-900 dark:text-[#F4F1EA] whitespace-nowrap">
                      {row.label}
                    </td>
                    <td className="py-4 px-3 text-right">{(row.hitAt1 * 100).toFixed(1)}%</td>
                    <td className="py-4 px-3 text-right font-semibold text-[#D4AF6A] whitespace-nowrap">
                      {(row.hitAt3 * 100).toFixed(1)}%{' '}
                      <span className="text-[11px] font-normal text-[#A7AFC0]">
                        [{(row.ciHitAt3[0] * 100).toFixed(0)}–{(row.ciHitAt3[1] * 100).toFixed(0)}]
                      </span>
                    </td>
                    <td className="py-4 px-3 text-right">{row.mrr.toFixed(3)}</td>
                    <td className="py-4 px-3 text-right text-[#E5A93D]">
                      {(row.wrongCitationRate * 100).toFixed(1)}%
                    </td>
                    <td className="py-4 px-3 text-right text-[#A7AFC0]">
                      {(row.verifierFailureRate * 100).toFixed(1)}%
                    </td>
                    <td className="py-4 px-3 text-right text-[#3FBF8F]">
                      {(row.trueRefusalRate * 100).toFixed(1)}%
                    </td>
                    <td className="py-4 px-3 text-right">
                      {(row.falseRefusalRate * 100).toFixed(1)}%
                    </td>
                    <td className="py-4 px-4 text-right font-semibold">{row.abstentionF1.toFixed(3)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Charts Row */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className="rounded-xl border border-slate-200 dark:border-[#2A3448] bg-white dark:bg-[#121826] p-5 space-y-3">
              <div>
                <h2 className="text-base font-semibold font-display">Coverage–Accuracy Curve (τ Sweep)</h2>
                <p className="text-xs text-[#A7AFC0] dark:text-[#A7AFC0] mt-0.5">
                  Test-split retrieval accuracy on answered queries as τ increases from 0.10 to 0.70.
                </p>
              </div>
              {renderCoverageSvg(report)}
            </div>

            <div className="rounded-xl border border-slate-200 dark:border-[#2A3448] bg-white dark:bg-[#121826] p-5 space-y-4">
              <div>
                <h2 className="text-base font-semibold font-display">Hit@3 by Legal Topic</h2>
                <p className="text-xs text-[#A7AFC0] dark:text-[#A7AFC0] mt-0.5">
                  Hierarchical clause retrieval (champagne gold) vs. 512-token baseline chunks (slate).
                </p>
              </div>
              <div className="space-y-3">
                {report.perTopicHitAt3.map((t) => (
                  <div key={t.topic} className="space-y-1">
                    <div className="flex items-center justify-between text-xs">
                      <span className="capitalize font-medium text-slate-700 dark:text-[#D5DAE5]">
                        {t.topic.replace(/_/g, ' ')}
                      </span>
                      <span className="font-mono tabular-nums text-[#A7AFC0]">
                        Clause {(t.clauseHit3 * 100).toFixed(0)}% · Chunk {(t.chunkHit3 * 100).toFixed(0)}%
                      </span>
                    </div>
                    <div className="space-y-1">
                      <div className="h-2 rounded-full bg-slate-100 dark:bg-[#1A2233] overflow-hidden">
                        <div className="h-full bg-[#D4AF6A] rounded-full" style={{ width: `${t.clauseHit3 * 100}%` }} />
                      </div>
                      <div className="h-1.5 rounded-full bg-slate-100 dark:bg-[#1A2233] overflow-hidden">
                        <div className="h-full bg-slate-400 dark:bg-slate-500 rounded-full" style={{ width: `${t.chunkHit3 * 100}%` }} />
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>

          {/* Case-by-case table */}
          <div className="rounded-xl border border-slate-200 dark:border-[#2A3448] bg-white dark:bg-[#121826] overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 dark:border-[#2A3448]">
              <h2 className="text-base font-semibold font-display">Benchmark Case Breakdown ({report.totalCases} Cases)</h2>
            </div>
            <div className="overflow-x-auto max-h-[420px] workspace-scroll">
              <table className="w-full text-left border-collapse text-xs">
                <thead className="sticky top-0 bg-slate-50 dark:bg-[#0B0F1A] border-b border-slate-200 dark:border-[#2A3448] text-[#A7AFC0]">
                  <tr>
                    <th className="py-2.5 px-4 font-medium">ID</th>
                    <th className="py-2.5 px-3 font-medium">Split</th>
                    <th className="py-2.5 px-3 font-medium">Topic</th>
                    <th className="py-2.5 px-3 font-medium">Query</th>
                    <th className="py-2.5 px-3 font-medium">Top Clause</th>
                    <th className="py-2.5 px-3 font-medium text-right">k</th>
                    <th className="py-2.5 px-4 font-medium text-right">Outcome</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-[#2A3448]">
                  {report.caseResults.map((cr) => {
                    const isOos = cr.expectedClauseIds.length === 0;
                    const outcome = isOos
                      ? cr.clauseRefused
                        ? 'True Refusal'
                        : 'Missed Refusal'
                      : cr.clauseRefused
                        ? 'False Refusal'
                        : cr.clauseHitAt3
                          ? 'Hit@3'
                          : 'Miss';
                    return (
                      <tr key={cr.caseId} className="hover:bg-slate-50/70 dark:hover:bg-slate-900/40">
                        <td className="py-2.5 px-4 font-mono text-[#A7AFC0]">{cr.caseId}</td>
                        <td className="py-2.5 px-3 text-[#A7AFC0] capitalize">{cr.split}</td>
                        <td className="py-2.5 px-3 capitalize whitespace-nowrap">{cr.topic.replace(/_/g, ' ')}</td>
                        <td className="py-2.5 px-3 max-w-xs truncate text-slate-700 dark:text-[#D5DAE5]" title={cr.query}>
                          {cr.query}
                        </td>
                        <td className="py-2.5 px-3 font-mono text-[#D4AF6A]">
                          {cr.clauseTopIds[0] ?? '—'}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                          {cr.clauseConfidence.toFixed(3)}
                        </td>
                        <td
                          className={`py-2.5 px-4 text-right font-medium whitespace-nowrap ${
                            outcome === 'Hit@3' || outcome === 'True Refusal'
                              ? 'text-[#3FBF8F]'
                              : outcome === 'False Refusal'
                                ? 'text-[#E5A93D]'
                                : 'text-[#E5636B]'
                          }`}
                        >
                          {outcome}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
