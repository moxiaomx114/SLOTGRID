import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const files = ['views/slots.js', 'topology.js'].map((path) => [
  path,
  readFileSync(new URL('../../../web_workbench/slotgrid/js/' + path, import.meta.url), 'utf8'),
]);

function loadSchedule() {
  const grid = {
    data: {}, actions: {}, views: {},
    state: { quiet: ['23:00', '06:30'], lunch: ['12:00', '13:30'], placed: [], threshold: 25 },
  };
  const document = { addEventListener() {} };
  for (const [filename, source] of files) {
    runInNewContext(source, { window: { SLOTGRID: grid }, document }, { filename });
  }
  const morning = { start: '08:00', end: '09:00', room: 'A101' };
  const afternoon = { start: '14:00', end: '15:00', room: 'B101' };
  grid.courses = () => [morning, afternoon];
  grid.dateForWeekDay = () => '2026-12-09';
  grid.currentTermWeek = () => 1;
  grid.todayWeekday = () => 3;
  return { grid, morning };
}

test('standby handles midnight, early classes, lunch boundaries, and the last class', () => {
  const { grid } = loadSchedule();
  assert.equal(grid.standbyContext(0).remainMin, 390);
  assert.equal(grid.currentLiveGap(390)?.mins, 90);
  assert.equal(grid.currentLiveGap(479)?.mins, 1);
  assert.equal(grid.standbyContext(479).kind, 'before_class');
  assert.equal(grid.standbyContext(480).kind, 'in_class');
  assert.equal(grid.standbyContext(480).remainMin, 60);
  assert.equal(grid.standbyContext(719).kind, 'pre_lunch');
  assert.equal(grid.standbyContext(720).kind, 'lunch');
  assert.equal(grid.standbyContext(810).kind, 'before_class');
  assert.equal(grid.standbyContext(900).kind, 'no_more_class_today');
  assert.equal(grid.standbyContext(1380).kind, 'quiet');
});

test('quiet hours within a calendar day leave time available either side of midnight', () => {
  const { grid } = loadSchedule();
  grid.state.quiet = ['20:00', '22:00'];
  assert.equal(grid.currentLiveGap(1200), null);
  assert.equal(grid.currentLiveGap(1319), null);
  assert.equal(grid.currentLiveGap(1320)?.mins, 600);
  assert.equal(grid.currentLiveGap(1410)?.mins, 510);
  assert.equal(grid.currentLiveGap(0)?.mins, 480);
});

test('standby alerts require an adjacent in-person class and a trip', () => {
  const { grid, morning } = loadSchedule();
  grid.nowMinutes = () => 479;
  grid.trip = () => ({ nextClassTime: morning.start });
  const delayed = { duration: 8, handling: 0, margin: -7 };
  assert.equal(grid.critical(delayed), true);
  assert.equal(grid.critical({ duration: 0, handling: 0, margin: 1 }), false);
  grid.trip = () => ({ nextClassTime: morning.start, destinationUnmapped: true });
  assert.equal(grid.critical(delayed), false);
  grid.trip = () => ({ nextClassTime: morning.start });
  morning.delivery = 'online';
  assert.equal(grid.standbyContext().kind, 'online_class');
  assert.equal(grid.critical(delayed), false);
});
