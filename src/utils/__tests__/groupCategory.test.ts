import { resolveGroupCategory } from '../groupCategory';

const tests: { name: string; run: () => void }[] = [];

function it(name: string, run: () => void) {
  tests.push({ name, run });
}

function assertEqual(actual: unknown, expected: unknown) {
  if (actual !== expected) throw new Error(`expected ${String(expected)} but received ${String(actual)}`);
}

it('matches the four everyday group names', () => {
  assertEqual(resolveGroupCategory('Chippy').key, 'takeaway');
  assertEqual(resolveGroupCategory('Dinner').key, 'dining');
  assertEqual(resolveGroupCategory('Manchester').key, 'travel');
  assertEqual(resolveGroupCategory('Coffee').key, 'coffee');
});

it('does not treat barcelona as a bar', () => {
  assertEqual(resolveGroupCategory('Barcelona').key, 'travel');
});

it('uses a plane for holidays and a skyline for cities', () => {
  assertEqual(resolveGroupCategory('Holiday').glyph, resolveGroupCategory('Ibiza flight').glyph);
  if (resolveGroupCategory('Manchester').glyph === resolveGroupCategory('Holiday').glyph) {
    throw new Error('city and holiday glyphs should differ');
  }
});

it('varies the general accent by seed', () => {
  const first = resolveGroupCategory('Notes', 'a');
  const second = resolveGroupCategory('Notes', 'b');
  assertEqual(first.key, 'general');
  assertEqual(second.key, 'general');
  if (first.accent === second.accent && first.bright === second.bright) {
    throw new Error('expected distinct general accents');
  }
});

for (const test of tests) test.run();
