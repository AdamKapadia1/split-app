import { LinearGradient } from 'expo-linear-gradient';
import { type ReactNode } from 'react';
import { StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';

import { heroFill, heroSheen, toneWash, type VelorTone } from '@/theme/velorVisuals';

type BrushedHeroCardProps = {
  children: ReactNode;
  tone?: VelorTone;
  style?: StyleProp<ViewStyle>;
  contentStyle?: StyleProp<ViewStyle>;
  radius?: number;
};

export function BrushedHeroCard({
  children,
  tone = 'none',
  style,
  contentStyle,
  radius = 24,
}: BrushedHeroCardProps) {
  const innerRadius = Math.max(radius - 1, 0);

  return (
    <View style={[styles.shell, { borderRadius: radius }, style]}>
      <LinearGradient
        colors={heroFill}
        start={{ x: 0, y: 0 }}
        end={{ x: 1, y: 1 }}
        style={[styles.fill, { borderRadius: innerRadius }]}
      >
        <LinearGradient
          pointerEvents="none"
          colors={['rgba(99, 102, 241, 0.08)', 'rgba(129, 140, 248, 0.06)', 'rgba(5, 6, 11, 0)']}
          locations={[0, 0.38, 1]}
          start={{ x: 0, y: 0 }}
          end={{ x: 0.85, y: 0.9 }}
          style={StyleSheet.absoluteFill}
        />
        <LinearGradient
          pointerEvents="none"
          colors={heroSheen}
          locations={[0, 0.46, 1]}
          start={{ x: 0, y: 0 }}
          end={{ x: 1, y: 1 }}
          style={StyleSheet.absoluteFill}
        />
        {tone !== 'none' ? (
          <LinearGradient
            pointerEvents="none"
            colors={[toneWash[tone], 'rgba(5, 6, 11, 0)']}
            start={{ x: 1, y: 0 }}
            end={{ x: 0.15, y: 0.85 }}
            style={StyleSheet.absoluteFill}
          />
        ) : null}
        <View style={contentStyle}>{children}</View>
      </LinearGradient>
    </View>
  );
}

const styles = StyleSheet.create({
  shell: {
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.09)',
    borderTopColor: 'rgba(255, 255, 255, 0.14)',
  },
  fill: {
    overflow: 'hidden',
  },
});
