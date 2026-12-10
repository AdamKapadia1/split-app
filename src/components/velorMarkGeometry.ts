/** Shared Velor "V" geometry. viewBox 0 0 120 110. */

export const VELOR_MARK_VIEWBOX = { width: 120, height: 110 } as const;

export const VELOR_MARK_CLIP =
  'M 16 10 H 31 Q 35.5 10 37.6 14 L 58.2 55.8 Q 60 59.4 61.8 55.8 L 82.4 14 Q 84.5 10 89 10 H 104 Q 111.6 10 108.2 16.4 L 69.6 88 Q 60 105.8 50.4 88 L 11.8 16.4 Q 8.4 10 16 10 Z';

export const VELOR_MARK_CREASE = 'M 58 55 L 44 84 L 56 96 L 68 62 Z';

export const VELOR_MARK_RIGHT_ARM = 'M 82.4 8 H 116 V 108 H 46 L 48.2 83 L 60 58.5 Z';

export const VELOR_LEFT_GRADIENT = {
  x1: 18,
  y1: 10,
  x2: 62,
  y2: 96,
  stops: [
    { offset: '0%', color: '#D946EF' },
    { offset: '45%', color: '#9333EA' },
    { offset: '100%', color: '#5B4BFF' },
  ],
} as const;

export const VELOR_RIGHT_GRADIENT = {
  x1: 102,
  y1: 10,
  x2: 54,
  y2: 96,
  stops: [
    { offset: '0%', color: '#22D3EE' },
    { offset: '38%', color: '#38BDF8' },
    { offset: '75%', color: '#4F46E5' },
    { offset: '100%', color: '#5B4BFF' },
  ],
} as const;

export const VELOR_CREASE_GRADIENT = {
  x1: 62,
  y1: 58,
  x2: 46,
  y2: 74,
  stops: [
    { offset: '0%', color: '#1E1B4B', opacity: 0.42 },
    { offset: '100%', color: '#1E1B4B', opacity: 0 },
  ],
} as const;

export const VELOR_MARK_ASPECT = VELOR_MARK_VIEWBOX.width / VELOR_MARK_VIEWBOX.height;
