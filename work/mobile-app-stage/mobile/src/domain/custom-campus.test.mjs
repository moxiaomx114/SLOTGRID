import test from 'node:test';
import assert from 'node:assert/strict';
import { createCustomCampus, mergeMappedPlacesAndEdges, exportCampusShareJson, importCampusShareJson, PERIOD_TEMPLATES } from './custom-campus.ts';

test('standard 12-period template includes lunch and evening breaks', () => {
  assert.deepEqual(PERIOD_TEMPLATES[0].periods.map(({ startTime }) => startTime), [
    '08:00', '08:55', '10:00', '10:55', '13:30', '14:25', '15:30', '16:25', '18:30', '19:20', '20:10', '21:00',
  ]);
});

test('national period templates expose five valid segmented schedules and legacy ids resolve', async () => {
  const { findPeriodTemplate } = await import('./custom-campus.ts');
  assert.equal(PERIOD_TEMPLATES.length, 5);
  assert.deepEqual(PERIOD_TEMPLATES.map(({ id }) => id), [
    'std_45_444', 'std_45_1400', 'std_50_443', 'std_45_543', 'thu_6_big',
  ]);
  for (const template of PERIOD_TEMPLATES) {
    assert.equal(template.periods.length, template.morningCount + template.afternoonCount + template.eveningCount);
    let previousEnd = -1;
    for (const period of template.periods) {
      const start = Number(period.startTime.slice(0, 2)) * 60 + Number(period.startTime.slice(3));
      const end = Number(period.endTime.slice(0, 2)) * 60 + Number(period.endTime.slice(3));
      assert.ok(start >= previousEnd && start < end);
      previousEnd = end;
    }
  }
  assert.equal(findPeriodTemplate('12_0800')?.id, 'std_45_444');
  assert.equal(PERIOD_TEMPLATES[0].winterOffsetMin, 0);
});

test('custom campus merging validates graph data and shared export removes dorms', () => {
  let campus = createCustomCampus('华中科技大学', '光谷校区');
  campus = { ...campus, places: [{ name: '宿舍A', kind: 'dorm', aliases: [] }, { name: '一教', kind: 'teaching', aliases: [] }] };
  campus = mergeMappedPlacesAndEdges(campus, {
    places: [{ name: '图书馆', kind: 'other', aliases: ['馆'] }],
    edges: [{ from: '一教', to: '图书馆', walkMinutes: 7 }, { from: '一教', to: '未知地点', walkMinutes: 0 }],
  });
  assert.deepEqual(campus.places.map(({ name }) => name), ['宿舍A', '一教', '图书馆']);
  assert.deepEqual(campus.edges, [{ from: '一教', to: '图书馆', walkMinutes: 7 }]);
  const imported = importCampusShareJson(exportCampusShareJson(campus));
  assert.deepEqual(imported.places.map(({ name }) => name), ['一教', '图书馆']);
});
