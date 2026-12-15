import assert from 'node:assert/strict';
import test from 'node:test';

import { computeLiveScheduleSnapshot } from './live-schedule-v2.ts';
import { DEFAULT_CAMPUS_PROFILES_V2 } from './campus-v2.ts';
import { DEFAULT_MOBILITY_PROFILES } from './contracts.ts';

const date = '2026-12-07';
const campus = DEFAULT_CAMPUS_PROFILES_V2[0];
const mobility = DEFAULT_MOBILITY_PROFILES[0];
const restRules = {
  pressure: 'balanced',
  lunchStart: '12:00',
  lunchEnd: '13:15',
  quietStart: '23:00',
  quietEnd: '06:30',
  maxConsecutiveBlocks: 3,
};

function course(overrides = {}) {
  return {
    id: 'anime',
    title: '宫崎骏与日本动漫',
    weekdays: [1],
    valid_from: date,
    valid_to: '2026-12-14',
    time: 18 * 60 + 20,
    end_time: 20 * 60 + 50,
    place: '第三教学楼',
    room: '第一阶梯',
    delivery: 'offline',
    ...overrides,
  };
}

function event(overrides = {}) {
  return {
    id: 'event-1',
    title: '高数期中真题卷',
    category: 'habit',
    durationMin: 60,
    priority: 'MID',
    nodeId: null,
    placeName: '',
    deadlineText: null,
    deadlineIso: null,
    credential: { kind: 'plain', code: null, note: '' },
    completed: false,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

function block(overrides = {}) {
  return {
    id: 'block-1',
    eventId: 'event-1',
    date,
    gapId: 'gap-1',
    startMin: 18 * 60 + 17,
    endMin: 18 * 60 + 57,
    partIndex: 1,
    partTotal: 1,
    status: 'placed',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

function snapshot(overrides = {}) {
  return computeLiveScheduleSnapshot({
    now: new Date(2026, 11, 7, 18, 0),
    courses: [],
    overrides: [],
    scheduledBlocks: [],
    events: [],
    campus,
    mobility,
    restRules,
    focusSession: null,
    activeTrip: null,
    ...overrides,
  });
}

test('live course follows the current season and shift even when its stored clock has not been rewritten', () => {
  const activeCampus = {
    ...campus,
    periodSchedule: { ...campus.periodSchedule, winterOffsetMin: 30 },
  };
  const input = {
    now: new Date(2026, 11, 7, 13, 12),
    campus: activeCampus,
    courses: [course({ start_period: 5, end_period: 5, time: 810, end_time: 855 })],
    overrides: [{
      id: 'room-change',
      date,
      courseKey: '宫崎骏与日本动漫|1|810',
      kind: 'room_change',
      newRoom: '第二阶梯',
      updatedAt: '2026-12-07T00:00:00.000Z',
    }],
  };
  const winter = snapshot({ ...input, periodPrefs: { season: 'winter', periodShiftMin: 5 } });
  assert.equal(winter.phase, 'class');
  assert.equal(winter.countdownTargetMs, new Date(2026, 11, 7, 13, 50).getTime());
  assert.match(winter.subtitle, /第二阶梯/);
  const summer = snapshot({ ...input, periodPrefs: { season: 'summer', periodShiftMin: 5 } });
  assert.notEqual(summer.phase, 'class');
});

test('active course uses the current-day room override and course interval', () => {
  const result = snapshot({
    now: new Date(2026, 11, 7, 19, 0),
    courses: [course()],
    overrides: [{
      id: 'room-change',
      date,
      courseKey: '宫崎骏与日本动漫|1|1100',
      kind: 'room_change',
      newRoom: '第二阶梯',
      updatedAt: '2026-12-07T00:00:00.000Z',
    }],
  });

  assert.equal(result.phase, 'class');
  assert.match(result.title, /宫崎骏与日本动漫/);
  assert.match(result.subtitle, /第二阶梯/);
  assert.equal(result.shortChip, '上课110m');
});

test('scheduled task within thirty minutes takes the upcoming phase', () => {
  const result = snapshot({
    now: new Date(2026, 11, 7, 18, 0),
    scheduledBlocks: [block({ startMin: 18 * 60 + 17, endMin: 18 * 60 + 57 })],
    events: [event()],
  });

  assert.equal(result.phase, 'upcoming');
  assert.match(result.title, /高数期中真题卷/);
  assert.equal(result.shortChip, '17分后待办');
  assert.equal(result.countdownTargetMs, new Date(2026, 11, 7, 18, 17).getTime());
});

test('running focus outranks an active trip and exposes pause and completion actions', () => {
  const now = new Date(2026, 11, 7, 18, 0).getTime();
  const result = snapshot({
    now,
    focusSession: {
      eventId: 'event-1',
      title: '高数期中真题卷',
      status: 'running',
      startedAtMs: now - 38 * 60_000,
      elapsedMs: 0,
      plannedMin: 60,
      extraMin: 0,
    },
    activeTrip: { phase: 'travel', currentStopIndex: 0, stops: [] },
  });

  assert.equal(result.phase, 'focus');
  assert.equal(result.shortChip, '专注38m');
  assert.deepEqual(result.actions.map((action) => action.action), ['focus-toggle-pause', 'focus-open-complete']);
});

test('paused focus stays visible without a running countdown', () => {
  const result = snapshot({
    now: new Date(2026, 11, 7, 18, 0).getTime(),
    focusSession: {
      eventId: 'event-1',
      title: '高数期中真题卷',
      status: 'paused',
      startedAtMs: 0,
      elapsedMs: 22 * 60_000,
      plannedMin: 60,
      extraMin: 0,
    },
  });

  assert.equal(result.phase, 'focus');
  assert.equal(result.shortChip, '已暂停');
  assert.equal(result.countdownTargetMs, null);
  assert.equal(result.actions[0].label, '继续');
});

test('quiet hours suppress the live schedule when no focus or trip is active', () => {
  const result = snapshot({ now: new Date(2026, 11, 8, 1, 15) });

  assert.equal(result.phase, 'quiet');
  assert.equal(result.active, false);
});

test('daytime free window reports the next evening class and elapsed gap', () => {
  const result = snapshot({
    now: new Date(2026, 11, 7, 17, 23),
    courses: [course({ title: '下午课程', time: 15 * 60, end_time: 16 * 60 }), course()],
  });

  assert.equal(result.phase, 'window');
  assert.equal(result.shortChip, '\u7a7a\u7a9757m');
  assert.equal(result.title, '\u5f53\u524d\u7a7a\u7a97\u5269 57 \u5206');
  assert.equal(result.countdownTargetMs, new Date(2026, 11, 7, 18, 20).getTime());
  assert.match(result.subtitle, /18:20/);
  assert.equal(result.progressPct, 59);
});


test('lunch snapshot counts down to lunch end and describes the afternoon gap', () => {
  const result = snapshot({
    now: new Date(2026, 11, 7, 12, 30),
    courses: [course({ title: 'Afternoon class', time: 14 * 60, end_time: 15 * 60, place: '', room: '' })],
  });
  assert.equal(result.title, '\u5348\u4f11\u4e2d \u00b7 \u8fd8\u5269 45 \u5206');
  assert.equal(result.shortChip, '\u5348\u4f1145m');
  assert.equal(result.countdownTargetMs, new Date(2026, 11, 7, 13, 15).getTime());
  assert.match(result.subtitle, /13:15\u201314:00/);
  assert.equal(result.phase, 'lunch');
  assert.equal(result.todayTimelineVersion, 1);
  assert.equal(result.todayTimeline[0].phase, 'lunch');
  assert.equal(result.todayTimeline[0].endMs, result.countdownTargetMs);
  assert.ok(result.todayTimeline.some(({ phase }) => phase === 'class'));
  assert.equal(result.todayTimeline.at(-1).phase, 'quiet');
});

test('classroom label removes a repeated building suffix before the room number', () => {
  const result = snapshot({
    now: new Date(2026, 11, 7, 19, 0),
    courses: [course({ place: '\u674e\u56db\u5149\u6559\u5b66\u697c', room: '\u674e\u56db\u5149\u6559\u5b66\u697c \u697c 304' })],
  });
  assert.equal(result.phase, 'class');
  assert.match(result.subtitle, /\u674e\u56db\u5149\u6559\u5b66\u697c 304/);
  assert.doesNotMatch(result.subtitle, /\u697c \u697c/);
});

for (const [quietStart, quietEnd, counts] of [
  ['23:00', '06:30', [424, null, null, null]],
  ['01:00', '06:30', [544, 70, 33, null]],
  ['02:00', '07:00', [604, 130, 93, 45]],
]) {
  for (const withMorning of [false, true]) {
    test(`night boundary ${quietStart}–${quietEnd} with morning course: ${withMorning}`, () => {
      const courses = [course({ time: 14 * 60, end_time: 15 * 60 + 56 })];
      if (withMorning) courses.push(course({ id: 'morning', weekdays: [2], time: 480, end_time: 530 }));
      const moments = [[7, 15, 56], [7, 23, 50], [8, 0, 27], [8, 1, 15]];
      moments.forEach(([day, h, m], index) => {
        const now = new Date(2026, 11, day, h, m);
        const result = snapshot({ now, courses, restRules: { ...restRules, quietStart, quietEnd } });
        const remaining = counts[index];
        assert.equal(result.phase, remaining === null ? 'quiet' : 'window');
        assert.equal(result.countdownTargetMs, remaining === null ? null : +now + remaining * 60_000);
        if (h === 0 && remaining !== null) assert.equal(result.windowStartedAtMs, +new Date(2026, 11, 8));
      });
    });
  }
}
