import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

interface ContractStack3DProps {
  isDark: boolean;
  spreadFactor?: number; // 0..1 separates contract pages into clause cards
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

function hasWebGL2(): boolean {
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    return Boolean(gl);
  } catch {
    return false;
  }
}

function createFolioTexture(
  title: string,
  sectionLabel: string,
  accentHex: string,
  isDark: boolean,
  maxAnisotropy: number,
): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 680;
  const ctx = canvas.getContext('2d')!;

  // Paper / slate glass surface
  ctx.fillStyle = isDark ? '#111927' : '#fcfdff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  // Subtle top border hairline
  ctx.fillStyle = accentHex;
  ctx.fillRect(0, 0, canvas.width, 8);

  // Header metadata line
  ctx.fillStyle = isDark ? '#94a3b8' : '#64748b';
  ctx.font = '600 18px "JetBrains Mono", monospace';
  ctx.fillText(sectionLabel, 40, 56);

  // Title
  ctx.fillStyle = isDark ? '#f1f5f9' : '#0f172a';
  ctx.font = '700 26px "Plus Jakarta Sans", sans-serif';
  ctx.fillText(title, 40, 98);

  // Divider
  ctx.fillStyle = isDark ? '#1e293b' : '#e2e8f0';
  ctx.fillRect(40, 120, 432, 2);

  // Simulated legal paragraphs with one highlighted verified citation band
  const lineColor = isDark ? '#334155' : '#cbd5e1';
  const strongLine = isDark ? '#475569' : '#94a3b8';
  let y = 158;
  for (let i = 0; i < 16; i++) {
    if (i === 4 || i === 10) {
      y += 18;
      // Section marker
      ctx.fillStyle = accentHex;
      ctx.fillRect(40, y, 120, 8);
      y += 24;
    }

    // Highlight verified span block on line 6..7
    if (i === 5) {
      ctx.fillStyle = isDark ? 'rgba(6, 182, 212, 0.16)' : 'rgba(14, 116, 144, 0.11)';
      ctx.fillRect(32, y - 10, 448, 52);
      ctx.fillStyle = accentHex;
      ctx.fillRect(32, y - 10, 4, 52);
    }

    const lineW = i % 4 === 3 ? 280 : i % 3 === 1 ? 420 : 395;
    ctx.fillStyle = i === 5 || i === 6 ? (isDark ? '#cbd5e1' : '#334155') : i % 5 === 0 ? strongLine : lineColor;
    ctx.fillRect(40, y, lineW, 9);
    y += 26;
  }

  // Footer page mark
  ctx.fillStyle = isDark ? '#64748b' : '#94a3b8';
  ctx.font = '500 15px "JetBrains Mono", monospace';
  ctx.fillText('VERIFIED SPAN · ≥ 90% MATCH', 40, 642);

  // Inner frame stroke
  ctx.strokeStyle = isDark ? '#1e293b' : '#e2e8f0';
  ctx.lineWidth = 2;
  ctx.strokeRect(1, 1, canvas.width - 2, canvas.height - 2);

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = Math.min(4, maxAnisotropy);
  return texture;
}

export function ContractStack3D({ isDark, spreadFactor = 0.28 }: ContractStack3DProps) {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const [fallback, setFallback] = useState(false);
  const spreadRef = useRef(spreadFactor);
  const isDarkRef = useRef(isDark);

  useEffect(() => {
    spreadRef.current = spreadFactor;
  }, [spreadFactor]);

  useEffect(() => {
    isDarkRef.current = isDark;
  }, [isDark]);

  useEffect(() => {
    const prefersReduced =
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (prefersReduced || !hasWebGL2()) {
      setFallback(true);
      return;
    }

    const container = mountRef.current;
    if (!container) return;

    const isSoftwareGl = detectSoftwareGl();
    const width = container.clientWidth || 560;
    const height = container.clientHeight || 440;

    const scene = new THREE.Scene();
    const bgHex = isDarkRef.current ? 0x090d16 : 0xf1f5f9;
    scene.background = new THREE.Color(bgHex);
    scene.fog = new THREE.Fog(bgHex, 8, 22);

    const camera = new THREE.PerspectiveCamera(34, width / height, 0.1, 50);
    camera.position.set(3.9, 2.75, 6.45);
    camera.lookAt(0, -0.05, 0);

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({
        antialias: !isSoftwareGl,
        powerPreference: 'high-performance',
      });
    } catch {
      setFallback(true);
      return;
    }

    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.1;
    renderer.setPixelRatio(isSoftwareGl ? 1 : Math.min(window.devicePixelRatio, 2));
    renderer.setSize(width, height);
    renderer.shadowMap.enabled = !isSoftwareGl;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    container.appendChild(renderer.domElement);

    const onContextLost = (e: Event) => {
      e.preventDefault();
      setFallback(true);
    };
    renderer.domElement.addEventListener('webglcontextlost', onContextLost);

    const pmrem = new THREE.PMREMGenerator(renderer);
    scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    pmrem.dispose();

    // 3-point warm/cool studio lighting
    const hemi = new THREE.HemisphereLight(isDarkRef.current ? 0x7dd3fc : 0xe0f2fe, isDarkRef.current ? 0x0f172a : 0x94a3b8, 0.85);
    scene.add(hemi);

    const key = new THREE.DirectionalLight(0xfff4e6, 2.1);
    key.position.set(5, 7, 5);
    if (!isSoftwareGl) {
      key.castShadow = true;
      key.shadow.mapSize.set(1024, 1024);
      key.shadow.camera.left = -4;
      key.shadow.camera.right = 4;
      key.shadow.camera.top = 4;
      key.shadow.camera.bottom = -4;
      key.shadow.bias = -0.0005;
    }
    scene.add(key);

    const rim = new THREE.DirectionalLight(0x22d3ee, 1.15);
    rim.position.set(-5, 3, -4);
    scene.add(rim);

    // Composite hero group: Architectural pedestal + layered contract folios + binding clamp + clause strips
    const heroGroup = new THREE.Group();
    scene.add(heroGroup);

    const maxAniso = renderer.capabilities.getMaxAnisotropy();

    // Contact plinth base (matte slate + brushed steel trim ring)
    const plinthBaseGeo = new THREE.CylinderGeometry(2.35, 2.5, 0.14, 48);
    const plinthBaseMat = new THREE.MeshStandardMaterial({
      color: isDarkRef.current ? 0x0f172a : 0xe2e8f0,
      roughness: 0.78,
      metalness: 0.15,
    });
    const plinthBase = new THREE.Mesh(plinthBaseGeo, plinthBaseMat);
    plinthBase.position.y = -1.32;
    plinthBase.receiveShadow = true;
    heroGroup.add(plinthBase);

    const ringGeo = new THREE.TorusGeometry(2.34, 0.025, 16, 64);
    const ringMat = new THREE.MeshStandardMaterial({
      color: 0x06b6d4,
      roughness: 0.25,
      metalness: 0.85,
      emissive: 0x0891b2,
      emissiveIntensity: 0.25,
    });
    const ring = new THREE.Mesh(ringGeo, ringMat);
    ring.rotation.x = Math.PI / 2;
    ring.position.y = -1.24;
    heroGroup.add(ring);

    const shadowDiscGeo = new THREE.CircleGeometry(1.75, 48);
    const shadowDiscMat = new THREE.MeshBasicMaterial({
      color: 0x020617,
      transparent: true,
      opacity: isDarkRef.current ? 0.55 : 0.18,
      depthWrite: false,
    });
    const shadowDisc = new THREE.Mesh(shadowDiscGeo, shadowDiscMat);
    shadowDisc.rotation.x = -Math.PI / 2;
    shadowDisc.position.y = -1.23;
    heroGroup.add(shadowDisc);

    // Folio pages
    const pageMeta = [
      { title: 'Master Services Agreement', sec: 'ARTICLE I · DEFINITIONS', accent: '#06b6d4' },
      { title: 'Liability & Super-Cap', sec: 'SECTION 3.2 · DAMAGES', accent: '#10b981' },
      { title: 'Indemnification Duties', sec: 'SECTION 4.1 · THIRD PARTY', accent: '#f59e0b' },
      { title: 'IP Ownership & License', sec: 'SECTION 5.2 · DELIVERABLES', accent: '#0ea5e9' },
      { title: 'Governing Law & Venue', sec: 'SECTION 8.1 · DELAWARE', accent: '#06b6d4' },
    ];

    const textures: THREE.CanvasTexture[] = [];
    const pageGroups: THREE.Group[] = [];
    const pageGeo = new THREE.BoxGeometry(1.9, 2.5, 0.045);
    const edgeMat = new THREE.MeshStandardMaterial({
      color: isDarkRef.current ? 0x1e293b : 0xcbd5e1,
      roughness: 0.55,
      metalness: 0.25,
    });

    pageMeta.forEach((meta, idx) => {
      const grp = new THREE.Group();
      const tex = createFolioTexture(meta.title, meta.sec, meta.accent, isDarkRef.current, maxAniso);
      textures.push(tex);
      const faceMat = new THREE.MeshStandardMaterial({
        map: tex,
        color: 0xffffff,
        roughness: 0.42,
        metalness: 0.05,
      });

      const sheet = new THREE.Mesh(pageGeo, [edgeMat, edgeMat, edgeMat, edgeMat, faceMat, faceMat]);
      sheet.castShadow = true;
      sheet.receiveShadow = true;
      grp.add(sheet);

      // Machined steel tab bracket on top-right edge representing clause_id anchor
      const tabGeo = new THREE.BoxGeometry(0.42, 0.14, 0.075);
      const tabMat = new THREE.MeshStandardMaterial({
        color: new THREE.Color(meta.accent),
        roughness: 0.22,
        metalness: 0.72,
      });
      const tab = new THREE.Mesh(tabGeo, tabMat);
      tab.position.set(0.76, 1.05 - idx * 0.26, 0.01);
      grp.add(tab);

      heroGroup.add(grp);
      pageGroups.push(grp);
    });

    // Subtle floating verification frame bar (structural verifier beam)
    const barGeo = new THREE.BoxGeometry(0.06, 2.7, 0.06);
    const barMat = new THREE.MeshStandardMaterial({
      color: 0x06b6d4,
      roughness: 0.18,
      metalness: 0.9,
      emissive: 0x06b6d4,
      emissiveIntensity: 0.35,
    });
    const spine = new THREE.Mesh(barGeo, barMat);
    spine.position.set(-1.18, 0.05, 0);
    heroGroup.add(spine);

    // State refs for smooth damped rendering
    let targetPtrX = 0;
    let targetPtrY = 0;
    let currentPtrX = 0;
    let currentPtrY = 0;
    let currentSpread = spreadRef.current;
    let frameId = 0;
    let isVisible = true;
    let disposed = false;

    const positionPages = (spread: number) => {
      const count = pageGroups.length;
      const center = (count - 1) / 2;
      pageGroups.forEach((grp, idx) => {
        const rel = idx - center;
        const zOffset = -rel * (0.14 + spread * 0.56);
        const xOffset = rel * (0.08 + spread * 0.38);
        const yOffset = -rel * (0.05 + spread * 0.12) + 0.1;
        grp.position.set(xOffset, yOffset, zOffset);
        grp.rotation.y = -0.14 + rel * (0.03 + spread * 0.09);
        grp.rotation.x = -0.06 + rel * 0.015;
      });
    };

    positionPages(currentSpread);

    let renderBusy = false;
    let renderDirty = false;
    const afterDraw = (cb: () => void) => {
      const gl = renderer.getContext() as WebGL2RenderingContext;
      const sync = gl.fenceSync?.(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
      const poll = () => {
        if (disposed) return;
        const status = sync && gl.getSyncParameter(sync, gl.SYNC_STATUS);
        if (status === gl.UNSIGNALED) {
          frameId = window.setTimeout(poll, 5);
        } else {
          if (sync) gl.deleteSync(sync);
          frameId = window.setTimeout(cb, 80);
        }
      };
      frameId = window.setTimeout(poll, 5);
    };

    const requestRender = () => {
      if (disposed || !isVisible) return;
      if (renderBusy) {
        renderDirty = true;
        return;
      }
      renderBusy = true;
      frameId = requestAnimationFrame(() => {
        if (disposed) return;
        renderDirty = false;

        currentPtrX += (targetPtrX - currentPtrX) * 0.12;
        currentPtrY += (targetPtrY - currentPtrY) * 0.12;
        currentSpread += (spreadRef.current - currentSpread) * 0.12;

        heroGroup.rotation.y = -0.22 + currentPtrX * 0.24;
        heroGroup.rotation.x = 0.06 + currentPtrY * 0.12;
        positionPages(currentSpread);

        renderer.render(scene, camera);

        const settled =
          Math.abs(targetPtrX - currentPtrX) < 0.002 &&
          Math.abs(targetPtrY - currentPtrY) < 0.002 &&
          Math.abs(spreadRef.current - currentSpread) < 0.002;

        const done = () => {
          renderBusy = false;
          if (renderDirty || !settled) {
            requestRender();
          }
        };
        if (isSoftwareGl) afterDraw(done);
        else done();
      });
    };

    const handlePointerMove = (e: PointerEvent) => {
      const rect = container.getBoundingClientRect();
      targetPtrX = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      targetPtrY = ((e.clientY - rect.top) / rect.height) * 2 - 1;
      requestRender();
    };

    const handleResize = () => {
      if (disposed || !container) return;
      const w = container.clientWidth || 560;
      const h = container.clientHeight || 440;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
      requestRender();
    };

    const observer = new IntersectionObserver(
      ([entry]) => {
        isVisible = entry.isIntersecting;
        if (isVisible) requestRender();
      },
      { threshold: 0.05 },
    );
    observer.observe(container);

    container.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('resize', handleResize);

    // Expose spread updater hook on DOM element for smooth updates when slider/scroll changes
    (container as HTMLDivElement & { __triggerRender?: () => void }).__triggerRender = requestRender;

    // Initial frame draw
    requestRender();

    return () => {
      disposed = true;
      observer.disconnect();
      container.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('resize', handleResize);
      renderer.domElement.removeEventListener('webglcontextlost', onContextLost);
      cancelAnimationFrame(frameId);
      clearTimeout(frameId);
      textures.forEach((t) => t.dispose());
      pageGeo.dispose();
      edgeMat.dispose();
      plinthBaseGeo.dispose();
      plinthBaseMat.dispose();
      ringGeo.dispose();
      ringMat.dispose();
      shadowDiscGeo.dispose();
      shadowDiscMat.dispose();
      barGeo.dispose();
      barMat.dispose();
      renderer.dispose();
      if (renderer.domElement.parentNode === container) {
        container.removeChild(renderer.domElement);
      }
    };
  }, [isDark]);

  // Trigger damped re-render when spreadFactor changes
  useEffect(() => {
    const el = mountRef.current as (HTMLDivElement & { __triggerRender?: () => void }) | null;
    el?.__triggerRender?.();
  }, [spreadFactor]);

  if (fallback) {
    return (
      <div
        data-testid="contract-stack-2d-fallback"
        className="w-full h-full flex items-center justify-center p-8 rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-100/70 dark:bg-[#0F1623]"
      >
        <div className="relative w-64 h-80">
          {[4, 3, 2, 1, 0].map((idx) => (
            <div
              key={idx}
              className="absolute inset-0 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#111927] p-5 flex flex-col justify-between transition-transform"
              style={{
                transform: `translate(${(idx - 2) * (10 + spreadFactor * 18)}px, ${-(idx - 2) * 8}px)`,
                opacity: 1 - idx * 0.08,
              }}
            >
              <div>
                <div className="h-1 w-full bg-cyan-500 rounded-full mb-3" />
                <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                  SECTION {idx + 1}.2 · VERIFIED
                </div>
                <div className="mt-1 text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Clause Folio {5 - idx}
                </div>
              </div>
              <div className="space-y-2">
                <div className="h-2 w-4/5 rounded bg-slate-200 dark:bg-slate-700" />
                <div className="h-2 w-full rounded bg-cyan-500/30" />
                <div className="h-2 w-3/4 rounded bg-slate-200 dark:bg-slate-700" />
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div
      ref={mountRef}
      data-testid="contract-stack-3d-canvas"
      className="w-full h-full min-h-[380px] rounded-2xl overflow-hidden border border-slate-200 dark:border-slate-800/80"
      aria-label="Interactive 3D visualization of hierarchical contract clauses"
    />
  );
}
