import assert from 'node:assert/strict';
import test from 'node:test';

import { scheduleToPersist } from './schedule-sync.ts';

test('edits the desktop course id and does not create a duplicate mobile schedule', () => {
  const result = scheduleToPersist([
    { entity_id: 'course:0', snapshot: {
      weekdays: [1, 3], source: 'campus.json', course_name: '数据库原理', room: '教室 204',
    } },
    { entity_id: 'course:1', snapshot: { weekdays: [2, 4], source: 'campus.json' } },
  ], { time: 820, place: '教学楼B', source: '手机课程安排' });

  assert.equal(result.entity_id, 'course:0');
  assert.equal(result.snapshot.time, 820);
  assert.deepEqual(result.snapshot.weekdays, [1, 3]);
  assert.equal(result.snapshot.source, '手机课程安排');
  assert.equal(result.snapshot.course_name, '数据库原理');
  assert.equal(result.snapshot.room, '教室 204');
});

test('uses a local course id only when no desktop schedule exists', () => {
  assert.equal(scheduleToPersist([], { time: 800 }).entity_id, 'mobile-weekly-course');
});
