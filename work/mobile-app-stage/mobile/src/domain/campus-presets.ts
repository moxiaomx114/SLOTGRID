import { campusEdges, campusName, campusPlaces, starterTasks } from './campus-data.ts';
import type { CampusTask } from './types.ts';

export type CampusPresetId = 'real_jlu_qianwei' | 'real_thu' | 'default_demo';
export type CampusCourse = {
  id?: string;
  courseId?: string;
  weekdays: number[];
  valid_from: string;
  valid_to: string;
  time: number;
  end_time?: number;
  place: string;
  room?: string;
  teacher?: string;
  weeks_text?: string;
  start_period?: number;
  end_period?: number;
  title?: string;
  delivery?: 'online' | 'offline';
  source?: string;
};
export type CampusPreset = {
  id: CampusPresetId;
  name: string;
  defaultStart: string;
  defaultGoal: string;
  places: string[];
  edges: [string, string, number][];
  tasks: CampusTask[];
  schedule: CampusCourse[];
  defaultBuffer: number;
};

const jluEdges: [string, string, number][] = [
  ['经信教学楼', '敬信教学楼', 5], ['经信教学楼', '李四光楼', 8],
  ['经信教学楼', '经信文印店', 4], ['经信教学楼', '莘子园食堂', 7],
  ['敬信教学楼', '莘子园食堂', 6], ['敬信教学楼', '经信文印店', 5],
  ['莘子园食堂', '南苑菜鸟驿站', 6], ['莘子园食堂', '湖畔餐厅', 5],
  ['湖畔餐厅', '逸夫教学楼', 7], ['南苑菜鸟驿站', '逸夫教学楼', 9],
  ['经信文印店', '南苑菜鸟驿站', 7], ['逸夫教学楼', '李四光楼', 10],
  ['逸夫教学楼', '鼎新图书馆', 5], ['李四光楼', '李四光实验楼', 3],
  ['李四光实验楼', '经信教学楼', 8], ['第三教学楼', '敬信教学楼', 7],
  ['第三教学楼', '逸夫教学楼', 6], ['第三教学楼', '莘子园食堂', 9],
  ['体育场', '敬信教学楼', 6], ['体育场', '南苑菜鸟驿站', 5],
];
const defaultDate = '2026-09-01';

const jluPlaces = [...new Set(jluEdges.flatMap(([from, to]) => [from, to]))];
const jluSchedule: CampusCourse[] = [
  { weekdays: [1], valid_from: defaultDate, valid_to: '2027-01-15', time: 480, end_time: 580, place: '经信教学楼', title: '高等数学A(一)' },
  { weekdays: [1], valid_from: defaultDate, valid_to: '2027-01-15', time: 600, end_time: 700, place: '敬信教学楼', title: '思想道德与法治' },
  { weekdays: [1], valid_from: defaultDate, valid_to: '2027-01-15', time: 810, end_time: 910, place: '逸夫教学楼', title: '程序设计基础(C语言)' },
  { weekdays: [1], valid_from: defaultDate, valid_to: '2027-01-15', time: 930, end_time: 1030, place: '李四光楼', title: '地球探测专业导论' },
];

const thuEdges: [string, string, number][] = [
  ['第六教学楼', '紫荆园食堂', 11], ['第六教学楼', '桃李园食堂', 12],
  ['紫荆园食堂', '桃李园食堂', 4], ['紫荆园食堂', '紫荆近邻宝驿站', 5],
  ['桃李园食堂', '紫荆近邻宝驿站', 6], ['第六教学楼', 'C楼文印中心', 7],
  ['桃李园食堂', 'C楼文印中心', 11], ['C楼文印中心', '第三教学楼', 7],
  ['C楼文印中心', '第四教学楼', 8], ['第三教学楼', '第四教学楼', 5],
  ['第三教学楼', '李文正馆', 8], ['第四教学楼', '李文正馆', 7],
];

export const campusPresets: CampusPreset[] = [
  {
    id: 'real_jlu_qianwei', name: '吉林大学前卫南区', defaultStart: '经信教学楼', defaultGoal: '敬信教学楼', places: jluPlaces, edges: jluEdges,
    tasks: [
      { id: 'jlu-lunch', label: '吃午饭', place: '莘子园食堂', service: 20, queue: 10, opens: 660, closes: 810, priority: 3, required: false },
      { id: 'jlu-print', label: '打印材料', place: '经信文印店', service: 6, queue: 4, opens: 480, closes: 1080, priority: 2, required: false },
      { id: 'jlu-parcel', label: '取快递', place: '南苑菜鸟驿站', service: 5, queue: 6, opens: 540, closes: 1200, priority: 1, required: false },
    ], schedule: jluSchedule, defaultBuffer: 10,
  },
  {
    id: 'real_thu', name: '清华大学主教学区', defaultStart: '第六教学楼', defaultGoal: '第三教学楼',
    places: [...new Set(thuEdges.flatMap(([from, to]) => [from, to]))], edges: thuEdges,
    tasks: [
      { id: 'thu-lunch', label: '吃午饭', place: '紫荆园食堂', service: 20, queue: 10, opens: 660, closes: 810, priority: 3, required: false },
      { id: 'thu-print', label: '打印材料', place: 'C楼文印中心', service: 6, queue: 3, opens: 540, closes: 1080, priority: 2, required: false },
      { id: 'thu-parcel', label: '取快递', place: '紫荆近邻宝驿站', service: 5, queue: 5, opens: 600, closes: 1200, priority: 1, required: false },
    ], schedule: [{ weekdays: [1, 2, 3, 4, 5], valid_from: defaultDate, valid_to: '2027-01-15', time: 810, place: '第三教学楼', title: '课间规划示例' }], defaultBuffer: 10,
  },
  {
    id: 'default_demo', name: campusName, defaultStart: campusPlaces[0], defaultGoal: campusPlaces.at(-1)!, places: campusPlaces, edges: campusEdges,
    tasks: starterTasks.map((task) => ({ ...task })), schedule: [], defaultBuffer: 10,
  },
];

export function getCampusPreset(id: CampusPresetId): CampusPreset {
  return campusPresets.find((preset) => preset.id === id) ?? campusPresets[2];
}
