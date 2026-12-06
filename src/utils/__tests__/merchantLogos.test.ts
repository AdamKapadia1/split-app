import {
  curatedMerchantDomainCount,
  getMerchantLogoUrl,
  normalizeMerchantName,
  resolveMerchantDomain,
  sanitizeDomain,
} from '../merchantLogos';

const tests: { name: string; run: () => void }[] = [];

function it(name: string, run: () => void) {
  tests.push({ name, run });
}

function assertEqual(actual: unknown, expected: unknown) {
  const left = JSON.stringify(actual);
  const right = JSON.stringify(expected);
  if (left !== right) {
    throw new Error(`expected ${right} but received ${left}`);
  }
}

function assertTrue(value: boolean, message: string) {
  if (!value) throw new Error(message);
}

function withClientId<T>(value: string | undefined, run: () => T): T {
  const previous = process.env.EXPO_PUBLIC_BRANDFETCH_CLIENT_ID;
  if (value === undefined) delete process.env.EXPO_PUBLIC_BRANDFETCH_CLIENT_ID;
  else process.env.EXPO_PUBLIC_BRANDFETCH_CLIENT_ID = value;
  try {
    return run();
  } finally {
    if (previous === undefined) delete process.env.EXPO_PUBLIC_BRANDFETCH_CLIENT_ID;
    else process.env.EXPO_PUBLIC_BRANDFETCH_CLIENT_ID = previous;
  }
}

it('normalizes diacritics, apostrophes, ampersand chains, and trailing receipt noise', () => {
  assertEqual(normalizeMerchantName(null), '');
  assertEqual(normalizeMerchantName(undefined), '');
  assertEqual(normalizeMerchantName(''), '');
  assertEqual(normalizeMerchantName('   '), '');
  assertEqual((normalizeMerchantName as (input: unknown) => string)(12), '');
  assertEqual(normalizeMerchantName("Mollie's"), 'mollies');
  assertEqual(normalizeMerchantName("Nando's"), 'nandos');
  assertEqual(normalizeMerchantName("Sainsbury's"), 'sainsburys');
  assertEqual(normalizeMerchantName('Caffè Nero'), 'caffe nero');
  assertEqual(normalizeMerchantName('Côte'), 'cote');
  assertEqual(normalizeMerchantName('M&S'), 'm&s');
  assertEqual(normalizeMerchantName('Marks & Spencer'), 'marks spencer');
  assertEqual(normalizeMerchantName('WAITROSE & PARTNERS'), 'waitrose');
  assertEqual(normalizeMerchantName("Mollie's Motel & Diner"), 'mollies');
  assertEqual(normalizeMerchantName('Tesco Express'), 'tesco');
  assertEqual(normalizeMerchantName("Sainsbury's Local"), 'sainsburys');
  assertEqual(normalizeMerchantName('Tesco #204'), 'tesco');
  assertEqual(normalizeMerchantName('JO MALONE #104'), 'jo malone');
});

it('resolves exact and noisy uk merchant names', () => {
  const cases: readonly (readonly [string, string])[] = [
    ['Waitrose', 'waitrose.com'],
    ['WAITROSE & PARTNERS', 'waitrose.com'],
    ['Five guys', 'fiveguys.co.uk'],
    ['FIVE GUYS YORK', 'fiveguys.co.uk'],
    ["Mollie's", 'mollies.com'],
    ["Mollie's Motel & Diner", 'mollies.com'],
    ["Nando's", 'nandos.co.uk'],
    ['Caffè Nero', 'caffenero.com'],
    ['Côte Brasserie', 'cote.co.uk'],
    ['M&S Simply Food', 'marksandspencer.com'],
    ['Pizza Express', 'pizzaexpress.com'],
    ['PizzaExpress', 'pizzaexpress.com'],
    ['Pizza Hut', 'pizzahut.co.uk'],
    ['Tesco Express', 'tesco.com'],
    ["Sainsbury's Local", 'sainsburys.co.uk'],
    ['Uber Eats', 'ubereats.com'],
    ['Uber Eats London', 'ubereats.com'],
    ['Uber', 'uber.com'],
    ['Pret A Manger', 'pret.co.uk'],
    ['JD Wetherspoon', 'jdwetherspoon.com'],
    ['H&M', 'hm.com'],
    ['B&Q', 'diy.com'],
    ['Co-op', 'coop.co.uk'],
    ['Pho', 'phocafe.co.uk'],
    ['Leon', 'leon.co'],
    ['The Ivy', 'theivycollection.com'],
    ['Black Sheep Coffee', 'leavetheherdbehind.com'],
  ];

  for (const [name, domain] of cases) {
    assertEqual(resolveMerchantDomain(name), domain);
  }
});

it('returns null for unknown indies and refuses short-key substrings', () => {
  assertEqual(resolveMerchantDomain('ANOTHER BROTHER'), null);
  assertEqual(resolveMerchantDomain('Local Corner Shop'), null);
  assertEqual(resolveMerchantDomain('Telephone Cafe'), null);
  assertEqual(resolveMerchantDomain('Napoleon Bistro'), null);
  assertEqual(resolveMerchantDomain('Delivery Co'), null);
  assertEqual(resolveMerchantDomain('Puber'), null);
  assertEqual(resolveMerchantDomain('Phoenix Noodle Bar'), null);
  assertEqual(resolveMerchantDomain("Leonardo's"), null);
  assertEqual(resolveMerchantDomain('Joe Pizza'), null);
  assertEqual(resolveMerchantDomain('Black Sheep Brewery'), null);
  assertEqual(resolveMerchantDomain('Ask'), null);
  assertEqual(resolveMerchantDomain('Telephone Cafe'), null);
  assertTrue(resolveMerchantDomain('Telephone Cafe') !== 'phocafe.co.uk', 'pho must not match inside telephone');
  assertTrue(resolveMerchantDomain('Napoleon Bistro') !== 'leon.co', 'leon must not match inside napoleon');
  assertTrue(resolveMerchantDomain('Delivery Co') !== 'theivycollection.com', 'ivy must not match inside delivery');
  assertTrue(resolveMerchantDomain('Puber') !== 'uber.com', 'uber must not match inside puber');
});

it('sanitizes explicit domains and ignores malformed ones', () => {
  assertEqual(sanitizeDomain('https://www.waitrose.com/shop'), 'waitrose.com');
  assertEqual(sanitizeDomain('HTTPS://WWW.Waitrose.com/shop?x=1'), 'waitrose.com');
  assertEqual(sanitizeDomain('not a domain'), null);
  assertEqual(sanitizeDomain(null), null);
  assertEqual(sanitizeDomain(undefined), null);
  assertEqual(sanitizeDomain(''), null);
  assertEqual(sanitizeDomain('   '), null);
  assertEqual(sanitizeDomain('localhost'), null);
  assertEqual(resolveMerchantDomain('Another Brother', 'https://www.waitrose.com/shop'), 'waitrose.com');
  assertEqual(resolveMerchantDomain('Tesco', 'not a domain'), 'tesco.com');
  assertEqual(resolveMerchantDomain(null), null);
  assertEqual(resolveMerchantDomain(undefined), null);
  assertEqual(resolveMerchantDomain(''), null);
  assertEqual(resolveMerchantDomain('   '), null);
});

it('keeps a curated dictionary of uk chains', () => {
  assertTrue(
    curatedMerchantDomainCount >= 140 && curatedMerchantDomainCount <= 160,
    `expected 140-160 domains, received ${curatedMerchantDomainCount}`,
  );
});

it('keeps resolving after the memoization cache fills', () => {
  for (let index = 0; index < 600; index += 1) {
    assertEqual(resolveMerchantDomain(`Indie Shop ${index}`), null);
  }
  assertEqual(resolveMerchantDomain('Waitrose'), 'waitrose.com');
  assertEqual(resolveMerchantDomain('FIVE GUYS YORK'), 'fiveguys.co.uk');
});

it('builds a brandfetch url only when a client id and domain exist', () => {
  withClientId(undefined, () => {
    assertEqual(getMerchantLogoUrl('Waitrose'), null);
  });
  withClientId('', () => {
    assertEqual(getMerchantLogoUrl('Waitrose'), null);
  });
  withClientId('   ', () => {
    assertEqual(getMerchantLogoUrl('Waitrose'), null);
  });
  withClientId('a+b c', () => {
    assertEqual(getMerchantLogoUrl(null), null);
    assertEqual(getMerchantLogoUrl(undefined), null);
    assertEqual(getMerchantLogoUrl(''), null);
    assertEqual(getMerchantLogoUrl('   '), null);
    assertEqual(getMerchantLogoUrl('ANOTHER BROTHER'), null);
    const url = getMerchantLogoUrl('Waitrose');
    assertEqual(
      url,
      `https://cdn.brandfetch.io/domain/${encodeURIComponent('waitrose.com')}/w/128/h/128/fallback/404/icon?c=${encodeURIComponent('a+b c')}`,
    );
    assertTrue(url?.includes('cdn.brandfetch.io') === true, 'url should use the brandfetch cdn');
    assertTrue(url?.includes('fallback/404') === true, 'url should request a hard 404 fallback');
    const explicit = getMerchantLogoUrl('Local Corner Shop', 'https://www.tesco.com/shop');
    assertEqual(
      explicit,
      `https://cdn.brandfetch.io/domain/${encodeURIComponent('tesco.com')}/w/128/h/128/fallback/404/icon?c=${encodeURIComponent('a+b c')}`,
    );
  });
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
  throw new Error(`${failed} merchant logo test${failed === 1 ? '' : 's'} failed`);
}
