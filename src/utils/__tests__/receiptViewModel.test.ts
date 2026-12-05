import {
  breakdownCaption,
  footerHasSinglePrimary,
  getBreakdownRows,
  getReceiptFooterState,
  getReceiptStatusPill,
  heroRemainingLabel,
  participantShareLabel,
  resolveReceiptConfirmShare,
} from '../receiptViewModel';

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

const here = `${process.cwd()}/src`;

it('hides Share Split Link while the total still needs review', () => {
  const reviewed = getReceiptFooterState({
    settled: false,
    selectedCount: 0,
    hasUnconfirmedChanges: false,
    shareLinkShared: false,
    confirmAmountLabel: '£0.00',
    needsReview: true,
  });
  assertTrue(!reviewed.buttons.some((button) => button.id === 'share'), 'share stays disabled');
  assertTrue(footerHasSinglePrimary(reviewed), 'review still has one primary');
});

it('hides Confirm my items when the bill is settled and never shows two filled buttons', () => {
  const settled = getReceiptFooterState({
    settled: true,
    selectedCount: 3,
    hasUnconfirmedChanges: true,
    shareLinkShared: true,
    confirmAmountLabel: '£10.00',
  });
  assertEqual(settled.buttons.map((button) => button.label), ['Done']);
  assertTrue(footerHasSinglePrimary(settled), 'settled footer has one primary');
  assertTrue(!settled.buttons.some((button) => button.label.startsWith('Confirm my items')), 'confirm stays hidden');

  const open = getReceiptFooterState({
    settled: false,
    selectedCount: 2,
    hasUnconfirmedChanges: true,
    shareLinkShared: false,
    confirmAmountLabel: '£4.50',
    adjustmentPreview: 'Service £0.56',
  });
  assertEqual(open.buttons.filter((button) => button.role === 'primary').map((button) => button.label), ['Confirm my items (£4.50)']);
  assertEqual(open.buttons.filter((button) => button.role === 'secondary').map((button) => button.id), ['assign']);
  assertTrue(footerHasSinglePrimary(open), 'open footer has one primary');
  assertEqual(open.adjustmentPreview, 'Service £0.56');
});

it("shows I didn't have anything only when the bill is open and nothing is selected", () => {
  const empty = getReceiptFooterState({
    settled: false,
    selectedCount: 0,
    hasUnconfirmedChanges: false,
    shareLinkShared: false,
    confirmAmountLabel: '£0.00',
  });
  assertEqual(empty.buttons.map((button) => button.label), ['Share Split Link', "I didn't have anything (£0.00)"]);
  assertEqual(empty.buttons[1]?.role, 'secondary');
  assertTrue(footerHasSinglePrimary(empty), 'empty selection has one primary');

  const shared = getReceiptFooterState({
    settled: false,
    selectedCount: 0,
    hasUnconfirmedChanges: false,
    shareLinkShared: true,
    confirmAmountLabel: '£0.00',
  });
  assertEqual(shared.buttons[0]?.label, 'Assign Items');
  assertTrue(!shared.buttons.some((button) => button.label.startsWith('Confirm my items')), 'confirmed-empty bill does not confirm again');

  const chosen = getReceiptFooterState({
    settled: false,
    selectedCount: 1,
    hasUnconfirmedChanges: false,
    shareLinkShared: true,
    confirmAmountLabel: '£10.00',
  });
  assertTrue(!chosen.buttons.some((button) => button.id === 'confirm-none'), 'the zero-item action stays hidden once something is selected');
  assertTrue(footerHasSinglePrimary(chosen), 'already-confirmed selection has one primary');
});

it('drops zero tax, service, and discount rows and keeps a matched bill to a single total', () => {
  const compact = getBreakdownRows({
    subtotalPence: 1000,
    taxPence: 0,
    servicePence: 0,
    discountPence: 0,
    tipPence: 0,
    totalPence: 1000,
  });
  assertEqual(compact.map((row) => row.label), ['Total']);
  assertTrue(!compact.some((row) => row.label === 'Tax' || row.label === 'Service Charge' || row.label === 'Discount'), 'zero rows stay hidden');

  const detailed = getBreakdownRows({
    subtotalPence: 800,
    taxPence: 0,
    servicePence: 200,
    discountPence: 0,
    tipPence: 0,
    totalPence: 1000,
  });
  assertEqual(detailed.map((row) => row.label), ['Subtotal', 'Service Charge', 'Total']);
  assertEqual(breakdownCaption('HOST_VERIFIED'), 'UK VAT-inclusive · Reconciled');
});

it('uses one status pill and a calm remaining figure', () => {
  assertEqual(getReceiptStatusPill({ settled: true, variancePence: 0, reconciliationStatus: 'HOST_VERIFIED', remainingPence: 0 }).label, 'All settled');
  assertEqual(getReceiptStatusPill({ settled: false, variancePence: 50, reconciliationStatus: 'NEEDS_HOST_REVIEW', remainingPence: 1000 }).tone, 'warning');
  assertEqual(getReceiptStatusPill({ settled: false, variancePence: 0, reconciliationStatus: 'EXACT_MATCH', remainingPence: 1000 }).label, '£10.00 remaining');
  assertEqual(heroRemainingLabel(1000), '£10.00 left to split');
  assertEqual(heroRemainingLabel(0), '£0.00 left');
});

it('adds an equal 3-way service share to the host total and leaves the same remainder unclaimed', () => {
  const billTotalPence = 3806;
  const share = resolveReceiptConfirmShare({
    ledgerSummary: null,
    currentUserId: 'host',
    viewerIsHost: true,
    serviceSplitMode: 'equal',
    servicePence: 346,
    discountPence: 0,
    claimablePence: 3460,
    equalPartySize: 3,
    items: [
      { lineTotalPence: 1680, totalTicks: 1, claimedTicks: 1 },
      { lineTotalPence: 1780, totalTicks: 1, claimedTicks: 0 },
    ],
  });
  assertEqual(share.itemsPence, 1680);
  assertEqual(share.servicePence, 115);
  assertEqual(share.subtitle, 'Service £1.15');
  assertEqual(share.totalPence, 1795);
  const unclaimedPence = billTotalPence - share.totalPence;
  assertEqual(unclaimedPence, 2011);
  assertEqual(share.totalPence + unclaimedPence, billTotalPence);
});

it("formats YOUR SHARE for the current user and a real first name for everyone else", () => {
  assertEqual(participantShareLabel({ isCurrentUser: true, name: 'Me' }), 'YOUR SHARE');
  assertEqual(participantShareLabel({ isCurrentUser: false, name: 'adam kapadia' }), "Adam's share");
  const split = fs.readFileSync(`${here}/app/split.tsx`, 'utf8');
  assertTrue(split.includes('participantShareLabel'), 'split screen uses the share label helper');
  assertTrue(!split.includes('Sarah') && !split.includes('Mike'), 'split screen has no hardcoded mock names');
  assertTrue(!/ME'S SHARE/.test(split), 'the awkward Me possessive is gone');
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
  throw new Error(`${failed} receipt view model test${failed === 1 ? '' : 's'} failed`);
}
