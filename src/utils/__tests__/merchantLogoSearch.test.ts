import {
  merchantMonogram,
  monogramSurfaceColor,
  getMerchantLogoUrl,
} from '../merchantLogos';
import {
  MERCHANT_LOGO_STORAGE_PREFIX,
  clearMerchantLogoSearchMemoryForTests,
  resetMerchantLogoSearchForTests,
  searchMerchantLogo,
  setMerchantLogoSearchPersistenceForTests,
  type MerchantLogoStore,
} from '../merchantLogoSearch';

const tests: { name: string; run: () => Promise<void> }[] = [];

function it(name: string, run: () => Promise<void>) {
  tests.push({
    name,
    run: async () => {
      resetMerchantLogoSearchForTests();
      try {
        await run();
      } finally {
        resetMerchantLogoSearchForTests();
      }
    },
  });
}

function assertEqual(actual: unknown, expected: unknown) {
  const left = JSON.stringify(actual);
  const right = JSON.stringify(expected);
  if (left !== right) throw new Error(`expected ${right} but received ${left}`);
}

function assertTrue(value: boolean, message: string) {
  if (!value) throw new Error(message);
}

function withClientId<T>(value: string | undefined, run: () => Promise<T>): Promise<T> {
  const previous = process.env.EXPO_PUBLIC_BRANDFETCH_CLIENT_ID;
  if (value === undefined) delete process.env.EXPO_PUBLIC_BRANDFETCH_CLIENT_ID;
  else process.env.EXPO_PUBLIC_BRANDFETCH_CLIENT_ID = value;
  return run().finally(() => {
    if (previous === undefined) delete process.env.EXPO_PUBLIC_BRANDFETCH_CLIENT_ID;
    else process.env.EXPO_PUBLIC_BRANDFETCH_CLIENT_ID = previous;
  });
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function withFetch(impl: typeof fetch, run: () => Promise<void>): Promise<void> {
  const previous = globalThis.fetch;
  globalThis.fetch = impl;
  try {
    await run();
  } finally {
    globalThis.fetch = previous;
  }
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error('timed out waiting for brand search');
}

function memoryStore(): { data: Map<string, string>; store: MerchantLogoStore } {
  const data = new Map<string, string>();
  return {
    data,
    store: {
      async getItem(key) {
        return data.get(key) ?? null;
      },
      async setItem(key, value) {
        data.set(key, value);
      },
      async removeItem(key) {
        data.delete(key);
      },
    },
  };
}

it('tier 1 fast path returns a logo url synchronously without calling fetch', async () => {
  let calls = 0;
  await withFetch(async () => {
    calls += 1;
    throw new Error('fetch should not run for a known brand');
  }, () => withClientId('client', async () => {
    const tesco = getMerchantLogoUrl('Tesco');
    const nandos = getMerchantLogoUrl("Nando's");
    const zara = getMerchantLogoUrl('Zara');
    const dishoom = getMerchantLogoUrl('Dishoom');
    assertTrue(typeof tesco === 'string', 'tesco url is a string, not a promise');
    assertEqual(
      tesco,
      `https://cdn.brandfetch.io/domain/${encodeURIComponent('tesco.com')}/w/128/h/128/fallback/404/icon?c=${encodeURIComponent('client')}`,
    );
    assertTrue(nandos?.includes('nandos.co.uk') === true, 'nandos stays on the local map');
    assertTrue(zara?.includes('zara.com') === true, 'zara stays on the local map');
    assertTrue(dishoom?.includes('dishoom.com') === true, 'dishoom stays on the local map');
    assertEqual(getMerchantLogoUrl('Jo Malone'), null);
    assertEqual(await searchMerchantLogo('Tesco'), null);
    assertEqual(await searchMerchantLogo("Nando's"), null);
    assertEqual(await searchMerchantLogo('Zara'), null);
    assertEqual(await searchMerchantLogo('Dishoom'), null);
    assertEqual(await searchMerchantLogo('TESCO #204'), null);
    assertEqual(calls, 0);
  }));
});

it('searches brandfetch for an unknown brand, caches the logo, and dedupes concurrent requests', async () => {
  let calls = 0;
  let requested = '';
  let release: ((response: Response) => void) | null = null;
  const icon = 'https://cdn.brandfetch.io/jomalone/icon.png';
  await withFetch((input, init) => {
    calls += 1;
    requested = requestUrl(input);
    assertTrue(init?.signal instanceof AbortSignal, 'search should time out through an abort signal');
    return new Promise((resolve, reject) => {
      const abort = () => reject(new Error('aborted'));
      if (init?.signal?.aborted) {
        abort();
        return;
      }
      init?.signal?.addEventListener('abort', abort, { once: true });
      release = (response) => {
        init?.signal?.removeEventListener('abort', abort);
        resolve(response);
      };
    });
  }, () => withClientId('a+b c', async () => {
    const first = searchMerchantLogo('JO MALONE #104');
    const second = searchMerchantLogo('Jo Malone');
    await waitFor(() => calls === 1);
    assertEqual(calls, 1);
    assertTrue(requested.includes('/v2/search/jo%20malone?'), `query was ${requested}`);
    assertTrue(requested.includes(`c=${encodeURIComponent('a+b c')}`), `client id was ${requested}`);
    release?.(jsonResponse([{ name: 'Jo Malone', domain: 'jomalone.com', icon }]));
    assertEqual(await first, icon);
    assertEqual(await second, icon);
    assertEqual(await searchMerchantLogo('jo malone'), icon);
    assertEqual(calls, 1);
  }));
});

it('rehydrates a persisted logo without searching again', async () => {
  let calls = 0;
  const icon = 'https://cdn.brandfetch.io/jomalone/icon.png';
  const box = memoryStore();
  setMerchantLogoSearchPersistenceForTests(box.store);
  await withFetch(async () => {
    calls += 1;
    return jsonResponse([{ name: 'Jo Malone', domain: 'jomalone.com', icon }]);
  }, () => withClientId('client', async () => {
    assertEqual(await searchMerchantLogo('Jo Malone'), icon);
    assertEqual(calls, 1);
    assertEqual(box.data.get(`${MERCHANT_LOGO_STORAGE_PREFIX}jo malone`), icon);
    clearMerchantLogoSearchMemoryForTests();
    assertEqual(await searchMerchantLogo('JO MALONE'), icon);
    assertEqual(calls, 1);
  }));
});

it('failed, empty, and offline searches fall back to a monogram without throwing', async () => {
  const failures: { name: string; respond: () => Promise<Response> | Response }[] = [
    { name: 'Another Brother', respond: () => { throw new Error('offline'); } },
    { name: 'Corner Shop', respond: () => jsonResponse({ message: 'nope' }, 404) },
    { name: 'Night Bakery', respond: () => jsonResponse({ message: 'down' }, 503) },
    { name: 'Little Gem', respond: () => new Response('not-json', { status: 200 }) },
    { name: 'Quiet Room', respond: () => jsonResponse([]) },
    { name: 'Blue Door', respond: () => jsonResponse({ brands: [] }) },
  ];
  let calls = 0;
  await withFetch(async () => {
    calls += 1;
    const failure = failures[calls - 1];
    if (!failure) return jsonResponse([]);
    return failure.respond();
  }, () => withClientId('client', async () => {
    for (const failure of failures) {
      assertEqual(await searchMerchantLogo(failure.name), null);
      assertTrue(merchantMonogram(failure.name).length > 0, `${failure.name} still has a monogram`);
    }
    assertEqual(calls, failures.length);
    assertEqual(await searchMerchantLogo('Another Brother'), null);
    assertEqual(calls, failures.length);
    assertEqual(merchantMonogram('Another Brother'), 'AB');
    assertEqual(merchantMonogram('Jo Malone'), 'JM');
  }));
});

it('builds a brandfetch cdn icon from the domain when the search result has no icon', async () => {
  await withFetch(async (input) => {
    assertTrue(requestUrl(input).includes('/v2/search/jo%20malone?'), requestUrl(input));
    return jsonResponse([
      { name: 'Not a logo' },
      { name: 'Jo Malone London', domain: 'https://www.jomalone.com/uk', icon: null },
    ]);
  }, () => withClientId('cid', async () => {
    assertEqual(
      await searchMerchantLogo('Jo Malone'),
      `https://cdn.brandfetch.io/domain/${encodeURIComponent('jomalone.com')}/w/128/h/128/fallback/404/icon?c=${encodeURIComponent('cid')}`,
    );
  }));
});

it('does not search placeholders, blanks, or a missing client id', async () => {
  let calls = 0;
  await withFetch(async () => {
    calls += 1;
    return jsonResponse([{ icon: 'https://cdn.brandfetch.io/example.png', domain: 'example.com' }]);
  }, async () => {
    await withClientId('client', async () => {
      assertEqual(await searchMerchantLogo('Receipt'), null);
      assertEqual(await searchMerchantLogo('  BILL  '), null);
      assertEqual(await searchMerchantLogo('Unknown'), null);
      assertEqual(await searchMerchantLogo('Receipt 12'), null);
      assertEqual(await searchMerchantLogo('   '), null);
      assertEqual(await searchMerchantLogo(null), null);
      assertEqual(await searchMerchantLogo(undefined), null);
    });
    await withClientId(undefined, async () => {
      assertEqual(await searchMerchantLogo('Jo Malone'), null);
      assertEqual(getMerchantLogoUrl('Tesco'), null);
    });
    assertEqual(calls, 0);
  });
});

it('builds monograms for multi-word, single-word, and placeholder names', async () => {
  assertEqual(merchantMonogram('Another Brother'), 'AB');
  assertEqual(merchantMonogram('Jo Malone'), 'JM');
  assertEqual(merchantMonogram("Mollie's"), 'MO');
  assertEqual(merchantMonogram('Bakery'), 'BA');
  assertEqual(merchantMonogram(''), '');
  assertEqual(merchantMonogram('   '), '');
  assertEqual(merchantMonogram(null), '');
  assertEqual(merchantMonogram(undefined), '');
  assertEqual(merchantMonogram('Receipt'), '');
  assertEqual(merchantMonogram('BILL'), '');
  assertEqual(merchantMonogram('Unknown'), '');
  assertEqual(merchantMonogram('Receipt 9'), '');

  for (const name of ['Another Brother', 'Bakery', "Mollie's", 'Jo Malone']) {
    const color = monogramSurfaceColor(name);
    assertEqual(monogramSurfaceColor(`  ${name}  `), color);
    assertTrue(/^#[0-9a-f]{6}$/i.test(color), `${name} surface should be hex`);
    const red = Number.parseInt(color.slice(1, 3), 16);
    const green = Number.parseInt(color.slice(3, 5), 16);
    const blue = Number.parseInt(color.slice(5, 7), 16);
    assertTrue(red <= 40 && green <= 48 && blue <= 64, `${name} surface ${color} should stay obsidian`);
  }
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
  if (failed > 0) throw new Error(`${failed} merchant logo search test${failed === 1 ? '' : 's'} failed`);
}

void run();
