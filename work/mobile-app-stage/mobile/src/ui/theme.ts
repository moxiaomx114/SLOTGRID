export type ThemeMode = 'day' | 'night';

export type ThemeTokens = {
  paper: string;
  panel: string;
  surfaceAlt: string;
  recess: string;
  elevated: string;
  ink: string;
  muted: string;
  line: string;
  borderOuter: string;
  chip: string;
  signal: string;
  onSignal: string;
  onDanger: string;
  trace: string;
  triStrip: readonly [string, string, string];
  cmdBg: string;
  cmdFg: string;
  cmdMuted: string;
  danger: string;
  ownerRail: string;
  green: string;
  greenSoft: string;
  amber: string;
  amberSoft: string;
  terracotta: string;
  blue: string;
  tabActiveBg: string;
  tabActiveFg: string;
  catCycle: string;
  catDdl: string;
  catFixed: string;
  catHabit: string;
  catErrand: string;
  calA: string;
  calB: string;
  calC: string;
};

const calibrationColors = ['#FF00F0', '#FFFA00', '#00FFA2'] as const;

export const themes: Record<ThemeMode, ThemeTokens> = {
  day: {
    paper: '#EFEFEC',
    panel: '#FFFFFF',
    surfaceAlt: '#D9D9D3',
    recess: '#E5E5E0',
    elevated: '#D9D9D3',
    ink: '#141517',
    muted: '#4E4F4C',
    line: 'rgba(20, 21, 23, 0.14)',
    borderOuter: 'rgba(20, 21, 23, 0.36)',
    chip: '#E5E5E0',
    signal: '#FFFA00',
    onSignal: '#141517',
    onDanger: '#FFFFFF',
    trace: '#141517',
    triStrip: calibrationColors,
    cmdBg: '#131518',
    cmdFg: '#F2F2EC',
    cmdMuted: '#989EA6',
    danger: '#D9381E',
    ownerRail: '#655387',
    green: '#167A5C',
    greenSoft: 'rgba(22, 122, 92, 0.13)',
    amber: '#D98200',
    amberSoft: 'rgba(217, 130, 0, 0.14)',
    terracotta: '#D9381E',
    blue: '#24849B',
    tabActiveBg: '#141517',
    tabActiveFg: '#F7F7F2',
    catCycle: '#35667F',
    catDdl: '#C93D24',
    catFixed: '#655387',
    catHabit: '#23765D',
    catErrand: '#9B7710',
    calA: '#FF00F0',
    calB: '#FFFA00',
    calC: '#00FFA2',
  },
  night: {
    paper: '#121417',
    panel: '#1C1F25',
    surfaceAlt: '#272B33',
    recess: '#0D0F12',
    elevated: '#272B33',
    ink: '#F0F0EB',
    muted: '#A0A6B0',
    line: 'rgba(255, 255, 255, 0.08)',
    borderOuter: 'rgba(255, 255, 255, 0.17)',
    chip: '#272B33',
    signal: '#FFFA00',
    onSignal: '#141517',
    onDanger: '#141517',
    trace: '#FFFA00',
    triStrip: calibrationColors,
    cmdBg: '#0A0B0E',
    cmdFg: '#F3F3EE',
    cmdMuted: '#8E95A0',
    danger: '#F2573B',
    ownerRail: '#A08EC4',
    green: '#5BD4AA',
    greenSoft: 'rgba(91, 212, 170, 0.15)',
    amber: '#F0B429',
    amberSoft: 'rgba(240, 180, 41, 0.16)',
    terracotta: '#F2573B',
    blue: '#58C2D9',
    tabActiveBg: '#EEEEEA',
    tabActiveFg: '#121417',
    catCycle: '#66A0BC',
    catDdl: '#F06247',
    catFixed: '#A08EC4',
    catHabit: '#52BA96',
    catErrand: '#DFB745',
    calA: '#FF00F0',
    calB: '#FFFA00',
    calC: '#00FFA2',
  },
};

export const colors = {
  ...themes.day,
  card: themes.day.panel,
  red: themes.day.danger,
};
