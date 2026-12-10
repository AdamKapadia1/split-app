import { createElement, type ReactNode } from 'react';
import { Platform } from 'react-native';
import Svg, { Path } from 'react-native-svg';

type DuotoneIconProps = {
  size?: number;
  fill: string;
  stroke: string;
  fillOpacity?: number;
  strokeWidth?: number;
  fillPath: string;
  strokePath: string;
};

function dom(type: string, props: Record<string, unknown> | null, ...children: ReactNode[]) {
  return createElement(type, props, ...children);
}

/** Web uses a DOM svg. react-native-svg's WebShape throws because its tag field is missing. */
export function DuotoneIcon({
  size = 24,
  fill,
  stroke,
  fillOpacity = 0.24,
  strokeWidth = 1.85,
  fillPath,
  strokePath,
}: DuotoneIconProps) {
  if (Platform.OS === 'web') {
    return dom(
      'svg',
      {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        'aria-hidden': true,
        style: { display: 'block' },
      },
      dom('path', { d: fillPath, fill, fillOpacity }),
      dom('path', {
        d: strokePath,
        fill: 'none',
        stroke,
        strokeWidth,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      }),
    );
  }

  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Path d={fillPath} fill={fill} fillOpacity={fillOpacity} />
      <Path
        d={strokePath}
        fill="none"
        stroke={stroke}
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
}
