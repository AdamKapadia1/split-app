import {
  SCAN_PHOTO_JPEG_QUALITY,
  SCAN_PHOTO_MAX_WIDTH,
  payloadKb,
  prepareScanPhoto,
  runAgileScan,
  scanPhotoBounds,
} from '../scanPlumbing';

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

it('keeps the scan photo at a sharp width and quality', () => {
  const bounds = scanPhotoBounds();
  assertTrue(bounds.maxWidth >= 1600, 'max width stays at least 1600');
  assertTrue(bounds.compress >= 0.85, 'jpeg quality stays at least 0.85');
  assertEqual(SCAN_PHOTO_MAX_WIDTH, 1600);
  assertEqual(SCAN_PHOTO_JPEG_QUALITY, 0.85);
});

it('falls back to the original capture when optimisation throws', async () => {
  const prepared = await prepareScanPhoto({
    uri: 'file://original.jpg',
    base64: 'original-bytes',
    manipulate: async () => {
      throw new Error('manipulator failed');
    },
  });
  assertEqual(prepared.uri, 'file://original.jpg');
  assertEqual(prepared.base64, 'original-bytes');
  assertTrue(payloadKb('abcd') >= 0, 'payload size is an integer kilobyte count');
});

it('does not let storage upload block or fail the receipt read', async () => {
  let uploadFinished = false;
  let scanObservedUpload = true;
  const parsed = await runAgileScan({
    prepare: async () => ({ base64: 'photo', payloadKb: 12 }),
    upload: () => new Promise((resolve) => {
      setTimeout(() => {
        uploadFinished = true;
        resolve();
      }, 40);
    }),
    scan: async () => {
      scanObservedUpload = uploadFinished;
      return { merchant: 'Mollie' };
    },
    save: async () => undefined,
  });
  assertEqual(parsed.merchant, 'Mollie');
  assertEqual(scanObservedUpload, false);
  assertEqual(uploadFinished, true);

  const survived = await runAgileScan({
    prepare: async () => ({ base64: 'photo', payloadKb: 4 }),
    upload: async () => {
      throw new Error('storage down');
    },
    scan: async () => 'receipt',
    save: async () => undefined,
  });
  assertEqual(survived, 'receipt');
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
  if (failed > 0) throw new Error(`${failed} build 19 scan plumbing test${failed === 1 ? '' : 's'} failed`);
}

void run();
