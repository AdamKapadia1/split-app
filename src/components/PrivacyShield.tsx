import { useEffect, useState } from 'react';
import { AppState, StyleSheet, View } from 'react-native';

import { VelorSplash } from '@/components/VelorLogo';

export function PrivacyShield() {
  const [covered, setCovered] = useState(AppState.currentState === 'inactive' || AppState.currentState === 'background');

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      setCovered(state === 'inactive' || state === 'background');
    });
    return () => subscription.remove();
  }, []);

  if (!covered) return null;

  return (
    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={styles.shield}>
      <VelorSplash />
    </View>
  );
}

const styles = StyleSheet.create({
  shield: {
    ...StyleSheet.absoluteFill,
    zIndex: 1000,
    elevation: 1000,
  },
});
