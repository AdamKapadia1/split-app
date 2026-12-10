import { BlurView } from 'expo-blur';
import { Tabs } from 'expo-router';
import { Platform, StyleSheet, View } from 'react-native';

import { TabGlyph } from '@/components/TabGlyph';
import { velor } from '@/theme/velorVisuals';
import { hapticSelection } from '@/utils/haptics';

function TabBarBackdrop() {
  return (
    <View style={styles.backdrop}>
      {Platform.OS === 'ios' ? (
        <>
          <BlurView intensity={60} tint="dark" style={StyleSheet.absoluteFill} />
          <View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.scrim]} />
        </>
      ) : (
        <View style={[StyleSheet.absoluteFill, styles.fallback]} />
      )}
      <View style={styles.hairline} />
    </View>
  );
}

function ScanTabIcon({ focused }: { focused: boolean }) {
  return (
    <View style={[styles.scanPill, focused ? styles.scanPillActive : null]}>
      <TabGlyph focused={focused} name="scan" size={18} />
    </View>
  );
}

export default function TabLayout() {
  return (
    <Tabs
      screenListeners={{
        tabPress: () => {
          try {
            hapticSelection();
          } catch {
            // Simulators and devices without a haptic engine.
          }
        },
      }}
      screenOptions={{
        headerShown: false,
        tabBarHideOnKeyboard: true,
        tabBarBackground: () => <TabBarBackdrop />,
        tabBarStyle: {
          backgroundColor: 'transparent',
          borderTopWidth: 0,
          elevation: 0,
          shadowOpacity: 0,
          paddingTop: 6,
        },
        tabBarActiveTintColor: velor.ink,
        tabBarInactiveTintColor: velor.inactive,
        tabBarItemStyle: {
          paddingTop: 4,
          justifyContent: 'center',
        },
        tabBarLabelStyle: {
          fontSize: 11,
          fontWeight: '600',
          letterSpacing: 0.2,
          marginTop: 2,
        },
      }}
    >
      <Tabs.Screen
        name="index"
        options={{
          title: 'Home',
          tabBarIcon: ({ focused }) => <TabGlyph focused={focused} name="home" />,
        }}
      />
      <Tabs.Screen
        name="groups"
        options={{
          title: 'Groups',
          tabBarIcon: ({ focused }) => <TabGlyph focused={focused} name="groups" />,
        }}
      />
      <Tabs.Screen
        name="history"
        options={{
          title: 'History',
          tabBarIcon: ({ focused }) => <TabGlyph focused={focused} name="history" />,
        }}
      />
      <Tabs.Screen
        name="scan"
        options={{
          title: 'Scan',
          tabBarIcon: ({ focused }) => <ScanTabIcon focused={focused} />,
        }}
      />
      <Tabs.Screen name="scanner" options={{ href: null }} />
    </Tabs>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    overflow: 'hidden',
  },
  scrim: {
    backgroundColor: velor.tabScrim,
  },
  fallback: {
    backgroundColor: 'rgba(11, 11, 18, 0.94)',
  },
  hairline: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    height: 1,
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
  },
  scanPill: {
    minWidth: 44,
    height: 28,
    paddingHorizontal: 10,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(124, 140, 255, 0.15)',
    borderWidth: 1,
    borderColor: 'rgba(142, 158, 255, 0.45)',
  },
  scanPillActive: {
    backgroundColor: 'rgba(124, 140, 255, 0.32)',
  },
});
