import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import { ContactShadows, Environment, Lightformer, OrbitControls } from '@react-three/drei';
import * as THREE from 'three';
import {
  AlertTriangle,
  Box,
  CheckCircle2,
  Clock,
  FileText,
  Layers,
  Loader2,
  RotateCcw,
  Scale,
  Search,
  Sparkles,
  XCircle,
} from 'lucide-react';
import type { OrbitControls as OrbitControlsImpl } from 'three-stdlib';
import { CG_TOKENS } from '../design/tokens';
import {
  AGENT_SEAT_ORDER,
  AGENT_SEATS,
  CLAUSE_CARD_POS,
  DEFAULT_CAMERA_POS,
  DEFAULT_CAMERA_TARGET,
  TABLE_RADIUS,
  formatCompactModelId,
  summarizeSpeechBubble,
  type AgentSeatMeta,
  type FloatingClauseInfo,
  type TurnTargetInfo,
} from '../core/debateRoom';
import type {
  AgentCardId,
  AgentCardStatus,
  AgentModelMap,
  VerifierTurnStatus,
} from '../core/types';

export interface DebateRoomCardState {
  status: AgentCardStatus;
  message: string;
}

export interface ActiveSpeechInfo {
  seatId: AgentCardId;
  text: string;
  verifierStatus: VerifierTurnStatus;
  targetLabel?: string;
  round?: number;
  withdrawn?: boolean;
}

export interface DebateRoom3DProps {
  cardStates: Record<AgentCardId, DebateRoomCardState>;
  agentModels: AgentModelMap | null;
  activeSpeakerId: AgentCardId | null;
  activeSpeech: ActiveSpeechInfo | null;
  activeTarget: TurnTargetInfo | null;
  floatingClause: FloatingClauseInfo | null;
  contractTitle: string | null;
  reducedMotion: boolean;
  onSelectSeat?: (seatId: AgentCardId) => void;
  onClickClause?: (clause: FloatingClauseInfo) => void;
  footerControls?: React.ReactNode;
}

// Module-level scratch vectors to avoid GC churn inside useFrame
const _camGoal = new THREE.Vector3();
const _lookGoal = new THREE.Vector3();
const _projVec = new THREE.Vector3();
const _ptVec = new THREE.Vector3();
const _tmpColor = new THREE.Color();

function detectSoftwareGl(): boolean {
  try {
    const gl = document.createElement('canvas').getContext('webgl2');
    if (!gl) return true;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
    const gpu = String(gl.getParameter(param));
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
  } catch {
    return true;
  }
}

function hasWebGL(): boolean {
  try {
    const c = document.createElement('canvas');
    return Boolean(c.getContext('webgl2') || c.getContext('webgl'));
  } catch {
    return false;
  }
}

function statusSemanticColor(status: AgentCardStatus): string {
  switch (status) {
    case 'thinking':
    case 'speaking':
      return CG_TOKENS.disputed;
    case 'done':
      return CG_TOKENS.grounded;
    case 'error':
      return CG_TOKENS.refused;
    default:
      return CG_TOKENS.muted;
  }
}

function statusDisplayLabel(status: AgentCardStatus): string {
  switch (status) {
    case 'thinking':
      return 'Thinking';
    case 'speaking':
      return 'Speaking';
    case 'done':
      return 'Done';
    case 'error':
      return 'Error';
    default:
      return 'Waiting';
  }
}

function verifierMeta(status: VerifierTurnStatus) {
  switch (status) {
    case 'passed':
      return { label: 'Passed', color: CG_TOKENS.grounded, Icon: CheckCircle2 };
    case 'retrying':
      return { label: 'Retrying', color: CG_TOKENS.disputed, Icon: RotateCcw };
    case 'rejected':
      return { label: 'Rejected', color: CG_TOKENS.refused, Icon: XCircle };
    default:
      return { label: 'Unverified', color: CG_TOKENS.disputed, Icon: Clock };
  }
}

function SeatStatusIcon({ status, className = 'w-3 h-3' }: { status: AgentCardStatus; className?: string }) {
  switch (status) {
    case 'thinking':
      return <Loader2 className={`${className} animate-spin`} style={{ color: CG_TOKENS.disputed }} aria-hidden="true" />;
    case 'speaking':
      return <Sparkles className={className} style={{ color: CG_TOKENS.disputed }} aria-hidden="true" />;
    case 'done':
      return <CheckCircle2 className={className} style={{ color: CG_TOKENS.grounded }} aria-hidden="true" />;
    case 'error':
      return <AlertTriangle className={className} style={{ color: CG_TOKENS.refused }} aria-hidden="true" />;
    default:
      return <Clock className={className} style={{ color: CG_TOKENS.muted }} aria-hidden="true" />;
  }
}

function EmblemIcon({ emblem, color, className = 'w-4 h-4' }: { emblem: AgentSeatMeta['emblem']; color: string; className?: string }) {
  if (emblem === 'document') return <FileText className={className} style={{ color }} aria-hidden="true" />;
  if (emblem === 'magnifier') return <Search className={className} style={{ color }} aria-hidden="true" />;
  return <Scale className={className} style={{ color }} aria-hidden="true" />;
}

/** Procedural brushed dark metal finish (local CanvasTexture, zero external URLs). */
function makeBrushedMetalTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#1D2433';
  ctx.fillRect(0, 0, 128, 128);
  for (let y = 0; y < 128; y++) {
    const shade = 26 + Math.floor(Math.sin(y * 1.4) * 5 + ((y * 29) % 8));
    ctx.fillStyle = `rgb(${shade}, ${shade + 7}, ${shade + 17})`;
    ctx.fillRect(0, y, 128, 1);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** Procedural etched glass tabletop concentric reticle (local CanvasTexture). */
function makeTableEtchTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 512;
  const ctx = canvas.getContext('2d')!;
  ctx.clearRect(0, 0, 512, 512);

  const cx = 256;
  const cy = 256;
  const grad = ctx.createRadialGradient(cx, cy, 24, cx, cy, 250);
  grad.addColorStop(0, 'rgba(212, 175, 106, 0.14)');
  grad.addColorStop(0.55, 'rgba(56, 189, 248, 0.05)');
  grad.addColorStop(1, 'rgba(18, 24, 38, 0.25)');
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(cx, cy, 250, 0, Math.PI * 2);
  ctx.fill();

  ctx.strokeStyle = 'rgba(212, 175, 106, 0.34)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(cx, cy, 232, 0, Math.PI * 2);
  ctx.stroke();

  ctx.strokeStyle = 'rgba(167, 175, 192, 0.18)';
  ctx.lineWidth = 1.5;
  ctx.setLineDash([8, 10]);
  ctx.beginPath();
  ctx.arc(cx, cy, 152, 0, Math.PI * 2);
  ctx.stroke();
  ctx.setLineDash([]);

  ctx.strokeStyle = 'rgba(212, 175, 106, 0.22)';
  ctx.lineWidth = 1.25;
  ctx.beginPath();
  ctx.arc(cx, cy, 74, 0, Math.PI * 2);
  ctx.stroke();

  // Three subtle seat alignment radial hairlines
  const angles = [Math.PI / 2, -Math.PI / 6, (7 * Math.PI) / 6];
  ctx.strokeStyle = 'rgba(244, 241, 234, 0.10)';
  ctx.lineWidth = 1.5;
  angles.forEach((a) => {
    ctx.beginPath();
    ctx.moveTo(cx + Math.cos(a) * 74, cy + Math.sin(a) * 74);
    ctx.lineTo(cx + Math.cos(a) * 232, cy + Math.sin(a) * 232);
    ctx.stroke();
  });

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

/** Radial soft bloom sprite texture for restrained local halo glow. */
function makeHaloTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d')!;
  const grad = ctx.createRadialGradient(64, 64, 4, 64, 64, 60);
  grad.addColorStop(0, 'rgba(255,255,255,0.65)');
  grad.addColorStop(0.35, 'rgba(255,255,255,0.2)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 128, 128);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function wrapCanvasText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number,
): string[] {
  const words = text.replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  const lines: string[] = [];
  let line = '';
  for (const word of words) {
    const test = line ? `${line} ${word}` : word;
    if (ctx.measureText(test).width > maxWidth && line) {
      lines.push(line);
      line = word;
      if (lines.length === maxLines - 1) break;
    } else {
      line = test;
    }
  }
  const remainingWords = words.slice(lines.join(' ').split(' ').filter(Boolean).length);
  if (remainingWords.length > 0 && lines.length < maxLines) {
    let last = remainingWords.join(' ');
    while (ctx.measureText(last).width > maxWidth && last.length > 4) {
      last = `${last.slice(0, -2)}…`;
    }
    lines.push(last);
  }
  return lines;
}

/** High-DPI procedural texture for the floating Clause Card above the round glass table. */
function makeClauseCardTexture(
  clause: FloatingClauseInfo | null,
  contractTitle: string | null,
): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 640;
  canvas.height = 380;
  const ctx = canvas.getContext('2d')!;

  // Card background
  const bgGrad = ctx.createLinearGradient(0, 0, 0, 380);
  bgGrad.addColorStop(0, '#161E31');
  bgGrad.addColorStop(1, '#0D1322');
  ctx.fillStyle = bgGrad;
  ctx.beginPath();
  ctx.roundRect(12, 12, 616, 356, 26);
  ctx.fill();

  ctx.strokeStyle = clause ? '#D4AF6A' : '#3B4863';
  ctx.lineWidth = clause ? 3.5 : 2;
  ctx.stroke();

  // Top hairline bar
  ctx.fillStyle = clause ? 'rgba(212,175,106,0.16)' : 'rgba(42,52,72,0.5)';
  ctx.beginPath();
  ctx.roundRect(36, 34, 568, 52, 12);
  ctx.fill();

  ctx.textBaseline = 'middle';
  if (clause) {
    ctx.fillStyle = '#D4AF6A';
    ctx.font = '700 23px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillText(clause.clauseId, 56, 60);

    ctx.fillStyle = '#A7AFC0';
    ctx.font = '500 20px ui-monospace, SFMono-Regular, Menlo, monospace';
    const pText = clause.pageLabel;
    const pw = ctx.measureText(pText).width;
    ctx.fillText(pText, 584 - pw, 60);

    ctx.fillStyle = '#F4F1EA';
    ctx.font = '600 27px system-ui, -apple-system, sans-serif';
    const headingLines = wrapCanvasText(ctx, clause.heading, 564, 1);
    ctx.fillText(headingLines[0] ?? 'Active Clause', 38, 124);

    // Subtle divider
    ctx.strokeStyle = 'rgba(212,175,106,0.3)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(38, 152);
    ctx.lineTo(602, 152);
    ctx.stroke();

    // Excerpt lines
    ctx.fillStyle = '#DCE2EE';
    ctx.font = '400 22px system-ui, -apple-system, sans-serif';
    const bodyLines = wrapCanvasText(ctx, `“${clause.excerpt}”`, 562, 5);
    bodyLines.forEach((ln, idx) => {
      ctx.fillText(ln, 38, 190 + idx * 32);
    });
  } else {
    ctx.fillStyle = '#A7AFC0';
    ctx.font = '600 20px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillText('CLAUSE TABLE', 56, 60);

    ctx.fillStyle = '#F4F1EA';
    ctx.font = '600 30px system-ui, -apple-system, sans-serif';
    const titleLines = wrapCanvasText(
      ctx,
      contractTitle || 'No contract loaded',
      556,
      2,
    );
    titleLines.forEach((ln, idx) => {
      ctx.fillText(ln, 42, 168 + idx * 42);
    });

    ctx.fillStyle = '#A7AFC0';
    ctx.font = '400 22px system-ui, -apple-system, sans-serif';
    ctx.fillText('Ask a question to place a real clause here.', 42, 276);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

/** Composite 3D emblem sitting above each avatar's shoulders. */
function AvatarEmblem({
  emblem,
  identityMat,
  accentMat,
  glassMat,
  status,
  reducedMotion,
}: {
  emblem: AgentSeatMeta['emblem'];
  identityMat: THREE.MeshStandardMaterial;
  accentMat: THREE.MeshStandardMaterial;
  glassMat: THREE.MeshPhysicalMaterial;
  status: AgentCardStatus;
  reducedMotion: boolean;
}) {
  const beamRef = useRef<THREE.Group | null>(null);

  useFrame((state, delta) => {
    if (!beamRef.current || reducedMotion) return;
    if (emblem === 'scales') {
      const targetTilt =
        status === 'done' ? 0 : status === 'thinking' || status === 'speaking' ? Math.sin(state.clock.elapsedTime * 2.2) * 0.14 : Math.sin(state.clock.elapsedTime * 0.9) * 0.04;
      beamRef.current.rotation.z = THREE.MathUtils.damp(beamRef.current.rotation.z, targetTilt, 6, Math.min(delta, 0.05));
    }
  });

  if (emblem === 'document') {
    // Layered frosted document sheet with folded corner + cyan text lines
    return (
      <group>
        <mesh material={glassMat} castShadow>
          <boxGeometry args={[0.42, 0.54, 0.065]} />
        </mesh>
        <mesh position={[0.14, 0.2, 0.042]} rotation={[0, 0, Math.PI / 4]} material={accentMat}>
          <boxGeometry args={[0.12, 0.12, 0.025]} />
        </mesh>
        {[0.08, -0.02, -0.12].map((yOff, i) => (
          <mesh key={i} position={[-0.02, yOff, 0.042]} material={identityMat}>
            <boxGeometry args={[i === 2 ? 0.18 : 0.26, 0.032, 0.02]} />
          </mesh>
        ))}
      </group>
    );
  }

  if (emblem === 'magnifier') {
    // Metallic magnifier lens ring + frosted lens + angled handle
    return (
      <group rotation={[0, 0, -0.22]} position={[-0.03, 0.02, 0]}>
        <mesh material={identityMat} castShadow>
          <torusGeometry args={[0.21, 0.038, 16, 40]} />
        </mesh>
        <mesh rotation={[Math.PI / 2, 0, 0]} material={glassMat}>
          <cylinderGeometry args={[0.185, 0.185, 0.035, 32]} />
        </mesh>
        <mesh position={[0.2, -0.24, 0]} rotation={[0, 0, 0.68]} material={accentMat} castShadow>
          <cylinderGeometry args={[0.036, 0.046, 0.3, 16]} />
        </mesh>
      </group>
    );
  }

  // Mediator balance scales (pillar, tilting crossbeam, twin suspended pans)
  return (
    <group position={[0, -0.04, 0]}>
      <mesh position={[0, -0.22, 0]} material={accentMat} castShadow>
        <cylinderGeometry args={[0.2, 0.24, 0.06, 28]} />
      </mesh>
      <mesh position={[0, 0.02, 0]} material={identityMat} castShadow>
        <cylinderGeometry args={[0.026, 0.034, 0.48, 16]} />
      </mesh>
      <group ref={beamRef} position={[0, 0.24, 0]}>
        <mesh material={identityMat} castShadow>
          <boxGeometry args={[0.62, 0.036, 0.036]} />
        </mesh>
        <mesh position={[0, 0.04, 0]} material={accentMat}>
          <sphereGeometry args={[0.046, 16, 16]} />
        </mesh>
        {[-0.27, 0.27].map((x) => (
          <group key={x} position={[x, 0, 0]}>
            <mesh position={[0, -0.11, 0]} material={accentMat}>
              <cylinderGeometry args={[0.008, 0.008, 0.22, 8]} />
            </mesh>
            <mesh position={[0, -0.22, 0]} material={glassMat}>
              <cylinderGeometry args={[0.11, 0.06, 0.036, 22]} />
            </mesh>
          </group>
        ))}
      </group>
    </group>
  );
}

/** Composite multi-part 3D avatar grounded cleanly at y = 0 around the round table. */
function DebateAvatar({
  seat,
  status,
  isSpeaker,
  metalTex,
  haloTex,
  isSoftwareGl,
  reducedMotion,
  onSelect,
}: {
  seat: AgentSeatMeta;
  status: AgentCardStatus;
  isSpeaker: boolean;
  metalTex: THREE.CanvasTexture;
  haloTex: THREE.CanvasTexture;
  isSoftwareGl: boolean;
  reducedMotion: boolean;
  onSelect?: (seatId: AgentCardId) => void;
}) {
  const leanRef = useRef<THREE.Group | null>(null);
  const emblemRef = useRef<THREE.Group | null>(null);
  const spinRingRef = useRef<THREE.Mesh | null>(null);
  const sColor = statusSemanticColor(status);
  const isMediator = seat.id === 'mediator';

  const metalMat = useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: CG_TOKENS.metalDark,
        map: metalTex,
        metalness: 0.82,
        roughness: 0.36,
      }),
    [metalTex],
  );

  const identityMat = useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: seat.color,
        metalness: 0.68,
        roughness: 0.22,
        emissive: seat.color,
        emissiveIntensity: 0.25,
      }),
    [seat.color],
  );

  const accentMat = useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: isMediator ? CG_TOKENS.accent : CG_TOKENS.metalLight,
        metalness: 0.88,
        roughness: 0.24,
        emissive: seat.color,
        emissiveIntensity: 0.08,
      }),
    [isMediator, seat.color],
  );

  const glassMat = useMemo(
    () =>
      new THREE.MeshPhysicalMaterial({
        color: '#DCE5F5',
        metalness: 0.08,
        roughness: 0.16,
        clearcoat: 1.0,
        clearcoatRoughness: 0.1,
        transmission: isSoftwareGl ? 0 : 0.42,
        thickness: 0.55,
        ior: 1.48,
        transparent: true,
        opacity: isSoftwareGl ? 0.84 : 0.94,
        emissive: seat.color,
        emissiveIntensity: 0.12,
      }),
    [isSoftwareGl, seat.color],
  );

  const statusMat = useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: sColor,
        metalness: 0.42,
        roughness: 0.26,
        emissive: sColor,
        emissiveIntensity: status === 'waiting' ? 0.08 : 0.68,
      }),
    [sColor, status],
  );

  useEffect(() => {
    return () => {
      metalMat.dispose();
      identityMat.dispose();
      accentMat.dispose();
      glassMat.dispose();
      statusMat.dispose();
    };
  }, [metalMat, identityMat, accentMat, glassMat, statusMat]);

  useFrame((state, delta) => {
    const dt = Math.min(delta, 0.05);
    const t = state.clock.elapsedTime;
    const lean = leanRef.current;
    const emb = emblemRef.current;
    if (!lean || !emb) return;

    // Speaking avatar leans forward toward the round glass table & glows
    const targetPitch = isSpeaker || status === 'speaking' ? 0.2 : status === 'thinking' ? 0.08 : 0;
    const targetZ = isSpeaker || status === 'speaking' ? 0.22 : status === 'thinking' ? 0.07 : 0;
    const targetScale = isSpeaker || status === 'speaking' ? 1.07 : 1.0;

    if (reducedMotion) {
      lean.rotation.x = targetPitch;
      lean.position.z = targetZ;
      lean.scale.setScalar(targetScale);
    } else {
      lean.rotation.x = THREE.MathUtils.damp(lean.rotation.x, targetPitch, 6.5, dt);
      lean.position.z = THREE.MathUtils.damp(lean.position.z, targetZ, 6.5, dt);
      lean.scale.setScalar(THREE.MathUtils.damp(lean.scale.x, targetScale, 6.5, dt));
    }

    const bob = reducedMotion ? 0 : Math.sin(t * (isSpeaker ? 2.4 : 1.25) + seat.position[0]) * 0.04;
    const lift = isSpeaker || status === 'speaking' ? 0.1 : 0;
    emb.position.y = THREE.MathUtils.damp(emb.position.y, (isMediator ? 1.62 : 1.48) + bob + lift, 7, dt);
    if (!reducedMotion) {
      emb.rotation.y = Math.sin(t * 0.75 + seat.position[0]) * 0.22;
    }

    identityMat.emissiveIntensity = THREE.MathUtils.damp(
      identityMat.emissiveIntensity,
      isSpeaker || status === 'speaking' ? 0.95 : status === 'thinking' ? 0.52 : status === 'done' ? 0.34 : 0.18,
      7,
      dt,
    );
    glassMat.emissiveIntensity = THREE.MathUtils.damp(
      glassMat.emissiveIntensity,
      isSpeaker || status === 'speaking' ? 0.48 : status === 'thinking' ? 0.25 : 0.1,
      7,
      dt,
    );

    if (spinRingRef.current && !reducedMotion) {
      spinRingRef.current.rotation.z = t * (status === 'speaking' ? 2.1 : 1.4);
    }
  });

  const bodyHeight = isMediator ? 0.78 : 0.66;

  return (
    <group
      position={seat.position}
      rotation={[0, seat.rotationY, 0]}
      onClick={(e) => {
        e.stopPropagation();
        onSelect?.(seat.id);
      }}
      onPointerOver={() => {
        document.body.style.cursor = 'pointer';
      }}
      onPointerOut={() => {
        document.body.style.cursor = 'auto';
      }}
    >
      {/* Grounded brushed metal seat pedestal (pivot flush on y = 0) */}
      <mesh position={[0, 0.1, 0]} material={metalMat} receiveShadow castShadow>
        <cylinderGeometry args={[0.56, 0.66, 0.2, 36]} />
      </mesh>
      <mesh position={[0, 0.22, 0]} material={metalMat} receiveShadow>
        <cylinderGeometry args={[0.46, 0.52, 0.06, 36]} />
      </mesh>
      {/* Semantic status ring embedded in base collar */}
      <mesh position={[0, 0.24, 0]} rotation={[Math.PI / 2, 0, 0]} material={statusMat}>
        <torusGeometry args={[0.52, 0.018, 12, 48]} />
      </mesh>
      {/* Agent identity accent ring */}
      <mesh position={[0, 0.14, 0]} rotation={[Math.PI / 2, 0, 0]} material={identityMat}>
        <torusGeometry args={[0.615, 0.016, 10, 48]} />
      </mesh>

      {/* Active thinking/speaking orbit arc */}
      {(status === 'thinking' || status === 'speaking' || isSpeaker) && (
        <mesh ref={spinRingRef} position={[0, 0.27, 0]} rotation={[Math.PI / 2, 0, 0]}>
          <torusGeometry args={[0.68, 0.018, 10, 48, Math.PI * 1.1]} />
          <meshBasicMaterial color={seat.color} transparent opacity={0.85} />
        </mesh>
      )}

      {/* Articulated avatar torso + head emblem that leans forward while speaking */}
      <group ref={leanRef} position={[0, 0.25, 0]}>
        {/* Sculpted torso column */}
        <mesh position={[0, bodyHeight / 2, 0]} material={metalMat} castShadow receiveShadow>
          <cylinderGeometry args={[0.26, 0.34, bodyHeight, 24]} />
        </mesh>
        {/* Shoulder yoke */}
        <mesh position={[0, bodyHeight + 0.03, 0]} material={metalMat} castShadow>
          <boxGeometry args={[0.72, 0.16, 0.34]} />
        </mesh>
        {/* Glowing identity lapel collar */}
        <mesh position={[0, bodyHeight + 0.09, 0]} rotation={[Math.PI / 2, 0, 0]} material={identityMat}>
          <torusGeometry args={[0.24, 0.025, 12, 36]} />
        </mesh>
        {/* Chest core indicator */}
        <mesh position={[0, bodyHeight * 0.62, 0.285]} material={identityMat}>
          <boxGeometry args={[0.16, 0.16, 0.04]} />
        </mesh>
        {/* Subtle halo glow behind avatar crest when speaking/thinking */}
        {(isSpeaker || status === 'speaking' || status === 'thinking') && (
          <sprite position={[0, isMediator ? 1.56 : 1.42, -0.18]} scale={[1.85, 1.85, 1]}>
            <spriteMaterial
              map={haloTex}
              color={seat.color}
              transparent
              opacity={isSpeaker || status === 'speaking' ? 0.38 : 0.2}
              depthWrite={false}
              blending={THREE.AdditiveBlending}
            />
          </sprite>
        )}

        {/* Distinct 3D emblem (Document / Magnifier / Balance Scales) */}
        <group ref={emblemRef} position={[0, isMediator ? 1.62 : 1.48, 0]}>
          <AvatarEmblem
            emblem={seat.emblem}
            identityMat={identityMat}
            accentMat={accentMat}
            glassMat={glassMat}
            status={status}
            reducedMotion={reducedMotion}
          />
        </group>

        {/* Error medallion badge (always paired with text badge below) */}
        {status === 'error' && (
          <group position={[0.42, bodyHeight + 0.55, 0.18]}>
            <mesh rotation={[Math.PI / 2, 0, 0]}>
              <cylinderGeometry args={[0.12, 0.12, 0.03, 24]} />
              <meshBasicMaterial color={CG_TOKENS.surface} />
            </mesh>
            <mesh>
              <torusGeometry args={[0.12, 0.016, 10, 28]} />
              <meshBasicMaterial color={CG_TOKENS.refused} />
            </mesh>
            <mesh position={[0, 0, 0.02]} rotation={[0, 0, Math.PI / 4]}>
              <boxGeometry args={[0.12, 0.026, 0.018]} />
              <meshBasicMaterial color={CG_TOKENS.refused} />
            </mesh>
            <mesh position={[0, 0, 0.02]} rotation={[0, 0, -Math.PI / 4]}>
              <boxGeometry args={[0.12, 0.026, 0.018]} />
              <meshBasicMaterial color={CG_TOKENS.refused} />
            </mesh>
          </group>
        )}
      </group>
    </group>
  );
}

/** Round glass debate table grounded flush on y = 0. */
function RoundGlassTable({
  metalTex,
  etchTex,
  isSoftwareGl,
}: {
  metalTex: THREE.CanvasTexture;
  etchTex: THREE.CanvasTexture;
  isSoftwareGl: boolean;
}) {
  return (
    <group position={[0, 0, -0.22]}>
      {/* Weighted floor plinth */}
      <mesh position={[0, 0.05, 0]} receiveShadow>
        <cylinderGeometry args={[0.82, 0.96, 0.1, 48]} />
        <meshStandardMaterial color={CG_TOKENS.metalDark} map={metalTex} metalness={0.86} roughness={0.34} />
      </mesh>
      {/* Champagne gold plinth trim */}
      <mesh position={[0, 0.1, 0]} rotation={[Math.PI / 2, 0, 0]}>
        <torusGeometry args={[0.82, 0.016, 10, 56]} />
        <meshStandardMaterial color={CG_TOKENS.accent} metalness={0.92} roughness={0.18} />
      </mesh>
      {/* Fluted central column */}
      <mesh position={[0, 0.41, 0]} castShadow receiveShadow>
        <cylinderGeometry args={[0.24, 0.34, 0.62, 24]} />
        <meshStandardMaterial color={CG_TOKENS.metalDark} map={metalTex} metalness={0.8} roughness={0.36} />
      </mesh>
      {/* Upper structural collar */}
      <mesh position={[0, 0.72, 0]}>
        <cylinderGeometry args={[0.66, 0.4, 0.06, 36]} />
        <meshStandardMaterial color={CG_TOKENS.metalDark} map={metalTex} metalness={0.88} roughness={0.28} />
      </mesh>
      {/* Champagne gold beveled outer table rim */}
      <mesh position={[0, 0.76, 0]} rotation={[Math.PI / 2, 0, 0]}>
        <torusGeometry args={[TABLE_RADIUS, 0.032, 14, 72]} />
        <meshStandardMaterial color={CG_TOKENS.accent} metalness={0.92} roughness={0.18} emissive={CG_TOKENS.accent} emissiveIntensity={0.08} />
      </mesh>
      {/* Smoky round glass tabletop */}
      <mesh position={[0, 0.76, 0]} receiveShadow>
        <cylinderGeometry args={[TABLE_RADIUS - 0.015, TABLE_RADIUS - 0.015, 0.04, 64]} />
        <meshPhysicalMaterial
          color="#1D2A42"
          metalness={0.06}
          roughness={0.12}
          clearcoat={1.0}
          clearcoatRoughness={0.08}
          transmission={isSoftwareGl ? 0 : 0.68}
          thickness={0.3}
          ior={1.5}
          transparent
          opacity={isSoftwareGl ? 0.52 : 0.88}
          depthWrite={false}
        />
      </mesh>
      {/* Etched glass reticle decal plane (offset +0.024 on Y to avoid Z-fighting) */}
      <mesh position={[0, 0.784, 0]} rotation={[-Math.PI / 2, 0, 0]}>
        <circleGeometry args={[TABLE_RADIUS - 0.04, 64]} />
        <meshBasicMaterial map={etchTex} transparent depthWrite={false} polygonOffset polygonOffsetFactor={-1} />
      </mesh>
    </group>
  );
}

/** Floating clause card suspended above the center of the round glass table. */
function FloatingClauseCard({
  clause,
  contractTitle,
  reducedMotion,
  onClick,
}: {
  clause: FloatingClauseInfo | null;
  contractTitle: string | null;
  reducedMotion: boolean;
  onClick?: (clause: FloatingClauseInfo) => void;
}) {
  const grpRef = useRef<THREE.Group | null>(null);
  const tex = useMemo(
    () => makeClauseCardTexture(clause, contractTitle),
    [clause, contractTitle],
  );
  useEffect(() => () => tex.dispose(), [tex]);

  useFrame((state) => {
    if (!grpRef.current || reducedMotion) return;
    const t = state.clock.elapsedTime;
    grpRef.current.position.y = CLAUSE_CARD_POS[1] + Math.sin(t * 1.15) * 0.035;
    grpRef.current.rotation.y = Math.sin(t * 0.5) * 0.04;
  });

  return (
    <group
      ref={grpRef}
      position={CLAUSE_CARD_POS}
      onClick={(e) => {
        if (!clause) return;
        e.stopPropagation();
        onClick?.(clause);
      }}
      onPointerOver={() => {
        if (clause) document.body.style.cursor = 'pointer';
      }}
      onPointerOut={() => {
        document.body.style.cursor = 'auto';
      }}
    >
      {/* Card bevel chassis */}
      <mesh castShadow>
        <boxGeometry args={[1.76, 1.02, 0.048]} />
        <meshStandardMaterial
          color={CG_TOKENS.raised}
          metalness={0.62}
          roughness={0.34}
          emissive={clause ? CG_TOKENS.accent : '#1E2A42'}
          emissiveIntensity={clause ? 0.08 : 0.02}
        />
      </mesh>
      {/* Front high-DPI text face */}
      <mesh position={[0, 0, 0.027]}>
        <planeGeometry args={[1.68, 0.96]} />
        <meshBasicMaterial map={tex} toneMapped={false} />
      </mesh>
      {/* Subtle back face so orbiting behind never looks blank */}
      <mesh position={[0, 0, -0.027]} rotation={[0, Math.PI, 0]}>
        <planeGeometry args={[1.68, 0.96]} />
        <meshBasicMaterial map={tex} toneMapped={false} opacity={0.45} transparent />
      </mesh>
      {/* Thin gold anchor rod linking card gently toward table center */}
      <mesh position={[0, -0.56, 0]}>
        <cylinderGeometry args={[0.01, 0.01, 0.14, 10]} />
        <meshStandardMaterial color={CG_TOKENS.accent} metalness={0.9} roughness={0.2} transparent opacity={0.55} />
      </mesh>
    </group>
  );
}

/** Curved glowing light beam pointing from speaker to target agent or floating clause card. */
function SpeakerLightBeam({
  speakerId,
  target,
  reducedMotion,
}: {
  speakerId: AgentCardId | null;
  target: TurnTargetInfo | null;
  reducedMotion: boolean;
}) {
  const particlesRef = useRef<THREE.InstancedMesh | null>(null);
  const dummy = useMemo(() => new THREE.Object3D(), []);

  const curveInfo = useMemo(() => {
    if (!speakerId || !target) return null;
    const fromSeat = AGENT_SEATS[speakerId];
    const start = new THREE.Vector3(fromSeat.position[0], 1.18, fromSeat.position[2]);
    let end: THREE.Vector3;
    if (target.kind === 'agent' && target.targetSeatId && target.targetSeatId !== speakerId) {
      const toSeat = AGENT_SEATS[target.targetSeatId];
      end = new THREE.Vector3(toSeat.position[0], 1.18, toSeat.position[2]);
    } else {
      // Aim at the outer gold bezel edge of the floating clause card so text stays unobstructed
      const edgeX = speakerId === 'drafter' ? -0.9 : speakerId === 'adversarial' ? 0.9 : 0;
      const edgeY = speakerId === 'mediator' ? CLAUSE_CARD_POS[1] + 0.52 : CLAUSE_CARD_POS[1];
      end = new THREE.Vector3(CLAUSE_CARD_POS[0] + edgeX, edgeY, CLAUSE_CARD_POS[2] + 0.03);
    }
    const mid = start.clone().lerp(end, 0.5);
    mid.y += target.kind === 'agent' ? 0.58 : 0.44;
    const curve = new THREE.CatmullRomCurve3([start, mid, end]);
    const tubeGeo = new THREE.TubeGeometry(curve, 28, 0.024, 10, false);
    return { curve, tubeGeo, color: fromSeat.color, end };
  }, [speakerId, target]);

  useEffect(() => {
    return () => {
      curveInfo?.tubeGeo.dispose();
    };
  }, [curveInfo]);

  useFrame((state) => {
    const mesh = particlesRef.current;
    if (!mesh || !curveInfo || reducedMotion) return;
    const t = state.clock.elapsedTime;
    const count = 4;
    _tmpColor.set(curveInfo.color);
    for (let i = 0; i < count; i++) {
      const u = (t * 0.65 + i / count) % 1;
      curveInfo.curve.getPointAt(u, _ptVec);
      dummy.position.copy(_ptVec);
      const s = 0.7 + Math.sin(u * Math.PI) * 0.65;
      dummy.scale.setScalar(s);
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
      mesh.setColorAt(i, _tmpColor);
    }
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  });

  if (!curveInfo) return null;

  return (
    <group>
      <mesh geometry={curveInfo.tubeGeo}>
        <meshBasicMaterial color={curveInfo.color} transparent opacity={0.72} toneMapped={false} />
      </mesh>
      {/* Target anchor glow ring */}
      <mesh position={curveInfo.end} rotation={[Math.PI / 2, 0, 0]}>
        <torusGeometry args={[0.14, 0.018, 10, 28]} />
        <meshBasicMaterial color={curveInfo.color} transparent opacity={0.85} toneMapped={false} />
      </mesh>
      {!reducedMotion && (
        <instancedMesh ref={particlesRef} args={[undefined, undefined, 4]} frustumCulled={false}>
          <sphereGeometry args={[0.048, 12, 12]} />
          <meshBasicMaterial color="#FFFFFF" toneMapped={false} />
        </instancedMesh>
      )}
    </group>
  );
}

interface ProjectedPos {
  xPct: number;
  yPct: number;
  visible: boolean;
}

/** Eases camera smoothly toward active speaker + projects 2D nameplate/bubble coordinates at <=15Hz via DOM refs. */
function CameraAndProjectionRig({
  activeSpeakerId,
  resetTick,
  pointerRef,
  reducedMotion,
  overlayRefs,
}: {
  activeSpeakerId: AgentCardId | null;
  resetTick: number;
  pointerRef: React.MutableRefObject<{ x: number; y: number }>;
  reducedMotion: boolean;
  overlayRefs: {
    nameplates: React.MutableRefObject<Record<AgentCardId, HTMLDivElement | null>>;
    bubble: React.MutableRefObject<HTMLDivElement | null>;
    activeSpeakerRef: React.MutableRefObject<AgentCardId | null>;
  };
}) {
  const { camera } = useThree();
  const controlsRef = useRef<OrbitControlsImpl | null>(null);
  const userDraggedRef = useRef(false);
  const lastSpeakerRef = useRef<AgentCardId | null>(null);
  const lastResetRef = useRef(0);
  const lastProjectTimeRef = useRef(0);

  // Release manual drag lock when speaker changes or reset is requested
  useEffect(() => {
    if (lastSpeakerRef.current !== activeSpeakerId || lastResetRef.current !== resetTick) {
      userDraggedRef.current = false;
      lastSpeakerRef.current = activeSpeakerId;
      lastResetRef.current = resetTick;
    }
  }, [activeSpeakerId, resetTick]);

  const updateProjections = useCallback(
    (cam: THREE.Camera) => {
      const projectPoint = (wx: number, wy: number, wz: number): ProjectedPos => {
        _projVec.set(wx, wy, wz).project(cam);
        return {
          xPct: (_projVec.x * 0.5 + 0.5) * 100,
          yPct: (-_projVec.y * 0.5 + 0.5) * 100,
          visible: _projVec.z >= -1 && _projVec.z <= 1,
        };
      };

      AGENT_SEAT_ORDER.forEach((id) => {
        const el = overlayRefs.nameplates.current[id];
        if (!el) return;
        if (id === 'mediator') {
          el.style.left = '50%';
          el.style.top = '88%';
          el.style.opacity = '1';
          return;
        }
        const [x, , z] = AGENT_SEATS[id].position;
        const p = projectPoint(x, -0.05, z + 0.42);
        el.style.left = `${Math.min(86, Math.max(14, p.xPct))}%`;
        el.style.top = `${Math.min(88, Math.max(70, p.yPct))}%`;
        el.style.opacity = p.visible ? '1' : '0';
      });

      const bubbleEl = overlayRefs.bubble.current;
      const spkId = overlayRefs.activeSpeakerRef.current;
      if (bubbleEl && spkId) {
        const [x, , z] = AGENT_SEATS[spkId].position;
        const p = projectPoint(x, 2.55, z);
        bubbleEl.style.left = `${Math.min(76, Math.max(24, p.xPct))}%`;
        bubbleEl.style.top = '12.5%';
        bubbleEl.style.opacity = p.visible ? '1' : '0';
      }
    },
    [overlayRefs],
  );

  useFrame((state, delta) => {
    const dt = Math.min(delta, 0.05);
    const controls = controlsRef.current;

    if (!userDraggedRef.current) {
      const seat = activeSpeakerId ? AGENT_SEATS[activeSpeakerId] : null;
      const basePos = seat ? seat.focusCamera : DEFAULT_CAMERA_POS;
      const baseTarget = seat ? seat.focusTarget : DEFAULT_CAMERA_TARGET;

      const px = reducedMotion ? 0 : pointerRef.current.x * 0.28;
      const py = reducedMotion ? 0 : pointerRef.current.y * 0.16;

      _camGoal.set(basePos[0] + px, basePos[1] + py, basePos[2]);
      _lookGoal.set(baseTarget[0], baseTarget[1], baseTarget[2]);

      if (reducedMotion) {
        camera.position.copy(_camGoal);
        if (controls) {
          controls.target.copy(_lookGoal);
          controls.update();
        } else {
          camera.lookAt(_lookGoal);
        }
      } else {
        camera.position.x = THREE.MathUtils.damp(camera.position.x, _camGoal.x, 3.0, dt);
        camera.position.y = THREE.MathUtils.damp(camera.position.y, _camGoal.y, 3.0, dt);
        camera.position.z = THREE.MathUtils.damp(camera.position.z, _camGoal.z, 3.0, dt);
        if (controls) {
          controls.target.x = THREE.MathUtils.damp(controls.target.x, _lookGoal.x, 3.4, dt);
          controls.target.y = THREE.MathUtils.damp(controls.target.y, _lookGoal.y, 3.4, dt);
          controls.target.z = THREE.MathUtils.damp(controls.target.z, _lookGoal.z, 3.4, dt);
          controls.update();
        } else {
          camera.lookAt(_lookGoal);
        }
      }
    }

    // Throttle DOM style projection to ~20Hz (zero React setState)
    const now = state.clock.elapsedTime;
    if (now - lastProjectTimeRef.current >= 0.045 || lastProjectTimeRef.current === 0) {
      lastProjectTimeRef.current = now;
      updateProjections(camera);
    }
  });

  return (
    <OrbitControls
      ref={controlsRef}
      enablePan={false}
      enableDamping={!reducedMotion}
      dampingFactor={0.08}
      minDistance={3.8}
      maxDistance={8.5}
      minPolarAngle={0.45}
      maxPolarAngle={Math.PI * 0.46}
      onStart={() => {
        userDraggedRef.current = true;
      }}
    />
  );
}

function DebateRoomScene({
  cardStates,
  activeSpeakerId,
  activeTarget,
  floatingClause,
  contractTitle,
  reducedMotion,
  isSoftwareGl,
  resetTick,
  pointerRef,
  overlayRefs,
  onSelectSeat,
  onClickClause,
}: {
  cardStates: Record<AgentCardId, DebateRoomCardState>;
  activeSpeakerId: AgentCardId | null;
  activeTarget: TurnTargetInfo | null;
  floatingClause: FloatingClauseInfo | null;
  contractTitle: string | null;
  reducedMotion: boolean;
  isSoftwareGl: boolean;
  resetTick: number;
  pointerRef: React.MutableRefObject<{ x: number; y: number }>;
  overlayRefs: {
    nameplates: React.MutableRefObject<Record<AgentCardId, HTMLDivElement | null>>;
    bubble: React.MutableRefObject<HTMLDivElement | null>;
    activeSpeakerRef: React.MutableRefObject<AgentCardId | null>;
  };
  onSelectSeat?: (seatId: AgentCardId) => void;
  onClickClause?: (clause: FloatingClauseInfo) => void;
}) {
  const metalTex = useMemo(() => makeBrushedMetalTexture(), []);
  const etchTex = useMemo(() => makeTableEtchTexture(), []);
  const haloTex = useMemo(() => makeHaloTexture(), []);

  useEffect(() => {
    return () => {
      metalTex.dispose();
      etchTex.dispose();
      haloTex.dispose();
    };
  }, [metalTex, etchTex, haloTex]);

  return (
    <>
      <color attach="background" args={[CG_TOKENS.bg]} />
      <fog attach="fog" args={[CG_TOKENS.bg, 8.5, 19.5]} />

      {/* Local procedural studio HDRI (zero network requests) */}
      <Environment resolution={128} frames={1} environmentIntensity={0.68}>
        <Lightformer form="rect" intensity={2.1} position={[0, 6.5, 3.5]} rotation={[Math.PI / 2.2, 0, 0]} scale={[12, 4, 1]} color="#F4F1EA" />
        <Lightformer form="rect" intensity={1.3} position={[-6.5, 3, 2]} rotation={[0, Math.PI / 2.5, 0]} scale={[5, 4, 1]} color="#38BDF8" />
        <Lightformer form="rect" intensity={1.2} position={[6.5, 3, 2]} rotation={[0, -Math.PI / 2.5, 0]} scale={[5, 4, 1]} color="#A78BFA" />
        <Lightformer form="rect" intensity={1.3} position={[0, 4, -6]} rotation={[0, 0, 0]} scale={[6, 3, 1]} color="#D4AF6A" />
      </Environment>

      {/* Balanced 3-point warm/cool studio lighting */}
      <hemisphereLight args={['#DCE4F5', '#0B0F1A', 0.72]} />
      <directionalLight
        position={[3.8, 7.2, 5.2]}
        intensity={1.65}
        color="#FFF5E4"
        castShadow={!isSoftwareGl}
        shadow-mapSize={[1024, 1024]}
        shadow-bias={-0.0005}
      />
      <directionalLight position={[-5.5, 4.0, -3.5]} intensity={0.75} color="#A7AFC0" />

      <CameraAndProjectionRig
        activeSpeakerId={activeSpeakerId}
        resetTick={resetTick}
        pointerRef={pointerRef}
        reducedMotion={reducedMotion}
        overlayRefs={overlayRefs}
      />

      {/* Reflective studio floor melting into horizon fog */}
      <mesh position={[0, -0.015, -1]} rotation={[-Math.PI / 2, 0, 0]} receiveShadow>
        <planeGeometry args={[48, 44]} />
        <meshStandardMaterial color="#0D1322" roughness={0.34} metalness={0.58} envMapIntensity={0.4} />
      </mesh>
      <ContactShadows
        position={[0, 0.002, -0.2]}
        opacity={0.58}
        scale={11}
        blur={2.3}
        far={2.8}
        frames={1}
        color="#04070F"
      />

      {/* Subtle architectural concentric dais halo on floor */}
      <mesh position={[0, 0.006, -0.22]} rotation={[-Math.PI / 2, 0, 0]}>
        <ringGeometry args={[2.9, 2.94, 72]} />
        <meshBasicMaterial color={CG_TOKENS.borderStrong} transparent opacity={0.35} />
      </mesh>

      <RoundGlassTable metalTex={metalTex} etchTex={etchTex} isSoftwareGl={isSoftwareGl} />

      <FloatingClauseCard
        clause={floatingClause}
        contractTitle={contractTitle}
        reducedMotion={reducedMotion}
        onClick={onClickClause}
      />

      <SpeakerLightBeam
        speakerId={activeSpeakerId}
        target={activeTarget}
        reducedMotion={reducedMotion}
      />

      {AGENT_SEAT_ORDER.map((id) => (
        <DebateAvatar
          key={id}
          seat={AGENT_SEATS[id]}
          status={cardStates[id].status}
          isSpeaker={activeSpeakerId === id}
          metalTex={metalTex}
          haloTex={haloTex}
          isSoftwareGl={isSoftwareGl}
          reducedMotion={reducedMotion}
          onSelect={onSelectSeat}
        />
      ))}
    </>
  );
}

class RoomErrorBoundary extends React.Component<
  { fallback: React.ReactNode; children: React.ReactNode },
  { hasError: boolean }
> {
  constructor(props: { fallback: React.ReactNode; children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false };
  }
  static getDerivedStateFromError() {
    return { hasError: true };
  }
  render() {
    return this.state.hasError ? this.props.fallback : this.props.children;
  }
}

export function DebateRoom3D({
  cardStates,
  agentModels,
  activeSpeakerId,
  activeSpeech,
  activeTarget,
  floatingClause,
  contractTitle,
  reducedMotion,
  onSelectSeat,
  onClickClause,
  footerControls,
}: DebateRoom3DProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const pointerRef = useRef({ x: 0, y: 0 });
  const nameplatesRef = useRef<Record<AgentCardId, HTMLDivElement | null>>({
    drafter: null,
    adversarial: null,
    mediator: null,
  });
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const activeSpeakerRef = useRef<AgentCardId | null>(activeSpeakerId);
  activeSpeakerRef.current = activeSpeakerId;

  const isSoftwareGl = useMemo(() => (typeof window !== 'undefined' ? detectSoftwareGl() : true), []);
  const webglAvailable = useMemo(() => (typeof window !== 'undefined' ? hasWebGL() : false), []);

  const [manualMode, setManualMode] = useState<'auto' | '3d' | '2d'>('auto');
  const [contextLost, setContextLost] = useState(false);
  const [inView, setInView] = useState(true);
  const [resetTick, setResetTick] = useState(0);

  const show2D =
    manualMode === '2d' ||
    contextLost ||
    !webglAvailable ||
    (manualMode === 'auto' && reducedMotion);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const obs = new IntersectionObserver(
      ([entry]) => setInView(entry.isIntersecting),
      { threshold: 0.05 },
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    pointerRef.current.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    pointerRef.current.y = -(((e.clientY - rect.top) / rect.height) * 2 - 1);
  };

  const handlePointerLeave = () => {
    pointerRef.current.x = 0;
    pointerRef.current.y = 0;
  };

  const bubbleSummary = activeSpeech ? summarizeSpeechBubble(activeSpeech.text) : '';
  const bubbleVMeta = activeSpeech ? verifierMeta(activeSpeech.verifierStatus) : null;

  const overlayRefs = useMemo(
    () => ({
      nameplates: nameplatesRef,
      bubble: bubbleRef,
      activeSpeakerRef,
    }),
    [],
  );

  const fallback2DRoom = (
    <div
      data-testid="debate-room-2d-fallback"
      className="relative w-full h-full min-h-[420px] flex flex-col justify-between px-5 pb-5 pt-16 bg-cg-bg"
    >
      {/* Active speech bubble in 2D */}
      <div className="min-h-[64px] flex items-center justify-center">
        {activeSpeech && bubbleSummary ? (
          <div
            data-testid="debate-speech-bubble"
            className="max-w-lg w-full rounded-xl border px-4 py-2.5 text-xs space-y-1"
            style={{
              backgroundColor: 'rgba(18, 24, 38, 0.96)',
              borderColor: AGENT_SEATS[activeSpeech.seatId].color,
            }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold" style={{ color: AGENT_SEATS[activeSpeech.seatId].color }}>
                {AGENT_SEATS[activeSpeech.seatId].name}
                {activeSpeech.targetLabel ? ` → ${activeSpeech.targetLabel}` : ''}
              </span>
              {bubbleVMeta && (
                <span className="inline-flex items-center gap-1 text-[11px] font-medium" style={{ color: bubbleVMeta.color }}>
                  <bubbleVMeta.Icon className="w-3 h-3" aria-hidden="true" />
                  {bubbleVMeta.label}
                </span>
              )}
            </div>
            <p className={`text-cg-text leading-relaxed ${activeSpeech.withdrawn ? 'line-through text-cg-muted' : ''}`}>
              {bubbleSummary}
            </p>
          </div>
        ) : (
          <div className="text-xs text-cg-muted">
            {contractTitle ? 'Round Table ready · ask a question to begin live debate' : 'Upload or select a contract to open the debate room'}
          </div>
        )}
      </div>

      {/* Central floating clause card in 2D */}
      <div className="flex items-center justify-center my-2">
        <button
          type="button"
          disabled={!floatingClause}
          onClick={() => floatingClause && onClickClause?.(floatingClause)}
          className="max-w-md w-full rounded-xl border p-4 text-left transition-colors cursor-pointer disabled:cursor-default"
          style={{
            backgroundColor: '#141B2D',
            borderColor: floatingClause ? CG_TOKENS.accent : CG_TOKENS.border,
          }}
        >
          <div className="flex items-center justify-between gap-2 text-[11px] font-mono">
            <span className="text-cg-accent font-semibold">
              {floatingClause ? floatingClause.clauseId : 'CLAUSE TABLE'}
            </span>
            <span className="text-cg-muted">{floatingClause ? floatingClause.pageLabel : contractTitle || 'Empty'}</span>
          </div>
          <div className="text-sm font-semibold text-cg-text mt-1 truncate">
            {floatingClause ? floatingClause.heading : 'Active clause appears here during debate'}
          </div>
          {floatingClause && (
            <p className="text-xs text-cg-muted line-clamp-2 mt-1 leading-relaxed">
              “{floatingClause.excerpt}”
            </p>
          )}
        </button>
      </div>

      {/* Three seat cards around the table arc */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        {(['drafter', 'mediator', 'adversarial'] as AgentCardId[]).map((id) => {
          const seat = AGENT_SEATS[id];
          const st = cardStates[id];
          const isSpk = activeSpeakerId === id;
          const model = agentModels?.[id];
          return (
            <button
              key={id}
              type="button"
              onClick={() => onSelectSeat?.(id)}
              className="rounded-xl border p-3.5 text-left transition-colors cursor-pointer space-y-2"
              style={{
                backgroundColor: isSpk ? '#1A2233' : '#121826',
                borderColor: isSpk ? seat.color : CG_TOKENS.border,
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <EmblemIcon emblem={seat.emblem} color={seat.color} className="w-4 h-4 shrink-0" />
                  <span className="text-xs font-semibold text-cg-text truncate">{seat.name}</span>
                </div>
                <span className="inline-flex items-center gap-1 text-[11px] font-medium shrink-0" style={{ color: statusSemanticColor(st.status) }}>
                  <SeatStatusIcon status={st.status} className="w-3 h-3" />
                  {statusDisplayLabel(st.status)}
                </span>
              </div>
              <div className="text-[10px] font-mono text-cg-muted truncate" title={model}>
                {formatCompactModelId(model)}
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );

  return (
    <div
      ref={containerRef}
      onPointerMove={handlePointerMove}
      onPointerLeave={handlePointerLeave}
      data-testid="debate-room-container"
      data-mode={show2D ? '2d' : '3d'}
      className="relative w-full h-[460px] lg:h-[520px] rounded-2xl overflow-hidden border border-cg-border bg-cg-bg cg-shadow flex flex-col"
    >
      {/* Top bar inside stage (minimal, solid rgba backing — NO backdrop-filter over WebGL) */}
      <div className="absolute top-3 left-3 right-3 z-20 flex items-center justify-between gap-2 pointer-events-none">
        <div
          className="px-3 py-1.5 rounded-lg border border-cg-border text-xs text-cg-muted flex items-center gap-2 pointer-events-auto"
          style={{ backgroundColor: 'rgba(11, 15, 26, 0.88)' }}
        >
          <span className="font-semibold text-cg-text">3D Debate Room</span>
          <span aria-hidden="true">·</span>
          <span className="font-mono text-[11px] text-cg-accent truncate max-w-[180px]">
            {floatingClause ? floatingClause.clauseId : 'Round Table'}
          </span>
          {activeTarget && activeSpeakerId && (
            <>
              <span aria-hidden="true" className="hidden sm:inline">·</span>
              <span className="hidden sm:inline text-[11px] text-cg-text/85 truncate max-w-[200px]">
                {AGENT_SEATS[activeSpeakerId].shortName} → {activeTarget.label}
              </span>
            </>
          )}
        </div>

        <div className="flex items-center gap-1.5 pointer-events-auto">
          {!show2D && (
            <button
              type="button"
              onClick={() => setResetTick((t) => t + 1)}
              className="px-2.5 py-1.5 rounded-lg border border-cg-border text-[11px] font-medium text-cg-muted hover:text-cg-text hover:border-cg-accent transition-colors cursor-pointer flex items-center gap-1"
              style={{ backgroundColor: 'rgba(11, 15, 26, 0.88)' }}
              aria-label="Reset 3D camera view"
            >
              <RotateCcw className="w-3 h-3" aria-hidden="true" />
              <span className="hidden sm:inline">Reset view</span>
            </button>
          )}
          <button
            type="button"
            data-testid="debate-room-mode-toggle"
            onClick={() => setManualMode(show2D ? '3d' : '2d')}
            disabled={!webglAvailable || contextLost}
            className="px-2.5 py-1.5 rounded-lg border border-cg-border text-[11px] font-medium text-cg-text hover:border-cg-accent transition-colors cursor-pointer flex items-center gap-1 disabled:opacity-50"
            style={{ backgroundColor: 'rgba(11, 15, 26, 0.88)' }}
            aria-label={show2D ? 'Switch to 3D Debate Room' : 'Switch to 2D fallback view'}
          >
            {show2D ? <Box className="w-3 h-3 text-cg-accent" aria-hidden="true" /> : <Layers className="w-3 h-3 text-cg-accent" aria-hidden="true" />}
            <span>{show2D ? '3D view' : '2D view'}</span>
          </button>
        </div>
      </div>

      {/* Main 3D or 2D stage */}
      <div className="relative flex-1 min-h-0">
        {show2D ? (
          fallback2DRoom
        ) : (
          <RoomErrorBoundary fallback={fallback2DRoom}>
            <div data-testid="debate-room-3d-canvas" className="w-full h-full">
              <Canvas
                frameloop={inView ? 'always' : 'never'}
                dpr={isSoftwareGl ? 1 : [1, 1.75]}
                camera={{ position: DEFAULT_CAMERA_POS, fov: 34, near: 0.1, far: 50 }}
                gl={{
                  antialias: !isSoftwareGl,
                  powerPreference: 'high-performance',
                  toneMapping: THREE.ACESFilmicToneMapping,
                  toneMappingExposure: 1.08,
                }}
                shadows={!isSoftwareGl}
                onCreated={({ gl }) => {
                  const canvas = gl.domElement;
                  const onLost = (e: Event) => {
                    e.preventDefault();
                    setContextLost(true);
                  };
                  const onRestored = () => setContextLost(false);
                  canvas.addEventListener('webglcontextlost', onLost, false);
                  canvas.addEventListener('webglcontextrestored', onRestored, false);
                }}
              >
                <DebateRoomScene
                  cardStates={cardStates}
                  activeSpeakerId={activeSpeakerId}
                  activeTarget={activeTarget}
                  floatingClause={floatingClause}
                  contractTitle={contractTitle}
                  reducedMotion={reducedMotion}
                  isSoftwareGl={isSoftwareGl}
                  resetTick={resetTick}
                  pointerRef={pointerRef}
                  overlayRefs={overlayRefs}
                  onSelectSeat={onSelectSeat}
                  onClickClause={onClickClause}
                />
              </Canvas>
            </div>

            {/* Projected semantic DOM agent nameplates (solid rgba backing, zero backdrop-blur) */}
            <div className="absolute inset-0 pointer-events-none z-10 overflow-hidden">
              {AGENT_SEAT_ORDER.map((id) => {
                const seat = AGENT_SEATS[id];
                const st = cardStates[id];
                const isSpk = activeSpeakerId === id;
                const model = agentModels?.[id];
                return (
                  <div
                    key={id}
                    ref={(el) => {
                      nameplatesRef.current[id] = el;
                    }}
                    data-testid={`room-nameplate-${id}`}
                    style={{
                      position: 'absolute',
                      transform: 'translate(-50%, -50%)',
                      left: id === 'drafter' ? '20%' : id === 'adversarial' ? '80%' : '50%',
                      top: id === 'mediator' ? '88%' : '82%',
                      backgroundColor: isSpk ? 'rgba(26, 34, 51, 0.96)' : 'rgba(11, 15, 26, 0.92)',
                      borderColor: isSpk ? seat.color : CG_TOKENS.border,
                    }}
                    className="pointer-events-auto rounded-lg border px-2.5 py-1.5 min-w-[144px] max-w-[196px] shadow-lg transition-colors cursor-pointer"
                    onClick={() => onSelectSeat?.(id)}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5 text-[11px] font-semibold text-cg-text whitespace-nowrap">
                        <EmblemIcon emblem={seat.emblem} color={seat.color} className="w-3 h-3 shrink-0" />
                        <span>{seat.shortName}</span>
                      </span>
                      <span
                        data-testid={`agent-status-${id}`}
                        className="inline-flex items-center gap-1 text-[10px] font-medium whitespace-nowrap"
                        style={{ color: statusSemanticColor(st.status) }}
                      >
                        <SeatStatusIcon status={st.status} className="w-2.5 h-2.5" />
                        {statusDisplayLabel(st.status)}
                      </span>
                    </div>
                    {model && (
                      <div
                        data-testid={`agent-model-${id}`}
                        title={model}
                        className="text-[10px] font-mono text-cg-muted truncate mt-0.5"
                      >
                        {formatCompactModelId(model)}
                      </div>
                    )}
                  </div>
                );
              })}

              {/* Short live Speech Bubble anchored right above the speaking agent */}
              {activeSpeech && bubbleSummary && (
                <div
                  ref={bubbleRef}
                  data-testid="debate-speech-bubble"
                  style={{
                    position: 'absolute',
                    transform: 'translate(-50%, 0)',
                    left:
                      activeSpeech.seatId === 'drafter'
                        ? '28%'
                        : activeSpeech.seatId === 'adversarial'
                          ? '72%'
                          : '50%',
                    top: '13%',
                    backgroundColor: 'rgba(18, 24, 38, 0.96)',
                    borderColor: AGENT_SEATS[activeSpeech.seatId].color,
                  }}
                  className="pointer-events-auto max-w-[260px] sm:max-w-[300px] rounded-xl border px-3 py-2 shadow-xl"
                >
                  <div className="flex items-center justify-between gap-2 text-[10px] mb-0.5">
                    <span className="font-semibold truncate" style={{ color: AGENT_SEATS[activeSpeech.seatId].color }}>
                      {AGENT_SEATS[activeSpeech.seatId].shortName}
                      {activeSpeech.round ? ` · R${activeSpeech.round}` : ''}
                    </span>
                    {bubbleVMeta && (
                      <span
                        className="inline-flex items-center gap-1 font-medium whitespace-nowrap shrink-0"
                        style={{ color: bubbleVMeta.color }}
                      >
                        <bubbleVMeta.Icon className="w-2.5 h-2.5" aria-hidden="true" />
                        {bubbleVMeta.label}
                      </span>
                    )}
                  </div>
                  <p
                    className={`text-xs leading-snug ${
                      activeSpeech.withdrawn ? 'line-through text-cg-muted' : 'text-cg-text'
                    }`}
                  >
                    {bubbleSummary}
                  </p>
                </div>
              )}
            </div>
          </RoomErrorBoundary>
        )}
      </div>

      {/* Bottom edge bar: replay / jump-to-turn controls & legend (zero overlap over avatars) */}
      <div
        className="relative z-20 border-t border-cg-border px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2.5 text-[11px]"
        style={{ backgroundColor: '#0E1422' }}
      >
        {footerControls ? (
          footerControls
        ) : (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-cg-muted">
            {(['drafter', 'adversarial', 'mediator'] as AgentCardId[]).map((id) => (
              <span key={id} className="inline-flex items-center gap-1.5 whitespace-nowrap">
                <span
                  className="w-2 h-2 rounded-full shrink-0"
                  style={{ backgroundColor: AGENT_SEATS[id].color }}
                  aria-hidden="true"
                />
                <span className="text-cg-text/90 font-medium">{AGENT_SEATS[id].name}</span>
              </span>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
