import {
  inviteFailureMessage,
  isExpectedInviteFailure,
  isValidInviteEmail,
  normalizeInviteEmail,
  parseGroupInviteRpc,
} from '../groupInvite';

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

const MEMBER = {
  user_id: '11111111-1111-4111-8111-111111111111',
  role: 'member',
  joined_at: '2026-12-01T10:00:00.000Z',
  email: 'ada@example.com',
  phone: null,
  full_name: 'Ada',
  avatar_url: null,
  payment_link: null,
};

it('normalizes invite emails before the RPC', () => {
  assertEqual(normalizeInviteEmail('  Ada@Example.com '), 'ada@example.com');
  assertEqual(normalizeInviteEmail('ada@example.com'), 'ada@example.com');
  assertTrue(isValidInviteEmail('  Ada@Example.com '), 'a padded address is valid');
  assertTrue(isValidInviteEmail('name@example.com'), 'placeholder shape is valid');
  assertTrue(!isValidInviteEmail(''), 'empty is invalid');
  assertTrue(!isValidInviteEmail('ada'), 'missing domain is invalid');
  assertTrue(!isValidInviteEmail('ada@'), 'missing host is invalid');
  assertTrue(!isValidInviteEmail('ada@example'), 'missing dot is invalid');
  assertTrue(!isValidInviteEmail('ada example@mail.com'), 'spaces are invalid');
});

it('reads an added member without treating it as a failure', () => {
  const parsed = parseGroupInviteRpc({ ok: true, status: 'added', member: MEMBER });
  assertTrue(parsed.ok, 'added is success');
  if (!parsed.ok) return;
  assertEqual(parsed.status, 'added');
  assertEqual(parsed.member.userId, MEMBER.user_id);
  assertEqual(parsed.member.email, 'ada@example.com');
  assertEqual(parsed.member.fullName, 'Ada');
  assertEqual(parsed.member.role, 'member');
  assertTrue(!isExpectedInviteFailure('added'), 'success is not a sentry failure');
});

it('maps not_found and already_member to calm copy and skips sentry', () => {
  const missing = parseGroupInviteRpc({ ok: false, status: 'not_found' });
  const duplicate = parseGroupInviteRpc({ ok: false, status: 'already_member' });
  const invalid = parseGroupInviteRpc({ ok: false, status: 'invalid_email' });
  assertEqual(missing, { ok: false, status: 'not_found' });
  assertEqual(duplicate, { ok: false, status: 'already_member' });
  assertEqual(invalid, { ok: false, status: 'invalid_email' });
  assertEqual(inviteFailureMessage('not_found'), 'No Velor account found for that email. Ask them to sign up first.');
  assertEqual(inviteFailureMessage('already_member'), 'That person is already in this group.');
  assertEqual(inviteFailureMessage('invalid_email'), 'Please enter a valid email address.');
  assertTrue(isExpectedInviteFailure('not_found') && isExpectedInviteFailure('already_member') && isExpectedInviteFailure('invalid_email'), 'expected outcomes stay out of sentry');
  assertEqual(parseGroupInviteRpc({ ok: false, status: 'no_data_found' }).status, 'unexpected');
  assertTrue(!isExpectedInviteFailure('unexpected'), 'unknown statuses are reported');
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
  throw new Error(`${failed} group invite test${failed === 1 ? '' : 's'} failed`);
}
