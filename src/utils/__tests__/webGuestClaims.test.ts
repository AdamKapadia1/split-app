import { asShareError } from '../../services/billShareCore';
import { summaryFromSharedBill } from '../canonicalLedger';
import { resetTelemetryForTests, setTelemetrySinkForTests } from '../../utils/sentry';
import {
  capGuestClaimTwelfths,
  claimsAfterGuestEdit,
  formatShareError,
  guestClaimDecision,
  guestClaimRejection,
  guestLedgerTicks,
  resolveWebGuestSession,
  webGuestClaimPayload,
  webGuestJoinPayload,
  webGuestPayPayload,
} from '../webGuestClaim';

(globalThis as { __DEV__?: boolean }).__DEV__ = false;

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

const GUEST = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PART = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ITEM = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const HOST = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

it('lets a new guest claim a whole item without 22023', () => {
  const claims: { participantId: string; twelfths: number | null }[] = [];
  assertEqual(guestClaimRejection({
    guestSessionId: GUEST,
    participantId: PART,
    quantity: 1,
    requestedTwelfths: 12,
    claims,
  }), null);
  assertEqual(capGuestClaimTwelfths({
    requested: 12,
    quantity: 1,
    participantId: PART,
    claims,
  }), 12);
  assertEqual(guestLedgerTicks(12), 720720);
  const payload = webGuestClaimPayload({
    itemId: ITEM,
    participantId: PART,
    guestSessionId: GUEST,
    displayName: 'Noah',
    twelfths: 12,
  });
  assertEqual(payload, {
    item_id: ITEM,
    participant_id: PART,
    claimed_twelfths: 12,
    guest_session_id: GUEST,
    display_name: 'Noah',
  });
  assertEqual(webGuestJoinPayload('Noah', GUEST), {
    display_name: 'Noah',
    guest_session_id: GUEST,
  });
});

it('lets a new guest claim 1 of 3 when a null fraction is only one unit', () => {
  const claims = [{ participantId: HOST, twelfths: null }];
  assertEqual(guestClaimRejection({
    guestSessionId: GUEST,
    participantId: PART,
    quantity: 3,
    requestedTwelfths: 12,
    claims,
  }), null);
  assertEqual(capGuestClaimTwelfths({
    requested: 12,
    quantity: 3,
    participantId: PART,
    claims,
  }), 12);
  assertEqual(guestLedgerTicks(12), 720720);
  assertTrue((guestLedgerTicks(12) ?? 0) < 3 * 720720, 'one unit is not the whole 3× line');
  const payload = webGuestClaimPayload({
    itemId: ITEM,
    participantId: PART,
    guestSessionId: GUEST,
    displayName: 'Noah',
    twelfths: 12,
  });
  assertEqual(payload?.claimed_twelfths, 12);
  assertEqual(payload?.guest_session_id, GUEST);
});

it('clears a guest claim without inserting claimed_ticks of 0', () => {
  const claims = [{ participantId: PART, twelfths: 12 }];
  assertEqual(guestClaimRejection({
    guestSessionId: GUEST,
    participantId: PART,
    quantity: 1,
    requestedTwelfths: 0,
    claims,
  }), null);
  assertEqual(capGuestClaimTwelfths({
    requested: 0,
    quantity: 1,
    participantId: PART,
    claims,
  }), 0);
  assertEqual(guestLedgerTicks(0), null);
  const payload = webGuestClaimPayload({
    itemId: ITEM,
    participantId: PART,
    guestSessionId: GUEST,
    displayName: 'Noah',
    twelfths: 0,
  });
  assertEqual(payload?.claimed_twelfths, 0);
  assertTrue(!('claimed_ticks' in (payload ?? {})), 'clear does not write a zero-tick claim');
});

it('rejects a temporary participant id and does not send a non-UUID guest session', () => {
  assertEqual(guestClaimRejection({
    guestSessionId: GUEST,
    participantId: 'local-guest',
    quantity: 1,
    requestedTwelfths: 12,
    claims: [],
  }), 'invalid_participant');
  assertEqual(webGuestClaimPayload({
    itemId: ITEM,
    participantId: 'local-guest',
    guestSessionId: GUEST,
    displayName: 'Noah',
    twelfths: 12,
  }), null);
  assertEqual(guestClaimRejection({
    guestSessionId: 'guest-session',
    participantId: PART,
    quantity: 1,
    requestedTwelfths: 12,
    claims: [],
  }), 'invalid_guest');
  const omitted = webGuestClaimPayload({
    itemId: ITEM,
    participantId: PART,
    guestSessionId: 'guest-session',
    displayName: 'Noah',
    twelfths: 12,
  });
  assertTrue(omitted != null && !('guest_session_id' in omitted), 'a non-UUID session is not sent');
});

it('names the BillShareService operation and keeps the SQLSTATE off the message text', () => {
  const recorded = { captures: [] as { message: string; tags: Record<string, string> }[] };
  let frame: { tags: Record<string, string> } | null = null;
  resetTelemetryForTests();
  setTelemetrySinkForTests({
    addBreadcrumb() {},
    withScope(callback) {
      const tags: Record<string, string> = {};
      frame = { tags };
      callback({
        setTag(key, value) {
          tags[key] = value;
        },
        setFingerprint() {},
      });
      frame = null;
    },
    captureException(error) {
      recorded.captures.push({ message: error.message, tags: { ...(frame?.tags ?? {}) } });
    },
  });
  const mapped = asShareError(
    { code: '22023', message: 'claim failed for ada@example.com' },
    'FAILED',
    'Could not update this split.',
    'mutateSharedBill',
  );
  assertEqual(mapped.code, 'INVALID');
  assertEqual(recorded.captures[0]?.tags.operation, 'mutateSharedBill');
  assertEqual(recorded.captures[0]?.tags.pgCode, '22023');
  assertEqual(recorded.captures[0]?.message, '[billshareservice:mutateSharedBill] Error (22023)');
  assertTrue(!recorded.captures[0]?.message.includes('unspecified'), 'operation is no longer unspecified');
  assertTrue(!recorded.captures[0]?.message.includes('ada@example.com'), 'the claim message is not sent to Sentry');
  resetTelemetryForTests();
});

it('allows a share-token guest to write only their own claims', () => {
  const migration = fs.readFileSync(`${process.cwd()}/supabase/migrations/20261204100000_fix_web_guest_claims.sql`, 'utf8');
  assertTrue(migration.includes('SECURITY DEFINER'), 'the guest claim writer is security definer');
  assertTrue(migration.includes('SET search_path = public'), 'search_path stays on public');
  assertTrue(migration.includes('LEAST(12, v_capacity)'), 'a null fraction is one unit');
  assertTrue(!migration.includes('WHEN c.claimed_twelfths IS NULL THEN v_capacity'), 'a null fraction is not the whole line');
  assertTrue(migration.includes('web_guest_apply_own_claim'), 'a failed ledger write no longer becomes 22023 for a guest');
  assertTrue(migration.includes("nullif(btrim(c.guest_session_id), '') = v_guest"), 'only that guest session is deleted');
  assertTrue(!/paid_by/i.test(migration), 'guests cannot change who paid');
  assertTrue(!/receipt_splits/i.test(migration), 'guests cannot rewrite receipt splits');
  assertTrue(migration.includes('REVOKE ALL ON FUNCTION public.web_guest_apply_own_claim(uuid, text, text, bigint, text) FROM PUBLIC, anon, authenticated'), 'anonymous clients cannot call the helper directly');
  assertTrue(migration.includes('guest_session_id = id::text'), 'a guest without a session still receives a UUID');
  const dedupe = migration.indexOf('SET guest_session_id = gen_random_uuid()::text');
  const index = migration.indexOf('CREATE UNIQUE INDEX IF NOT EXISTS receipt_share_participants_guest_session');
  const backfill = migration.lastIndexOf('ELSE p.id::text');
  assertTrue(dedupe >= 0 && index > dedupe, 'duplicates are split before the unique index is created');
  assertTrue(backfill > index, 'the session backfill runs after the unique index');
  assertTrue(migration.includes('(earlier.created_at, earlier.id) < (dup.created_at, dup.id)'), 'the earliest session id is kept');

  const screen = fs.readFileSync(`${process.cwd()}/src/app/s/[token].tsx`, 'utf8');
  assertTrue(screen.includes("I'm not listed") || screen.includes('I&apos;m not listed'), 'the name entry control stays');
  assertTrue(screen.includes('webGuestJoinPayload'), 'joining stores a guest session');
  assertTrue(screen.includes('webGuestClaimPayload'), 'item taps, fractions, clear, and steppers share one payload');
  assertTrue(screen.includes('guestClaimDecision'), 'a full line is not submitted');
  assertTrue(screen.includes('pointerEvents="box-none"'), 'split, fractions, and steppers are not nested in the row press');
  assertTrue(screen.includes('resolveWebGuestSession'), 'an empty local session still selects the seat');
  assertTrue(screen.includes('fetchLedgerSummary'), 'your share refreshes from the ledger summary');
  assertTrue(screen.includes('webGuestPayPayload'), 'pay uses the selected guest and not the host');
});

const LATTE = '11111111-1111-4111-8111-111111111111';
const COKE = '22222222-2222-4222-8222-222222222222';
const BURGER = '33333333-3333-4333-8333-333333333333';
const LEILA = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const OTHER_SESSION = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const SERVICE = 500;

function cafeBill(claims: { id: string; itemId: string; twelfths: number }[], paidId: string | null = null) {
  const people = [
    { id: HOST, displayName: 'Adam', isHost: true, isPaid: true },
    { id: PART, displayName: 'Noah', isHost: false, isPaid: paidId === PART },
    { id: LEILA, displayName: 'Leila', isHost: false, isPaid: paidId === LEILA },
  ];
  const lines = [
    { id: LATTE, quantity: 1, lineTotalPence: 380 },
    { id: COKE, quantity: 1, lineTotalPence: 200 },
    { id: BURGER, quantity: 3, lineTotalPence: 3750 },
  ];
  return summaryFromSharedBill({
    totalPence: 4330 + SERVICE,
    servicePence: SERVICE,
    serviceAssignment: 'proportional',
    participants: people,
    items: lines.map((line) => ({
      ...line,
      claimedBy: claims.filter((claim) => claim.itemId === line.id).map((claim) => ({
        id: claim.id,
        claimedTwelfths: claim.twelfths,
        isHost: claim.id === HOST,
      })),
    })),
  });
}

it('lets a new guest join, claim a latte, half a coke, and one burger, then pay', () => {
  const join = webGuestJoinPayload('Noah', GUEST);
  assertEqual(join, { display_name: 'Noah', guest_session_id: GUEST });
  const identity = resolveWebGuestSession({
    participantId: PART,
    serverSessionId: GUEST,
    storedSessionId: null,
    isHost: false,
    isPaid: false,
    userId: null,
  });
  assertEqual(identity.ok, true);
  if (!identity.ok) return;
  let claims: { participantId: string; twelfths: number | null }[] = [];
  const steps = [
    { itemId: LATTE, quantity: 1, requested: 12 },
    { itemId: COKE, quantity: 1, requested: 6 },
    { itemId: BURGER, quantity: 3, requested: 12 },
  ];
  const saved: { id: string; itemId: string; twelfths: number }[] = [];
  for (const step of steps) {
    const decision = guestClaimDecision({
      requested: step.requested,
      quantity: step.quantity,
      participantId: identity.participantId,
      claims,
    });
    assertEqual(decision.ok, true);
    if (!decision.ok) return;
    assertEqual(guestClaimRejection({
      guestSessionId: identity.guestSessionId,
      participantId: identity.participantId,
      quantity: step.quantity,
      requestedTwelfths: decision.twelfths,
      claims,
    }), null);
    const payload = webGuestClaimPayload({
      itemId: step.itemId,
      participantId: identity.participantId,
      guestSessionId: identity.guestSessionId,
      displayName: 'Noah',
      twelfths: decision.twelfths,
    });
    assertEqual(payload?.claimed_twelfths, decision.twelfths);
    assertEqual(payload?.guest_session_id, GUEST);
    claims = claimsAfterGuestEdit(claims, identity.participantId, decision.twelfths);
    saved.push({ id: identity.participantId, itemId: step.itemId, twelfths: decision.twelfths });
  }
  assertEqual(saved.map((row) => row.twelfths), [12, 6, 12]);
  assertEqual(guestLedgerTicks(12), 720720);
  assertEqual(guestLedgerTicks(6), 360360);
  const summary = cafeBill(saved);
  const mine = summary.participants.find((person) => person.id === PART);
  assertEqual(mine?.itemsPence, 380 + 100 + 1250);
  assertEqual(mine?.servicePence, 199);
  assertEqual(mine?.totalPence, 1929);
  assertEqual(summary.unclaimedTotalPence, 2901);
  assertTrue((mine?.itemsPence ?? 0) !== 3750, 'one burger is not the whole 3× line');
  const pay = webGuestPayPayload({ participantId: PART, isPaid: true, isHost: false });
  assertEqual(pay, { participant_id: PART, is_paid: true });
  const paid = cafeBill(saved, PART);
  assertEqual(paid.participants.find((person) => person.id === PART)?.owedPence, 0);
  assertEqual(webGuestPayPayload({ participantId: HOST, isPaid: true, isHost: true }), null);
});

it('lets Leila claim from an empty local session without a 22023 mismatch', () => {
  const storedSessionId = null;
  const identity = resolveWebGuestSession({
    participantId: LEILA,
    serverSessionId: LEILA,
    storedSessionId,
    isHost: false,
    isPaid: false,
    userId: null,
    hostUserId: HOST,
  });
  assertEqual(identity.ok, true);
  if (!identity.ok) return;
  assertEqual(identity.guestSessionId, LEILA);
  const mismatched = resolveWebGuestSession({
    participantId: LEILA,
    serverSessionId: LEILA,
    storedSessionId: OTHER_SESSION,
    isHost: false,
    isPaid: false,
    userId: null,
  });
  assertEqual(mismatched.ok && mismatched.guestSessionId, LEILA);
  const missing = resolveWebGuestSession({
    participantId: LEILA,
    serverSessionId: null,
    storedSessionId: null,
    isHost: false,
    isPaid: false,
    userId: null,
  });
  assertEqual(missing.ok, true);
  if (!missing.ok) return;
  assertEqual(missing.guestSessionId, null);
  const bare = webGuestClaimPayload({
    itemId: LATTE,
    participantId: LEILA,
    guestSessionId: missing.guestSessionId,
    displayName: 'Leila',
    twelfths: 12,
  });
  assertTrue(bare != null && !('guest_session_id' in bare), 'a missing session is not sent and is not a 22023');
  assertEqual(guestClaimRejection({
    guestSessionId: null,
    participantId: LEILA,
    quantity: 1,
    requestedTwelfths: 12,
    claims: [],
  }), null);
  assertEqual(guestClaimRejection({
    guestSessionId: LEILA,
    participantId: LEILA,
    quantity: 3,
    requestedTwelfths: 12,
    claims: [],
  }), null);
  const hostClaims = [{ participantId: HOST, twelfths: 12 }];
  const hostTap = resolveWebGuestSession({
    participantId: HOST,
    serverSessionId: null,
    storedSessionId: null,
    isHost: true,
    isPaid: true,
    userId: HOST,
    hostUserId: HOST,
    viewerIsHost: false,
  });
  assertEqual(hostTap.ok, false);
  if (hostTap.ok) return;
  assertEqual(hostTap.code, 'HOST_LOCKED');
  assertEqual(hostClaims, [{ participantId: HOST, twelfths: 12 }]);
  const latte = guestClaimDecision({ requested: 12, quantity: 1, participantId: LEILA, claims: [] });
  const burger = guestClaimDecision({ requested: 12, quantity: 3, participantId: LEILA, claims: [] });
  assertEqual(latte.ok && latte.twelfths, 12);
  assertEqual(burger.ok && burger.twelfths, 12);
  const summary = cafeBill([
    { id: LEILA, itemId: LATTE, twelfths: 12 },
    { id: LEILA, itemId: BURGER, twelfths: 12 },
  ]);
  const mine = summary.participants.find((person) => person.id === LEILA);
  assertEqual(mine?.itemsPence, 380 + 1250);
  assertEqual(mine?.servicePence, 188);
  assertEqual(mine?.totalPence, 1818);
  const full = guestClaimDecision({
    requested: 12,
    quantity: 1,
    participantId: LEILA,
    claims: [{ participantId: HOST, twelfths: 12 }],
  });
  assertEqual(full.ok, false);
  if (full.ok) return;
  assertEqual(full.code, 'FULL');
  assertTrue(full.message.includes('INVALID'), 'a blocked claim is shown, not dropped');
  assertTrue(formatShareError('INVALID', 'Could not update this split. (22023)', 'Could not update that item.').includes('22023'), 'the banner keeps the SQLSTATE');
  assertTrue(formatShareError('INVALID', 'Could not update this split. (22023)', 'Could not update that item.').includes('(INVALID)'), 'the banner keeps the service code');

  const migration = fs.readFileSync(`${process.cwd()}/supabase/migrations/20261204110000_fix_web_guest_end_to_end.sql`, 'utf8');
  assertTrue(migration.includes('web_guest_claim_seat'), 'an unpaid participant can claim without a stored session');
  assertTrue(migration.includes('recalculate_shared_bill(v_id, false)'), 'a guest refresh does not rewrite group balance rows');
  assertTrue(migration.includes('host items are confirmed by the host'), 'a host pill cannot be overwritten');
  assertTrue(migration.includes("c.status = 'claimed'"), 'paid claims are left in place');
  assertTrue(!/paid_by/i.test(migration), 'guests cannot change who paid');
  assertTrue(!/receipt_splits/i.test(migration), 'guests cannot rewrite receipt splits');
  assertTrue(migration.includes('guest_session_id IS NULL'), 'a missing session is filled from the participant');
});

it('calls apply_participant_item_ticks with bigint ticks, not numeric', () => {
  const defined = fs.readFileSync(`${process.cwd()}/supabase/migrations/20261204100000_fix_web_guest_claims.sql`, 'utf8');
  const signature = defined.slice(defined.indexOf('CREATE OR REPLACE FUNCTION public.apply_participant_item_ticks('));
  assertTrue(signature.includes('p_target_ticks bigint'), 'the real sixth argument is bigint');
  assertTrue(signature.includes('p_share_token text'), 'the real seventh argument is text');
  const caller = fs.readFileSync(`${process.cwd()}/supabase/migrations/20261204120000_fix_apply_participant_item_ticks_signature.sql`, 'utf8');
  assertTrue(caller.includes('SECURITY DEFINER'), 'the caller stays security definer');
  assertTrue(caller.includes('SET search_path = public'), 'search_path stays on public');
  assertTrue(caller.includes('v_row.target_ticks::bigint'), 'the tick argument is cast to bigint');
  assertTrue(caller.includes('END::bigint AS target_ticks'), 'the tick expression is bigint before the call');
  assertTrue(caller.includes('p_item_id::uuid'), 'the call uses the seven-argument signature');
  assertTrue(caller.includes('v_token::text'), 'the share token stays text');
  assertTrue(!caller.includes(`v_row.target_ticks,
      v_token`), 'the uncast numeric tick argument is gone');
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

if (failed > 0) throw new Error(`${failed} web guest claim test${failed === 1 ? '' : 's'} failed`);
