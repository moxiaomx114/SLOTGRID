import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { DEFAULT_CAMPUS_PROFILES_V2 } from './campus-v2.ts';
import { estimateEmpiricalDuration } from './empirical-estimator.ts';

const sharedVectors = JSON.parse(readFileSync(new URL('../../../testdata/empirical-estimator-v1.json', import.meta.url), 'utf8'));

test('empirical route estimate shrinks valid observed ratios toward the map baseline', () => {
  const campus = DEFAULT_CAMPUS_PROFILES_V2[0];
  const [edge] = campus.edges;
  const sample = { id: 'sample', kind: 'travel', campusId: campus.id, mobilityId: 'walk',
    fromNodeId: edge.from, toNodeId: edge.to, expectedMin: edge.walkMin, actualMin: edge.walkMin * 1.5,
    isIncident: false, isOutlier: false, recordedAt: '2026-12-08T08:00:00.000Z' };
  const estimate = estimateEmpiricalDuration({ campus, samples: [sample], fromNodeId: edge.from,
    toNodeId: edge.to, mobilityId: 'walk', policyVersion: 'v1' });
  assert.equal(estimate.sourceLevel, 'route');
  assert.equal(estimate.rawCount, 1);
  assert.ok(estimate.p50Min > edge.walkMin && estimate.p50Min < sample.actualMin);
  assert.ok(estimate.p80Min >= estimate.p50Min);
  assert.equal(estimate.modelVersion, 'empirical-v1:v1');
});

test('empirical-v1 matches every shared cross-language test vector exactly', () => {
  for (const vector of sharedVectors) {
    assert.deepEqual(estimateEmpiricalDuration(vector.input), vector.expected, vector.name);
  }
});
