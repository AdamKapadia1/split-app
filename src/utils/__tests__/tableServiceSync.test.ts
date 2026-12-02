import { parseSharedBill } from '../../services/billShareCore';
import { guestBillLedger, guestItemAllocation, TWELFTHS_PER_UNIT, unitsLeftLabel } from '../guestShareLedger';
import { remainingCapacityLabel } from '../splitAssignment';
import { sharedBillFromLedger, ticksToTwelfths } from '../sharedBillProjection';
import { hamiltonSeatShares, resolveStoredServiceMode, tableServiceShares } from '../tableService';
import { TICKS_PER_UNIT } from '../ledgerMath';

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

const BILL = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const HOST_PARTICIPANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const HOST_USER = '11111111-1111-4111-8111-111111111111';
const LELA_PARTICIPANT = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const LELA_SESSION = '22222222-2222-4222-8222-222222222222';
const ITEM = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

it('projects host and added-guest claims into the shared bill payload', () => {
  assertEqual(ticksToTwelfths(TICKS_PER_UNIT), TWELFTHS_PER_UNIT);
  assertEqual(ticksToTwelfths(TICKS_PER_UNIT * 2), TWELFTHS_PER_UNIT * 2);

  const payload = sharedBillFromLedger({
    billId: BILL,
    host: { participantId: HOST_PARTICIPANT, userId: HOST_USER, name: 'Adam' },
    guests: [{ participantId: LELA_PARTICIPANT, guestSessionId: LELA_SESSION, name: 'Lela' }],
    items: [{ id: ITEM, name: 'Wings', quantity: 4, lineTotalPence: 2400 }],
    claims: [
      { itemId: ITEM, userId: HOST_USER, guestSessionId: null, displayName: 'Adam', ticks: TICKS_PER_UNIT },
      { itemId: ITEM, userId: HOST_USER, guestSessionId: LELA_SESSION, displayName: 'Lela', ticks: TICKS_PER_UNIT * 2 },
    ],
    servicePence: 101,
    partySize: 4,
  });
  const parsed = parseSharedBill(payload);
  const wings = parsed.items[0];
  const adam = wings?.claimedBy.find((entry) => entry.id === HOST_PARTICIPANT);
  const lela = wings?.claimedBy.find((entry) => entry.id === LELA_PARTICIPANT);
  assertEqual(parsed.bill.serviceAssignment, 'table');
  assertEqual(parsed.bill.servicePartySize, 4);
  assertEqual(parsed.participants.map((person) => person.displayName).sort(), ['Adam', 'Lela']);
  assertTrue(parsed.participants.some((person) => person.isHost && person.displayName === 'Adam'), 'host stays selectable as Adam');
  assertTrue(parsed.participants.some((person) => person.isGuest && person.guestSessionId === LELA_SESSION), 'Lela is on the shared bill');
  assertEqual(adam?.claimedTwelfths, 12);
  assertEqual(lela?.claimedTwelfths, 24);
  assertEqual(lela?.isHost, false);
});

it('closes 1-of-N service pennies with Hamilton remainder, including a single claimant', () => {
  const amounts = [1, 2, 100, 101, 250, 999];
  const parties = [1, 2, 3, 4, 7];
  for (const amount of amounts) {
    for (const party of parties) {
      const seats = hamiltonSeatShares(amount, party);
      const sum = seats.reduce((total, share) => total + share, 0);
      assertEqual(sum, amount);
      assertEqual(seats.length, party);
      const low = Math.min(...seats);
      const high = Math.max(...seats);
      assertTrue(high - low <= 1, `${amount} across ${party} differed by ${high - low}`);
    }
  }

  const alone = tableServiceShares({
    totalPence: 101,
    partySize: 4,
    seats: [{ id: 'adam', isHost: true, name: 'Adam', tieBreak: HOST_USER }],
  });
  assertEqual(alone.shares.adam, 26);
  assertEqual(alone.unassignedPence, 75);
  assertEqual((alone.shares.adam ?? 0) + alone.unassignedPence, 101);
  assertTrue((alone.shares.adam ?? 0) < 101, 'one claimant does not take the whole service charge');

  const table = guestBillLedger({
    printedTotalMinor: 2501,
    serviceMinor: 101,
    serviceMode: 'table',
    serviceClaimedBy: null,
    servicePartySize: 4,
    serviceSeats: [
      { id: 'adam', isHost: true, name: 'Adam', tieBreak: HOST_USER },
      { id: 'lela', isHost: false, name: 'Lela', tieBreak: LELA_SESSION },
    ],
    participantIds: ['adam', 'lela'],
    items: [{
      lineTotalMinor: 2400,
      quantity: 4,
      claims: [
        { participantId: 'adam', twelfths: 12 },
        { participantId: 'lela', twelfths: 24 },
      ],
    }],
  });
  const serviceSum = (table.serviceShares.adam ?? 0) + (table.serviceShares.lela ?? 0);
  assertEqual(table.serviceShares.adam, 26);
  assertEqual(table.serviceShares.lela, 25);
  assertEqual(serviceSum + (101 - serviceSum), 101);
  assertTrue(serviceSum < 101, 'two of four seats leave the other service shares unassigned');
});

it('shows how many units of a multi-buy are still free', () => {
  const allocation = guestItemAllocation({
    lineTotalMinor: 2400,
    quantity: 4,
    claims: [
      { participantId: 'adam', twelfths: TWELFTHS_PER_UNIT },
      { participantId: 'lela', twelfths: TWELFTHS_PER_UNIT * 2 },
    ],
  });
  assertEqual(allocation.remainingTwelfths, TWELFTHS_PER_UNIT);
  assertEqual(unitsLeftLabel(allocation.remainingTwelfths, 4), '1 of 4 left');
  assertEqual(unitsLeftLabel(TWELFTHS_PER_UNIT * 3, 4), '3 of 4 left');
  assertEqual(unitsLeftLabel(TWELFTHS_PER_UNIT * 2), '2 left');
  assertEqual(remainingCapacityLabel({
    mode: 'units',
    totalTicks: TICKS_PER_UNIT * 4,
    claimedTicks: TICKS_PER_UNIT,
    quantity: 4,
  }), '3 of 4 left');
});

it('keeps a Build 14 payload on proportional and stores 1 of N as equal plus a party size', () => {
  assertEqual(resolveStoredServiceMode(undefined, undefined), 'proportional');
  assertEqual(resolveStoredServiceMode('equal', null), 'equal');
  assertEqual(resolveStoredServiceMode('claim', 4), 'claim');
  assertEqual(resolveStoredServiceMode('equal', 4), 'table');

  const legacy = parseSharedBill({
    bill: { id: BILL, merchant_name: 'Cafe', total_pence: 600 },
    owner: { host_display_name: 'Adam' },
    items: [{ id: ITEM, name: 'Pint', quantity: 1, unit_price_pence: 600, total_price_pence: 600 }],
    participants: [],
  });
  assertEqual(legacy.bill.serviceAssignment, 'proportional');
  assertEqual(legacy.bill.servicePartySize, null);
  assertEqual(legacy.items[0]?.claimedBy, []);

  const migration = fs.readFileSync(`${process.cwd()}/supabase/migrations/20261202190000_table_service_and_claim_sync.sql`, 'utf8') as string;
  assertTrue(migration.includes('service_party_size'), 'party size column');
  assertTrue(migration.includes('claimed_twelfths'), 'twelfths stay on the share payload');
  assertTrue(migration.includes("'set_service_table'"), 'table split action');
  assertTrue(migration.includes("IF v_payload ? 'claimed_twelfths'"), 'new clients send twelfths');
  assertTrue(migration.includes('v_participant_text IS NULL'), 'Build 14 whole-item toggle remains');
  assertTrue(migration.includes("'vat_pence'"), 'Build 14 bill keys remain');
  assertTrue(migration.includes("service_assignment = 'equal'"), '1 of N reuses the equal value Build 14 already accepts');
  assertTrue(!migration.includes('DROP FUNCTION public.get_shared_bill'), 'get_shared_bill is replaced, not removed');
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
  throw new Error(`${failed} table service test${failed === 1 ? '' : 's'} failed`);
}
