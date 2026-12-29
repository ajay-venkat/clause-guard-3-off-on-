import * as THREE from 'three';
import { CG_TOKENS } from '../design/tokens';
import { PIPELINE_GOLD_HEX, PIPELINE_CYAN_HEX, formatStageNumber } from '../core/pipelineScene';
import type { PipelineStageStatus } from './PipelineGraph3D';

function statusAccentColor(status: PipelineStageStatus): string {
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

/** Procedural brushed dark chrome/obsidian surface texture. */
export function makeBrushedChromeTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#181D2B';
  ctx.fillRect(0, 0, 256, 256);
  for (let y = 0; y < 256; y++) {
    const shade = 22 + Math.floor(Math.sin(y * 1.3) * 6 + ((y * 41) % 10));
    ctx.fillStyle = `rgb(${shade}, ${shade + 5}, ${shade + 14})`;
    ctx.fillRect(0, y, 256, 1);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** Faint midnight-blue digital floor grid with subtle glowing intersection nodes. */
export function makeFloorGridTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 512;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#0B0E17';
  ctx.fillRect(0, 0, 512, 512);

  // Subtle fine sub-grid
  ctx.strokeStyle = 'rgba(124, 203, 242, 0.08)';
  ctx.lineWidth = 1;
  const step = 64;
  for (let i = 0; i <= 512; i += step) {
    ctx.beginPath();
    ctx.moveTo(i, 0);
    ctx.lineTo(i, 512);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(0, i);
    ctx.lineTo(512, i);
    ctx.stroke();
  }

  // Primary major grid line + subtle cyan intersection dots
  ctx.strokeStyle = 'rgba(148, 179, 219, 0.18)';
  ctx.lineWidth = 2;
  ctx.strokeRect(0, 0, 512, 512);

  const pts = [
    [0, 0],
    [256, 0],
    [0, 256],
    [256, 256],
  ];
  for (const [px, py] of pts) {
    const grad = ctx.createRadialGradient(px, py, 1, px, py, 12);
    grad.addColorStop(0, 'rgba(124, 203, 242, 0.78)');
    grad.addColorStop(1, 'rgba(124, 203, 242, 0)');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(px, py, 12, 0, Math.PI * 2);
    ctx.fill();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(14, 10);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

/** Soft radial glow texture used for volumetric backlighting, laser bloom, and halos. */
export function makeRadialGlowTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;
  const grad = ctx.createRadialGradient(128, 128, 4, 128, 128, 124);
  grad.addColorStop(0, 'rgba(255, 248, 224, 0.85)');
  grad.addColorStop(0.28, 'rgba(255, 222, 150, 0.34)');
  grad.addColorStop(0.62, 'rgba(255, 198, 102, 0.08)');
  grad.addColorStop(1, 'rgba(255, 198, 102, 0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 256, 256);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** Vertical golden energy curtain for the 05 Gate archway interior. */
export function makeGateCurtainTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;
  ctx.clearRect(0, 0, 128, 256);

  const grad = ctx.createLinearGradient(0, 256, 0, 0);
  grad.addColorStop(0, 'rgba(255, 242, 196, 0.92)');
  grad.addColorStop(0.18, 'rgba(229, 190, 115, 0.65)');
  grad.addColorStop(0.55, 'rgba(229, 190, 115, 0.18)');
  grad.addColorStop(1, 'rgba(229, 190, 115, 0.0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 128, 256);

  // Delicate vertical light shafts
  for (let i = 0; i < 8; i++) {
    const x = 14 + i * 14;
    const lg = ctx.createLinearGradient(x, 256, x, 30);
    lg.addColorStop(0, 'rgba(255, 250, 224, 0.65)');
    lg.addColorStop(0.6, 'rgba(229, 190, 115, 0.14)');
    lg.addColorStop(1, 'rgba(229, 190, 115, 0)');
    ctx.fillStyle = lg;
    ctx.fillRect(x, 30, i % 2 === 0 ? 3 : 2, 226);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** Tactile small glowing tag ("01"–"07") mounted on the front face of each pedestal. */
export function makePedestalBadgeTexture(index: number, isSelected: boolean): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 160;
  canvas.height = 96;
  const ctx = canvas.getContext('2d')!;
  ctx.clearRect(0, 0, 160, 96);

  ctx.fillStyle = isSelected ? 'rgba(28, 26, 22, 0.96)' : 'rgba(14, 18, 28, 0.94)';
  ctx.strokeStyle = isSelected ? PIPELINE_GOLD_HEX : 'rgba(229, 190, 115, 0.52)';
  ctx.lineWidth = isSelected ? 5 : 3;
  ctx.beginPath();
  ctx.roundRect(12, 12, 136, 72, 18);
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = isSelected ? '#FFF4D6' : '#E5BE73';
  ctx.font = '700 44px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(formatStageNumber(index), 80, 50);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

/** Crisp two-line floating stage label below each pedestal ("01" / "Parse"), framed in gold when selected. */
export function makeStageLabelTexture(
  label: string,
  index: number,
  status: PipelineStageStatus,
  isSelected: boolean,
): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 320;
  canvas.height = 176;
  const ctx = canvas.getContext('2d')!;
  ctx.clearRect(0, 0, 320, 176);

  if (isSelected) {
    // Subtle luminous golden rounded highlight box (matches "05 Gate" in reference)
    ctx.save();
    ctx.shadowColor = 'rgba(229, 190, 115, 0.65)';
    ctx.shadowBlur = 18;
    ctx.fillStyle = 'rgba(22, 24, 34, 0.88)';
    ctx.strokeStyle = PIPELINE_GOLD_HEX;
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.roundRect(36, 18, 248, 136, 22);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  // Number ("01"–"07")
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = isSelected ? '#FFF0C2' : '#CBD5E1';
  ctx.font = '600 40px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillText(formatStageNumber(index), 160, 62);

  // Stage label ("Parse", "Segment", ...)
  ctx.fillStyle = isSelected ? '#FFFFFF' : '#E2E8F0';
  ctx.font = isSelected
    ? '700 44px system-ui, -apple-system, sans-serif'
    : '600 42px system-ui, -apple-system, sans-serif';
  ctx.fillText(label, 160, 112);

  // Subtle status underline bar ONLY when stage has live backend activity (Completed / Running / Refused / Error)
  if (status !== 'idle') {
    ctx.fillStyle = statusAccentColor(status);
    ctx.beginPath();
    ctx.roundRect(122, 141, 76, 6, 3);
    ctx.fill();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

/** Faint cyan verification ring texture encircling the 07 Verify shield. */
export function makeVerifyRingTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 64;
  const ctx = canvas.getContext('2d')!;
  ctx.clearRect(0, 0, 512, 64);

  const bgGrad = ctx.createLinearGradient(0, 0, 0, 64);
  bgGrad.addColorStop(0, 'rgba(229, 190, 115, 0)');
  bgGrad.addColorStop(0.5, 'rgba(229, 190, 115, 0.30)');
  bgGrad.addColorStop(1, 'rgba(124, 203, 242, 0.08)');
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, 512, 64);

  ctx.strokeStyle = 'rgba(255, 242, 196, 0.85)';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(0, 52);
  ctx.lineTo(512, 52);
  ctx.stroke();

  // Subtle ticks
  ctx.fillStyle = PIPELINE_CYAN_HEX;
  for (let x = 8; x < 512; x += 24) {
    ctx.fillRect(x, 42, 2, 10);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}
