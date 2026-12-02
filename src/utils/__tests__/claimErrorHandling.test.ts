import {
  claimOutcomeFromRpc,
  claimOutcomeFromThrown,
  claimScreenMessage,
  guardClaimRequest,
  reportClaimOutcome,
  type ClaimOutcome,
} from '../claimOutcome';
import type { TelemetryHints } from '../errorClassification';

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

const here = `${process.cwd()}/src`;

function deliver(body: unknown, report: (error: unknown, hints?: TelemetryHints) => void): { outcome: ClaimOutcome; screen: string | null; calls: number } {
  let calls = 0;
  const counting = (error: unknown, hints?: TelemetryHints) => {
    calls += 1;
    report(error, hints);
  };
  const outcome = claimOutcomeFromRpc(body);
  reportClaimOutcome(outcome, counting, { billItemId: 'item-1', requestedTicks: 720720, sqlstate: outcome.ok ? undefined : outcome.sqlstate });
  return { outcome, screen: claimScreenMessage(outcome), calls };
}

it('maps insufficient remaining, already paid, and complimentary items to quiet outcomes with zero Sentry calls', () => {
  const report = () => {
    throw new Error('Sentry must not be called');
  };
  const insufficient = deliver({ ok: false, code: 'INSUFFICIENT_REMAINING', remaining_ticks: 0, last_claimant_name: 'Adam' }, report);
  assertEqual(insufficient.calls, 0);
  assertEqual(insufficient.outcome.ok, false);
  if (!insufficient.outcome.ok) assertEqual(insufficient.outcome.category, 'conflict');
  assertEqual(insufficient.screen, 'Claimed by Adam.');

  const paid = deliver({ ok: false, code: 'ALREADY_PAID' }, report);
  assertEqual(paid.calls, 0);
  if (!paid.outcome.ok) assertEqual(paid.outcome.category, 'conflict');

  const complimentary = deliver({ ok: false, code: 'COMPLIMENTARY_ITEM' }, report);
  assertEqual(complimentary.calls, 0);
  if (!complimentary.outcome.ok) assertEqual(complimentary.outcome.category, 'validation');
});

it('reports an unexpected system or network fault once, and the screen does not report it again', () => {
  const calls: TelemetryHints[] = [];
  const report = (_error: unknown, hints?: TelemetryHints) => {
    calls.push(hints ?? {});
  };
  const system = deliver({ ok: false, code: 'SYSTEM', sqlstate: '23514' }, report);
  assertEqual(system.calls, 1);
  assertEqual(calls[0]?.tags?.domain, 'claim');
  assertEqual(calls[0]?.tags?.rpc_code, 'SYSTEM');
  assertEqual(calls[0]?.tags?.pg_code, '23514');
  assertEqual(calls[0]?.operation, 'claim');
  assertTrue(system.screen !== null, 'screen still gets calm copy');

  const network = claimOutcomeFromThrown(new Error('Network request failed'));
  reportClaimOutcome(network, report, { billItemId: 'item-1', requestedTicks: 1 });
  claimScreenMessage(network);
  assertEqual(calls.length, 2);
  assertEqual(network.ok, false);
  if (!network.ok) assertEqual(network.category, 'system');
});

it('rejects placeholder participant ids before any report', () => {
  const guarded = guardClaimRequest({
    requestedTicks: 720720,
    onBehalfOfUserId: '22222222-2222-4222-a222-222222222222',
  });
  assertTrue(guarded !== null && guarded.ok === false, 'placeholder must be rejected');
  if (guarded && !guarded.ok) assertEqual(guarded.category, 'validation');
  let calls = 0;
  if (guarded) reportClaimOutcome(guarded, () => { calls += 1; });
  assertEqual(calls, 0);
});

it('keeps claim reporting inside the service and out of the split screen', () => {
  const service = fs.readFileSync(`${here}/services/ReceiptService.ts`, 'utf8');
  const split = fs.readFileSync(`${here}/app/split.tsx`, 'utf8');
  assertTrue(service.includes('reportClaimOutcome'), 'service reports a claim once');
  assertTrue(!service.includes("code: 'CLAIM_FAILED'"), 'service no longer emits opaque CLAIM_FAILED');
  assertTrue(!split.includes('CLAIM_FAILED'), 'split screen must not report the claim again');
  assertTrue(!split.includes('Sarah'), 'split screen has no Sarah fixture');
  assertTrue(!split.includes('Mike'), 'split screen has no Mike fixture');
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
  throw new Error(`${failed} claim error handling test${failed === 1 ? '' : 's'} failed`);
}
