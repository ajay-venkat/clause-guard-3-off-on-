import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import { Environment, Lightformer } from '@react-three/drei';
import * as THREE from 'three';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  FileText,
  Layers,
  Grid3X3,
  Search,
  ShieldAlert,
  ShieldCheck,
  Users,
  XCircle,
} from 'lucide-react';
import { CG_TOKENS } from '../design/tokens';
import {
  PIPELINE_BG_HEX,
  PIPELINE_CYAN_HEX,
  PIPELINE_GOLD_HEX,
  getConnectorArcPoints,
  getStagePose,
} from '../core/pipelineScene';
import { PipelineStageIcon } from './PipelineStageIcons3D';
import {
  makeBrushedChromeTexture,
  makeFloorGridTexture,
  makeGateCurtainTexture,
  makePedestalBadgeTexture,
  makeRadialGlowTexture,
  makeStageLabelTexture,
  makeVerifyRingTexture,
} from './pipelineTextures';

export type PipelineStageStatus = 'completed' | 'running' | 'refused' | 'error' | 'idle';

export interface PipelineStageInfo {
  id: string;
  label: string;
  shortDesc: string;
  detail: string;
}

export const PIPELINE_STAGES: PipelineStageInfo[] = [
  {
    id: 'parse',
    label: 'Parse',
    shortDesc: 'Offsets & text layer',
    detail:
      'Extracts PDF, DOCX, and TXT with exact page numbers and character spans while rejecting malformed or scanned image-only PDFs.',
  },
  {
    id: 'segment',
    label: 'Segment',
    shortDesc: 'Hierarchical clause tree',
    detail:
      'Builds Article → Section → Clause → Sub-clause trees capped at ~450 tokens per clause part and logs cross-references.',
  },
  {
    id: 'index',
    label: 'Index',
    shortDesc: 'Per-contract isolation',
    detail:
      'Stores isolated dense embeddings and BM25 lexical indices per contract collection ID for clean single-contract deletion.',
  },
  {
    id: 'retrieve',
    label: 'Retrieve',
    shortDesc: 'Hybrid RRF + reranker',
    detail:
      'Fuses dense cosine and BM25 rankings with Reciprocal Rank Fusion, then scores top candidates with a cross-encoder sigmoid reranker.',
  },
  {
    id: 'gate',
    label: 'Gate',
    shortDesc: 'Confidence refusal',
    detail:
      'Evaluates k = w₁·s₁ + w₂·(s₁−s₂) + w₃·a from cross-encoder sigmoid scores. Refuses low-confidence or ambiguous queries before any agent runs.',
  },
  {
    id: 'agents',
    label: 'Agents',
    shortDesc: '3-agent debate',
    detail:
      'Sequential Drafter → Adversarial Counsel → Rebuttal → Mediator loop issuing grounded, disputed, or refused verdicts with preserved dissent.',
  },
  {
    id: 'verify',
    label: 'Verify',
    shortDesc: 'Non-LLM quote check',
    detail:
      'Validates clause_id existence and fuzzy quote similarity (≥ 90%) after every agent turn, retrying once before refusing unsupported claims.',
  },
];

interface PipelineGraph3DProps {
  isDark?: boolean;
  activeStageIndex: number;
  onSelectStage: (idx: number) => void;
  stageStatuses?: PipelineStageStatus[];
  stageMessages?: Partial<Record<string, string>>;
}

const _camTarget = new THREE.Vector3();
const _lookTarget = new THREE.Vector3();
const _tmpVec = new THREE.Vector3();
const _tmpColor = new THREE.Color();

function statusColor(status: PipelineStageStatus): string {
  switch (status) {
    case 'completed':
      return CG_TOKENS.grounded;
    case 'running':
      return CG_TOKENS.disputed;
    case 'refused':
    case 'error':
      return CG_TOKENS.refused;
    default:
      return '#64748B';
  }
}

function statusLabel(status: PipelineStageStatus): string {
  switch (status) {
    case 'completed':
      return 'Completed';
    case 'running':
      return 'Running';
    case 'refused':
      return 'Refused';
    case 'error':
      return 'Error';
    default:
      return 'Pending';
  }
}

function StatusGlyph({
  status,
  isSelected = false,
  className = 'w-3.5 h-3.5',
}: {
  status: PipelineStageStatus;
  isSelected?: boolean;
  className?: string;
}) {
  if (status === 'completed') {
    return <CheckCircle2 className={className} style={{ color: CG_TOKENS.grounded }} aria-hidden="true" />;
  }
  if (status === 'running') {
    return <Clock className={className} style={{ color: CG_TOKENS.disputed }} aria-hidden="true" />;
  }
  if (status === 'refused') {
    return <XCircle className={className} style={{ color: CG_TOKENS.refused }} aria-hidden="true" />;
  }
  if (status === 'error') {
    return <AlertTriangle className={className} style={{ color: CG_TOKENS.refused }} aria-hidden="true" />;
  }
  return (
    <span
      className={`inline-block w-2 h-2 rounded-full ${
        isSelected
          ? 'bg-[#E5BE73] shadow-[0_0_8px_rgba(229,190,115,0.85)]'
          : 'bg-slate-500/70'
      }`}
      aria-hidden="true"
    />
  );
}

function StageLucideIcon({ id, className = 'w-4 h-4' }: { id: string; className?: string }) {
  switch (id) {
    case 'parse':
      return <FileText className={className} aria-hidden="true" />;
    case 'segment':
      return <Layers className={className} aria-hidden="true" />;
    case 'index':
      return <Grid3X3 className={className} aria-hidden="true" />;
    case 'retrieve':
      return <Search className={className} aria-hidden="true" />;
    case 'gate':
      return <ShieldAlert className={className} aria-hidden="true" />;
    case 'agents':
      return <Users className={className} aria-hidden="true" />;
    default:
      return <ShieldCheck className={className} aria-hidden="true" />;
  }
}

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

/** Subtle floating ambient particles drifting across the dark midnight scene. */
function AmbientParticles({ glowTex }: { glowTex: THREE.CanvasTexture }) {
  const pointsRef = useRef<THREE.Points | null>(null);
  const { geo } = useMemo(() => {
    const count = 90;
    const positions = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      // Deterministic pseudo-random distribution (no flicker on remount)
      const s1 = Math.sin(i * 12.9898) * 43758.5453;
      const s2 = Math.sin(i * 78.233) * 43758.5453;
      const s3 = Math.sin(i * 39.425) * 43758.5453;
      const r1 = s1 - Math.floor(s1);
      const r2 = s2 - Math.floor(s2);
      const r3 = s3 - Math.floor(s3);
      positions[i * 3] = (r1 - 0.5) * 18;
      positions[i * 3 + 1] = (r2 - 0.25) * 5.2;
      positions[i * 3 + 2] = (r3 - 0.5) * 6 - 1.2;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    return { geo: g };
  }, []);

  useEffect(() => () => geo.dispose(), [geo]);

  useFrame((state) => {
    if (!pointsRef.current) return;
    pointsRef.current.rotation.y = Math.sin(state.clock.elapsedTime * 0.08) * 0.04;
    pointsRef.current.position.y = Math.sin(state.clock.elapsedTime * 0.35) * 0.08;
  });

  return (
    <points ref={pointsRef} geometry={geo}>
      <pointsMaterial
        map={glowTex}
        color="#DCEBFF"
        size={0.14}
        transparent
        opacity={0.48}
        depthWrite={false}
        blending={THREE.AdditiveBlending}
      />
    </points>
  );
}

interface StageNodeProps {
  stage: PipelineStageInfo;
  index: number;
  status: PipelineStageStatus;
  isSelected: boolean;
  isHovered: boolean;
  onHover: (idx: number | null) => void;
  onSelect: (idx: number) => void;
  chromeTex: THREE.CanvasTexture;
  haloTex: THREE.CanvasTexture;
  gateCurtainTex: THREE.CanvasTexture;
  verifyRingTex: THREE.CanvasTexture;
  isSoftwareGl: boolean;
}

function StageNode({
  stage,
  index,
  status,
  isSelected,
  isHovered,
  onHover,
  onSelect,
  chromeTex,
  haloTex,
  gateCurtainTex,
  verifyRingTex,
  isSoftwareGl,
}: StageNodeProps) {
  const groupRef = useRef<THREE.Group | null>(null);
  const iconWrapRef = useRef<THREE.Group | null>(null);
  const spinRingRef = useRef<THREE.Mesh | null>(null);
  const haloRingRef = useRef<THREE.Mesh | null>(null);

  const pose = getStagePose(index);
  const sColor = statusColor(status);
  const ringColor = status === 'idle' ? (isSelected ? PIPELINE_GOLD_HEX : '#D4AF6A') : sColor;

  const chromeMat = useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: '#2A3142',
        map: chromeTex,
        metalness: 0.90,
        roughness: 0.28,
      }),
    [chromeTex],
  );

  const iconChromeMat = useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: '#B5C0D4',
        metalness: 0.88,
        roughness: 0.24,
      }),
    [],
  );

  const goldMat = useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: PIPELINE_GOLD_HEX,
        metalness: 0.92,
        roughness: 0.16,
        emissive: '#C9963A',
        emissiveIntensity: isSelected ? 0.58 : 0.28,
      }),
    [isSelected],
  );

  const glowGoldMat = useMemo(
    () =>
      new THREE.MeshBasicMaterial({
        color: '#FFEAB0',
        toneMapped: false,
      }),
    [],
  );

  const glassMat = useMemo(
    () =>
      new THREE.MeshPhysicalMaterial({
        color: isSelected ? '#F0F4FF' : '#C9D8F0',
        metalness: 0.12,
        roughness: 0.18,
        clearcoat: 1.0,
        clearcoatRoughness: 0.10,
        transmission: isSoftwareGl ? 0 : 0.42,
        thickness: 0.65,
        ior: 1.5,
        transparent: true,
        opacity: isSoftwareGl ? 0.72 : 0.88,
        emissive: new THREE.Color(isSelected ? '#D4AF6A' : '#4C739C'),
        emissiveIntensity: isSelected ? 0.18 : 0.10,
      }),
    [isSoftwareGl, isSelected],
  );

  const badgeTex = useMemo(
    () => makePedestalBadgeTexture(index, isSelected),
    [index, isSelected],
  );
  const labelTex = useMemo(
    () => makeStageLabelTexture(stage.label, index, status, isSelected),
    [stage.label, index, status, isSelected],
  );

  useEffect(() => {
    return () => {
      chromeMat.dispose();
      iconChromeMat.dispose();
      goldMat.dispose();
      glowGoldMat.dispose();
      glassMat.dispose();
    };
  }, [chromeMat, iconChromeMat, goldMat, glowGoldMat, glassMat]);

  useEffect(() => {
    return () => {
      badgeTex.dispose();
      labelTex.dispose();
    };
  }, [badgeTex, labelTex]);

  useFrame((state, delta) => {
    const dt = Math.min(delta, 0.05);
    const t = state.clock.elapsedTime;
    const grp = groupRef.current;
    const icon = iconWrapRef.current;
    if (!grp || !icon) return;

    const targetScale = isSelected ? 1.09 : isHovered ? 1.04 : 1.0;
    grp.scale.setScalar(THREE.MathUtils.damp(grp.scale.x, targetScale, 7, dt));

    const bob = Math.sin(t * 1.3 + index * 0.9) * 0.032;
    const lift = isHovered ? 0.08 : isSelected ? 0.05 : 0;
    icon.position.y = THREE.MathUtils.damp(icon.position.y, 0.68 + bob + lift, 7, dt);

    if (spinRingRef.current) {
      spinRingRef.current.rotation.z = -t * 1.8;
    }
    if (haloRingRef.current) {
      haloRingRef.current.rotation.z = t * 0.25;
    }
  });

  return (
    <group
      ref={groupRef}
      position={[pose.x, pose.y, pose.z]}
      onPointerOver={(e) => {
        e.stopPropagation();
        onHover(index);
        document.body.style.cursor = 'pointer';
      }}
      onPointerOut={() => {
        onHover(null);
        document.body.style.cursor = 'auto';
      }}
      onClick={(e) => {
        e.stopPropagation();
        onSelect(index);
      }}
    >
      {/* Subtle grounded pedestal shadow / glow pool underneath */}
      <mesh position={[0, -0.32, 0]} rotation={[-Math.PI / 2, 0, 0]}>
        <circleGeometry args={[isSelected ? 1.15 : 0.85, 48]} />
        <meshBasicMaterial
          map={haloTex}
          color={isSelected ? PIPELINE_GOLD_HEX : status === 'idle' ? '#6D8DB8' : sColor}
          transparent
          opacity={isSelected ? 0.42 : status === 'idle' ? 0.14 : 0.28}
          depthWrite={false}
          blending={THREE.AdditiveBlending}
        />
      </mesh>

      {/* Tier 1: Outer dark chrome base skirt */}
      <mesh position={[0, -0.22, 0]} material={chromeMat} castShadow receiveShadow>
        <cylinderGeometry args={[0.58, 0.64, 0.18, 48]} />
      </mesh>
      {/* Bottom chrome collar ring */}
      <mesh position={[0, -0.29, 0]} rotation={[Math.PI / 2, 0, 0]} material={goldMat}>
        <torusGeometry args={[0.635, 0.012, 10, 48]} />
      </mesh>

      {/* Tier 2: Mid recessed brushed pedestal body */}
      <mesh position={[0, -0.09, 0]} material={chromeMat} castShadow receiveShadow>
        <cylinderGeometry args={[0.52, 0.56, 0.14, 48]} />
      </mesh>
      {/* Luminous outer champagne-gold top bezel */}
      <mesh position={[0, -0.018, 0]} rotation={[Math.PI / 2, 0, 0]} material={glowGoldMat}>
        <torusGeometry args={[0.522, 0.014, 12, 56]} />
      </mesh>

      {/* Tier 3: Top platform cap (dark glossy obsidian) */}
      <mesh position={[0, 0.0, 0]} receiveShadow>
        <cylinderGeometry args={[0.47, 0.49, 0.04, 48]} />
        <meshStandardMaterial color="#121624" roughness={0.22} metalness={0.82} />
      </mesh>

      {/* Embedded inner illuminated ring on pedestal top */}
      <mesh position={[0, 0.024, 0]} rotation={[Math.PI / 2, 0, 0]}>
        <torusGeometry args={[0.42, 0.012, 10, 48]} />
        <meshBasicMaterial color={ringColor} toneMapped={false} />
      </mesh>

      {/* Selected concentric golden halo rings encircling the pedestal */}
      {isSelected && (
        <group>
          <mesh ref={haloRingRef} position={[0, -0.28, 0]} rotation={[Math.PI / 2, 0, 0]}>
            <torusGeometry args={[0.80, 0.018, 12, 64]} />
            <meshBasicMaterial color={PIPELINE_GOLD_HEX} transparent opacity={0.9} />
          </mesh>
          <mesh position={[0, -0.29, 0]} rotation={[Math.PI / 2, 0, 0]}>
            <torusGeometry args={[0.98, 0.010, 10, 64]} />
            <meshBasicMaterial color={PIPELINE_GOLD_HEX} transparent opacity={0.38} />
          </mesh>
        </group>
      )}

      {/* Running stage animated amber arc */}
      {status === 'running' && (
        <mesh ref={spinRingRef} position={[0, 0.68, 0]} rotation={[Math.PI / 2, 0, 0]}>
          <torusGeometry args={[0.52, 0.014, 8, 36, Math.PI * 1.15]} />
          <meshBasicMaterial color={CG_TOKENS.disputed} transparent opacity={0.9} />
        </mesh>
      )}

      {/* Refused / error medallion badge */}
      {(status === 'refused' || status === 'error') && (
        <group position={[0.46, 1.06, 0.24]}>
          <mesh rotation={[Math.PI / 2, 0, 0]}>
            <cylinderGeometry args={[0.105, 0.105, 0.024, 24]} />
            <meshBasicMaterial color={CG_TOKENS.surface} />
          </mesh>
          <mesh>
            <torusGeometry args={[0.105, 0.014, 10, 28]} />
            <meshBasicMaterial color={CG_TOKENS.refused} />
          </mesh>
          <mesh position={[0, 0, 0.02]} rotation={[0, 0, Math.PI / 4]}>
            <boxGeometry args={[0.115, 0.024, 0.016]} />
            <meshBasicMaterial color={CG_TOKENS.refused} />
          </mesh>
          <mesh position={[0, 0, 0.02]} rotation={[0, 0, -Math.PI / 4]}>
            <boxGeometry args={[0.115, 0.024, 0.016]} />
            <meshBasicMaterial color={CG_TOKENS.refused} />
          </mesh>
        </group>
      )}

      {/* Front-mounted glowing number tag ("01"–"07") on pedestal rim */}
      <mesh position={[0, -0.17, 0.65]} rotation={[-0.08, 0, 0]} renderOrder={15}>
        <planeGeometry args={[0.42, 0.25]} />
        <meshBasicMaterial map={badgeTex} transparent depthWrite={false} depthTest={false} />
      </mesh>

      {/* Soft ambient volumetric glow sprite behind each icon */}
      <sprite position={[0, 0.68, -0.34]} scale={isSelected ? [2.1, 2.0, 1] : [1.45, 1.35, 1]}>
        <spriteMaterial
          map={haloTex}
          color={isSelected ? PIPELINE_GOLD_HEX : status === 'idle' ? '#7AA2D6' : sColor}
          transparent
          opacity={isSelected ? 0.34 : isHovered ? 0.26 : 0.13}
          depthWrite={false}
          blending={THREE.AdditiveBlending}
        />
      </sprite>

      {/* Hero multi-part 3D tactile icon */}
      <group ref={iconWrapRef} position={[0, 0.68, 0]}>
        <PipelineStageIcon
          id={stage.id}
          glassMat={glassMat}
          chromeMat={iconChromeMat}
          goldMat={goldMat}
          glowGoldMat={glowGoldMat}
          haloTex={haloTex}
          gateCurtainTex={gateCurtainTex}
          verifyRingTex={verifyRingTex}
          isSelected={isSelected}
        />
      </group>

      {/* Crisp floating two-line label ("01" / "Parse") cleanly below pedestal — depthTest=false prevents floor slicing */}
      <mesh position={[0, -0.68, 0.72]} rotation={[-0.18, 0, 0]} renderOrder={20}>
        <planeGeometry args={[1.34, 0.74]} />
        <meshBasicMaterial map={labelTex} transparent depthWrite={false} depthTest={false} />
      </mesh>
    </group>
  );
}

/** Energetic glowing S-curved connecting arcs with flowing data nodes between pedestals. */
function ConnectorArcs({ stageStatuses }: { stageStatuses: PipelineStageStatus[] }) {
  const { curves, coreGeos, auraGeos } = useMemo(() => {
    const cs: THREE.CatmullRomCurve3[] = [];
    for (let i = 0; i < PIPELINE_STAGES.length - 1; i++) {
      const arc = getConnectorArcPoints(i, i + 1);
      cs.push(new THREE.CatmullRomCurve3(arc.points.map((p) => new THREE.Vector3(p[0], p[1], p[2]))));
    }
    return {
      curves: cs,
      coreGeos: cs.map((c) => new THREE.TubeGeometry(c, 28, 0.016, 10, false)),
      auraGeos: cs.map((c) => new THREE.TubeGeometry(c, 28, 0.052, 10, false)),
    };
  }, []);

  useEffect(() => {
    return () => {
      coreGeos.forEach((g) => g.dispose());
      auraGeos.forEach((g) => g.dispose());
    };
  }, [coreGeos, auraGeos]);

  const beadsRef = useRef<THREE.InstancedMesh | null>(null);
  const dummy = useMemo(() => new THREE.Object3D(), []);
  const beadsPerSeg = 3;
  const totalBeads = curves.length * beadsPerSeg;

  useFrame((state) => {
    const mesh = beadsRef.current;
    if (!mesh) return;
    const t = state.clock.elapsedTime;
    let idx = 0;
    for (let seg = 0; seg < curves.length; seg++) {
      const st = stageStatuses[seg] ?? 'idle';
      const speed = st === 'refused' ? 0.14 : 0.36;
      _tmpColor.set(
        st === 'refused'
          ? CG_TOKENS.refused
          : st === 'completed'
            ? CG_TOKENS.grounded
            : '#FFF0C2',
      );
      for (let b = 0; b < beadsPerSeg; b++) {
        const u = (t * speed + b / beadsPerSeg + seg * 0.19) % 1;
        curves[seg].getPointAt(u, _tmpVec);
        dummy.position.copy(_tmpVec);
        dummy.scale.setScalar(0.68 + Math.sin(u * Math.PI) * 0.48);
        dummy.updateMatrix();
        mesh.setMatrixAt(idx, dummy.matrix);
        mesh.setColorAt(idx, _tmpColor);
        idx++;
      }
    }
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  });

  return (
    <group>
      {coreGeos.map((geo, i) => {
        const st = stageStatuses[i] ?? 'idle';
        const col =
          st === 'completed'
            ? CG_TOKENS.grounded
            : st === 'refused'
              ? CG_TOKENS.refused
              : i === 3 || i === 4
                ? PIPELINE_GOLD_HEX
                : '#B8D4F5';
        return (
          <group key={i}>
            <mesh geometry={geo}>
              <meshBasicMaterial color={col} toneMapped={false} />
            </mesh>
            <mesh geometry={auraGeos[i]}>
              <meshBasicMaterial
                color={st === 'idle' ? (i === 3 || i === 4 ? PIPELINE_GOLD_HEX : PIPELINE_CYAN_HEX) : col}
                transparent
                opacity={0.18}
                depthWrite={false}
                blending={THREE.AdditiveBlending}
              />
            </mesh>
          </group>
        );
      })}
      <instancedMesh ref={beadsRef} args={[undefined, undefined, totalBeads]} frustumCulled={false}>
        <sphereGeometry args={[0.042, 12, 12]} />
        <meshBasicMaterial color="#FFFFFF" toneMapped={false} />
      </instancedMesh>
    </group>
  );
}

/** Smooth pointer parallax + gentle framing bias toward the active stage. */
function CameraRig({
  activeStageIndex,
  pointerRef,
}: {
  activeStageIndex: number;
  pointerRef: React.MutableRefObject<{ x: number; y: number }>;
}) {
  const { camera } = useThree();
  useFrame((_, delta) => {
    const dt = Math.min(delta, 0.05);
    const pose = getStagePose(activeStageIndex);
    const focusX = pose.x * 0.12;
    _camTarget.set(
      focusX + pointerRef.current.x * 0.36,
      2.12 + pointerRef.current.y * 0.20,
      9.85,
    );
    _lookTarget.set(focusX * 0.85, 0.02, -0.08);
    camera.position.x = THREE.MathUtils.damp(camera.position.x, _camTarget.x, 3.4, dt);
    camera.position.y = THREE.MathUtils.damp(camera.position.y, _camTarget.y, 3.4, dt);
    camera.position.z = THREE.MathUtils.damp(camera.position.z, _camTarget.z, 3.4, dt);
    camera.lookAt(_lookTarget);
  });
  return null;
}

function PipelineScene({
  activeStageIndex,
  onSelectStage,
  stageStatuses,
  pointerRef,
  isSoftwareGl,
}: {
  activeStageIndex: number;
  onSelectStage: (idx: number) => void;
  stageStatuses: PipelineStageStatus[];
  pointerRef: React.MutableRefObject<{ x: number; y: number }>;
  isSoftwareGl: boolean;
}) {
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const chromeTex = useMemo(() => makeBrushedChromeTexture(), []);
  const gridTex = useMemo(() => makeFloorGridTexture(), []);
  const haloTex = useMemo(() => makeRadialGlowTexture(), []);
  const gateCurtainTex = useMemo(() => makeGateCurtainTexture(), []);
  const verifyRingTex = useMemo(() => makeVerifyRingTexture(), []);

  useEffect(() => {
    return () => {
      chromeTex.dispose();
      gridTex.dispose();
      haloTex.dispose();
      gateCurtainTex.dispose();
      verifyRingTex.dispose();
    };
  }, [chromeTex, gridTex, haloTex, gateCurtainTex, verifyRingTex]);

  const activePose = getStagePose(activeStageIndex);

  return (
    <>
      <color attach="background" args={[PIPELINE_BG_HEX]} />
      <fog attach="fog" args={[PIPELINE_BG_HEX, 10.5, 24]} />

      {/* Local procedural studio HDRI */}
      <Environment resolution={128} frames={1} environmentIntensity={0.85}>
        <Lightformer form="rect" intensity={2.6} position={[0, 7, 4]} rotation={[Math.PI / 2.2, 0, 0]} scale={[16, 5, 1]} color="#F6F3EB" />
        <Lightformer form="rect" intensity={2.0} position={[-8, 3.5, 2]} rotation={[0, Math.PI / 2.5, 0]} scale={[8, 4, 1]} color="#E5BE73" />
        <Lightformer form="rect" intensity={1.6} position={[8, 3, -1]} rotation={[0, -Math.PI / 2.5, 0]} scale={[8, 4, 1]} color="#9AC8F0" />
      </Environment>

      {/* Cinematic warm-gold / midnight-blue 3-point lighting */}
      <hemisphereLight args={['#B9D3F2', '#0B0E17', 0.80]} />
      <directionalLight
        position={[3.5, 8.5, 6.5]}
        intensity={2.0}
        color="#FFF1D6"
        castShadow={!isSoftwareGl}
        shadow-mapSize={[1024, 1024]}
        shadow-bias={-0.0005}
      />
      <directionalLight position={[-7, 3.5, -4]} intensity={0.95} color="#7CCBF2" />
      <pointLight
        position={[activePose.x, activePose.y + 1.2, activePose.z + 0.8]}
        intensity={1.9}
        distance={5.5}
        color="#E5BE73"
      />

      {/* Ambient volumetric backlight glowing gently behind the pipeline curve */}
      <sprite position={[activePose.x * 0.55, 1.35, -3.4]} scale={[11, 5.2, 1]}>
        <spriteMaterial
          map={haloTex}
          color="#E5BE73"
          transparent
          opacity={0.09}
          depthWrite={false}
          blending={THREE.AdditiveBlending}
        />
      </sprite>
      <sprite position={[-3.2, 1.2, -4.0]} scale={[9.5, 4.6, 1]}>
        <spriteMaterial
          map={haloTex}
          color={PIPELINE_CYAN_HEX}
          transparent
          opacity={0.07}
          depthWrite={false}
          blending={THREE.AdditiveBlending}
        />
      </sprite>

      <AmbientParticles glowTex={haloTex} />
      <CameraRig activeStageIndex={activeStageIndex} pointerRef={pointerRef} />
      <ConnectorArcs stageStatuses={stageStatuses} />

      {PIPELINE_STAGES.map((stage, idx) => (
        <StageNode
          key={stage.id}
          stage={stage}
          index={idx}
          status={stageStatuses[idx] ?? 'idle'}
          isSelected={idx === activeStageIndex}
          isHovered={idx === hoveredIdx}
          onHover={setHoveredIdx}
          onSelect={onSelectStage}
          chromeTex={chromeTex}
          haloTex={haloTex}
          gateCurtainTex={gateCurtainTex}
          verifyRingTex={verifyRingTex}
          isSoftwareGl={isSoftwareGl}
        />
      ))}

      {/* Faint midnight digital floor grid lowered cleanly below foreground labels */}
      <mesh position={[0, -1.52, -1.8]} rotation={[-Math.PI / 2, 0, 0]} receiveShadow>
        <planeGeometry args={[58, 42]} />
        <meshStandardMaterial
          map={gridTex}
          color="#FFFFFF"
          roughness={0.52}
          metalness={0.44}
          envMapIntensity={0.38}
        />
      </mesh>
    </>
  );
}

class CanvasErrorBoundary extends React.Component<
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

export function PipelineGraph3D({
  activeStageIndex,
  onSelectStage,
  stageStatuses,
  stageMessages,
}: PipelineGraph3DProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const pointerRef = useRef({ x: 0, y: 0 });
  const [useFallback, setUseFallback] = useState(false);
  const [inView, setInView] = useState(true);
  const isSoftwareGl = useMemo(() => (typeof window !== 'undefined' ? detectSoftwareGl() : true), []);

  const statuses = useMemo(
    () => stageStatuses ?? PIPELINE_STAGES.map(() => 'idle' as PipelineStageStatus),
    [stageStatuses],
  );

  useEffect(() => {
    const prefersReduced =
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (prefersReduced || !hasWebGL()) {
      setUseFallback(true);
      return;
    }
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

  const fallbackView = (
    <div
      data-testid="pipeline-2d-fallback"
      className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-3 p-5 rounded-2xl border border-cg-border bg-[#0B0E17]"
    >
      {PIPELINE_STAGES.map((stage, idx) => {
        const st = statuses[idx] ?? 'idle';
        const isActive = idx === activeStageIndex;
        return (
          <button
            key={stage.id}
            type="button"
            onClick={() => onSelectStage(idx)}
            className={`p-3.5 rounded-xl border text-left transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E5BE73] ${
              isActive
                ? 'border-[#E5BE73] bg-[#1A1F2E] text-cg-text shadow-[0_0_22px_rgba(229,190,115,0.22)]'
                : 'border-white/10 bg-[#111624] text-cg-muted hover:text-cg-text hover:border-white/20'
            }`}
          >
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-mono tabular-nums text-[#E5BE73]">
                {String(idx + 1).padStart(2, '0')}
              </span>
              <StatusGlyph status={st} isSelected={isActive} className="w-3.5 h-3.5" />
            </div>
            <div className="flex items-center gap-1.5 mt-2">
              <StageLucideIcon id={stage.id} className="w-3.5 h-3.5 text-[#E5BE73] shrink-0" />
              <span className="text-sm font-semibold text-cg-text">{stage.label}</span>
            </div>
            <div className="text-[11px] mt-1" style={{ color: statusColor(st) }}>
              {statusLabel(st)}
            </div>
          </button>
        );
      })}
    </div>
  );

  const selectedStage = PIPELINE_STAGES[activeStageIndex];
  const selectedStatus = statuses[activeStageIndex] ?? 'idle';

  return (
    <div className="space-y-4">
      {/* 3D Isometric Pipeline Hero Canvas */}
      <div
        ref={containerRef}
        onPointerMove={handlePointerMove}
        onPointerLeave={handlePointerLeave}
        className="w-full"
      >
        {!useFallback ? (
          <div
            data-testid="pipeline-3d-canvas"
            className="relative w-full h-[380px] sm:h-[440px] lg:h-[490px] rounded-2xl overflow-hidden border border-white/10 bg-[#0B0E17] shadow-[0_24px_64px_rgba(0,0,0,0.62)]"
            role="img"
            aria-label="Interactive 3D isometric visualization of the seven-stage verification pipeline"
          >
            <CanvasErrorBoundary fallback={fallbackView}>
              <Canvas
                frameloop={inView ? 'always' : 'never'}
                dpr={isSoftwareGl ? 1 : [1, 1.75]}
                camera={{ position: [0, 2.12, 9.85], fov: 28, near: 0.1, far: 60 }}
                gl={{
                  antialias: !isSoftwareGl,
                  powerPreference: 'high-performance',
                  toneMapping: THREE.ACESFilmicToneMapping,
                  toneMappingExposure: 1.12,
                }}
                shadows={!isSoftwareGl}
              >
                <PipelineScene
                  activeStageIndex={activeStageIndex}
                  onSelectStage={onSelectStage}
                  stageStatuses={statuses}
                  pointerRef={pointerRef}
                  isSoftwareGl={isSoftwareGl}
                />
              </Canvas>
            </CanvasErrorBoundary>
          </div>
        ) : (
          fallbackView
        )}
      </div>

      {/* Horizontal Glassmorphic Dashboard Panel: 7 Cleanly Aligned Button Cards */}
      <div
        className="rounded-2xl border border-white/10 bg-[#0F1422]/90 p-2.5 sm:p-3 shadow-[0_14px_40px_rgba(0,0,0,0.45)]"
        role="tablist"
        aria-label="Pipeline stages"
      >
        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2.5">
          {PIPELINE_STAGES.map((stage, idx) => {
            const isActive = idx === activeStageIndex;
            const st = statuses[idx] ?? 'idle';
            return (
              <button
                key={stage.id}
                type="button"
                role="tab"
                aria-selected={isActive}
                onClick={() => onSelectStage(idx)}
                className={`px-3 py-2.5 rounded-xl text-xs font-medium border transition-all cursor-pointer flex items-center justify-between gap-2 whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E5BE73] ${
                  isActive
                    ? 'border-[#E5BE73] bg-gradient-to-b from-[#23222A] to-[#171B28] text-white shadow-[0_0_24px_rgba(229,190,115,0.28),inset_0_1px_0_rgba(255,242,196,0.28)]'
                    : 'border-white/10 bg-[#141A29]/85 text-slate-300 hover:text-white hover:border-white/25 hover:bg-[#192033]'
                }`}
              >
                <span className="flex items-center gap-2 min-w-0">
                  <span
                    className={`inline-flex items-center justify-center w-5 h-5 rounded-md font-mono tabular-nums text-[11px] border shrink-0 ${
                      isActive
                        ? 'border-[#E5BE73]/80 bg-[#E5BE73]/18 text-[#FFF0C2]'
                        : 'border-white/15 bg-white/5 text-slate-300'
                    }`}
                  >
                    {idx + 1}
                  </span>
                  <span className="truncate">{stage.label}</span>
                </span>
                <StatusGlyph status={st} isSelected={isActive} className="w-3.5 h-3.5 shrink-0" />
              </button>
            );
          })}
        </div>
      </div>

      {/* Selected stage detail panel */}
      <div className="rounded-xl border border-cg-border bg-cg-surface p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4 cg-shadow">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2 text-xs font-mono tabular-nums">
            <span className="text-[#E5BE73]">
              Stage {activeStageIndex + 1} of {PIPELINE_STAGES.length}
            </span>
            <span className="text-cg-border-strong">·</span>
            <span className="text-cg-muted">{selectedStage.shortDesc}</span>
            <span className="text-cg-border-strong">·</span>
            <span
              className="inline-flex items-center gap-1.5 font-medium"
              style={{ color: statusColor(selectedStatus) }}
            >
              <StatusGlyph status={selectedStatus} isSelected={selectedStatus === 'idle' && false} className="w-3.5 h-3.5" />
              {statusLabel(selectedStatus)}
            </span>
          </div>
          <div className="flex items-center gap-2 pt-0.5">
            <StageLucideIcon id={selectedStage.id} className="w-4 h-4 text-[#E5BE73]" />
            <h2 className="text-base font-semibold text-cg-text font-display">
              {String(activeStageIndex + 1).padStart(2, '0')} {selectedStage.label}
            </h2>
          </div>
          <p className="text-sm text-cg-muted max-w-3xl leading-relaxed">
            {selectedStage.detail}
          </p>
          {stageMessages?.[selectedStage.id] && (
            <div
              data-testid="pipeline-stage-live-message"
              className="mt-2.5 px-3 py-2 rounded-lg border border-cg-border bg-cg-bg text-xs font-mono text-cg-text leading-relaxed"
            >
              {stageMessages[selectedStage.id]}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
