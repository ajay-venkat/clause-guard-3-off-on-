import { CG_TOKENS } from '../design/tokens';
import type {
  AgentCardId,
  AgentRole,
  ClauseNode,
  ContractRecord,
  DebateTimelineTurn,
  GateResult,
  RetrievalBundle,
} from './types';

export interface AgentSeatMeta {
  id: AgentCardId;
  name: string;
  shortName: string;
  roleLabel: string;
  color: string;
  emblem: 'document' | 'magnifier' | 'scales';
  position: [number, number, number];
  /** Angle (radians around Y axis) so the avatar naturally faces the round table center */
  rotationY: number;
  /** Camera position that frames this speaking avatar alongside the floating clause card */
  focusCamera: [number, number, number];
  focusTarget: [number, number, number];
}

export const TABLE_RADIUS = 1.62;
export const CLAUSE_CARD_POS: [number, number, number] = [0, 1.32, 0.02];
export const DEFAULT_CAMERA_POS: [number, number, number] = [0, 3.65, 7.65];
export const DEFAULT_CAMERA_TARGET: [number, number, number] = [0, 1.05, -0.35];

export const AGENT_SEATS: Record<AgentCardId, AgentSeatMeta> = {
  drafter: {
    id: 'drafter',
    name: 'Drafter',
    shortName: 'Drafter',
    roleLabel: 'Claims & Rebuttal',
    color: CG_TOKENS.agentDrafter,
    emblem: 'document',
    position: [-2.28, 0, 0.35],
    rotationY: Math.PI * 0.44,
    focusCamera: [-0.95, 3.15, 6.45],
    focusTarget: [-0.52, 1.12, -0.18],
  },
  adversarial: {
    id: 'adversarial',
    name: 'Adversarial Counsel',
    shortName: 'Adversary',
    color: CG_TOKENS.agentAdversarial,
    roleLabel: 'Challenge & Carve-Outs',
    emblem: 'magnifier',
    position: [2.28, 0, 0.35],
    rotationY: -Math.PI * 0.44,
    focusCamera: [0.95, 3.15, 6.45],
    focusTarget: [0.52, 1.12, -0.18],
  },
  mediator: {
    id: 'mediator',
    name: 'Mediator',
    shortName: 'Mediator',
    roleLabel: 'Final Verdict',
    color: CG_TOKENS.agentMediator,
    emblem: 'scales',
    position: [0, 0, -2.35],
    rotationY: 0,
    focusCamera: [0, 3.35, 6.55],
    focusTarget: [0, 1.25, -0.68],
  },
};

export const AGENT_SEAT_ORDER: AgentCardId[] = ['drafter', 'mediator', 'adversarial'];

export function roleToSeatId(role: AgentRole): AgentCardId {
  if (role === 'adversarial') return 'adversarial';
  if (role === 'mediator') return 'mediator';
  return 'drafter';
}

export function seatRoleLabel(role: AgentRole): string {
  switch (role) {
    case 'drafter':
      return 'Drafter';
    case 'drafter_rebuttal':
      return 'Drafter Rebuttal';
    case 'adversarial':
      return 'Adversarial Counsel';
    case 'mediator':
      return 'Mediator';
  }
}

/**
 * Extracts a live plain-English string value from an incomplete streamed JSON buffer.
 * Handles JSON escape sequences cleanly so the 3D speech bubble streams readable words
 * instead of raw JSON braces.
 */
export function extractPartialJsonStringField(
  raw: string,
  fieldNames: string[] = ['message', 'finding', 'reason', 'response'],
): string | null {
  if (!raw) return null;
  for (const field of fieldNames) {
    const pattern = new RegExp(`"${field}"\\s*:\\s*"`);
    const match = pattern.exec(raw);
    if (!match) continue;
    let i = match.index + match[0].length;
    let out = '';
    while (i < raw.length) {
      const ch = raw[i];
      if (ch === '\\') {
        const next = raw[i + 1];
        if (!next) break; // incomplete escape at stream edge
        if (next === 'n' || next === 'r') out += ' ';
        else if (next === 't') out += ' ';
        else if (next === '"' || next === '\\' || next === '/') out += next;
        else if (next === 'u') {
          const hex = raw.slice(i + 2, i + 6);
          if (hex.length < 4) break;
          const code = Number.parseInt(hex, 16);
          if (!Number.isNaN(code)) out += String.fromCharCode(code);
          i += 4;
        } else {
          out += next;
        }
        i += 2;
        continue;
      }
      if (ch === '"') break;
      out += ch;
      i += 1;
    }
    const cleaned = out.replace(/\s+/g, ' ').trim();
    if (cleaned.length > 0) return cleaned;
  }
  return null;
}

/**
 * Derives the plain, short English spoken text for a debate turn from ONLY real model output.
 * Prefers the dedicated `message` field, falls back to existing structured fields, then
 * extracts the partial JSON string while live streaming. Never returns scripted/demo copy.
 */
export function getTurnDisplayText(turn: DebateTimelineTurn | null): string {
  if (!turn) return '';
  if (turn.message && turn.message.trim()) return turn.message.trim();

  if (turn.claims && turn.claims.length > 0) {
    const primary = turn.claims[0];
    if (primary.message?.trim()) return primary.message.trim();
    if (primary.finding?.trim()) return primary.finding.trim();
  }

  if (turn.objections && turn.objections.length > 0) {
    const primary = turn.objections[0];
    if (primary.message?.trim()) return primary.message.trim();
    if (primary.reason?.trim()) return primary.reason.trim();
  }

  if (
    turn.role === 'adversarial' &&
    Array.isArray(turn.objections) &&
    turn.objections.length === 0 &&
    turn.status !== 'unverified'
  ) {
    return 'No material objections raised against the cited clause.';
  }

  if (turn.rebuttals && turn.rebuttals.length > 0) {
    const primary = turn.rebuttals[0];
    if (primary.message?.trim()) return primary.message.trim();
    if (primary.response?.trim()) return primary.response.trim();
  }

  if (turn.verdicts && turn.verdicts.length > 0) {
    const primary = turn.verdicts[0];
    if (primary.message?.trim()) return primary.message.trim();
    if (primary.finding?.trim()) return primary.finding.trim();
  }

  // While streaming tokens before the structured payload lands, pull readable text from JSON
  const extracted = extractPartialJsonStringField(turn.rawText);
  if (extracted) return extracted;

  return '';
}

export function summarizeSpeechBubble(text: string, maxChars = 132): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (clean.length <= maxChars) return clean;
  const sliced = clean.slice(0, maxChars);
  const lastSpace = sliced.lastIndexOf(' ');
  return `${(lastSpace > 60 ? sliced.slice(0, lastSpace) : sliced).trim()}…`;
}

export interface TurnTargetInfo {
  kind: 'clause' | 'agent';
  label: string;
  targetClauseId?: string;
  targetSeatId?: AgentCardId;
  targetTurnId?: string;
  quote?: string;
}

/**
 * Resolves whom or what clause a debate turn is answering so the 3D light beam
 * and 2D transcript both point accurately to the target.
 */
export function resolveTurnTarget(
  turn: DebateTimelineTurn | null,
  allTurns: DebateTimelineTurn[],
): TurnTargetInfo | null {
  if (!turn) return null;

  if (turn.role === 'drafter') {
    const clauseId = turn.claims?.[0]?.clauseId;
    if (clauseId) {
      return { kind: 'clause', label: `Clause ${clauseId}`, targetClauseId: clauseId, quote: turn.claims?.[0]?.quote };
    }
    return { kind: 'clause', label: 'Retrieved clause' };
  }

  if (turn.role === 'adversarial') {
    const targetClaimId = turn.objections?.[0]?.claimId ?? turn.replyToClaimId;
    const drafterTurn = allTurns.find(
      (t) =>
        t.role === 'drafter' &&
        !t.withdrawn &&
        (!targetClaimId || t.claims?.some((c) => c.claimId === targetClaimId)),
    ) ?? allTurns.find((t) => t.role === 'drafter');
    const clauseId = turn.objections?.[0]?.clauseId;
    return {
      kind: 'agent',
      label: targetClaimId ? `Drafter (${targetClaimId})` : 'Drafter',
      targetSeatId: 'drafter',
      targetTurnId: drafterTurn?.turnId,
      targetClauseId: clauseId,
      quote: turn.objections?.[0]?.counterQuote,
    };
  }

  if (turn.role === 'drafter_rebuttal') {
    const targetClaimId = turn.rebuttals?.[0]?.claimId ?? turn.replyToClaimId;
    const advTurn = allTurns.find((t) => t.role === 'adversarial' && !t.withdrawn) ??
      allTurns.find((t) => t.role === 'adversarial');
    const clauseId = turn.rebuttals?.[0]?.clauseId;
    return {
      kind: 'agent',
      label: targetClaimId ? `Adversarial Counsel (${targetClaimId})` : 'Adversarial Counsel',
      targetSeatId: 'adversarial',
      targetTurnId: advTurn?.turnId,
      targetClauseId: clauseId,
      quote: turn.rebuttals?.[0]?.rebuttalQuote,
    };
  }

  // Mediator weighs the latest active round (rebuttal → adversary → drafter) and cites clause
  const clauseId = turn.verdicts?.[0]?.clauseId;
  const targetClaimId = turn.verdicts?.[0]?.claimId ?? turn.replyToClaimId;
  const priorAdv = allTurns.find((t) => t.role === 'adversarial' && (t.objections?.length ?? 0) > 0 && !t.withdrawn);
  if (priorAdv) {
    return {
      kind: 'agent',
      label: targetClaimId ? `Adversarial & Drafter (${targetClaimId})` : 'Adversarial & Drafter',
      targetSeatId: 'adversarial',
      targetTurnId: priorAdv.turnId,
      targetClauseId: clauseId,
      quote: turn.verdicts?.[0]?.quote,
    };
  }
  const drafterTurn = allTurns.find((t) => t.role === 'drafter' && !t.withdrawn) ??
    allTurns.find((t) => t.role === 'drafter');
  if (drafterTurn) {
    return {
      kind: 'agent',
      label: targetClaimId ? `Drafter (${targetClaimId})` : 'Drafter',
      targetSeatId: 'drafter',
      targetTurnId: drafterTurn.turnId,
      targetClauseId: clauseId,
      quote: turn.verdicts?.[0]?.quote,
    };
  }
  return {
    kind: 'clause',
    label: clauseId ? `Clause ${clauseId}` : 'Contract clause',
    targetClauseId: clauseId,
  };
}

export interface FloatingClauseInfo {
  clauseId: string;
  heading: string;
  excerpt: string;
  pageLabel: string;
  isLiveClause: boolean;
}

export function getTurnCitedClause(turn: DebateTimelineTurn | null): { clauseId?: string; quote?: string } {
  if (!turn) return {};
  if (turn.claims?.[0]) return { clauseId: turn.claims[0].clauseId, quote: turn.claims[0].quote };
  if (turn.objections?.[0]) return { clauseId: turn.objections[0].clauseId, quote: turn.objections[0].counterQuote };
  if (turn.rebuttals?.[0]) return { clauseId: turn.rebuttals[0].clauseId, quote: turn.rebuttals[0].rebuttalQuote };
  if (turn.verdicts?.[0]) return { clauseId: turn.verdicts[0].clauseId, quote: turn.verdicts[0].quote };
  return {};
}

export function resolveFloatingClause(params: {
  activeTurn: DebateTimelineTurn | null;
  contract: ContractRecord | null;
  gate: GateResult | null;
  retrieval: RetrievalBundle | null;
}): FloatingClauseInfo | null {
  const { activeTurn, contract, gate, retrieval } = params;
  if (!contract) return null;

  const findClause = (id?: string): ClauseNode | undefined =>
    id ? contract.clauses.find((c) => c.clauseId === id) : undefined;

  const cited = getTurnCitedClause(activeTurn);
  const directClause = findClause(cited.clauseId);
  if (directClause) {
    return {
      clauseId: directClause.clauseId,
      heading: directClause.heading,
      excerpt: cited.quote || directClause.text,
      pageLabel: `p.${directClause.pageRange[0]}`,
      isLiveClause: true,
    };
  }

  const topHit = gate?.topCandidates?.[0] ?? retrieval?.hits?.[0];
  if (topHit) {
    return {
      clauseId: topHit.id,
      heading: topHit.heading,
      excerpt: topHit.text,
      pageLabel: `p.${topHit.pageRange[0]}`,
      isLiveClause: true,
    };
  }

  return null;
}

/**
 * Computes a comfortable replay step duration (ms) proportional to message length.
 */
export function getReplayStepDurationMs(turn: DebateTimelineTurn | null): number {
  const len = getTurnDisplayText(turn).length;
  return Math.min(5200, Math.max(2400, 1800 + len * 20));
}

/**
 * Shortens very long model IDs cleanly only when needed while keeping vendor + model readable.
 */
export function formatCompactModelId(model?: string): string {
  if (!model) return 'model unset';
  return model.length > 34 ? `${model.slice(0, 31)}…` : model;
}
