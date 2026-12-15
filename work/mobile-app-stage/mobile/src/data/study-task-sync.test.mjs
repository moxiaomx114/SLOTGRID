import assert from 'node:assert/strict';
import test from 'node:test';

import { createStudyTaskId, mergeStudyTasks, studyTaskToEntity } from './study-task-sync.ts';

test('catalog tasks keep their shared catalog identifiers and do not create personal entities', () => {
  assert.equal(studyTaskToEntity({ id: 'lunch' }), null);
});

test('personal task edits sync through the same desktop entity id and server fields', () => {
  const task = {
    id: 'study_shared-id', label: '复习', place: '图书馆', service: 15,
    queue: 3, opens: 500, closes: 1000, priority: 2, required: false,
  };

  assert.deepEqual(studyTaskToEntity(task), {
    entityId: 'study_shared-id',
    snapshot: { id: 'study_shared-id', label: '复习', place: '图书馆', service: 15 },
  });
});

test('new mobile personal tasks use the desktop shared id format', () => {
  assert.equal(createStudyTaskId('a-b-c'), 'study_abc');
});

test('desktop edits update shared fields while mobile-only task timing survives refresh', () => {
  const local = {
    id: 'study_shared-id', label: '旧名称', place: '图书馆', service: 12,
    queue: 8, opens: 600, closes: 900, priority: 4, required: true,
  };
  const synced = {
    id: 'study_shared-id', label: '新名称', place: '教学楼A', service: 15,
    queue: 0, opens: 0, closes: 1440, priority: 1, required: false, kind: 'learning',
  };

  assert.deepEqual(mergeStudyTasks([local], [synced]), [{
    ...local, label: '新名称', place: '教学楼A', service: 15, kind: 'learning',
  }]);
});
