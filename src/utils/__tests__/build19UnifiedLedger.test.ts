import { TICKS_PER_UNIT } from '../ledgerMath';
import {
  HOST_REVIEW_WARNING,
  buildCanonicalLedgerSummary,
  checkDateVisible,
  formatLedgerDate,
  hostReviewWarningVisible,
  ledgerHeroBadge,
  tableChipText,
  vatCaption,
} from '../canonicalLedger';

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

const TICK = TICKS_PER_UNIT;

it('conserves item pence and the service adjustment on an £82.39 bill', () => {
  const summary = buildCanonicalLedgerSummary({
    grandTotalPence: 8239,
    claimableSubtotalPence: 7490,
    serviceChargePence: 749,
    discountPence: 0,
    informationalVatPence: 8239,
    serviceSplitMode: 'proportional',
    explicitSettled: false,
    items: [
      { id: 'latte', lineTotalPence: 2000, splitMode: 'single', totalTicks: TICK, claimedTicks: TICK },
      { id: 'burger', lineTotalPence: 2000, splitMode: 'units', totalTicks: TICK * 2, claimedTicks: TICK * 2 },
      { id: 'wine', lineTotalPence: 2000, splitMode: 'single', totalTicks: TICK, claimedTicks: TICK },
      { id: 'open', lineTotalPence: 1490, splitMode: 'single', totalTicks: TICK, claimedTicks: 0 },
    ],
    participants: [
      { id: 'adam', displayName: 'Adam', isHost: true, paid: true },
      { id: 'ella', displayName: 'Ella', isHost: false, paid: false },
      { id: 'jay', displayName: 'Jay', isHost: false, paid: false },
      { id: 'leila', displayName: 'Leila', isHost: false, paid: false },
    ],
    claims: [
      { itemId: 'latte', participantId: 'leila', allocatedPence: 2000, status: 'claimed' },
      { itemId: 'burger', participantId: 'jay', allocatedPence: 2000, status: 'claimed' },
      { itemId: 'wine', participantId: 'ella', allocatedPence: 2000, status: 'claimed' },
    ],
  });

  assertEqual(summary.claimedItemsPence + summary.unclaimedItemsPence, summary.claimableSubtotalPence);
  assertEqual(summary.allocatedAdjustmentPence + summary.unallocatedAdjustmentPence, summary.netAdjustmentPence);
  assertEqual(summary.unclaimedTotalPence, summary.unclaimedItemsPence + summary.unallocatedAdjustmentPence);
  assertTrue(summary.owedToHostPence > 0, 'unpaid guest claims stay owed to the host');
  assertEqual(summary.isFullySettled, false);
  assertEqual(summary.vatPence, null);
  assertEqual(ledgerHeroBadge(summary).label, 'Open');
});

it('keeps a fully claimed unpaid bill out of All settled', () => {
  const summary = buildCanonicalLedgerSummary({
    grandTotalPence: 8239,
    claimableSubtotalPence: 7490,
    serviceChargePence: 749,
    discountPence: 0,
    informationalVatPence: null,
    serviceSplitMode: 'proportional',
    explicitSettled: false,
    items: [
      { id: 'a', lineTotalPence: 2490, splitMode: 'single', totalTicks: TICK, claimedTicks: TICK },
      { id: 'b', lineTotalPence: 2500, splitMode: 'single', totalTicks: TICK, claimedTicks: TICK },
      { id: 'c', lineTotalPence: 2500, splitMode: 'single', totalTicks: TICK, claimedTicks: TICK },
    ],
    participants: [
      { id: 'adam', displayName: 'Adam', isHost: true, paid: true },
      { id: 'leila', displayName: 'Leila', isHost: false, paid: false },
      { id: 'jay', displayName: 'Jay', isHost: false, paid: false },
      { id: 'ella', displayName: 'Ella', isHost: false, paid: false },
    ],
    claims: [
      { itemId: 'a', participantId: 'leila', allocatedPence: 2490, status: 'claimed' },
      { itemId: 'b', participantId: 'jay', allocatedPence: 2500, status: 'claimed' },
      { itemId: 'c', participantId: 'ella', allocatedPence: 2500, status: 'claimed' },
    ],
  });

  assertEqual(summary.claimedItemsPence + summary.unclaimedItemsPence, 7490);
  assertEqual(summary.allocatedAdjustmentPence + summary.unallocatedAdjustmentPence, 749);
  assertEqual(summary.unclaimedTotalPence, 0);
  assertEqual(summary.isFullyClaimed, true);
  assertTrue(summary.unpaidByGuestsPence > 0, 'guests still owe their shares');
  assertEqual(summary.isFullySettled, false);
  assertEqual(summary.owedToHostPence, summary.unpaidByGuestsPence);
  assertEqual(ledgerHeroBadge(summary), { tone: 'claimed', label: 'All claimed' });
  assertTrue(summary.participants.find((person) => person.id === 'adam')?.owedPence === 0, 'the host already paid the restaurant');
});

it('never renders the grand total as VAT and hides a reconciled host-check warning', () => {
  assertEqual(vatCaption(8239, 8239), null);
  assertTrue(vatCaption(8239, 8239) !== 'Includes £82.39 VAT', 'Includes £82.39 VAT is impossible');
  assertEqual(vatCaption(167, 8239), 'Includes £1.67 VAT');
  assertEqual(hostReviewWarningVisible({ variancePence: 0, reconciliationStatus: 'NEEDS_HOST_REVIEW', settled: false }), false);
  assertEqual(hostReviewWarningVisible({ variancePence: 12, reconciliationStatus: 'EXACT_MATCH', settled: false }), false);
  assertEqual(hostReviewWarningVisible({ variancePence: 12, reconciliationStatus: 'AUTO_SOLVED', settled: false }), false);
  assertEqual(hostReviewWarningVisible({ variancePence: 12, reconciliationStatus: 'HOST_VERIFIED', settled: false }), false);
  assertEqual(hostReviewWarningVisible({ variancePence: 12, reconciliationStatus: 'NEEDS_HOST_REVIEW', settled: true }), false);
  assertEqual(hostReviewWarningVisible({ variancePence: 12, reconciliationStatus: 'NEEDS_HOST_REVIEW', settled: false }), true);
  assertEqual(HOST_REVIEW_WARNING, 'Totals need a host check before this bill is shared.');
});

it('formats a real bill date and only asks to check a missing one during review', () => {
  assertEqual(formatLedgerDate('2026-12-02'), '2 Dec 2026');
  assertEqual(formatLedgerDate('2026-12-02T18:04:00.000Z'), '2 Dec 2026');
  assertEqual(checkDateVisible({
    scannedOn: '2026-12-02',
    createdAt: '2026-12-03T11:00:00.000Z',
    variancePence: 40,
    reconciliationStatus: 'NEEDS_HOST_REVIEW',
    settled: false,
  }), false);
  assertEqual(checkDateVisible({
    scannedOn: null,
    createdAt: 'not-a-date',
    variancePence: 40,
    reconciliationStatus: 'NEEDS_HOST_REVIEW',
    settled: false,
  }), true);
  assertEqual(checkDateVisible({
    scannedOn: null,
    createdAt: null,
    variancePence: 0,
    reconciliationStatus: 'EXACT_MATCH',
    settled: false,
  }), false);
  assertEqual(tableChipText({
    serviceSplitMode: 'proportional',
    hasTableSharedItem: false,
    tableHeadcount: 2,
    participantCount: 4,
  }), null);
  assertEqual(tableChipText({
    serviceSplitMode: 'equal',
    hasTableSharedItem: false,
    tableHeadcount: null,
    participantCount: 4,
  }), 'Table of 4');
});

it('conserves an equal service split across empty seats', () => {
  const summary = buildCanonicalLedgerSummary({
    grandTotalPence: 1100,
    claimableSubtotalPence: 1000,
    serviceChargePence: 100,
    discountPence: 0,
    serviceSplitMode: 'equal',
    tableHeadcount: 4,
    items: [
      { id: 'a', lineTotalPence: 1000, splitMode: 'single', totalTicks: TICK, claimedTicks: TICK },
    ],
    participants: [
      { id: 'host', displayName: 'Adam', isHost: true, paid: true },
      { id: 'leila', displayName: 'Leila', isHost: false, paid: false },
    ],
    claims: [
      { itemId: 'a', participantId: 'leila', allocatedPence: 1000, status: 'claimed' },
    ],
  });
  assertEqual(summary.allocatedAdjustmentPence + summary.unallocatedAdjustmentPence, 100);
  assertEqual(summary.claimedItemsPence + summary.unclaimedItemsPence, 1000);
  assertTrue(summary.unallocatedAdjustmentPence > 0, 'empty seats keep their service');
  assertEqual(summary.isFullySettled, false);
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
  throw new Error(`${failed} build 19 ledger test${failed === 1 ? '' : 's'} failed`);
}
