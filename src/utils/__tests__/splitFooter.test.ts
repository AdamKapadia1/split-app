import { splitParticipantTotals, participantSharePaid, splitFooterCta, footerCanSettle } from '../splitFooter';

// The app tsconfig has no Node types; a typed require keeps tsc happy.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const fs = require('fs') as { readFileSync: (path: string, encoding: 'utf8') => string };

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

const you = { key: 'you', name: 'You', isYou: true, totalMinor: 900, paid: true };
const lela = { key: 'lela', name: 'Lela', isYou: false, totalMinor: 225, paid: false };

it('keeps every participant pill on the same total as YOUR SHARE, including service', () => {
  const ledger = splitParticipantTotals({
    participantKeys: ['you', 'lela'],
    claims: [
      { participantKey: 'you', allocatedPence: 800 },
      { participantKey: 'lela', allocatedPence: 200 },
    ],
    itemTotalMinor: 1000,
    serviceMinor: 125,
    serviceMode: 'proportional',
    serviceClaimKey: null,
  });

  assertEqual(ledger.unassignedMinor, 0);
  assertEqual(ledger.totals.you, { key: 'you', itemsMinor: 800, serviceMinor: 100, totalMinor: 900 });
  assertEqual(ledger.totals.lela, { key: 'lela', itemsMinor: 200, serviceMinor: 25, totalMinor: 225 });

  for (const key of ['you', 'lela'] as const) {
    const share = ledger.totals[key];
    const pill = share.totalMinor;
    const yourShare = share.totalMinor;
    assertEqual(pill, yourShare);
    assertEqual(yourShare, share.itemsMinor + share.serviceMinor);
    assertTrue(share.serviceMinor > 0, `${key} includes a service share`);
    assertTrue(pill !== share.itemsMinor, `${key} pill is not items alone`);
  }
  assertEqual(ledger.totals.you.totalMinor + ledger.totals.lela.totalMinor + ledger.unassignedMinor, 1125);
});

it('splits service evenly and by claim from the same totals the footer uses', () => {
  const even = splitParticipantTotals({
    participantKeys: ['a', 'b', 'c'],
    claims: [{ participantKey: 'a', allocatedPence: 1000 }],
    itemTotalMinor: 1000,
    serviceMinor: 100,
    serviceMode: 'equal',
    serviceClaimKey: null,
  });
  assertEqual(even.totals.a.totalMinor, 1034);
  assertEqual(even.totals.b.totalMinor, 33);
  assertEqual(even.totals.c.totalMinor, 33);
  assertEqual(even.totals.a.serviceMinor + even.totals.b.serviceMinor + even.totals.c.serviceMinor, 100);
  assertEqual(even.unassignedMinor, 0);
  assertEqual(even.totals.b.totalMinor, even.totals.b.itemsMinor + even.totals.b.serviceMinor);

  const claimed = splitParticipantTotals({
    participantKeys: ['you', 'lela'],
    claims: [
      { participantKey: 'you', allocatedPence: 800 },
      { participantKey: 'lela', allocatedPence: 200 },
    ],
    itemTotalMinor: 1000,
    serviceMinor: 125,
    serviceMode: 'claim',
    serviceClaimKey: 'lela',
  });
  assertEqual(claimed.totals.you.totalMinor, 800);
  assertEqual(claimed.totals.lela.totalMinor, 325);
  assertEqual(claimed.totals.lela.serviceMinor, 125);
  assertEqual(claimed.unassignedMinor, 0);
});

it('blocks settlement while unassigned is above £0.00 and unlocks it only when every share is paid', () => {
  const blocked = splitFooterCta({
    unassignedMinor: 450,
    settled: false,
    selectedKey: 'you',
    participants: [you, lela],
  });
  assertEqual(blocked.action, 'assign');
  assertEqual(blocked.enabled, true);
  assertEqual(blocked.label, 'Assign remaining £4.50');
  assertEqual(blocked.hint, 'Assign the remaining £4.50 before you can settle.');
  assertTrue(blocked.action !== 'settle', 'unassigned balance cannot settle');
  assertEqual(footerCanSettle(blocked, 450), false);

  const paying = splitFooterCta({
    unassignedMinor: 0,
    settled: false,
    selectedKey: 'you',
    participants: [you, lela],
  });
  assertEqual(paying.action, 'mark-paid');
  assertEqual(paying.enabled, true);
  assertEqual(paying.participantKey, 'lela');
  assertEqual(paying.label, "Mark Lela's share paid");
  assertEqual(paying.hint, 'Settle unlocks once every share is paid.');
  assertEqual(footerCanSettle(paying, 0), false);

  const selected = splitFooterCta({
    unassignedMinor: 0,
    settled: false,
    selectedKey: 'lela',
    participants: [{ ...you, paid: false }, lela],
  });
  assertEqual(selected.participantKey, 'lela');
  assertEqual(selected.label, "Mark Lela's share paid");

  const yours = splitFooterCta({
    unassignedMinor: 0,
    settled: false,
    selectedKey: 'you',
    participants: [{ ...you, paid: false, totalMinor: 900 }],
  });
  assertEqual(yours.label, 'Mark your share paid');
  assertEqual(yours.participantKey, 'you');

  const ready = splitFooterCta({
    unassignedMinor: 0,
    settled: false,
    selectedKey: 'you',
    participants: [you, { ...lela, paid: true }],
  });
  assertEqual(ready.action, 'settle');
  assertEqual(ready.enabled, true);
  assertEqual(ready.label, 'Settle bill');
  assertEqual(ready.hint, null);
  assertEqual(footerCanSettle(ready, 0), true);
  assertEqual(footerCanSettle(ready, 1), false);

  const home = splitFooterCta({
    unassignedMinor: 0,
    settled: true,
    selectedKey: null,
    participants: [],
  });
  assertEqual(home.action, 'home');
  assertEqual(home.label, 'Back to Home');
  assertEqual(footerCanSettle(home, 0), false);
});

it('treats a zero share and the restaurant payer as already paid', () => {
  assertEqual(participantSharePaid({ totalMinor: 0, markedTotalMinor: null, isPayer: false }), true);
  assertEqual(participantSharePaid({ totalMinor: 500, markedTotalMinor: null, isPayer: true }), true);
  assertEqual(participantSharePaid({ totalMinor: 500, markedTotalMinor: 500, isPayer: false }), true);
  assertEqual(participantSharePaid({ totalMinor: 500, markedTotalMinor: 400, isPayer: false }), false);
  assertEqual(participantSharePaid({ totalMinor: 500, markedTotalMinor: null, isPayer: false }), false);
});

it('wires the assign screen pills, footer, and keyboard modal to the same ledger', () => {
  const split = fs.readFileSync(`${process.cwd()}/src/app/split.tsx`, 'utf8');
  assertTrue(split.includes('splitParticipantTotals'), 'pills and footer share one ledger');
  assertTrue(split.includes('ledger.totals[person.key]?.totalMinor'), 'pill uses the full total');
  assertTrue(split.includes('formatPence(selectedTotal)'), 'YOUR SHARE uses the same total');
  assertTrue(split.includes('splitFooterCta'), 'footer CTA comes from the shared helper');
  assertTrue(split.includes('footerCanSettle'), 'settle stays gated');
  assertTrue(split.includes('canSettleBill'), 'settle rechecks the paid shares');
  assertTrue(split.includes("behavior={Platform.OS === 'ios' ? 'padding' : 'height'}"), 'keyboard avoidance is platform-specific');
  assertTrue(split.includes('keyboardVerticalOffset={Platform.OS === \'ios\' ? insets.top : 0}'), 'iOS keyboard offset uses the safe area');
  assertTrue(split.includes('keyboardShouldPersistTaps="handled"'), 'taps reach Add and Cancel');
  assertTrue(split.includes('returnKeyType="done"'), 'return submits the name');
  assertTrue(split.includes('Keyboard.dismiss'), 'submit and cancel dismiss the keyboard');
  assertTrue(split.includes('flex: 1'), 'the item list fills the space above the footer');
  assertTrue(split.includes('footerHeight + 36'), 'the service card can scroll clear of the footer');
  assertTrue(!split.includes('reduce((sum, claim) => sum + claim.allocated_pence, 0)'), 'pills no longer ignore service');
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
  throw new Error(`${failed} split footer test${failed === 1 ? '' : 's'} failed`);
}
