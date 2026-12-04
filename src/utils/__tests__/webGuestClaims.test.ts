import { asShareError } from '../../services/billShareCore';
import { resetTelemetryForTests, setTelemetrySinkForTests } from '../../utils/sentry';
import {
  capGuestClaimTwelfths,
  guestClaimRejection,
  guestLedgerTicks,
  webGuestClaimPayload,
  webGuestJoinPayload,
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
  assertTrue(screen.includes('capGuestClaimTwelfths'), 'a full line is not submitted');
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
