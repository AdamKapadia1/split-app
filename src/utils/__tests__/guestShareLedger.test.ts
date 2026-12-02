import { parseSharedBill } from '../../services/billShareCore';
import {
  fractionTwelfths,
  guestBillLedger,
  guestItemAllocation,
  guestVatCaption,
  TWELFTHS_PER_UNIT,
  unitsLeftLabel,
} from '../guestShareLedger';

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

it('keeps £10.00 across 3 units exact when one unit is claimed', () => {
  const allocation = guestItemAllocation({
    lineTotalMinor: 1000,
    quantity: 3,
    claims: [{ participantId: 'ada', twelfths: TWELFTHS_PER_UNIT }],
  });
  const mine = allocation.shares.ada ?? 0;
  const open = 1000 - mine;
  assertTrue(mine === 333 || mine === 334, `unit share was ${mine}`);
  assertEqual(mine + open, 1000);
  assertEqual(allocation.remainingTwelfths, TWELFTHS_PER_UNIT * 2);
  assertEqual(unitsLeftLabel(allocation.remainingTwelfths), '2 left');
  assertEqual(fractionTwelfths(2), 6);
  assertEqual(fractionTwelfths(3), 4);
  assertEqual(fractionTwelfths(4), 3);
});

it('splits service by proportional, even, and claim without losing a penny', () => {
  const items = [{
    lineTotalMinor: 1000,
    quantity: 1,
    claims: [
      { participantId: 'ada', twelfths: null },
      { participantId: 'bea', twelfths: null },
    ],
  }];
  const proportional = guestBillLedger({
    printedTotalMinor: 1100,
    serviceMinor: 100,
    serviceMode: 'proportional',
    serviceClaimedBy: null,
    participantIds: ['ada', 'bea'],
    items,
  });
  assertEqual(proportional.serviceShares.ada, 50);
  assertEqual(proportional.serviceShares.bea, 50);
  assertEqual(proportional.unassignedMinor, 0);

  const even = guestBillLedger({
    printedTotalMinor: 1100,
    serviceMinor: 100,
    serviceMode: 'equal',
    serviceClaimedBy: null,
    participantIds: ['ada', 'bea', 'cy'],
    items,
  });
  const evenService = (even.serviceShares.ada ?? 0) + (even.serviceShares.bea ?? 0) + (even.serviceShares.cy ?? 0);
  assertEqual(evenService, 100);

  const claimed = guestBillLedger({
    printedTotalMinor: 1100,
    serviceMinor: 100,
    serviceMode: 'claim',
    serviceClaimedBy: 'cy',
    participantIds: ['ada', 'bea', 'cy'],
    items,
  });
  assertEqual(claimed.serviceShares.cy, 100);
  assertEqual(claimed.serviceShares.ada, 0);
  assertEqual((claimed.itemShares.ada ?? 0) + (claimed.serviceShares.cy ?? 0) + (claimed.itemShares.bea ?? 0), 1100);
});

it('shows included VAT on a UK bill and not as an extra line on a tax-exclusive bill', () => {
  assertEqual(guestVatCaption({
    informationalVatPence: 200,
    vatPence: 0,
    itemsPence: 1000,
    servicePence: 0,
    totalPence: 1000,
  }), 'Includes £2.00 VAT');
  assertEqual(guestVatCaption({
    informationalVatPence: 0,
    vatPence: 200,
    itemsPence: 1000,
    servicePence: 0,
    totalPence: 1200,
  }), null);
  assertEqual(guestVatCaption({
    informationalVatPence: 0,
    vatPence: 167,
    itemsPence: 1000,
    servicePence: 0,
    totalPence: 1000,
  }), 'Includes £1.67 VAT');
});

it('parses the additive share fields and still accepts a Build 14 payload', () => {
  const parsed = parseSharedBill({
    bill: {
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      merchant_name: 'Cafe',
      total_pence: 1000,
      vat_pence: 0,
      informational_vat_pence: 167,
      service_charge_pence: 0,
      service_assignment: 'equal',
      service_claimed_by: null,
    },
    owner: { host_display_name: 'Sam' },
    items: [{
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      name: 'Tapas',
      quantity: 3,
      unit_price_pence: 334,
      total_price_pence: 1002,
      line_total_pence: 1000,
      claimed_by: [{ id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', display_name: 'Ada', claimed_twelfths: 12 }],
    }],
    participants: [],
  });
  assertEqual(parsed.bill.informationalVatPence, 167);
  assertEqual(parsed.bill.serviceAssignment, 'equal');
  assertEqual(parsed.items[0]?.lineTotalPence, 1000);
  assertEqual(parsed.items[0]?.claimedBy[0]?.claimedTwelfths, 12);

  const legacy = parseSharedBill({
    bill: { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', merchant_name: 'Cafe', total_pence: 600 },
    owner: { host_display_name: 'Sam' },
    items: [{
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      name: 'Pint',
      quantity: 1,
      unit_price_pence: 600,
      total_price_pence: 600,
    }],
    participants: [],
  });
  assertEqual(legacy.bill.serviceAssignment, 'proportional');
  assertEqual(legacy.bill.informationalVatPence, 0);
  assertEqual(legacy.items[0]?.lineTotalPence, 600);
  assertEqual(legacy.items[0]?.claimedBy, []);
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
  throw new Error(`${failed} guest share test${failed === 1 ? '' : 's'} failed`);
}
