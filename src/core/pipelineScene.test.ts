import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PIPELINE_COUNT,
  formatStageNumber,
  getAllStagePoses,
  getConnectorArcPoints,
  getStagePose,
} from './pipelineScene';

test('getAllStagePoses returns 7 stages ordered strictly left to right', () => {
  const poses = getAllStagePoses();
  assert.equal(poses.length, PIPELINE_COUNT);
  for (let i = 1; i < poses.length; i++) {
    assert.ok(poses[i].x > poses[i - 1].x, `Stage ${i} should sit right of stage ${i - 1}`);
  }
  // Symmetric horizontal centering around x = 0
  assert.ok(Math.abs(poses[0].x + poses[poses.length - 1].x) < 1e-6);
});

test('getStagePose alternates elevation and highlights Gate (index 4) highest', () => {
  const poses = getAllStagePoses();
  assert.equal(poses[0].elevated, true);
  assert.equal(poses[1].elevated, false);
  assert.equal(poses[2].elevated, true);
  assert.equal(poses[3].elevated, false);
  assert.equal(poses[4].elevated, true);
  assert.equal(poses[5].elevated, false);
  assert.equal(poses[6].elevated, true);

  const gate = getStagePose(4);
  const maxOtherY = Math.max(...poses.filter((p) => p.index !== 4).map((p) => p.y));
  assert.ok(gate.y > maxOtherY, 'Gate pedestal should be the highest focal anchor');
  assert.ok(gate.z < poses[3].z, 'Elevated pedestals should sit behind foreground pedestals');
});

test('getConnectorArcPoints bridges adjacent pedestals without overlapping centers', () => {
  for (let i = 0; i < PIPELINE_COUNT - 1; i++) {
    const a = getStagePose(i);
    const b = getStagePose(i + 1);
    const arc = getConnectorArcPoints(i, i + 1);
    assert.equal(arc.points.length, 4);
    const startDist = Math.hypot(arc.points[0][0] - a.x, arc.points[0][2] - a.z);
    const endDist = Math.hypot(arc.points[3][0] - b.x, arc.points[3][2] - b.z);
    assert.ok(startDist >= 0.5 && startDist <= 0.65);
    assert.ok(endDist >= 0.5 && endDist <= 0.65);
  }
});

test('formatStageNumber pads single-digit indices with a leading zero', () => {
  assert.equal(formatStageNumber(0), '01');
  assert.equal(formatStageNumber(4), '05');
  assert.equal(formatStageNumber(6), '07');
});
