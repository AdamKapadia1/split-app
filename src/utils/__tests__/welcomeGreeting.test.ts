import {
  INITIAL_WELCOME_STATE,
  isNewAccountByAuthTimestamps,
  reduceWelcomeSession,
  welcomeTitle,
} from '../welcomeGreeting';

const tests: { name: string; run: () => void }[] = [];

function it(name: string, run: () => void) {
  tests.push({ name, run });
}

function assertEqual(actual: unknown, expected: unknown) {
  const left = JSON.stringify(actual);
  const right = JSON.stringify(expected);
  if (left !== right) throw new Error(`expected ${right} but received ${left}`);
}

const created = '2026-12-01T18:00:00.000Z';
const firstSignIn = '2026-12-01T18:00:30.000Z';
const laterSignIn = '2026-12-01T20:00:00.000Z';

it('treats a missing last sign-in, or one within 120 seconds of creation, as a new account', () => {
  assertEqual(isNewAccountByAuthTimestamps(created, null), true);
  assertEqual(isNewAccountByAuthTimestamps(created, firstSignIn), true);
  assertEqual(isNewAccountByAuthTimestamps(created, laterSignIn), false);
});

it('shows Welcome to Velor for the signup session and Welcome back after sign-out or re-login', () => {
  const signedUp = reduceWelcomeSession(INITIAL_WELCOME_STATE, 'SIGNED_IN', 'user-1', true);
  assertEqual(signedUp.showWelcomeToVelor, true);
  assertEqual(welcomeTitle(true, 'Adam'), 'Welcome to Velor, Adam');

  const restored = reduceWelcomeSession(INITIAL_WELCOME_STATE, 'INITIAL_SESSION', 'user-1', true);
  assertEqual(restored.showWelcomeToVelor, true);

  const signedOut = reduceWelcomeSession(signedUp, 'SIGNED_OUT', 'user-1', true);
  assertEqual(signedOut.showWelcomeToVelor, false);
  const relogin = reduceWelcomeSession(signedOut, 'SIGNED_IN', 'user-1', true);
  assertEqual(relogin.showWelcomeToVelor, false);
  assertEqual(welcomeTitle(false, 'Adam'), 'Welcome back, Adam');
});

it('does not use split count — a returning account with no bills is still Welcome back', () => {
  const returning = reduceWelcomeSession(INITIAL_WELCOME_STATE, 'INITIAL_SESSION', 'user-1', false);
  assertEqual(returning.showWelcomeToVelor, false);
  assertEqual(welcomeTitle(false, null), 'Welcome back');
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
  throw new Error(`${failed} welcome greeting test${failed === 1 ? '' : 's'} failed`);
}
