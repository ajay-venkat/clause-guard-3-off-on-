/**
 * Single source of truth for ClauseGuard design tokens.
 * Mirrors CSS custom properties defined in src/index.css so Tailwind UI,
 * SVG charts, and Three.js / R3F 3D scenes stay strictly synchronized.
 */
export const CG_TOKENS = {
  bg: '#0B0F1A',
  surface: '#121826',
  raised: '#1A2233',
  border: '#2A3448',
  borderStrong: '#3B4863',
  text: '#F4F1EA',
  muted: '#A7AFC0',
  accent: '#D4AF6A',
  accentHover: '#E0BE7D',
  accentSoft: 'rgba(212, 175, 106, 0.14)',
  accentBorder: 'rgba(212, 175, 106, 0.42)',
  grounded: '#3FBF8F',
  groundedSoft: 'rgba(63, 191, 143, 0.12)',
  disputed: '#E5A93D',
  disputedSoft: 'rgba(229, 169, 61, 0.13)',
  refused: '#E5636B',
  refusedSoft: 'rgba(229, 99, 107, 0.13)',
  /** High-contrast parchment/neutral viewer tokens for crisp legal reading */
  docBg: '#0E1320',
  docHighlight: 'rgba(212, 175, 106, 0.22)',
  docHighlightBorder: '#D4AF6A',
  metalDark: '#1E2534',
  metalLight: '#364155',
  /** Distinct avatar identity colors for the 3D Debate Room (status always uses grounded/disputed/refused) */
  agentDrafter: '#38BDF8',
  agentAdversarial: '#A78BFA',
  agentMediator: '#D4AF6A',
} as const;

export type SemanticStatus = 'grounded' | 'disputed' | 'refused' | 'running' | 'completed' | 'idle';

export const STATUS_COLORS = {
  grounded: CG_TOKENS.grounded,
  completed: CG_TOKENS.grounded,
  disputed: CG_TOKENS.disputed,
  running: CG_TOKENS.disputed,
  refused: CG_TOKENS.refused,
  idle: CG_TOKENS.muted,
} as const;
