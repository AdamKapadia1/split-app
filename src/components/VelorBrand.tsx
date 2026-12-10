import { StyleSheet, Text, View } from 'react-native';

import { VelorLogo } from '@/components/VelorLogo';
import { APP_TAGLINE } from '@/constants/brand';
import { luxury } from '@/constants/theme';

type VelorBrandProps = {
  variant?: 'hero' | 'header' | 'watermark';
  /** Overrides the watermark opacity. Header and hero ignore this. */
  opacity?: number;
};

export function VelorBrand({ variant = 'hero', opacity }: VelorBrandProps) {
  if (variant === 'header') {
    return <VelorLogo size="sm" />;
  }

  if (variant === 'watermark') {
    return (
      <View style={[styles.watermark, opacity != null ? { opacity } : null]}>
        <VelorLogo size="sm" />
      </View>
    );
  }

  return (
    <View style={styles.hero}>
      <VelorLogo size="md" />
      <View style={styles.rule} />
      <Text style={styles.tagline}>{APP_TAGLINE}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  hero: { alignItems: 'center' },
  watermark: { opacity: 0.3 },
  rule: {
    width: 32,
    height: 1,
    marginTop: 14,
    backgroundColor: '#FFFFFF',
    opacity: 0.2,
  },
  tagline: {
    marginTop: 12,
    fontSize: 13,
    lineHeight: 18,
    color: luxury.textMuted,
    textAlign: 'center',
  },
});
