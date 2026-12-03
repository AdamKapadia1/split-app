import { readFileSync } from 'fs';

import { allocateClaimPence, TICKS_PER_UNIT } from '../ledgerMath';
import {
  buildCanonicalLedgerSummary,
  compareLedgerSeats,
  retainLedgerSummary,
  takeFreshLedgerSummary,
} from '../canonicalLedger';
import { SCAN_UPLOAD_GRACE_MS, runAgileScan } from '../scanPlumbing';
import { equalServiceEachLabel, equalSplitWayCount } from '../tableService';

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

type RepairClaim = {
  id: string;
  identity: string;
  status: 'claimed' | 'paid';
  ticks: number;
  pence: number;
  twelfths: number | null;
  createdAt: string;
};

function compareText(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function compareClaim(left: RepairClaim, right: RepairClaim): number {
  const created = compareText(left.createdAt, right.createdAt);
  if (created !== 0) return created;
  return compareText(left.id, right.id);
}

function explicitTicks(twelfths: number): number {
  return Math.trunc((Math.max(twelfths, 0) * TICK) / 12);
}

/** PostgreSQL BTRIM default: strip the space character from both ends. */
function btrim(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 32) start += 1;
  while (end > start && value.charCodeAt(end - 1) === 32) end -= 1;
  return value.slice(start, end);
}

/** Guest-first identity used by the repair pass. */
function repairClaimantKey(claimantUserId: string | null, guestSessionId: string | null, claimId: string): string {
  const guest = btrim(guestSessionId ?? '');
  if (guest !== '') return guest;
  if (claimantUserId != null && claimantUserId !== '') return claimantUserId;
  return claimId;
}

/**
 * FLOOR(remaining * LEAST(unpaid, capacity) / capacity).
 * Bigint division matches FLOOR for these non-negative operands, and a
 * non-positive capacity returns 0 without dividing.
 */
function proportionalClaimedPence(remainingPence: number, unpaidTicks: number, capacity: number): number {
  if (capacity <= 0 || unpaidTicks <= 0 || remainingPence <= 0) return 0;
  const claimed = Math.min(unpaidTicks, capacity);
  return Number((BigInt(remainingPence) * BigInt(claimed)) / BigInt(capacity));
}

/** Mirrors the paid-safe repair in the Build 19 audit migration. */
function planPaidSafeRepair(totalTicks: number, linePence: number, claims: readonly RepairClaim[]): RepairClaim[] {
  const activeTicks = claims.reduce((sum, claim) => sum + claim.ticks, 0);
  if (activeTicks <= totalTicks) return claims.map((claim) => ({ ...claim }));

  const paid = claims.filter((claim) => claim.status === 'paid');
  const paidTicks = paid.reduce((sum, claim) => sum + claim.ticks, 0);
  const paidPence = paid.reduce((sum, claim) => sum + claim.pence, 0);
  const capacity = Math.max(0, totalTicks - paidTicks);
  const grouped = new Map<string, RepairClaim[]>();
  for (const claim of claims) {
    if (claim.status === 'paid') continue;
    const rows = grouped.get(claim.identity) ?? [];
    rows.push(claim);
    grouped.set(claim.identity, rows);
  }

  const primaries: { claim: RepairClaim; explicit: number | null }[] = [];
  for (const rows of grouped.values()) {
    const ordered = [...rows].sort(compareClaim);
    const known = ordered.filter((row) => row.twelfths != null).map((row) => explicitTicks(row.twelfths ?? 0));
    primaries.push({ claim: ordered[0], explicit: known.length > 0 ? Math.max(...known) : null });
  }
  primaries.sort((left, right) => compareText(left.claim.identity, right.claim.identity) || compareText(left.claim.id, right.claim.id));

  const explicitRows = primaries.filter((row) => row.explicit != null);
  const explicitWeight = explicitRows.reduce((sum, row) => sum + (row.explicit ?? 0), 0);
  const grant = new Map<string, number>();
  if (explicitWeight <= capacity) {
    for (const row of explicitRows) grant.set(row.claim.id, row.explicit ?? 0);
  } else {
    let previousTicks = 0;
    let previousGranted = 0;
    for (const row of explicitRows) {
      const weight = row.explicit ?? 0;
      const given = allocateClaimPence(capacity, explicitWeight, previousTicks, previousGranted, weight);
      grant.set(row.claim.id, given);
      previousTicks += weight;
      previousGranted += given;
    }
  }
  const keptExplicit = [...grant.values()].reduce((sum, ticks) => sum + ticks, 0);
  const remaining = Math.max(0, totalTicks - paidTicks - keptExplicit);
  const nullRows = primaries.filter((row) => row.explicit == null);
  if (nullRows.length > 0) {
    const base = Math.trunc(remaining / nullRows.length);
    const extra = remaining % nullRows.length;
    nullRows.forEach((row, index) => grant.set(row.claim.id, base + (index < extra ? 1 : 0)));
  }

  const kept = primaries
    .map((row) => ({ row, ticks: grant.get(row.claim.id) ?? 0 }))
    .filter((row) => row.ticks > 0)
    .sort((left, right) => compareText(left.row.claim.identity, right.row.claim.identity) || compareText(left.row.claim.id, right.row.claim.id));
  const unpaidTicks = kept.reduce((sum, row) => sum + row.ticks, 0);
  const remainingPence = Math.max(0, linePence - paidPence);
  const pot = proportionalClaimedPence(remainingPence, unpaidTicks, capacity);
  const pence = new Map<string, number>();
  if (unpaidTicks > 0) {
    let previousTicks = 0;
    let previousPence = 0;
    for (const row of kept) {
      const allocated = allocateClaimPence(pot, unpaidTicks, previousTicks, previousPence, row.ticks);
      pence.set(row.row.claim.id, allocated);
      previousTicks += row.ticks;
      previousPence += allocated;
    }
  }

  return [
    ...paid.map((claim) => ({ ...claim })),
    ...kept.map((row) => ({ ...row.row.claim, ticks: row.ticks, pence: pence.get(row.row.claim.id) ?? 0 })),
  ];
}

function sourceBetween(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  if (from < 0) throw new Error(`missing ${start}`);
  const to = source.indexOf(end, from + start.length);
  if (to < 0) throw new Error(`missing ${end} after ${start}`);
  return source.slice(from, to);
}

it('keeps paid rows and explicit fractions when an item is over-ticked', () => {
  const quarter = explicitTicks(3);
  const repaired = planPaidSafeRepair(TICK, 900, [
    { id: 'paid', identity: 'ada', status: 'paid', ticks: 100, pence: 700, twelfths: null, createdAt: '1' },
    { id: 'bob', identity: 'bob', status: 'claimed', ticks: TICK, pence: 900, twelfths: 3, createdAt: '2' },
    { id: 'cara', identity: 'cara', status: 'claimed', ticks: TICK, pence: 900, twelfths: null, createdAt: '3' },
    { id: 'dee', identity: 'dee', status: 'claimed', ticks: TICK, pence: 900, twelfths: null, createdAt: '4' },
    { id: 'cara-again', identity: 'cara', status: 'claimed', ticks: TICK, pence: 1, twelfths: null, createdAt: '5' },
  ]);
  const paid = repaired.find((claim) => claim.id === 'paid');
  const bob = repaired.find((claim) => claim.id === 'bob');
  const cara = repaired.find((claim) => claim.id === 'cara');
  const dee = repaired.find((claim) => claim.id === 'dee');
  assertEqual(paid?.ticks, 100);
  assertEqual(paid?.pence, 700);
  assertEqual(bob?.ticks, quarter);
  assertTrue(bob?.ticks !== Math.trunc((TICK - 100) / 3), 'an explicit 3/12 share is not flattened into the even split');
  assertEqual(cara?.ticks, dee?.ticks);
  assertEqual((cara?.ticks ?? 0) + (dee?.ticks ?? 0) + (bob?.ticks ?? 0) + (paid?.ticks ?? 0), TICK);
  assertEqual(repaired.some((claim) => claim.id === 'cara-again'), false);
  const unpaidPence = repaired.filter((claim) => claim.status === 'claimed').reduce((sum, claim) => sum + claim.pence, 0);
  assertEqual(unpaidPence, 200);
  assertEqual(planPaidSafeRepair(TICK, 900, repaired), repaired);

  const pricedOnly = [
    { id: 'a', identity: 'a', status: 'claimed' as const, ticks: TICK / 2, pence: 800, twelfths: 6, createdAt: '1' },
    { id: 'b', identity: 'b', status: 'claimed' as const, ticks: TICK / 2, pence: 800, twelfths: 6, createdAt: '2' },
  ];
  assertEqual(planPaidSafeRepair(TICK, 100, pricedOnly), pricedOnly);
});

it('uses party size, then table headcount, then the people on the bill', () => {
  assertEqual(equalSplitWayCount(3, 4, 2), 3);
  assertEqual(equalSplitWayCount(null, 4, 2), 4);
  assertEqual(equalSplitWayCount(undefined, 0, 5), 5);
  assertEqual(equalSplitWayCount(null, null, 1), 2);
  const split = readFileSync(`${process.cwd()}/src/app/split.tsx`, 'utf8');
  assertTrue(
    split.includes('equalSplitWayCount(servicePartySize, receipt?.table_headcount, people.length)'),
    'equal mode falls through to the table headcount',
  );
  assertTrue(split.includes('Split ${splitWayCount} ways'), 'the equal label uses that headcount');
});

it('refetches the server summary after a claim or service change and drops a stale response', () => {
  const previous = { grandTotalPence: 8239 };
  const stale = takeFreshLedgerSummary(previous, { grandTotalPence: 1 }, 1, 2);
  assertEqual(stale, previous);
  const fresh = takeFreshLedgerSummary(previous, { grandTotalPence: 50 }, 2, 2);
  assertEqual(fresh?.grandTotalPence, 50);
  assertEqual(takeFreshLedgerSummary(fresh, null, 3, 3), fresh);

  const split = readFileSync(`${process.cwd()}/src/app/split.tsx`, 'utf8');
  const summary = sourceBetween(split, 'const refreshServerSummary', 'const goBack');
  const refresh = sourceBetween(split, 'async function refreshClaims', 'async function claimTicks');
  const save = sourceBetween(split, 'function saveService', 'function stepTable');
  assertTrue(summary.includes('summaryRequestSeqRef'), 'summary fetches carry a request number');
  assertTrue(summary.includes('fetchLedgerSummary'), 'the summary comes from the ledger RPC');
  assertTrue(summary.includes('takeFreshLedgerSummary'), 'a late or failed summary cannot wipe the screen');
  assertTrue(refresh.indexOf('refreshServerSummary') < refresh.indexOf('listBillItemClaims'), 'a claim refresh starts the summary with the new claims');
  assertTrue(refresh.includes('await summaryPromise'), 'the claim refresh applies that summary');
  assertTrue(save.indexOf('updateSplitSettings') < save.indexOf('refreshServerSummary'), 'saving service refetches after the write');
  assertTrue(split.includes('formatPence(personTotal)'), 'participant chips read the server summary');
});

it('keeps the repair off paid rows, trims seat names, and does not flatten explicit fractions', () => {
  const sql = readFileSync(`${process.cwd()}/supabase/migrations/20261203140000_build19_audit_fixes.sql`, 'utf8');
  const repair = sourceBetween(sql, 'DO $repair$', 'REVOKE ALL ON FUNCTION public.ledger_walk_pot');
  assertTrue(repair.includes('> COALESCE(i.total_ticks, 0)'), 'only over-ticked items are repaired');
  assertTrue(!repair.includes('> COALESCE(i.line_total_pence'), 'pence above the line does not select an item');
  assertTrue(!repair.includes('> i.line_total_pence'), 'pence above the line does not select an item');
  assertTrue(repair.includes("AND c.status = 'paid'"), 'paid rows are read and then left alone');
  assertTrue(repair.includes("AND status = 'claimed'"), 'tick rewrites skip paid rows');
  assertTrue(repair.includes("AND c.status = 'claimed'"), 'deleted duplicates are unpaid');
  assertTrue(repair.includes('WHEN share.claimed_twelfths IS NOT NULL'), 'explicit fractions stay explicit');
  assertTrue(repair.includes('GREATEST(share.claimed_twelfths, 0)::bigint * 720720 / 12'), 'explicit ticks come from the twelfth share');
  assertTrue(
    repair.includes('v_remaining_ticks := GREATEST(0, v_item.total_ticks - v_paid_ticks - v_explicit_ticks)'),
    'null-fraction people receive only the leftover ticks',
  );
  assertTrue(
    repair.includes("COALESCE(NULLIF(BTRIM(c.guest_session_id), ''), c.claimant_user_id::text, c.id::text)"),
    'one person with two rows gets one share, and a host-assigned guest stays distinct from the host',
  );
  assertTrue(repair.includes('v_remaining_ticks / v_null_count'), 'the remainder is split across people');
  assertTrue(!repair.includes('v_total / v_count'), 'the repair does not flatten every row to an even share');
  assertTrue(repair.includes("split.skip_share_sync', 'on'"), 'the repair does not rewrite stored twelfth fractions');
  assertTrue(!repair.includes('::float') && !repair.includes('double precision'), 'the repair stays in integer ticks and pence');
  assertTrue(sql.includes("lower(btrim(COALESCE(seated.elem->>'display_name', '')))"), 'seat order trims the name');
  assertTrue(sql.includes("lower(btrim(COALESCE(elem->>'display_name', '')))"), 'the seated limit uses the same trim');
  assertTrue(!sql.includes("lower(COALESCE(elem->>'display_name', ''))"), 'untrimmed seat names are gone');
});

function coalescesClaimantBeforeGuest(sql: string): string | null {
  const needle = 'COALESCE(';
  let from = 0;
  while (from < sql.length) {
    const start = sql.indexOf(needle, from);
    if (start < 0) return null;
    let depth = 0;
    let end = start;
    for (let i = start + needle.length - 1; i < sql.length; i += 1) {
      const ch = sql[i];
      if (ch === '(') depth += 1;
      else if (ch === ')') {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    const body = sql.slice(start, end + 1);
    const claimant = body.indexOf('claimant_user_id');
    const guest = body.indexOf('guest_session_id');
    if (claimant >= 0 && (guest < 0 || claimant < guest)) return body;
    from = end + 1;
  }
  return null;
}

function overClaimedFraction(id: string, identity: string, twelfths: number, createdAt: string, linePence: number): RepairClaim {
  return {
    id,
    identity,
    status: 'claimed',
    ticks: TICK,
    pence: linePence,
    twelfths,
    createdAt,
  };
}

it('keeps host-assigned guests distinct and charges only the claimed slice of remaining pence', () => {
  const hostId = 'host-1';
  assertEqual(repairClaimantKey(hostId, null, 'host-row'), hostId);
  assertEqual(repairClaimantKey(hostId, '', 'host-row'), hostId);
  assertEqual(repairClaimantKey(hostId, '   ', 'host-row'), hostId);
  assertEqual(repairClaimantKey(hostId, 'guest_a', 'guest-row'), 'guest_a');
  assertEqual(repairClaimantKey(hostId, ' guest_b ', 'guest-row'), 'guest_b');
  assertEqual(repairClaimantKey(null, 'guest_a', 'guest-row'), 'guest_a');
  assertEqual(repairClaimantKey('user-b', null, 'user-row'), 'user-b');
  assertEqual(repairClaimantKey(null, null, 'orphan'), 'orphan');

  const seated = planPaidSafeRepair(TICK, 3000, [
    { id: 'host', identity: repairClaimantKey(hostId, null, 'host'), status: 'claimed', ticks: TICK, pence: 3000, twelfths: null, createdAt: '1' },
    { id: 'guest-a', identity: repairClaimantKey(hostId, 'guest_a', 'guest-a'), status: 'claimed', ticks: TICK, pence: 3000, twelfths: null, createdAt: '2' },
    { id: 'guest-b', identity: repairClaimantKey(hostId, 'guest_b', 'guest-b'), status: 'claimed', ticks: TICK, pence: 3000, twelfths: null, createdAt: '3' },
  ]);
  assertEqual(seated.map((claim) => claim.id), ['guest-a', 'guest-b', 'host']);
  assertEqual(new Set(seated.map((claim) => claim.identity)).size, 3);
  assertEqual(seated.reduce((sum, claim) => sum + claim.ticks, 0), TICK);

  const duplicateGuest = planPaidSafeRepair(TICK, 3000, [
    overClaimedFraction('a1', repairClaimantKey(hostId, 'guest_a', 'a1'), 4, '1', 3000),
    {
      id: 'a2',
      identity: repairClaimantKey(null, 'guest_a', 'a2'),
      status: 'claimed',
      ticks: TICK,
      pence: 1,
      twelfths: null,
      createdAt: '2',
    },
    overClaimedFraction('b', repairClaimantKey(hostId, 'guest_b', 'b'), 4, '3', 3000),
  ]);
  assertEqual(duplicateGuest.map((claim) => claim.id), ['a1', 'b']);
  assertEqual(duplicateGuest.every((claim) => claim.ticks === explicitTicks(4)), true);
  assertEqual(duplicateGuest.map((claim) => claim.pence), [1000, 1000]);

  const thirty = planPaidSafeRepair(TICK, 3000, [
    overClaimedFraction('c1', 'guest_a', 4, '1', 3000),
    overClaimedFraction('c2', 'guest_b', 4, '2', 3000),
  ]);
  assertEqual(proportionalClaimedPence(3000, explicitTicks(4) * 2, TICK), 2000);
  assertEqual(thirty.map((claim) => claim.ticks), [explicitTicks(4), explicitTicks(4)]);
  assertEqual(thirty.map((claim) => claim.pence), [1000, 1000]);
  assertEqual(3000 - thirty.reduce((sum, claim) => sum + claim.pence, 0), 1000);
  assertEqual(thirty.some((claim) => claim.pence === 1500), false);
  assertEqual(planPaidSafeRepair(TICK, 3000, thirty), thirty);

  const ten = planPaidSafeRepair(TICK, 1000, [
    overClaimedFraction('c1', 'guest_a', 4, '1', 1000),
    overClaimedFraction('c2', 'guest_b', 4, '2', 1000),
  ]);
  assertEqual(proportionalClaimedPence(1000, explicitTicks(4) * 2, TICK), 666);
  assertEqual(ten.map((claim) => claim.pence), [333, 333]);
  assertEqual(1000 - ten.reduce((sum, claim) => sum + claim.pence, 0), 334);
  assertEqual(planPaidSafeRepair(TICK, 1000, ten), ten);

  const full = planPaidSafeRepair(TICK, 1000, [
    overClaimedFraction('c1', 'guest_a', 4, '1', 1000),
    overClaimedFraction('c2', 'guest_b', 4, '2', 1000),
    overClaimedFraction('c3', 'guest_c', 4, '3', 1000),
  ]);
  assertEqual(proportionalClaimedPence(1000, TICK, TICK), 1000);
  assertEqual(full.map((claim) => claim.pence), [333, 333, 334]);
  assertEqual(full.reduce((sum, claim) => sum + claim.pence, 0), 1000);
  assertEqual(planPaidSafeRepair(TICK, 1000, full), full);

  const quarter = explicitTicks(3);
  const mixed = planPaidSafeRepair(TICK, 4000, [
    { id: 'paid-a', identity: 'guest_a', status: 'paid', ticks: quarter, pence: 1000, twelfths: 3, createdAt: '1' },
    overClaimedFraction('open-b', 'guest_b', 3, '2', 4000),
  ]);
  assertEqual(proportionalClaimedPence(3000, quarter, TICK - quarter), 1000);
  const paidA = mixed.find((claim) => claim.id === 'paid-a');
  const openB = mixed.find((claim) => claim.id === 'open-b');
  assertEqual(paidA?.status, 'paid');
  assertEqual(paidA?.ticks, quarter);
  assertEqual(paidA?.pence, 1000);
  assertEqual(openB?.ticks, quarter);
  assertEqual(openB?.pence, 1000);
  assertEqual(4000 - (paidA?.pence ?? 0) - (openB?.pence ?? 0), 2000);
  assertEqual(planPaidSafeRepair(TICK, 4000, mixed), mixed);

  const paidPastLine = TICK + quarter;
  const exhausted = planPaidSafeRepair(TICK, 4000, [
    { id: 'paid', identity: 'ada', status: 'paid', ticks: paidPastLine, pence: 1000, twelfths: null, createdAt: '1' },
    overClaimedFraction('open', 'bob', 3, '2', 4000),
  ]);
  assertEqual(proportionalClaimedPence(3000, quarter, 0), 0);
  assertEqual(exhausted.map((claim) => ({ id: claim.id, status: claim.status, ticks: claim.ticks, pence: claim.pence })), [
    { id: 'paid', status: 'paid', ticks: paidPastLine, pence: 1000 },
  ]);
  assertEqual(planPaidSafeRepair(TICK, 4000, exhausted), exhausted);

  const sql = readFileSync(`${process.cwd()}/supabase/migrations/20261203140000_build19_audit_fixes.sql`, 'utf8');
  const repair = sourceBetween(sql, 'DO $repair$', 'REVOKE ALL ON FUNCTION public.ledger_walk_pot');
  const guestFirst = "COALESCE(NULLIF(BTRIM(c.guest_session_id), ''), c.claimant_user_id::text, c.id::text)";
  assertEqual(repair.split(guestFirst).length - 1, 2);
  assertEqual(coalescesClaimantBeforeGuest(repair), null);
  assertTrue(!repair.includes('COALESCE(c.claimant_user_id::text, c.guest_session_id, c.id::text)'), 'the repair no longer keys a guest by the host user id');
  const guestJoin = repair.indexOf("nullif(btrim(c.guest_session_id), '') IS NOT NULL");
  const userJoin = repair.indexOf('p.user_id = c.claimant_user_id');
  assertTrue(guestJoin >= 0 && userJoin > guestJoin, 'the twelfth-share lookup matches the guest session before the user id');
  assertTrue(
    repair.includes('v_remaining_pence := GREATEST(0::bigint, v_item.line_total_pence - v_paid_pence);'),
    'remaining pence is the line minus paid pence',
  );
  assertTrue(
    repair.includes('(v_remaining_pence::numeric * LEAST(v_unpaid_ticks, v_capacity)::numeric)'),
    'the pot is the claimed fraction of remaining pence',
  );
  assertTrue(repair.includes('/ v_capacity::numeric'), 'the claimed fraction is divided by remaining capacity');
  assertTrue(repair.includes('ELSE 0::bigint'), 'a zero capacity does not divide');
  assertTrue(repair.includes('ledger_allocate_claim_pence('), 'the claimed pot is walked in deterministic order');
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
