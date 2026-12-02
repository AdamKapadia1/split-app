import { guestBillLedger } from '../guestShareLedger';
import { TICKS_PER_UNIT } from '../ledgerMath';
import { remainingCapacityLabel, unitCountForTicks, unitStepperLabel } from '../splitAssignment';
import { splitParticipantTotals } from '../splitFooter';
import { claimGuestsFromClaims, mergeSplitRoster, serviceSeatFor, type ShareSeat } from '../splitRoster';
import {
  compareTableSeats,
  initialServiceSelection,
  tablePartySizeOnSelect,
  tableServiceShares,
  unassignedSeatCount,
  type TableSeat,
} from '../tableService';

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

const HOST = '11111111-1111-4111-8111-111111111111';
const MEMBER = '22222222-2222-4222-8222-222222222222';
const HOST_PART = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MEMBER_PART = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const WEB_PART = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const APP_PART = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const SAM_LOW = '10000000-0000-4000-8000-000000000001';
const SAM_HIGH = '10000000-0000-4000-8000-000000000002';
const APP_SESSION = '33333333-3333-4333-8333-333333333333';
const COLORS = ['#111111', '#222222', '#333333', '#444444'];

function shareRow(input: ShareSeat): ShareSeat {
  return input;
}

const SHARE: ShareSeat[] = [
  shareRow({ id: HOST_PART, userId: HOST, guestSessionId: null, displayName: 'Adam', isGuest: false, isHost: true }),
  shareRow({ id: MEMBER_PART, userId: MEMBER, guestSessionId: null, displayName: 'Lela', isGuest: false, isHost: false }),
  shareRow({ id: WEB_PART, userId: null, guestSessionId: WEB_PART, displayName: 'Noah', isGuest: true, isHost: false }),
  shareRow({ id: APP_PART, userId: null, guestSessionId: APP_SESSION, displayName: 'Sam', isGuest: true, isHost: false }),
];

function roster(extra?: { claimGuests?: { guestSessionId: string; name: string }[]; localGuests?: { guestSessionId: string; name: string }[] }) {
  return mergeSplitRoster({
    me: { userId: MEMBER, displayName: 'Lela Jones' },
    members: [
      { userId: HOST, fullName: 'Adam Kapadia' },
      { userId: MEMBER, fullName: 'Lela Jones' },
    ],
    claimGuests: extra?.claimGuests ?? [],
    localGuests: extra?.localGuests ?? [],
    shareParticipants: SHARE,
    colors: COLORS,
  });
}

function orderedPence(seats: readonly TableSeat[], totalPence: number, partySize: number): number[] {
  const split = tableServiceShares({ totalPence, partySize, seats });
  return [...seats].sort(compareTableSeats).map((seat) => split.shares[seat.id] ?? 0);
}

it('keeps a fresh service charge proportional and never stores 1 of N with N = 1', () => {
  const fresh = initialServiceSelection({
    serviceAssignment: null,
    servicePartySize: null,
    serviceSplitMode: null,
    tableHeadcount: null,
  });
  assertEqual(fresh.mode, 'proportional');
  assertEqual(fresh.partySize, null);
  assertEqual(fresh.persist, false);

  const defaulted = initialServiceSelection({
    serviceAssignment: null,
    servicePartySize: null,
    serviceSplitMode: 'proportional',
    tableHeadcount: null,
  });
  assertEqual(defaulted.mode, 'proportional');
  assertEqual(defaulted.partySize, null);
  assertEqual(defaulted.persist, false);
  assertEqual(tablePartySizeOnSelect(1), 2);
  assertEqual(tablePartySizeOnSelect(0), 2);
  assertEqual(tablePartySizeOnSelect(4), 4);
  assertTrue(tablePartySizeOnSelect(1) > 1, 'switching to 1 of N starts at two people when the host is alone');
});

it('splits a legacy equal bill across everyone when table headcount was never saved', () => {
  const legacy = initialServiceSelection({
    serviceAssignment: 'equal',
    servicePartySize: null,
    serviceSplitMode: 'equal',
    tableHeadcount: null,
  });
  assertEqual(legacy.mode, 'equal');
  assertEqual(legacy.partySize, null);

  const columnOnly = initialServiceSelection({
    serviceAssignment: null,
    servicePartySize: null,
    serviceSplitMode: 'equal',
    tableHeadcount: undefined,
  });
  assertEqual(columnOnly.mode, 'equal');
  assertEqual(columnOnly.partySize, null);

  const withHeadcount = initialServiceSelection({
    serviceAssignment: 'equal',
    servicePartySize: null,
    serviceSplitMode: 'equal',
    tableHeadcount: 4,
  });
  assertEqual(withHeadcount.mode, 'equal');
  assertEqual(withHeadcount.partySize, null);

  const savedTable = initialServiceSelection({
    serviceAssignment: 'equal',
    servicePartySize: 4,
    serviceSplitMode: 'equal',
    tableHeadcount: null,
  });
  assertEqual(savedTable.mode, 'table');
  assertEqual(savedTable.partySize, 4);

  const ids = [HOST_PART, MEMBER_PART, WEB_PART];
  const app = splitParticipantTotals({
    participantKeys: ids,
    equalIdentityKeys: ids,
    claims: [],
    itemTotalMinor: 0,
    serviceMinor: 100,
    serviceMode: 'equal',
    serviceClaimKey: null,
  });
  const web = guestBillLedger({
    printedTotalMinor: 100,
    serviceMinor: 100,
    serviceMode: 'equal',
    serviceClaimedBy: null,
    participantIds: ids,
    items: [],
  });
  for (const id of ids) {
    assertEqual(app.totals[id]?.serviceMinor, web.serviceShares[id] ?? 0);
  }
  const dumpedOnHost = tableServiceShares({
    totalPence: 100,
    partySize: 1,
    seats: [{ id: HOST_PART, isHost: true, name: 'Adam', tieBreak: HOST_PART }],
  });
  assertEqual(dumpedOnHost.shares[HOST_PART], 100);
  assertTrue((app.totals[HOST_PART]?.serviceMinor ?? 0) < 100, 'legacy equal does not give the host the whole service charge');
  const sum = ids.reduce((total, id) => total + (app.totals[id]?.serviceMinor ?? 0), 0);
  assertEqual(sum, 100);
  assertEqual(app.serviceUnassignedMinor, 0);
});

it('keeps zero-claim web guests and app guests across a remount without duplicates', () => {
  const first = roster();
  const remount = roster();
  assertEqual(first.map((person) => person.key), remount.map((person) => person.key));
  assertEqual(first.length, SHARE.length);
  assertTrue(first.some((person) => person.guestSessionId === WEB_PART && person.shareParticipantId === WEB_PART), 'web guest with no claims is on the list');
  assertTrue(first.some((person) => person.guestSessionId === APP_SESSION && person.shareParticipantId === APP_PART), 'app guest with no claims survives a remount');
  assertEqual(first.filter((person) => person.userId === MEMBER).length, 1);
  assertEqual(first.filter((person) => person.userId === HOST).length, 1);

  const withClaims = roster({
    claimGuests: claimGuestsFromClaims([
      { guest_session_id: APP_SESSION, claimant_display_name: 'Sam' },
      { guest_session_id: null, claimant_display_name: 'Adam' },
    ]),
    localGuests: [{ guestSessionId: APP_SESSION, name: 'Sam' }],
  });
  assertEqual(withClaims.length, first.length);
  assertEqual(withClaims.filter((person) => person.name === 'Sam').length, 1);

  const duplicateUser = mergeSplitRoster({
    me: { userId: HOST, displayName: 'Adam' },
    members: [],
    claimGuests: [],
    localGuests: [],
    shareParticipants: [SHARE[0], { ...SHARE[0], id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' }],
    colors: COLORS,
  });
  assertEqual(duplicateUser.length, 1);
  assertEqual(duplicateUser[0]?.shareParticipantId, HOST_PART);
});

it('gives seat 0 to the receipt host when a group member opens the bill', () => {
  const people = roster();
  const viewer = people.find((person) => person.isYou);
  assertTrue(viewer?.userId === MEMBER, 'the viewer is the group member');
  assertEqual(serviceSeatFor(viewer!, HOST).isHost, false);

  const appSeats = people.map((person) => serviceSeatFor(person, HOST));
  const ordered = [...appSeats].sort(compareTableSeats);
  assertEqual(ordered[0]?.isHost, true);
  assertEqual(ordered[0]?.id, HOST);
  assertTrue(ordered.slice(1).every((seat) => seat.isHost === false), 'only the host occupies seat 0');

  const serverSeats: TableSeat[] = SHARE.map((row) => ({
    id: row.userId ?? `guest:${row.guestSessionId ?? row.id}`,
    isHost: row.userId === HOST,
    name: row.displayName,
    tieBreak: row.id,
  }));
  const party = 5;
  assertEqual(orderedPence(appSeats, 101, party), orderedPence(serverSeats, 101, party));
  assertEqual(unassignedSeatCount(party, people.length), unassignedSeatCount(party, SHARE.length));
  assertEqual(unassignedSeatCount(party, people.length), 1);
  const app = tableServiceShares({ totalPence: 101, partySize: party, seats: appSeats });
  const server = tableServiceShares({ totalPence: 101, partySize: party, seats: serverSeats });
  assertEqual(app.unassignedPence, server.unassignedPence);
});

it('sorts two guests named Sam by trimmed lowercase name and then id', () => {
  const people = mergeSplitRoster({
    me: { userId: HOST, displayName: 'Zoe Hart' },
    members: [],
    claimGuests: [],
    localGuests: [],
    shareParticipants: [
      { id: HOST_PART, userId: HOST, guestSessionId: null, displayName: 'Zoe', isGuest: false, isHost: true },
      { id: SAM_HIGH, userId: null, guestSessionId: SAM_HIGH, displayName: '  Sam ', isGuest: true, isHost: false },
      { id: SAM_LOW, userId: null, guestSessionId: SAM_LOW, displayName: 'Sam', isGuest: true, isHost: false },
    ],
    colors: COLORS,
  });
  const ordered = people.map((person) => serviceSeatFor(person, HOST)).sort(compareTableSeats);
  assertEqual(ordered.map((seat) => seat.tieBreak), [HOST_PART, SAM_LOW, SAM_HIGH]);
  assertEqual(ordered[0]?.isHost, true);
  const shares = tableServiceShares({ totalPence: 100, partySize: 3, seats: ordered });
  assertEqual(shares.shares[HOST], 34);
  assertEqual((shares.shares[`guest:${SAM_LOW}`] ?? 0) + (shares.shares[`guest:${SAM_HIGH}`] ?? 0) + (shares.shares[HOST] ?? 0), 100);
});

it('shows Split while a fraction of a unit is still open', () => {
  const half = TICKS_PER_UNIT / 2;
  const label = remainingCapacityLabel({
    mode: 'units',
    totalTicks: TICKS_PER_UNIT * 2,
    claimedTicks: TICKS_PER_UNIT + half,
    quantity: 2,
    claimantName: 'Adam',
  });
  assertEqual(label, 'Split');
  assertTrue(label !== 'Fully claimed', 'a half unit left is not fully claimed');
  assertEqual(remainingCapacityLabel({
    mode: 'units',
    totalTicks: TICKS_PER_UNIT * 4,
    claimedTicks: TICKS_PER_UNIT,
    quantity: 4,
  }), '3 of 4 left');
  assertEqual(unitStepperLabel(half), '1/2');
  assertEqual(unitCountForTicks(half), 0);
  assertTrue(unitCountForTicks(half) !== 1, 'a half unit is not rounded up to one');
  assertEqual(unitStepperLabel(TICKS_PER_UNIT), '1');
  assertEqual(unitStepperLabel(TICKS_PER_UNIT + TICKS_PER_UNIT / 4), '1 1/4');
});

it('keeps the share read from writing unchanged participant rows', () => {
  const migration = fs.readFileSync(
    `${process.cwd()}/supabase/migrations/20261202203000_share_seed_noop_and_seat_order.sql`,
    'utf8',
  ) as string;
  assertTrue(migration.includes('is_host IS DISTINCT FROM true'), 'host update skips a row that is already the host');
  assertTrue(migration.includes('display_name IS DISTINCT FROM public.share_public_host_name(v_host)'), 'host update skips an unchanged name');
  assertTrue(migration.includes('WHEN (OLD.* IS DISTINCT FROM NEW.*)'), 'unchanged participant updates do not broadcast');
  assertTrue(migration.includes('lower(btrim(p.display_name))'), 'seat order uses the trimmed lowercase name');
  assertTrue(migration.includes('list_receipt_share_participants'), 'the app can load share participants');
  assertTrue(migration.includes('INSERT INTO public.receipt_share_participants'), 'seeding still adds the host');
  assertTrue(!migration.includes('DROP FUNCTION public.get_shared_bill'), 'get_shared_bill stays in place');
  assertTrue(!migration.includes('DROP TABLE public.'), 'the migration does not drop a public table');
  assertTrue(migration.includes("'vat_pence'"), 'Build 14 bill keys stay on get_shared_bill');

  const split = fs.readFileSync(`${process.cwd()}/src/app/split.tsx`, 'utf8') as string;
  assertTrue(split.includes('initialServiceSelection'), 'open uses the saved mode');
  assertTrue(split.includes('listShareParticipants'), 'share participants load with the bill');
  assertTrue(split.includes('serviceSeatFor'), 'seats use the receipt host');
  assertTrue(split.includes('keyboardVerticalOffset={0}'), 'the add-person modal offset is zero');
  assertTrue(!split.includes("setServiceMode('table')"), 'opening the screen does not force 1 of N');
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
  throw new Error(`${failed} split hardening test${failed === 1 ? '' : 's'} failed`);
}
