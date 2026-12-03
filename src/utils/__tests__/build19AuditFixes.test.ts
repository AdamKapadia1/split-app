import { readFileSync } from 'fs';

import { TICKS_PER_UNIT } from '../ledgerMath';
import {
  buildCanonicalLedgerSummary,
  compareLedgerSeats,
  retainLedgerSummary,
} from '../canonicalLedger';
import { SCAN_UPLOAD_GRACE_MS, runAgileScan } from '../scanPlumbing';
import { equalServiceEachLabel } from '../tableService';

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

it('lets service party size beat a stale table headcount and seats host, then name, then id', () => {
  const people = [
    { id: 'b', displayName: 'Bea', isHost: false },
    { id: 'z-host', displayName: 'Zoe', isHost: true },
    { id: 'a', displayName: 'amy', isHost: false },
  ];
  const ordered = [...people].sort(compareLedgerSeats).map((person) => person.id);
  assertEqual(ordered, ['z-host', 'a', 'b']);

  const summary = buildCanonicalLedgerSummary({
    grandTotalPence: 1100,
    claimableSubtotalPence: 1000,
    serviceChargePence: 100,
    discountPence: 0,
    serviceSplitMode: 'equal',
    servicePartySize: 2,
    tableHeadcount: 4,
    items: [
      { id: 'food', lineTotalPence: 1000, splitMode: 'single', totalTicks: TICK, claimedTicks: TICK },
    ],
    participants: people.map((person) => ({ ...person, paid: person.isHost })),
    claims: [
      { itemId: 'food', participantId: 'a', allocatedPence: 400, status: 'claimed' },
      { itemId: 'food', participantId: 'b', allocatedPence: 300, status: 'claimed' },
      { itemId: 'food', participantId: 'z-host', allocatedPence: 300, status: 'paid' },
    ],
  });
  const seated = summary.participants.filter((person) => person.servicePence > 0).map((person) => person.id);
  assertEqual(seated, ['z-host', 'a']);
  assertEqual(summary.participants.find((person) => person.id === 'b')?.servicePence, 0);
  assertEqual(summary.allocatedAdjustmentPence + summary.unallocatedAdjustmentPence, 100);
});

it('shows the exact penny range for an uneven equal split and one figure when it divides', () => {
  assertEqual(equalServiceEachLabel(749, 3), '£2.49–£2.50 ea');
  assertEqual(equalServiceEachLabel(750, 3), '£2.50 ea');
});

it('owes unmatched guest claims and never lets a large discount make the host total negative', () => {
  const unmatched = buildCanonicalLedgerSummary({
    grandTotalPence: 500,
    claimableSubtotalPence: 500,
    serviceChargePence: 0,
    discountPence: 0,
    items: [
      { id: 'latte', lineTotalPence: 500, splitMode: 'single', totalTicks: TICK, claimedTicks: TICK },
    ],
    participants: [
      { id: 'host', displayName: 'Adam', isHost: true, paid: true },
    ],
    claims: [
      { itemId: 'latte', participantId: 'walk-in', allocatedPence: 500, status: 'claimed' },
    ],
  });
  const guest = unmatched.participants.find((person) => person.id === 'walk-in');
  assertEqual(guest?.displayName, 'Guest');
  assertEqual(guest?.isHost, false);
  assertTrue((guest?.owedPence ?? 0) > 0, 'an unmatched claimant still owes the host');
  assertEqual(unmatched.isFullySettled, false);
  assertEqual(unmatched.owedToHostPence, guest?.owedPence);

  const discounted = buildCanonicalLedgerSummary({
    grandTotalPence: 1010,
    claimableSubtotalPence: 1010,
    serviceChargePence: 0,
    discountPence: 500,
    serviceSplitMode: 'equal',
    servicePartySize: 2,
    items: [
      { id: 'food', lineTotalPence: 1010, splitMode: 'single', totalTicks: TICK, claimedTicks: TICK },
    ],
    participants: [
      { id: 'host', displayName: 'Adam', isHost: true, paid: true },
      { id: 'leila', displayName: 'Leila', isHost: false, paid: false },
    ],
    claims: [
      { itemId: 'food', participantId: 'leila', allocatedPence: 1000, status: 'claimed' },
    ],
  });
  assertEqual(discounted.unclaimedTotalPence, 0);
  assertEqual(discounted.unpaidByGuestsPence, 750);
  assertEqual(discounted.owedToHostPence, 750);
});

it('finishes the scan when the archival upload never resolves', async () => {
  const started = Date.now();
  const parsed = await runAgileScan({
    uploadGraceMs: 30,
    prepare: async () => ({ base64: 'photo', payloadKb: 1 }),
    scan: async () => 'receipt',
    upload: () => new Promise<void>(() => undefined),
    save: async () => undefined,
  });
  assertEqual(parsed, 'receipt');
  assertTrue(Date.now() - started < SCAN_UPLOAD_GRACE_MS, 'checking totals does not wait out the full grace');
  assertTrue(Date.now() - started < 400, 'a stuck upload does not stall the scan');
});

it('keeps the last server summary when a guest refresh comes back empty', () => {
  const previous = buildCanonicalLedgerSummary({
    grandTotalPence: 8239,
    claimableSubtotalPence: 8239,
    serviceChargePence: 0,
    discountPence: 0,
    items: [],
    participants: [],
    claims: [],
  });
  assertEqual(retainLedgerSummary(previous, null), previous);
  assertEqual(retainLedgerSummary(previous, null)?.grandTotalPence, 8239);
  const web = readFileSync(`${process.cwd()}/src/app/s/[token].tsx`, 'utf8');
  assertTrue(web.includes('retainLedgerSummary(previous, next)'), 'the guest page keeps the last server summary');
});

async function run() {
  let failed = 0;
  for (const test of tests) {
    try {
      await test.run();
      process.stdout.write(`ok ${test.name}\n`);
    } catch (error) {
      failed += 1;
      process.stderr.write(`not ok ${test.name}\n`);
      process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : 'unknown test failure'}\n`);
    }
  }
  if (failed > 0) throw new Error(`${failed} build 19 audit test${failed === 1 ? '' : 's'} failed`);
}

void run();
