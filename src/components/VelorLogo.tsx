import { createElement, useId, type ReactNode } from 'react';
import { Platform, StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import Svg, { ClipPath, Defs, G, LinearGradient, Path, RadialGradient, Rect, Stop } from 'react-native-svg';

import {
  VELOR_CREASE_GRADIENT,
  VELOR_LEFT_GRADIENT,
  VELOR_MARK_ASPECT,
  VELOR_MARK_CLIP,
  VELOR_MARK_CREASE,
  VELOR_MARK_RIGHT_ARM,
  VELOR_MARK_VIEWBOX,
  VELOR_RIGHT_GRADIENT,
} from '@/components/velorMarkGeometry';

const SPLASH_BACKGROUND = '#050711';

const SPLASH_GLOW_STOPS = [
  { offset: '0%', color: '#5B4CE6', opacity: 0.34 },
  { offset: '28%', color: '#4338CA', opacity: 0.22 },
  { offset: '58%', color: '#1E1B4B', opacity: 0.1 },
  { offset: '100%', color: '#050711', opacity: 0 },
] as const;

type VelorMarkProps = {
  /** Mark height in pixels. Width follows the 120×110 viewBox. */
  size?: number;
  /** Unique prefix so clip and gradient ids never collide between instances. */
  idPrefix?: string;
};

type VelorLogoSize = 'sm' | 'md' | 'lg' | 'splash';

type VelorLogoProps = {
  size?: VelorLogoSize;
  showWordmark?: boolean;
  style?: StyleProp<ViewStyle>;
};

const LOCKUP = {
  sm: { mark: 20, fontSize: 16, lineHeight: 20, letterSpacing: 1.6, fontWeight: '700', gap: 8 },
  md: { mark: 28, fontSize: 24, lineHeight: 28, letterSpacing: 2, fontWeight: '800', gap: 10 },
  lg: { mark: 44, fontSize: 38, lineHeight: 44, letterSpacing: 3, fontWeight: '800', gap: 14 },
  splash: { mark: 34, fontSize: 29, lineHeight: 34, letterSpacing: 2.2, fontWeight: '800', gap: 11 },
} as const;

function safeId(value: string) {
  const cleaned = value.replace(/[^a-zA-Z0-9_-]/g, '');
  return cleaned || 'velor';
}

type MarkGradient = {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly stops: readonly { readonly offset: string; readonly color: string; readonly opacity?: number }[];
};

/** react-native-svg's web adapter renders through WebShape, whose `tag` class field is missing at runtime, so every <Svg> throws. */
function dom(type: string, props: Record<string, unknown> | null, ...children: ReactNode[]) {
  return createElement(type, props, ...children);
}

function domGradient(id: string, gradient: MarkGradient) {
  return dom(
    'linearGradient',
    {
      id,
      x1: gradient.x1,
      y1: gradient.y1,
      x2: gradient.x2,
      y2: gradient.y2,
      gradientUnits: 'userSpaceOnUse',
    },
    ...gradient.stops.map((stop) =>
      dom('stop', {
        key: `${id}-${stop.offset}`,
        offset: stop.offset,
        stopColor: stop.color,
        ...(stop.opacity != null ? { stopOpacity: stop.opacity } : null),
      }),
    ),
  );
}

function WebVelorMark({ width, height, prefix }: { width: number; height: number; prefix: string }) {
  const clipId = `${prefix}-clip`;
  const leftId = `${prefix}-left`;
  const rightId = `${prefix}-right`;
  const creaseId = `${prefix}-crease`;
  return dom(
    'svg',
    {
      width,
      height,
      viewBox: `0 0 ${VELOR_MARK_VIEWBOX.width} ${VELOR_MARK_VIEWBOX.height}`,
      fill: 'none',
      'aria-hidden': true,
      style: { display: 'block' },
    },
    dom(
      'defs',
      null,
      dom('clipPath', { id: clipId }, dom('path', { d: VELOR_MARK_CLIP })),
      domGradient(leftId, VELOR_LEFT_GRADIENT),
      domGradient(rightId, VELOR_RIGHT_GRADIENT),
      domGradient(creaseId, VELOR_CREASE_GRADIENT),
    ),
    dom(
      'g',
      { clipPath: `url(#${clipId})` },
      dom('rect', {
        x: 0,
        y: 0,
        width: VELOR_MARK_VIEWBOX.width,
        height: VELOR_MARK_VIEWBOX.height,
        fill: `url(#${leftId})`,
      }),
      dom('path', { d: VELOR_MARK_CREASE, fill: `url(#${creaseId})` }),
      dom('path', { d: VELOR_MARK_RIGHT_ARM, fill: `url(#${rightId})` }),
    ),
  );
}

function NativeVelorMark({ width, height, prefix }: { width: number; height: number; prefix: string }) {
  const clipId = `${prefix}-clip`;
  const leftId = `${prefix}-left`;
  const rightId = `${prefix}-right`;
  const creaseId = `${prefix}-crease`;
  return (
    <Svg width={width} height={height} viewBox={`0 0 ${VELOR_MARK_VIEWBOX.width} ${VELOR_MARK_VIEWBOX.height}`}>
      <Defs>
        <ClipPath id={clipId}>
          <Path d={VELOR_MARK_CLIP} />
        </ClipPath>
        <LinearGradient
          id={leftId}
          x1={VELOR_LEFT_GRADIENT.x1}
          y1={VELOR_LEFT_GRADIENT.y1}
          x2={VELOR_LEFT_GRADIENT.x2}
          y2={VELOR_LEFT_GRADIENT.y2}
          gradientUnits="userSpaceOnUse"
        >
          {VELOR_LEFT_GRADIENT.stops.map((stop) => (
            <Stop key={stop.offset} offset={stop.offset} stopColor={stop.color} />
          ))}
        </LinearGradient>
        <LinearGradient
          id={rightId}
          x1={VELOR_RIGHT_GRADIENT.x1}
          y1={VELOR_RIGHT_GRADIENT.y1}
          x2={VELOR_RIGHT_GRADIENT.x2}
          y2={VELOR_RIGHT_GRADIENT.y2}
          gradientUnits="userSpaceOnUse"
        >
          {VELOR_RIGHT_GRADIENT.stops.map((stop) => (
            <Stop key={stop.offset} offset={stop.offset} stopColor={stop.color} />
          ))}
        </LinearGradient>
        <LinearGradient
          id={creaseId}
          x1={VELOR_CREASE_GRADIENT.x1}
          y1={VELOR_CREASE_GRADIENT.y1}
          x2={VELOR_CREASE_GRADIENT.x2}
          y2={VELOR_CREASE_GRADIENT.y2}
          gradientUnits="userSpaceOnUse"
        >
          {VELOR_CREASE_GRADIENT.stops.map((stop) => (
            <Stop key={stop.offset} offset={stop.offset} stopColor={stop.color} stopOpacity={stop.opacity} />
          ))}
        </LinearGradient>
      </Defs>
      <G clipPath={`url(#${clipId})`}>
        <Rect x="0" y="0" width={VELOR_MARK_VIEWBOX.width} height={VELOR_MARK_VIEWBOX.height} fill={`url(#${leftId})`} />
        <Path d={VELOR_MARK_CREASE} fill={`url(#${creaseId})`} />
        <Path d={VELOR_MARK_RIGHT_ARM} fill={`url(#${rightId})`} />
      </G>
    </Svg>
  );
}

export function VelorMark({ size = LOCKUP.md.mark, idPrefix }: VelorMarkProps) {
  const reactId = useId();
  const prefix = safeId(idPrefix ?? `velor${reactId}`);
  const height = size;
  const width = size * VELOR_MARK_ASPECT;

  return (
    <View style={{ width, height }}>
      {Platform.OS === 'web' ? (
        <WebVelorMark height={height} prefix={prefix} width={width} />
      ) : (
        <NativeVelorMark height={height} prefix={prefix} width={width} />
      )}
    </View>
  );
}

export function VelorLogo({ size = 'md', showWordmark = true, style }: VelorLogoProps) {
  const spec = LOCKUP[size];
  return (
    <View
      accessibilityLabel="Velor"
      accessibilityRole="image"
      accessible
      style={[styles.lockup, { gap: spec.gap }, style]}
    >
      <VelorMark size={spec.mark} />
      {showWordmark ? (
        <Text
          allowFontScaling={false}
          style={[
            styles.word,
            {
              color: '#FFFFFF',
              fontSize: spec.fontSize,
              lineHeight: spec.lineHeight,
              letterSpacing: spec.letterSpacing,
              fontWeight: spec.fontWeight,
              paddingRight: spec.letterSpacing,
            },
          ]}
        >
          VELOR
        </Text>
      ) : null}
    </View>
  );
}

function glowStops(id: string) {
  return SPLASH_GLOW_STOPS.map((stop) =>
    dom('stop', {
      key: `${id}-${stop.offset}`,
      offset: stop.offset,
      stopColor: stop.color,
      stopOpacity: stop.opacity,
    }),
  );
}

function WebSplashGlow({ gradientId }: { gradientId: string }) {
  return dom(
    'svg',
    {
      width: '100%',
      height: '100%',
      preserveAspectRatio: 'none',
      'aria-hidden': true,
      style: { display: 'block', width: '100%', height: '100%' },
    },
    dom(
      'defs',
      null,
      dom(
        'radialGradient',
        {
          id: gradientId,
          cx: '50%',
          cy: '50%',
          rx: '78%',
          ry: '46%',
          gradientUnits: 'objectBoundingBox',
        },
        ...glowStops(gradientId),
      ),
    ),
    dom('rect', { width: '100%', height: '100%', fill: `url(#${gradientId})` }),
  );
}

function NativeSplashGlow({ gradientId }: { gradientId: string }) {
  return (
    <Svg width="100%" height="100%" pointerEvents="none" style={StyleSheet.absoluteFill}>
      <Defs>
        <RadialGradient id={gradientId} cx="50%" cy="50%" rx="78%" ry="46%">
          {SPLASH_GLOW_STOPS.map((stop) => (
            <Stop key={stop.offset} offset={stop.offset} stopColor={stop.color} stopOpacity={stop.opacity} />
          ))}
        </RadialGradient>
      </Defs>
      <Rect x="0" y="0" width="100%" height="100%" fill={`url(#${gradientId})`} />
    </Svg>
  );
}

/** Full-screen midnight splash. Matches the native launch background. */
export function VelorSplash() {
  return (
    <View style={styles.splash}>
      <BrandAmbientGlow />
      <VelorLogo size="splash" />
    </View>
  );
}

export function BrandAmbientGlow() {
  const gradientId = safeId(`splash${useId()}`);
  return (
    <View pointerEvents="none" style={styles.glow}>
      {Platform.OS === 'web' ? <WebSplashGlow gradientId={gradientId} /> : <NativeSplashGlow gradientId={gradientId} />}
    </View>
  );
}

const styles = StyleSheet.create({
  lockup: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  word: {
    includeFontPadding: false,
    fontFamily: Platform.select({ web: 'system-ui, -apple-system, "Segoe UI", sans-serif', default: undefined }),
  },
  glow: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  splash: {
    flex: 1,
    width: '100%',
    height: '100%',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: SPLASH_BACKGROUND,
    overflow: 'hidden',
  },
});
