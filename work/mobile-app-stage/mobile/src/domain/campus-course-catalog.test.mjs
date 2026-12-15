import assert from 'node:assert/strict';
import test from 'node:test';
import * as catalog from './campus-course-catalog.ts';

function course(title, weekdays = [1]) {
  return { title, weekdays, time: 480, end_time: 525, place: '一教' };
}

test('all campus catalogs round trip independently, including empty ones', async () => {
  const stored = new Map([
    [catalog.courseCatalogDraftKey('north'), [course('数学')]],
    [catalog.courseCatalogDraftKey('south'), [course('物理')]],
  ]);
  const campusIds = ['north', 'south', 'east'];
  const courseCatalogsByCampus = await catalog.loadCourseCatalogs(campusIds, async (key) => stored.get(key));
  const snapshot = JSON.parse(JSON.stringify({ courseCatalogsByCampus, courseCatalog: [course('数学')] }));
  assert.deepEqual(snapshot.courseCatalogsByCampus, {
    north: [course('数学')], south: [course('物理')], east: [],
  });
  assert.deepEqual(catalog.restoreCourseCatalogs(campusIds, 'south', snapshot.courseCatalogsByCampus, snapshot.courseCatalog),
    snapshot.courseCatalogsByCampus);
  assert.deepEqual(catalog.restoreCourseCatalogs(campusIds, 'north', undefined, snapshot.courseCatalog), {
    north: [course('数学')], south: [], east: [],
  });
});

test('saving a catalog after switching campuses writes to the original campus only', async () => {
  let active = 'north';
  const north = [course('数学')];
  const south = [course('物理')];
  const drafts = new Map([[catalog.courseCatalogDraftKey('north'), north], [catalog.courseCatalogDraftKey('south'), south]]);
  const updates = [];
  const target = active;
  active = 'south';
  const next = await catalog.persistCampusCourseCatalog(target, [course('数学', [1, 2])], { mode: 'merge' }, {
    load: async (key) => drafts.get(key),
    save: async (key, value) => { drafts.set(key, value); },
    getActiveCampusId: () => active,
    publish: async (courses) => { updates.push(courses); },
  });
  assert.deepEqual(next, [...north, course('数学', [2])]);
  assert.deepEqual(drafts.get(catalog.courseCatalogDraftKey('north')), next);
  assert.equal(drafts.get(catalog.courseCatalogDraftKey('south')), south);
  assert.deepEqual(updates, []);
});

test('an invalidated import leaves the target catalog intact', async () => {
  await assert.rejects(() => catalog.persistCampusCourseCatalog('north', [course('数学')], {
    mode: 'merge', isCurrent: () => false,
  }, {
    load: async () => [],
    save: async () => assert.fail('stale import wrote a catalog'),
    getActiveCampusId: () => 'north',
    publish: async () => assert.fail('stale import published a catalog'),
  }), /课表导入请求已失效/);
});

test('stable course IDs are generated deterministically and preserve existing IDs', () => {
  const courseWithoutId = course('数据库系统');
  const first = catalog.ensureStableCourseIds([courseWithoutId]);
  const repeated = catalog.ensureStableCourseIds([courseWithoutId]);
  assert.match(first[0].courseId, /^course-[0-9a-f]{16}$/);
  assert.equal(repeated[0].courseId, first[0].courseId);
  assert.equal(catalog.ensureStableCourseIds([{ ...courseWithoutId, courseId: 'external-id' }])[0].courseId, 'external-id');
});
