import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPlanningAgentTrace,
  filterL3MemoriesByScope,
} from './agent-orchestration.ts';
import { MEMORY_GUARDRAILS } from './contracts.ts';

function stage(roleCode, status = 'ok') {
  return {
    roleCode,
    roleName: roleCode,
    engine: 'deterministic',
    status,
    summary: `${roleCode} summary`,
    detail: `${roleCode} detail`,
  };
}

test('planning trace preserves four roles and reports the most severe stage status', () => {
  const trace = buildPlanningAgentTrace({
    supervisor: stage('SUPERVISOR'),
    estimatorOrMapper: stage('ESTIMATOR', 'warn'),
    planner: stage('PLANNER'),
    auditor: stage('AUDITOR', 'blocked'),
  }, '2026-12-08T00:00:00.000Z');

  assert.deepEqual(trace.steps.map(({ tier, roleCode }) => [tier, roleCode]), [
    ['01', 'SUPERVISOR'],
    ['02', 'ESTIMATOR'],
    ['02', 'PLANNER'],
    ['03', 'AUDITOR'],
  ]);
  assert.equal(trace.status, 'blocked');
  assert.equal(trace.summary, 'AUDITOR summary');
  assert.equal(trace.createdAt, '2026-12-08T00:00:00.000Z');
});

test('planning trace supports the mapper branch and warns when no stage is blocked', () => {
  const trace = buildPlanningAgentTrace({
    supervisor: stage('SUPERVISOR'),
    estimatorOrMapper: stage('MAPPER'),
    planner: stage('PLANNER', 'warn'),
    auditor: stage('AUDITOR'),
  });

  assert.deepEqual(trace.steps.map(({ roleCode }) => roleCode), [
    'SUPERVISOR', 'MAPPER', 'PLANNER', 'AUDITOR',
  ]);
  assert.equal(trace.status, 'warn');
});

test('L3 memory filtering isolates scope and enforces item and text limits', () => {
  const memories = Array.from({ length: MEMORY_GUARDRAILS.L3_MAX_ITEMS + 3 }, (_, index) => ({
    id: `memory-${index}`,
    scope: index % 2 === 0 ? 'ESTIMATOR' : 'SUPERVISOR',
    topicKey: `topic-${index}`,
    text: '甲'.repeat(40),
    updatedAt: '2026-12-08T00:00:00.000Z',
  }));

  const estimatorMemories = filterL3MemoriesByScope(memories, 'ESTIMATOR');

  assert.ok(estimatorMemories.every(({ scope }) => scope === 'ESTIMATOR'));
  assert.ok(estimatorMemories.length <= MEMORY_GUARDRAILS.L3_MAX_ITEMS);
  assert.ok(estimatorMemories.reduce((total, memory) => total + memory.text.length, 0)
    <= MEMORY_GUARDRAILS.L3_MAX_TOTAL_CHARS);
  assert.equal(filterL3MemoriesByScope(memories, 'SUPERVISOR').every(({ scope }) => scope === 'SUPERVISOR'), true);
});
