import type { ReactNode } from 'react';
import { Platform, Text, View, type StyleProp, type ViewStyle } from 'react-native';

export type SlotgridIconName =
  | 'logo'
  | 'trip'
  | 'slots'
  | 'plan'
  | 'setup'
  | 'sun'
  | 'moon'
  | 'bolt'
  | 'map'
  | 'pin'
  | 'route'
  | 'clock'
  | 'walk'
  | 'bike'
  | 'alert'
  | 'check'
  | 'sync'
  | 'arrow'
  | 'expand'
  | 'sound';

const nativeGlyphs: Record<SlotgridIconName, string> = {
  logo: '◆', trip: '➤', slots: '▦', plan: '◇', setup: '⚙', sun: '☀', moon: '☾',
  bolt: 'ϟ', map: '▧', pin: '⊕', route: '⇢', clock: '◷', walk: '步', bike: '骑',
  alert: '!', check: '✓', sync: '↻', arrow: '→', expand: '⤢', sound: '♪',
};

const glyphs: Record<SlotgridIconName, { base: ReactNode; core: ReactNode }> = {
  logo: {
    base: <path d="M3 2.5h13.4L21 7.1v14.4H7.1L3 17.4V2.5Zm2.4 2.4v11.5L8 18.1h10.6V8.1l-3.2-3.2H5.4Z" fillRule="evenodd" />,
    core: <><polygon points="12,5.7 18.3,12 12,18.3 5.7,12" /><polygon points="12,9 15,12 12,15 9,12" fill="#131518" /></>,
  },
  trip: {
    base: <path d="M3 3h8v2.3H5.3V12H3V3Zm18 18h-8v-2.3h5.7V12H21v9Z" />,
    core: <path d="m6 18 4.7-12 3.2 4.6 4.2 2.5L6 18Zm4.8-7.7-2 5 5.1-1.9-2.2-1.3-.9-1.8Z" fillRule="evenodd" />,
  },
  slots: {
    base: <><path d="M3 3h11l2 2v5H3V3Zm0 9h8v9H3v-9Z" /><rect x="17.2" y="3" width="3.8" height="7" opacity=".58" /></>,
    core: <path d="M13 12h8v6.8L18.7 21H13v-9Z" />,
  },
  plan: {
    base: <path d="M3 4h5v2.3H5.3V9H3V4Zm13 0h5v5h-2.3V6.3H16V4ZM3 15h2.3v2.7H8V20H3v-5Zm15.7 0H21v5h-5v-2.3h2.7V15Z" />,
    core: <><polygon points="12,5 19,12 12,19 5,12" /><rect x="10.3" y="10.3" width="3.4" height="3.4" fill="#FFFFFF" /></>,
  },
  setup: {
    base: <path d="M7.5 7.5h7l2 2v7h-7l-2-2v-7Zm2.4 2.4v4.2h4.2V9.9H9.9Z" fillRule="evenodd" />,
    core: <path d="M11 2h2v3h-2V2Zm0 17h2v3h-2v-3ZM2 11h3v2H2v-2Zm17 0h3v2h-3v-2ZM5.4 4 8 6.6 6.6 8 4 5.4 5.4 4Zm13.2 13.2 2.6 2.6-1.4 1.4-2.6-2.6 1.4-1.4Zm.2-13.2 1.4 1.4-2.6 2.6-1.4-1.4L18.8 4Z" />,
  },
  sun: {
    base: <path d="M11 2h2v3h-2V2Zm0 17h2v3h-2v-3ZM2 11h3v2H2v-2Zm17 0h3v2h-3v-2Z" />,
    core: <polygon points="12,6.5 17.5,12 12,17.5 6.5,12" />,
  },
  moon: {
    base: <polygon points="18,4 20,6 18,8 16,6" />,
    core: <path d="M14.8 3.4a8.6 8.6 0 1 0 5.7 14 6.8 6.8 0 0 1-5.7-14Z" />,
  },
  bolt: {
    base: <><polygon points="12,1.8 22.2,12 12,22.2 1.8,12" /><path d="M10.6 8.6h3l-1.7 3.1h2.5l-4.7 3.8 1.3-3.1H8.7l1.9-3.8Z" fill="#131518" /></>,
    core: <path d="m13.8 5.8-6 8h3.6l-.8 4.4 5.8-7.3h-3.7l1.1-5.1Z" />,
  },
  map: {
    base: <><polygon points="12,3 21.5,8 12,13 2.5,8" /><polygon points="2.5,10.5 11.2,15 11.2,21 2.5,16.5" opacity=".58" /><polygon points="21.5,10.5 12.8,15 12.8,21 21.5,16.5" opacity=".82" /></>,
    core: <polygon points="12,5.5 16.5,8 12,10.5 7.5,8" fill="#FFFFFF" />,
  },
  pin: {
    base: <path d="m12 2 7.5 7.5L12 22 4.5 9.5 12 2Zm0 4.8L9.3 9.5 12 12.2l2.7-2.7L12 6.8Z" fillRule="evenodd" />,
    core: <><rect x="10.8" y="9" width="2.4" height="7" /><rect x="8.5" y="11.3" width="7" height="2.4" /></>,
  },
  route: {
    base: <><rect x="3" y="3" width="6" height="6" /><rect x="15" y="15" width="6" height="6" /><path d="M6 10h2v4H6v-4Zm10 0h2v4h-2v-4Zm-5 2 1 1-2 2-1-1 2-2Zm2-2 1 1-2 2-1-1 2-2Zm-1-3h2v4h-2V9Z" /></>,
    core: <><rect x="4.8" y="4.8" width="2.4" height="2.4" fill="#FFFFFF" /><rect x="16.8" y="16.8" width="2.4" height="2.4" fill="#FFFFFF" /><path d="M8 5.5h7v2H8v-2Zm7 1h2v9h-2v-9ZM9 14h6v2H9v-2Z" /></>,
  },
  clock: {
    base: <path d="M12 2.5A9.5 9.5 0 1 0 21.5 12h-2.4A7.1 7.1 0 1 1 12 4.9V2.5Z" />,
    core: <path d="M11 6.5h2.2v5.4l3.8 2.2-1.1 1.9-5-2.8V6.5Z" />,
  },
  walk: {
    base: <><CircleMark cx={14.5} cy={4.8} r={2.5} /><path d="m11.8 8.2 3.8 1.2 2.2 3.8h2.6v2.2h-4l-2.1-3.6-1.9 3.1 3 2.5 1.2 4.6h-2.4L13.1 18l-3.8-3.2 2.5-4.3-2.4 2.4H6.2v-2.2h2.3l3.3-2.5Z" /></>,
    core: <path d="m11.5 8.7 4.4 1.4 2.3 3.1H21v1.6h-3.7l-2.1-2.8-2.4 3.4 3.1 2.3.7 3.3H15l-.8-2.2-4.1-3.1 2.4-4.8-2.2 2.1H6v-1.6h3.7l3-2.5Z" />,
  },
  bike: {
    base: <><path d="M5 5h4v2H5V5Zm9 1h3v2h-3V6Z" /><path d="m12 7 3 0 2 4h-2l-1-2h-2l2 4h-2l-2-4h-2V7h4Zm-1 8 2 1-1.8 3H9l2-4Z" /></>,
    core: <><path d="m8 8 2 5-2 1-2.4-5.2L8 8Zm4 1 1.6-2.2 1.2 1-1.7 2.4L12 9Zm-1 3 3 .1 3 3.9h-2l-2-2.5-2-.1v-1.4Z" /><CircleMark cx={6.5} cy={17.5} r={4} hollow /><CircleMark cx={17.5} cy={17.5} r={4} hollow /></>,
  },
  alert: {
    base: <polygon points="12,2 22,12 12,22 2,12" />,
    core: <><rect x="10.9" y="7" width="2.2" height="7" fill="#FFFFFF" /><rect x="10.9" y="15.5" width="2.2" height="2.2" fill="#FFFFFF" /></>,
  },
  check: {
    base: <><path d="m3.5 12.4 2-2 4 4 8.8-8.8 2.2 2.2-11 11-6-6.4Z" /><path d="m5 12.5 1.2-1.2 3.1 3.1-.9 1.4L5 12.5Z" fill="#FFFFFF" /></>,
    core: <path d="m3.3 12.2 2.1-2.1 4.2 4.2 9-9 2.1 2.1L9.6 18.5l-6.3-6.3Z" />,
  },
  sync: {
    base: <path d="M12 3a9 9 0 0 1 8.5 6h-2.6A6.5 6.5 0 0 0 6.5 7.4L9 10H3V4l2.2 2.2A9 9 0 0 1 12 3Zm0 18a9 9 0 0 1-8.5-6h2.6a6.5 6.5 0 0 0 11.4 1.6L15 14h6v6l-2.2-2.2A9 9 0 0 1 12 21Z" />,
    core: <path d="M12 4.8a7.2 7.2 0 0 1 6.2 3.6H15l3.8 3.8 3.8-3.8h-2a9.4 9.4 0 0 0-16.5-1L6 9a7.2 7.2 0 0 1 6-4.2ZM3 15.5h2a9.4 9.4 0 0 0 16.5 1l-1.9-1.6a7.2 7.2 0 0 1-13.3-.4H9L5 10.7l-4 3.8h2Z" />,
  },
  arrow: {
    base: <path d="M3 10.6h12.6l-4.2-4.2h3.4L21 12l-6.2 5.6h-3.4l4.2-4.2H3v-2.8Z" />,
    core: <path d="M3 11h13l-4.4-4.4h2L20 12l-6.4 5.4h-2L16 13H3v-2Z" />,
  },
  expand: {
    base: <path d="M3 3h6.5v2.3H5.3v4.2H3V3Zm11.5 0H21v6.5h-2.3V5.3h-4.2V3ZM3 14.5h2.3v4.2h4.2V21H3v-6.5Zm15.7 0H21V21h-6.5v-2.3h4.2v-4.2Z" />,
    core: <><rect x="4.8" y="4.8" width="2" height="2" fill="#FFFFFF" /><rect x="17.2" y="4.8" width="2" height="2" fill="#FFFFFF" /><rect x="4.8" y="17.2" width="2" height="2" fill="#FFFFFF" /><rect x="17.2" y="17.2" width="2" height="2" fill="#FFFFFF" /></>,
  },
  sound: {
    base: <path d="M3 9h4.5L13 4.5v15L7.5 15H3V9Z" />,
    core: <><rect x="15.5" y="8.5" width="2.2" height="7" /><rect x="19.1" y="6" width="2.2" height="12" /></>,
  },
};

function CircleMark({ cx, cy, r, hollow = false }: { cx: number; cy: number; r: number; hollow?: boolean }) {
  if (hollow) {
    return <><circle cx={cx} cy={cy} r={r - 0.6} fill="none" stroke="currentColor" strokeWidth="1.2" /><rect x={cx - 0.6} y={cy - 0.6} width="1.2" height="1.2" /></>;
  }
  return <rect x={cx - 1.6} y={cy - 1.6} width="3.2" height="3.2" transform={'rotate(45 ' + cx + ' ' + cy + ')'} />;
}

export type SlotgridIconProps = {
  name: SlotgridIconName;
  size?: number;
  color?: string;
  secondaryColor?: string;
  style?: StyleProp<ViewStyle>;
  accessibilityLabel?: string;
};

export function SlotgridIcon({
  name,
  size = 20,
  color = '#141517',
  secondaryColor = '#FFFFFF',
  style,
  accessibilityLabel,
}: SlotgridIconProps) {
  if (Platform.OS !== 'web') {
    return <View style={[{ width: size, height: size }, style]} accessibilityLabel={accessibilityLabel}>
      <Text allowFontScaling={false} style={{ color, fontSize: size * 0.85, lineHeight: size, textAlign: 'center' }}>
        {nativeGlyphs[name]}
      </Text>
    </View>;
  }
  const icon = glyphs[name];
  return <View style={style} accessibilityLabel={accessibilityLabel} accessibilityRole={accessibilityLabel ? 'image' : undefined}>
    <svg width={size} height={size} viewBox="0 0 24 24" color={color}>
    <g fill={color} fillRule="evenodd">{icon.base}</g>
    <g fill={color} fillRule="evenodd">{icon.core}</g>
    {name === 'logo' ? <path d="M12 9.4 14.6 12 12 14.6 9.4 12Z" fill={secondaryColor} /> : null}
    </svg>
  </View>;
}

const code39Patterns: Record<string, string> = {
  '0': 'nnnwwnwnn', '1': 'wnnwnnnnw', '2': 'nnwwnnnnw', '3': 'wnwwnnnnn',
  '4': 'nnnwwnnnw', '5': 'wnnwwnnnn', '6': 'nnwwwnnnn', '7': 'nnnwnnwnw',
  '8': 'wnnwnnwnn', '9': 'nnwwnnwnn', A: 'wnnnnwnnw', B: 'nnwnnwnnw',
  C: 'wnwnnwnnn', D: 'nnnnwwnnw', E: 'wnnnwwnnn', F: 'nnwnwwnnn',
  G: 'nnnnnwwnw', H: 'wnnnnwwnn', I: 'nnwnnwwnn', J: 'nnnnwwwnn',
  K: 'wnnnnnnww', L: 'nnwnnnnww', M: 'wnwnnnnwn', N: 'nnnnwnnww',
  O: 'wnnnwnnwn', P: 'nnwnwnnwn', Q: 'nnnnnnwww', R: 'wnnnnnwwn',
  S: 'nnwnnnwwn', T: 'nnnnwnwwn', U: 'wwnnnnnnw', V: 'nwwnnnnnw',
  W: 'wwwnnnnnn', X: 'nwnnwnnnw', Y: 'wwnnwnnnn', Z: 'nwwnwnnnn',
  '-': 'nwnnnnwnw', '.': 'wwnnnnwnn', ' ': 'nwwnnnwnn', '$': 'nwnwnwnnn',
  '/': 'nwnwnnnwn', '+': 'nwnnnwnwn', '%': 'nnnwnwnwn', '*': 'nwnnwnwnn',
};

export type Code39BarcodeProps = {
  value: string;
  width?: number;
  height?: number;
  foreground?: string;
  background?: string;
  style?: StyleProp<ViewStyle>;
};

export function Code39Barcode({
  value,
  width = 240,
  height = 68,
  foreground = '#141517',
  background,
  style,
}: Code39BarcodeProps) {
  const payload = value.trim().toUpperCase();
  if (!payload || Array.from(payload).some((character) => !code39Patterns[character] || character === '*')) return null;

  const code = '*' + payload + '*';
  let cursor = 10;
  const bars: { x: number; width: number }[] = [];
  Array.from(code).forEach((character, characterIndex) => {
    const pattern = code39Patterns[character];
    Array.from(pattern).forEach((module, moduleIndex) => {
      const moduleWidth = module === 'w' ? 3 : 1;
      if (moduleIndex % 2 === 0) bars.push({ x: cursor, width: moduleWidth });
      cursor += moduleWidth;
    });
    cursor += 1;
    if (characterIndex < code.length - 1) cursor += 1;
  });
  cursor += 9;

  return <View style={[{ width, height, backgroundColor: background }, style]}
    accessibilityRole="image" accessibilityLabel={'Code 39 barcode for ' + payload}>
    {bars.map((bar) => <View key={bar.x} style={{
      position: 'absolute', left: width * bar.x / cursor, width: width * bar.width / cursor,
      height, backgroundColor: foreground,
    }} />)}
  </View>;
}
