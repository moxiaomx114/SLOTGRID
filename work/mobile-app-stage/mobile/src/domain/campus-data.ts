import type { CampusTask } from './types';

export const campusName = '午间示例校区';
export const campusPlaces = ['教学楼A', '食堂', '打印店', '驿站', '教学楼B'];

export const campusEdges: [string, string, number][] = [
  ['教学楼A', '食堂', 5],
  ['食堂', '打印店', 6],
  ['打印店', '驿站', 5],
  ['驿站', '教学楼B', 8],
];

export const starterTasks: CampusTask[] = [
  { id: 'lunch', label: '吃午饭', place: '食堂', service: 20, queue: 0, opens: 660, closes: 810, priority: 3, required: false },
  { id: 'print', label: '打印材料', place: '打印店', service: 6, queue: 0, opens: 540, closes: 1080, priority: 2, required: false },
  { id: 'parcel', label: '取快递', place: '驿站', service: 5, queue: 0, opens: 600, closes: 1080, priority: 1, required: false },
];
