import { useEffect, useMemo, useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import * as THREE from 'three';
import { PIPELINE_CYAN_HEX, PIPELINE_GOLD_HEX } from '../core/pipelineScene';

interface StageIconProps {
  id: string;
  glassMat: THREE.MeshPhysicalMaterial;
  chromeMat: THREE.MeshStandardMaterial;
  goldMat: THREE.MeshStandardMaterial;
  glowGoldMat: THREE.MeshBasicMaterial;
  haloTex: THREE.CanvasTexture;
  gateCurtainTex: THREE.CanvasTexture;
  verifyRingTex: THREE.CanvasTexture;
  isSelected: boolean;
}

/**
 * Seven intricate multi-part 3D tactile icons matching the dark obsidian & champagne-gold
 * isometric pipeline visualization (100% procedural geometries, zero external files).
 */
export function PipelineStageIcon({
  id,
  glassMat,
  chromeMat,
  goldMat,
  glowGoldMat,
  haloTex,
  gateCurtainTex,
  verifyRingTex,
  isSelected,
}: StageIconProps) {
  const laserRef = useRef<THREE.Group | null>(null);
  const segLayersRef = useRef<Array<THREE.Group | null>>([]);
  const verifyRingRef = useRef<THREE.Mesh | null>(null);
  const retrieveOrbRef = useRef<THREE.Group | null>(null);
  const indexOrbitRef = useRef<THREE.Group | null>(null);

  // Sculpted document sheet with cut top-right corner for 01 Parse
  const docGeo = useMemo(() => {
    if (id !== 'parse') return null;
    const w = 0.56;
    const h = 0.72;
    const fold = 0.16;
    const shape = new THREE.Shape();
    shape.moveTo(-w / 2, -h / 2);
    shape.lineTo(w / 2, -h / 2);
    shape.lineTo(w / 2, h / 2 - fold);
    shape.lineTo(w / 2 - fold, h / 2);
    shape.lineTo(-w / 2, h / 2);
    shape.closePath();
    const geo = new THREE.ExtrudeGeometry(shape, {
      depth: 0.055,
      bevelEnabled: true,
      bevelThickness: 0.015,
      bevelSize: 0.015,
      bevelSegments: 2,
    });
    geo.center();
    return geo;
  }, [id]);

  // Sculpted folded corner flap for 01 Parse
  const foldFlapGeo = useMemo(() => {
    if (id !== 'parse') return null;
    const shape = new THREE.Shape();
    shape.moveTo(0, 0);
    shape.lineTo(0.16, 0);
    shape.lineTo(0, 0.16);
    shape.closePath();
    return new THREE.ExtrudeGeometry(shape, { depth: 0.025, bevelEnabled: false });
  }, [id]);

  // Sculpted beveled shield geometry for 07 Verify (outer armor + inner glass + rim)
  const shieldOuterGeo = useMemo(() => {
    if (id !== 'verify') return null;
    const shape = new THREE.Shape();
    shape.moveTo(0, 0.44);
    shape.quadraticCurveTo(0.32, 0.38, 0.36, 0.14);
    shape.quadraticCurveTo(0.32, -0.22, 0, -0.44);
    shape.quadraticCurveTo(-0.32, -0.22, -0.36, 0.14);
    shape.quadraticCurveTo(-0.32, 0.38, 0, 0.44);
    const geo = new THREE.ExtrudeGeometry(shape, {
      depth: 0.11,
      bevelEnabled: true,
      bevelThickness: 0.032,
      bevelSize: 0.028,
      bevelSegments: 3,
    });
    geo.center();
    return geo;
  }, [id]);

  const shieldInnerGeo = useMemo(() => {
    if (id !== 'verify') return null;
    const shape = new THREE.Shape();
    shape.moveTo(0, 0.34);
    shape.quadraticCurveTo(0.24, 0.29, 0.27, 0.10);
    shape.quadraticCurveTo(0.24, -0.17, 0, -0.34);
    shape.quadraticCurveTo(-0.24, -0.17, -0.27, 0.10);
    shape.quadraticCurveTo(-0.24, 0.29, 0, 0.34);
    const geo = new THREE.ExtrudeGeometry(shape, {
      depth: 0.05,
      bevelEnabled: true,
      bevelThickness: 0.015,
      bevelSize: 0.015,
      bevelSegments: 2,
    });
    geo.center();
    return geo;
  }, [id]);

  // 3D beveled slab geometry for 02 Segment
  const slabGeo = useMemo(() => {
    if (id !== 'segment') return null;
    const s = 0.56;
    const r = 0.04;
    const shape = new THREE.Shape();
    shape.moveTo(-s / 2 + r, -s / 2);
    shape.lineTo(s / 2 - r, -s / 2);
    shape.quadraticCurveTo(s / 2, -s / 2, s / 2, -s / 2 + r);
    shape.lineTo(s / 2, s / 2 - r);
    shape.quadraticCurveTo(s / 2, s / 2, s / 2 - r, s / 2);
    shape.lineTo(-s / 2 + r, s / 2);
    shape.quadraticCurveTo(-s / 2, s / 2, -s / 2, s / 2 - r);
    shape.lineTo(-s / 2, -s / 2 + r);
    shape.quadraticCurveTo(-s / 2, -s / 2, -s / 2 + r, -s / 2);
    const geo = new THREE.ExtrudeGeometry(shape, {
      depth: 0.068,
      bevelEnabled: true,
      bevelThickness: 0.014,
      bevelSize: 0.014,
      bevelSegments: 2,
    });
    geo.rotateX(Math.PI / 2);
    geo.center();
    return geo;
  }, [id]);

  // Edges geometry for 03 Index wireframe accents
  const microCubeGeo = useMemo(() => (id === 'index' ? new THREE.BoxGeometry(0.145, 0.145, 0.145) : null), [id]);
  const microEdgesGeo = useMemo(() => (microCubeGeo ? new THREE.EdgesGeometry(microCubeGeo) : null), [microCubeGeo]);

  // Octahedral agent struts for 06 Agents
  const agentGraph = useMemo(() => {
    if (id !== 'agents') return null;
    const r = 0.36;
    const nodes: THREE.Vector3[] = [
      new THREE.Vector3(0, r * 1.12, 0),
      new THREE.Vector3(0, -r * 1.12, 0),
      new THREE.Vector3(-r * 0.92, r * 0.42, 0.08),
      new THREE.Vector3(r * 0.92, r * 0.42, -0.08),
      new THREE.Vector3(-r * 0.92, -r * 0.42, -0.08),
      new THREE.Vector3(r * 0.92, -r * 0.42, 0.08),
    ];
    const center = new THREE.Vector3(0, 0, 0);
    const edges: Array<[THREE.Vector3, THREE.Vector3]> = [
      // Spokes to center golden sphere
      ...nodes.map((n): [THREE.Vector3, THREE.Vector3] => [center, n]),
      // Outer hexagonal perimeter ring
      [nodes[0], nodes[2]],
      [nodes[2], nodes[4]],
      [nodes[4], nodes[1]],
      [nodes[1], nodes[5]],
      [nodes[5], nodes[3]],
      [nodes[3], nodes[0]],
      // Subtle cross links
      [nodes[2], nodes[3]],
      [nodes[4], nodes[5]],
    ];
    return { nodes, edges };
  }, [id]);

  useEffect(() => {
    return () => {
      docGeo?.dispose();
      foldFlapGeo?.dispose();
      shieldOuterGeo?.dispose();
      shieldInnerGeo?.dispose();
      slabGeo?.dispose();
      microCubeGeo?.dispose();
      microEdgesGeo?.dispose();
    };
  }, [docGeo, foldFlapGeo, shieldOuterGeo, shieldInnerGeo, slabGeo, microCubeGeo, microEdgesGeo]);

  useFrame((state) => {
    const t = state.clock.elapsedTime;
    if (laserRef.current) {
      laserRef.current.position.y = Math.sin(t * 1.8) * 0.14;
    }
    if (id === 'segment') {
      segLayersRef.current.forEach((grp, idx) => {
        if (!grp) return;
        const baseY = (idx - 1.5) * 0.19;
        grp.position.y = baseY + Math.sin(t * 1.5 + idx * 0.65) * 0.018;
      });
    }
    if (verifyRingRef.current) {
      verifyRingRef.current.rotation.y = t * 0.35;
    }
    if (retrieveOrbRef.current) {
      retrieveOrbRef.current.position.y = 0.08 + Math.sin(t * 2.1) * 0.03;
      retrieveOrbRef.current.rotation.y = t * 0.9;
    }
    if (indexOrbitRef.current) {
      indexOrbitRef.current.rotation.y = t * 0.25;
    }
  });

  switch (id) {
    case 'parse':
      return (
        <group rotation={[0, 0.24, 0]}>
          {/* Frosted glass folded-corner document */}
          {docGeo && <mesh geometry={docGeo} material={glassMat} castShadow />}
          {/* Crisp gold rim border accent lines */}
          <mesh position={[-0.28, 0, 0]} material={goldMat}>
            <boxGeometry args={[0.016, 0.72, 0.06]} />
          </mesh>
          <mesh position={[0, -0.36, 0]} material={goldMat}>
            <boxGeometry args={[0.56, 0.016, 0.06]} />
          </mesh>
          {/* Folded top-right corner flap */}
          {foldFlapGeo && (
            <mesh
              geometry={foldFlapGeo}
              position={[0.12, 0.20, 0.032]}
              material={chromeMat}
            />
          )}
          {/* Engraved digital text bars */}
          {[0.18, 0.09, 0.0, -0.09, -0.18].map((py, i) => (
            <mesh key={i} position={[i === 0 ? -0.06 : -0.03, py, 0.044]} material={i === 2 ? glowGoldMat : chromeMat}>
              <boxGeometry args={[i === 0 ? 0.26 : i === 4 ? 0.24 : 0.36, 0.024, 0.014]} />
            </mesh>
          ))}
          {/* Animated golden scanning laser + luminous burst */}
          <group ref={laserRef} position={[0, 0, 0.06]}>
            <mesh material={glowGoldMat}>
              <boxGeometry args={[0.74, 0.018, 0.018]} />
            </mesh>
            <sprite scale={[0.92, 0.28, 1]}>
              <spriteMaterial
                map={haloTex}
                color={PIPELINE_GOLD_HEX}
                transparent
                opacity={0.55}
                depthWrite={false}
                blending={THREE.AdditiveBlending}
              />
            </sprite>
            {/* Subtle glowing fan rays radiating outward */}
            <mesh position={[0.32, 0.05, 0.08]} rotation={[0, 0, 0.22]} material={glowGoldMat}>
              <boxGeometry args={[0.26, 0.009, 0.009]} />
            </mesh>
            <mesh position={[-0.31, -0.04, 0.07]} rotation={[0, 0, 0.18]} material={glowGoldMat}>
              <boxGeometry args={[0.22, 0.009, 0.009]} />
            </mesh>
          </group>
          {/* Floating digital parsing fragments lifting off the sheet */}
          {[
            [0.42, 0.14, 0.12, 0.11, 0.02],
            [0.39, 0.02, 0.18, 0.08, 0.018],
            [-0.41, 0.08, 0.10, 0.09, 0.02],
            [-0.37, 0.20, 0.04, 0.06, 0.016],
          ].map(([px, py, pz, w, h], i) => (
            <mesh key={i} position={[px, py, pz]} material={i % 2 === 0 ? glowGoldMat : chromeMat}>
              <boxGeometry args={[w, h, 0.018]} />
            </mesh>
          ))}
        </group>
      );

    case 'segment':
      return (
        <group rotation={[0.08, Math.PI / 4 + 0.12, 0]}>
          {[0, 1, 2, 3].map((layer) => {
            const isGold = layer === 1;
            const isSilver = layer === 2;
            return (
              <group
                key={layer}
                ref={(el) => {
                  segLayersRef.current[layer] = el;
                }}
                position={[0, (layer - 1.5) * 0.19, 0]}
              >
                {slabGeo && (
                  <mesh
                    geometry={slabGeo}
                    material={isGold ? goldMat : isSilver ? chromeMat : glassMat}
                    castShadow
                  />
                )}
                {/* Crisp glowing edge trim on the golden middle slice */}
                {isGold && (
                  <mesh position={[0, 0, 0]} rotation={[0, 0, 0]}>
                    <boxGeometry args={[0.60, 0.016, 0.60]} />
                    <meshBasicMaterial color="#FFF0C4" transparent opacity={0.42} depthWrite={false} />
                  </mesh>
                )}
              </group>
            );
          })}
          {/* Soft warm halo radiating from the gold core slice */}
          <sprite position={[0, -0.06, 0]} scale={[1.15, 0.45, 1]}>
            <spriteMaterial
              map={haloTex}
              color={PIPELINE_GOLD_HEX}
              transparent
              opacity={0.34}
              depthWrite={false}
              blending={THREE.AdditiveBlending}
            />
          </sprite>
        </group>
      );

    case 'index': {
      const coords = [-0.21, 0, 0.21];
      return (
        <group rotation={[0.14, Math.PI / 4, 0]}>
          {coords.map((cx) =>
            coords.map((cy) =>
              coords.map((cz) => {
                const isCore = cx === 0 && cy === 0 && cz === 0;
                return (
                  <group key={`${cx}-${cy}-${cz}`} position={[cx, cy, cz]}>
                    {microCubeGeo && (
                      <mesh
                        geometry={microCubeGeo}
                        material={isCore ? glowGoldMat : glassMat}
                        scale={isCore ? 1.05 : 0.94}
                        castShadow={!isCore}
                      />
                    )}
                    {!isCore && microEdgesGeo && (
                      <lineSegments geometry={microEdgesGeo}>
                        <lineBasicMaterial color={PIPELINE_CHROME_HEX_SAFE} transparent opacity={0.42} />
                      </lineSegments>
                    )}
                  </group>
                );
              }),
            ),
          )}
          {/* Radiant golden central nucleus glow */}
          <sprite scale={[1.05, 1.05, 1]}>
            <spriteMaterial
              map={haloTex}
              color={PIPELINE_GOLD_HEX}
              transparent
              opacity={0.62}
              depthWrite={false}
              blending={THREE.AdditiveBlending}
            />
          </sprite>
          {/* Floating orbital data node cubes linked with slender gold hairlines */}
          <group ref={indexOrbitRef}>
            {[
              [0.48, 0.24, 0],
              [-0.46, 0.16, 0.12],
              [0.14, 0.48, -0.18],
              [0.42, -0.16, -0.22],
            ].map(([ox, oy, oz], idx) => (
              <group key={idx} position={[ox, oy, oz]}>
                <mesh material={idx % 2 === 0 ? glowGoldMat : chromeMat}>
                  <boxGeometry args={[0.055, 0.055, 0.055]} />
                </mesh>
              </group>
            ))}
          </group>
        </group>
      );
    }

    case 'retrieve':
      return (
        <group rotation={[0, -0.16, -0.10]} position={[-0.04, 0.05, 0]}>
          {/* Outer brushed chrome bezel */}
          <mesh material={chromeMat} castShadow>
            <torusGeometry args={[0.29, 0.046, 20, 48]} />
          </mesh>
          {/* Inner champagne-gold accent collar */}
          <mesh position={[0, 0, 0.018]} material={goldMat}>
            <torusGeometry args={[0.258, 0.018, 12, 48]} />
          </mesh>
          {/* Holographic frosted sapphire lens */}
          <mesh rotation={[Math.PI / 2, 0, 0]} material={glassMat}>
            <cylinderGeometry args={[0.252, 0.252, 0.048, 36]} />
          </mesh>
          {/* Subtle cyan lens rim reflection */}
          <mesh position={[0, 0, -0.022]}>
            <torusGeometry args={[0.24, 0.012, 8, 36]} />
            <meshBasicMaterial color={PIPELINE_CYAN_HEX} transparent opacity={0.48} />
          </mesh>
          {/* Handle neck + ergonomic grip + gold end-cap */}
          <group position={[0.22, -0.23, 0]} rotation={[0, 0, 0.72]}>
            <mesh position={[0, 0.02, 0]} material={goldMat}>
              <cylinderGeometry args={[0.055, 0.048, 0.09, 20]} />
            </mesh>
            <mesh position={[0, -0.16, 0]} material={chromeMat} castShadow>
              <cylinderGeometry args={[0.048, 0.06, 0.30, 20]} />
            </mesh>
            <mesh position={[0, -0.32, 0]} material={goldMat}>
              <sphereGeometry args={[0.058, 18, 18]} />
            </mesh>
          </group>
          {/* Lifting luminous golden data particle inside/above lens */}
          <group ref={retrieveOrbRef} position={[0, 0.08, 0.09]}>
            <mesh material={glowGoldMat}>
              <sphereGeometry args={[0.045, 16, 16]} />
            </mesh>
            <sprite scale={[0.42, 0.42, 1]}>
              <spriteMaterial
                map={haloTex}
                color={PIPELINE_GOLD_HEX}
                transparent
                opacity={0.78}
                depthWrite={false}
                blending={THREE.AdditiveBlending}
              />
            </sprite>
            <mesh position={[0.26, 0.14, 0.02]} material={glowGoldMat}>
              <sphereGeometry args={[0.024, 12, 12]} />
            </mesh>
          </group>
        </group>
      );

    case 'gate':
      return (
        <group position={[0, -0.14, 0]}>
          {/* Left & right stepped architectural bases */}
          {[-0.31, 0.31].map((px) => (
            <group key={px} position={[px, 0, 0]}>
              <mesh position={[0, -0.32, 0]} material={chromeMat} castShadow receiveShadow>
                <boxGeometry args={[0.20, 0.08, 0.24]} />
              </mesh>
              <mesh position={[0, -0.25, 0]} material={goldMat}>
                <boxGeometry args={[0.17, 0.04, 0.21]} />
              </mesh>
              {/* Main column pilaster */}
              <mesh position={[0, 0.06, 0]} material={chromeMat} castShadow>
                <boxGeometry args={[0.13, 0.58, 0.17]} />
              </mesh>
              {/* Gold inner threshold vertical trim */}
              <mesh position={[px < 0 ? 0.068 : -0.068, 0.06, 0]} material={goldMat}>
                <boxGeometry args={[0.02, 0.58, 0.12]} />
              </mesh>
              {/* Column capital */}
              <mesh position={[0, 0.36, 0]} material={goldMat}>
                <boxGeometry args={[0.18, 0.05, 0.22]} />
              </mesh>
            </group>
          ))}
          {/* Outer brushed-chrome semicircular arch */}
          <mesh position={[0, 0.36, 0]} material={chromeMat} castShadow>
            <torusGeometry args={[0.31, 0.082, 18, 40, Math.PI]} />
          </mesh>
          {/* Glowing inner champagne-gold arch rim */}
          <mesh position={[0, 0.36, 0.01]} material={glowGoldMat}>
            <torusGeometry args={[0.248, 0.020, 12, 40, Math.PI]} />
          </mesh>
          {/* Top keystone cap */}
          <mesh position={[0, 0.68, 0.02]} material={goldMat} castShadow>
            <boxGeometry args={[0.09, 0.10, 0.19]} />
          </mesh>
          {/* Glowing threshold bar along floor between pillars */}
          <mesh position={[0, -0.31, 0]} material={glowGoldMat}>
            <boxGeometry args={[0.52, 0.028, 0.14]} />
          </mesh>
          {/* Luminous vertical golden energy curtain inside archway */}
          <mesh position={[0, 0.04, 0]}>
            <planeGeometry args={[0.50, 0.70]} />
            <meshBasicMaterial
              map={gateCurtainTex}
              transparent
              opacity={isSelected ? 0.98 : 0.72}
              depthWrite={false}
              side={THREE.DoubleSide}
              blending={THREE.AdditiveBlending}
            />
          </mesh>
          {/* Soft ambient golden aura behind the threshold */}
          <sprite position={[0, 0.06, -0.08]} scale={[1.55, 1.38, 1]}>
            <spriteMaterial
              map={haloTex}
              color={PIPELINE_GOLD_HEX}
              transparent
              opacity={isSelected ? 0.68 : 0.34}
              depthWrite={false}
              blending={THREE.AdditiveBlending}
            />
          </sprite>
        </group>
      );

    case 'agents':
      return (
        <group>
          {/* Central glowing gold sphere */}
          <mesh material={glowGoldMat} castShadow>
            <sphereGeometry args={[0.115, 24, 24]} />
          </mesh>
          <sprite scale={[0.72, 0.72, 1]}>
            <spriteMaterial
              map={haloTex}
              color={PIPELINE_GOLD_HEX}
              transparent
              opacity={0.72}
              depthWrite={false}
              blending={THREE.AdditiveBlending}
            />
          </sprite>
          {/* 6 outer crystalline node spheres */}
          {agentGraph?.nodes.map((pos, idx) => (
            <group key={idx} position={[pos.x, pos.y, pos.z]}>
              <mesh material={idx < 2 ? goldMat : glassMat} castShadow>
                <sphereGeometry args={[0.078, 20, 20]} />
              </mesh>
              <mesh scale={0.48} material={glowGoldMat}>
                <sphereGeometry args={[0.078, 12, 12]} />
              </mesh>
            </group>
          ))}
          {/* Energetic connecting struts */}
          {agentGraph?.edges.map(([a, b], idx) => (
            <LinkStrut key={idx} start={a} end={b} material={idx < 6 ? goldMat : chromeMat} radius={idx < 6 ? 0.013 : 0.011} />
          ))}
        </group>
      );

    default:
      // 07 Verify: multi-layered security shield with glowing checkmark & verification ring
      return (
        <group rotation={[0, -0.18, 0]}>
          {shieldOuterGeo && <mesh geometry={shieldOuterGeo} material={chromeMat} castShadow />}
          {shieldInnerGeo && <mesh geometry={shieldInnerGeo} position={[0, 0, 0.048]} material={glassMat} />}
          {/* Luminous top gold crest node */}
          <mesh position={[0, 0.43, 0.06]} material={goldMat}>
            <sphereGeometry args={[0.04, 14, 14]} />
          </mesh>
          {/* Bold 3D golden checkmark seated cleanly on front face */}
          <group position={[0.01, -0.01, 0.11]}>
            <mesh position={[-0.085, -0.03, 0]} rotation={[0, 0, 0.68]} material={glowGoldMat}>
              <boxGeometry args={[0.066, 0.21, 0.042]} />
            </mesh>
            <mesh position={[0.075, 0.045, 0]} rotation={[0, 0, -0.62]} material={glowGoldMat}>
              <boxGeometry args={[0.066, 0.35, 0.042]} />
            </mesh>
          </group>
          <sprite position={[0, 0.02, 0.14]} scale={[0.78, 0.78, 1]}>
            <spriteMaterial
              map={haloTex}
              color={PIPELINE_GOLD_HEX}
              transparent
              opacity={0.42}
              depthWrite={false}
              blending={THREE.AdditiveBlending}
            />
          </sprite>
          {/* Surrounding luminous verification ring */}
          <mesh ref={verifyRingRef} position={[0, -0.06, 0]}>
            <cylinderGeometry args={[0.48, 0.48, 0.22, 48, 1, true]} />
            <meshBasicMaterial
              map={verifyRingTex}
              transparent
              opacity={0.78}
              side={THREE.DoubleSide}
              depthWrite={false}
              blending={THREE.AdditiveBlending}
            />
          </mesh>
        </group>
      );
  }
}

const PIPELINE_CHROME_HEX_SAFE = '#A5B4CE';

const _dir = new THREE.Vector3();
const _mid = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _quat = new THREE.Quaternion();

function LinkStrut({
  start,
  end,
  material,
  radius = 0.012,
}: {
  start: THREE.Vector3;
  end: THREE.Vector3;
  material: THREE.Material;
  radius?: number;
}) {
  const { position, quaternion, length } = useMemo(() => {
    const dir = _dir.clone().subVectors(end, start);
    const len = dir.length();
    const mid = _mid.clone().addVectors(start, end).multiplyScalar(0.5);
    const q = _quat.clone().setFromUnitVectors(_up, dir.normalize());
    return { position: [mid.x, mid.y, mid.z] as [number, number, number], quaternion: q, length: len };
  }, [start, end]);

  return (
    <mesh position={position} quaternion={quaternion} material={material}>
      <cylinderGeometry args={[radius, radius, length, 8]} />
    </mesh>
  );
}
