import { readFileSync } from 'fs';

import { itemControlModel, nextExpandedSplitItem, serviceControlModel } from '../compactSplitControls';

const tests: { name: string; run: () => void }[] = [];

function it(name: string, run: () => void) {
  tests.push({ name, run });
}

function assertEqual(actual: unknown, expected: unknown) {
  const left = JSON.stringify(actual);
  const right = JSON.stringify(expected);
  if (left !== right) throw new Error(`expected ${right} but received ${left}`);
}

function assertTrue(value: boolean, message: string) {
  if (!value) throw new Error(message);
}

it('gives quantity items a stepper and never fraction chips', () => {
  for (const name of ['2× Cappuccino', '3× Double Cheeseburger']) {
    const quantity = Number(name.slice(0, 1));
    const model = itemControlModel({ splitMode: 'units', quantity, expanded: true });
    assertEqual(model.showStepper, true);
    assertEqual(model.showFractionChoices, false);
    assertEqual(model.fractionLabels, []);
    assertEqual(model.showClaimButton, false);
    assertTrue(!model.fractionLabels.includes('1/2') && !model.fractionLabels.includes('1/3') && !model.fractionLabels.includes('1/4'), `${name} hides fractions`);
  }
});

it('hides fraction chips on a single item until that one row is expanded', () => {
  const closed = itemControlModel({ splitMode: 'single', quantity: 1, expanded: false });
  assertEqual(closed.showFractionChoices, false);
  assertEqual(closed.fractionLabels, []);
  assertEqual(closed.showClaimButton, false);
  const open = itemControlModel({ splitMode: 'single', quantity: 1, expanded: true });
  assertEqual(open.fractionLabels, ['1/2', '1/3', '1/4']);
  assertEqual(nextExpandedSplitItem(null, 'latte'), 'latte');
  assertEqual(nextExpandedSplitItem('latte', 'latte'), null);
  assertEqual(nextExpandedSplitItem('latte', 'wine'), 'wine');
});

it('never offers a manual service claim and hides a zero service charge', () => {
  const hidden = serviceControlModel(0, 'proportional');
  assertEqual(hidden.visible, false);
  assertEqual(hidden.showClaimButton, false);
  assertEqual(hidden.showHeadcountStepper, false);
  const equal = serviceControlModel(749, 'equal');
  assertEqual(equal.visible, true);
  assertEqual(equal.showClaimButton, false);
  assertEqual(equal.showHeadcountStepper, true);
  const proportional = serviceControlModel(749, 'proportional');
  assertEqual(proportional.showHeadcountStepper, false);
  assertEqual(proportional.showClaimButton, false);
});

it('wires the compact rules into the assign screen and the guest link', () => {
  const split = readFileSync(`${process.cwd()}/src/app/split.tsx`, 'utf8');
  const web = readFileSync(`${process.cwd()}/src/app/s/[token].tsx`, 'utf8');
  assertTrue(split.includes('itemControlModel'), 'assign rows use the compact control model');
  assertTrue(split.includes('expandedSplitItemId'), 'only one split row expands');
  assertTrue(!split.includes('styles.claimButton'), 'the bulky claim button is gone');
  assertTrue(split.includes('serviceControlModel'), 'service uses the compact control');
  assertTrue(!web.includes('SplitCountdownCard'), 'the guest link has one summary card');
  assertTrue(!web.includes('Claim service'), 'service is not manually claimed on the web');
  assertTrue(web.includes('webGuestEqualSplitPayload'), 'web split joins an equal share in one tap');
  assertTrue(!web.includes('slice > openToMe'), 'a full line does not disable Split');
});

let failed = 0;
for (const test of tests) {
  try {
    test.run();
    process.stdout.write(`ok ${test.name}\n`);
  } catch (error) {
    failed += 1;
    process.stderr.write(`not ok ${test.name}\n`);
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : 'unknown test failure'}\n`);
  }
}

if (failed > 0) {
  throw new Error(`${failed} build 19 compact UI test${failed === 1 ? '' : 's'} failed`);
}
