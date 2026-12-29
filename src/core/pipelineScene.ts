/**
 * Pure spatial layout math for the 7-stage isometric 3D pipeline infographic.
 * Decoupled from React/Three.js so it can be unit-tested with node:test.
 */

export interface StagePose {
  index: number;
  x: number;
  y: number;
  z: number;
  elevated: boolean;
}

export const PIPELINE_COUNT = 7;
export const PIPELINE_SPACING_X = 1.62;
export const PIPELINE_START_X = -((PIPELINE_COUNT - 1) * PIPELINE_SPACING_X) / 2;

/** Alternating elevated/lower isometric wave matching the curved 7-stage reference layout. */
export function getStagePose(index: number): StagePose {
  const clamped = Math.max(0, Math.min(PIPELINE_COUNT - 1, Math.round(index)));
  const x = PIPELINE_START_X + clamped * PIPELINE_SPACING_X;
  const elevated = clamped % 2 === 0;
  // Stage 05 (index 4, Gate) sits slightly highest as the focal anchor.
  const y = elevated ? (clamped === 4 ? 0.36 : 0.31) : (clamped === 3 ? -0.26 : -0.22);
  const z = elevated ? -0.58 : 0.44;
  return { index: clamped, x, y, z, elevated };
}

export function getAllStagePoses(count: number = PIPELINE_COUNT): StagePose[] {
  return Array.from({ length: count }, (_, idx) => getStagePose(idx));
}

export interface ArcControlPoints {
  fromIndex: number;
  toIndex: number;
  points: Array<[number, number, number]>;
}

/** Build smooth S-curved connector control points joining adjacent pedestals around their rims. */
export function getConnectorArcPoints(fromIndex: number, toIndex: number): ArcControlPoints {
  const a = getStagePose(fromIndex);
  const b = getStagePose(toIndex);
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const horizLen = Math.hypot(dx, dz) || 1;
  const ux = dx / horizLen;
  const uz = dz / horizLen;
  const rimOffset = 0.56;

  const p0: [number, number, number] = [a.x + ux * rimOffset, a.y - 0.12, a.z + uz * rimOffset];
  const p3: [number, number, number] = [b.x - ux * rimOffset, b.y - 0.12, b.z - uz * rimOffset];

  const t1 = 0.35;
  const t2 = 0.65;
  const archLift = a.elevated ? -0.10 : 0.10;

  const p1: [number, number, number] = [
    p0[0] + (p3[0] - p0[0]) * t1,
    p0[1] + (p3[1] - p0[1]) * t1 + archLift,
    p0[2] + (p3[2] - p0[2]) * t1,
  ];
  const p2: [number, number, number] = [
    p0[0] + (p3[0] - p0[0]) * t2,
    p0[1] + (p3[1] - p0[1]) * t2 - archLift * 0.4,
    p0[2] + (p3[2] - p0[2]) * t2,
  ];

  return {
    fromIndex,
    toIndex,
    points: [p0, p1, p2, p3],
  };
}

export function formatStageNumber(index: number): string {
  return String(index + 1).padStart(2, '0');
}

export const PIPELINE_BG_HEX = '#0B0E17';
export const PIPELINE_GOLD_HEX = '#E5BE73';
export const PIPELINE_GOLD_DEEP_HEX = '#C99B4B';
export const PIPELINE_CYAN_HEX = '#7CCBF2';
export const PIPELINE_CHROME_HEX = '#8C97AE';
