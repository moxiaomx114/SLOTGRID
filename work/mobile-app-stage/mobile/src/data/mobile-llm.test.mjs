import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeEstimatorResult } from '../domain/estimator-merge.ts';

test('estimator matches building codes without punctuation and fuzzy building names', () => {
  const campus = { nodes: [{ id: 'ed-01', code: 'ED-01', name: '李四光教学楼', aliases: ['李四光'] }] };
  const local = { category: 'errand', priority: 'MID', durationMin: 20, placeName: '', nodeId: null, tags: [], credential: {} };
  const codeMatch = mergeEstimatorResult({ nodeId: 'ed01' }, local, campus, []);
  const aliasMatch = mergeEstimatorResult({ placeName: '李四光' }, local, campus, []);
  assert.equal(codeMatch.nodeId, 'ed-01');
  assert.equal(aliasMatch.nodeId, 'ed-01');
});
