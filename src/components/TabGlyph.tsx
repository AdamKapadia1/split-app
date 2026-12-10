import { DuotoneIcon } from '@/components/DuotoneIcon';

export type TabGlyphName = 'home' | 'groups' | 'history' | 'scan';

const GLYPHS: Record<TabGlyphName, { fill: string; stroke: string }> = {
  home: {
    fill: 'M4.2 11.2 12 4.4l7.8 6.8V20H4.2v-8.8z',
    stroke: 'M4 11.4 12 4.4l8 7V20H4v-8.6zM10.2 20v-4.8h3.6V20',
  },
  groups: {
    fill: 'M8.2 10.2a2.3 2.3 0 1 0 0-4.6 2.3 2.3 0 0 0 0 4.6zM15.6 11a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM4.4 18.2v-1.1c0-1.8 2-3.2 4.4-3.2s4.4 1.4 4.4 3.2v1.1H4.4zM12.2 18.2v-.8c0-1.15.7-2.15 1.8-2.75 1.2.35 2.6 1.2 2.6 2.55v1H12.2z',
    stroke: 'M8.2 10.2a2.3 2.3 0 1 0 0-4.6 2.3 2.3 0 0 0 0 4.6zM15.6 11a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM4.6 18.2v-1.1c0-1.7 1.8-3 4.2-3s4.2 1.3 4.2 3v1.1M12.4 18.2v-.8c0-1.1.65-2.05 1.7-2.65',
  },
  history: {
    fill: 'M7 4.5h7.2l3.3 3.3V19a1.2 1.2 0 0 1-1.2 1.2H7A1.2 1.2 0 0 1 5.8 19V5.7A1.2 1.2 0 0 1 7 4.5z',
    stroke: 'M7 4.8h6.8L17.2 8.2V19a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V5.8a1 1 0 0 1 1-1zM13.6 4.8V8.4h3.6M8.2 12h6.2M8.2 15.2h6.2M8.2 18.2h3.6',
  },
  scan: {
    fill: 'M8.2 9.2h7.6v6.4H8.2z',
    stroke: 'M8 5.2H6.2A1.2 1.2 0 0 0 5 6.4V8.2M16 5.2h1.8A1.2 1.2 0 0 1 19 6.4V8.2M8 18.8H6.2A1.2 1.2 0 0 1 5 17.6V15.8M16 18.8h1.8a1.2 1.2 0 0 0 1.2-1.2V15.8M9 12h6',
  },
};

const ACTIVE = '#8B7CFF';
const INACTIVE = '#7C859B';

export function TabGlyph({ name, focused, size = 22 }: { name: TabGlyphName; focused: boolean; size?: number }) {
  const glyph = GLYPHS[name];
  const color = focused ? ACTIVE : INACTIVE;
  return (
    <DuotoneIcon
      fill={color}
      fillOpacity={focused ? 0.25 : 0}
      fillPath={glyph.fill}
      size={size}
      stroke={color}
      strokePath={glyph.stroke}
    />
  );
}
