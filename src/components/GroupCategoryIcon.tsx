import { StyleSheet, View } from 'react-native';

import { DuotoneIcon } from '@/components/DuotoneIcon';
import { resolveGroupCategory } from '@/utils/groupCategory';

type GroupCategoryIconProps = {
  name: string;
  iconKey?: string;
  seed?: string;
  size?: number;
};

function tint(hex: string, alpha: number) {
  const value = hex.replace('#', '');
  const red = Number.parseInt(value.slice(0, 2), 16);
  const green = Number.parseInt(value.slice(2, 4), 16);
  const blue = Number.parseInt(value.slice(4, 6), 16);
  return `rgba(${red}, ${green}, ${blue}, ${alpha})`;
}

export function GroupCategoryIcon({ name, iconKey, seed, size = 46 }: GroupCategoryIconProps) {
  const category = resolveGroupCategory(name, seed || name, iconKey);
  const radius = Math.round((size * 14) / 46);

  return (
    <View
      accessibilityLabel={`${category.key} icon`}
      style={[
        styles.tile,
        {
          width: size,
          height: size,
          borderRadius: radius,
          borderColor: tint(category.bright, 0.22),
        },
      ]}
    >
      <View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: tint(category.accent, 0.11) }]} />
      <DuotoneIcon
        fill={category.accent}
        fillPath={category.glyph.fill}
        size={Math.round((size * 22) / 46)}
        stroke={category.bright}
        strokePath={category.glyph.stroke}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  tile: {
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
    borderWidth: 1,
    backgroundColor: '#131726',
  },
});
