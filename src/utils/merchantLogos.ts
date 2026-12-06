/**
 * Resolves a Brandfetch logo URL from a receipt merchant name.
 * Known UK chains resolve synchronously. Unknown names stay null here so search
 * can run separately, and a missing client id keeps the row on its fallback.
 */

const CACHE_LIMIT = 500;
const NAME_LIMIT = 200;
const HOSTNAME = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i;
const APOSTROPHES = /['\u2018\u2019\u201B\u2032\u02BC`]/g;
const TRAILING_NOISE = new Set([
  'ltd',
  'limited',
  'plc',
  'uk',
  'partners',
  'motel',
  'diner',
  'express',
  'local',
  'metro',
  'superstore',
  'extra',
]);

const MERCHANTS: readonly (readonly [string, string])[] = [
  ['Waitrose', 'waitrose.com'],
  ['Tesco', 'tesco.com'],
  ["Sainsbury's", 'sainsburys.co.uk'],
  ['Marks & Spencer', 'marksandspencer.com'],
  ['Marks and Spencer', 'marksandspencer.com'],
  ['M&S', 'marksandspencer.com'],
  ['M and S', 'marksandspencer.com'],
  ['Aldi', 'aldi.co.uk'],
  ['Lidl', 'lidl.co.uk'],
  ['Asda', 'asda.com'],
  ['Morrisons', 'morrisons.com'],
  ['Co-op', 'coop.co.uk'],
  ['Coop', 'coop.co.uk'],
  ['Iceland', 'iceland.co.uk'],
  ['Ocado', 'ocado.com'],
  ['Booths', 'booths.co.uk'],
  ['Whole Foods Market', 'wholefoodsmarket.com'],
  ['Whole Foods', 'wholefoodsmarket.com'],
  ['Costco', 'costco.co.uk'],
  ['Farmfoods', 'farmfoods.co.uk'],
  ['Budgens', 'budgens.co.uk'],
  ['Spar', 'spar.co.uk'],
  ['One Stop', 'onestop.co.uk'],
  ['Five Guys', 'fiveguys.co.uk'],
  ["Mollie's", 'mollies.com'],
  ["Nando's", 'nandos.co.uk'],
  ['Dishoom', 'dishoom.com'],
  ['Wagamama', 'wagamama.com'],
  ['Wagamamas', 'wagamama.com'],
  ['PizzaExpress', 'pizzaexpress.com'],
  ['Pizza Express', 'pizzaexpress.com'],
  ['Franco Manca', 'francomanca.co.uk'],
  ['Honest Burgers', 'honestburgers.co.uk'],
  ['Byron', 'byron.co.uk'],
  ['Shake Shack', 'shakeshack.co.uk'],
  ['Wingstop', 'wingstop.co.uk'],
  ['Flat Iron', 'flatironsteak.co.uk'],
  ['Hawksmoor', 'thehawksmoor.com'],
  ['The Hawksmoor', 'thehawksmoor.com'],
  ['The Ivy', 'theivycollection.com'],
  ['Ivy', 'theivycollection.com'],
  ['Côte', 'cote.co.uk'],
  ["Bill's", 'bills-website.co.uk'],
  ['Zizzi', 'zizzi.co.uk'],
  ['Prezzo', 'prezzorestaurants.co.uk'],
  ['Ask Italian', 'askitalian.co.uk'],
  ['Turtle Bay', 'turtlebay.co.uk'],
  ['Mowgli', 'mowglistreetfood.com'],
  ['Pho', 'phocafe.co.uk'],
  ['Leon', 'leon.co'],
  ['Itsu', 'itsu.com'],
  ['Wasabi', 'wasabi.uk.com'],
  ['Yo! Sushi', 'yosushi.com'],
  ['Tortilla', 'tortilla.co.uk'],
  ['Wahaca', 'wahaca.co.uk'],
  ['Miller & Carter', 'millerandcarter.co.uk'],
  ['Miller and Carter', 'millerandcarter.co.uk'],
  ['Toby Carvery', 'tobycarvery.co.uk'],
  ['Harvester', 'harvester.co.uk'],
  ['Beefeater', 'beefeater.co.uk'],
  ['JD Wetherspoon', 'jdwetherspoon.com'],
  ['JD Wetherspoons', 'jdwetherspoon.com'],
  ['Wetherspoon', 'jdwetherspoon.com'],
  ['Wetherspoons', 'jdwetherspoon.com'],
  ['Greene King', 'greeneking.co.uk'],
  ["Fuller's", 'fullers.co.uk'],
  ["Young's", 'youngs.co.uk'],
  ['BrewDog', 'brewdog.com'],
  ['All Bar One', 'allbarone.co.uk'],
  ['Slug & Lettuce', 'slugandlettuce.co.uk'],
  ['Slug and Lettuce', 'slugandlettuce.co.uk'],
  ["O'Neill's", 'oneills.co.uk'],
  ["TGI Friday's", 'tgifridays.co.uk'],
  ['Bella Italia', 'bellaitalia.co.uk'],
  ['Las Iguanas', 'lasiguanas.co.uk'],
  ['Chiquito', 'chiquito.co.uk'],
  ['Gourmet Burger Kitchen', 'gbk.co.uk'],
  ['GBK', 'gbk.co.uk'],
  ['Pizza Pilgrims', 'pizzapilgrims.co.uk'],
  ['Busaba', 'busaba.com'],
  ["Rosa's Thai", 'rosasthai.com'],
  ['Giggling Squid', 'gigglingsquid.com'],
  ['Comptoir Libanais', 'comptoirlibanais.com'],
  ['Hungry Horse', 'hungryhorse.co.uk'],
  ['Chef & Brewer', 'chefandbrewer.com'],
  ['Chef and Brewer', 'chefandbrewer.com'],
  ['Ember Inns', 'emberinns.co.uk'],
  ['Sizzling Pubs', 'sizzlingpubs.co.uk'],
  ["Nicholson's", 'nicholsonspubs.co.uk'],
  ["Frankie & Benny's", 'frankieandbennys.com'],
  ["Frankie and Benny's", 'frankieandbennys.com'],
  ["Carluccio's", 'carluccios.com'],
  ['Patty & Bun', 'pattyandbun.co.uk'],
  ['Patty and Bun', 'pattyandbun.co.uk'],
  ["Wendy's", 'wendys.com'],
  ['German Doner Kebab', 'germandonerkebab.com'],
  ["Millie's Cookies", 'milliescookies.com'],
  ['Hotel Chocolat', 'hotelchocolat.com'],
  ['Tim Hortons', 'timhortons.co.uk'],
  ['Benugo', 'benugo.com'],
  ['Le Pain Quotidien', 'lepainquotidien.com'],
  ['Ole & Steen', 'oleandsteen.co.uk'],
  ['Ole and Steen', 'oleandsteen.co.uk'],
  ['The Breakfast Club', 'thebreakfastclubcafes.com'],
  ['Grind', 'grind.co.uk'],
  ['Pret', 'pret.co.uk'],
  ['Pret A Manger', 'pret.co.uk'],
  ['Costa', 'costa.co.uk'],
  ['Starbucks', 'starbucks.co.uk'],
  ['Caffè Nero', 'caffenero.com'],
  ['Cafe Nero', 'caffenero.com'],
  ["Gail's", 'gailsbread.co.uk'],
  ['Greggs', 'greggs.co.uk'],
  ['Joe & The Juice', 'joejuice.com'],
  ['Joe and the Juice', 'joejuice.com'],
  ['Blank Street', 'blankstreet.com'],
  ['Black Sheep Coffee', 'leavetheherdbehind.com'],
  ["McDonald's", 'mcdonalds.com'],
  ['Mc Donalds', 'mcdonalds.com'],
  ['KFC', 'kfc.co.uk'],
  ['Kentucky Fried Chicken', 'kfc.co.uk'],
  ['Burger King', 'burgerking.co.uk'],
  ['BurgerKing', 'burgerking.co.uk'],
  ['Subway', 'subway.com'],
  ["Domino's", 'dominos.co.uk'],
  ['Papa Johns', 'papajohns.co.uk'],
  ["Papa John's", 'papajohns.co.uk'],
  ['Pizza Hut', 'pizzahut.co.uk'],
  ['Taco Bell', 'tacobell.co.uk'],
  ['Popeyes', 'popeyesuk.com'],
  ['Krispy Kreme', 'krispykreme.co.uk'],
  ['Deliveroo', 'deliveroo.co.uk'],
  ['Uber Eats', 'ubereats.com'],
  ['UberEats', 'ubereats.com'],
  ['Uber', 'uber.com'],
  ['Just Eat', 'just-eat.co.uk'],
  ['JustEat', 'just-eat.co.uk'],
  ['Boots', 'boots.com'],
  ['Superdrug', 'superdrug.com'],
  ['John Lewis', 'johnlewis.com'],
  ['IKEA', 'ikea.com'],
  ['Amazon', 'amazon.co.uk'],
  ['Apple', 'apple.com'],
  ['Trainline', 'thetrainline.com'],
  ['The Trainline', 'thetrainline.com'],
  ['Primark', 'primark.com'],
  ['Next', 'next.co.uk'],
  ['H&M', 'hm.com'],
  ['H and M', 'hm.com'],
  ['Zara', 'zara.com'],
  ['Uniqlo', 'uniqlo.com'],
  ['Matalan', 'matalan.co.uk'],
  ['New Look', 'newlook.com'],
  ['River Island', 'riverisland.com'],
  ['TK Maxx', 'tkmaxx.com'],
  ['TKMaxx', 'tkmaxx.com'],
  ['Sports Direct', 'sportsdirect.com'],
  ['JD Sports', 'jdsports.co.uk'],
  ['Currys', 'currys.co.uk'],
  ['Argos', 'argos.co.uk'],
  ['B&Q', 'diy.com'],
  ['B and Q', 'diy.com'],
  ['Screwfix', 'screwfix.com'],
  ['Wickes', 'wickes.co.uk'],
  ['Dunelm', 'dunelm.com'],
  ['The Range', 'therange.co.uk'],
  ['B&M', 'bmstores.co.uk'],
  ['B and M', 'bmstores.co.uk'],
  ['Home Bargains', 'homebargains.co.uk'],
  ['Poundland', 'poundland.co.uk'],
  ['Waterstones', 'waterstones.com'],
  ['WHSmith', 'whsmith.co.uk'],
  ['WH Smith', 'whsmith.co.uk'],
  ['Holland & Barrett', 'hollandandbarrett.com'],
  ['Holland and Barrett', 'hollandandbarrett.com'],
  ['Halfords', 'halfords.com'],
  ['Cineworld', 'cineworld.co.uk'],
  ['Odeon', 'odeon.co.uk'],
  ['Vue', 'myvue.com'],
  ['MyVue', 'myvue.com'],
  ['Specsavers', 'specsavers.co.uk'],
  ['Pets at Home', 'petsathome.com'],
  ['Lush', 'lush.com'],
  ['EasyJet', 'easyjet.com'],
  ['Easy Jet', 'easyjet.com'],
  ['British Airways', 'britishairways.com'],
  ['Nike', 'nike.com'],
  ['Adidas', 'adidas.com'],
  ['Selfridges', 'selfridges.com'],
  ['Harrods', 'harrods.com'],
  ['Decathlon', 'decathlon.co.uk'],
  ['PureGym', 'puregym.com'],
  ['Ryanair', 'ryanair.com'],
  ['Eurostar', 'eurostar.com'],
];

type Matcher = {
  key: string;
  domain: string;
  pattern: RegExp;
};

const resolutionCache = new Map<string, string | null>();
const GENERIC_MERCHANT_NAMES = new Set(['receipt', 'bill', 'unknown']);
const MONOGRAM_SURFACES = [
  '#12151F',
  '#161A26',
  '#1A1E2C',
  '#141824',
  '#1C2030',
  '#151926',
  '#181622',
  '#131A24',
] as const;

function foldLatin(value: string): string {
  return value
    .replace(/ø/g, 'o')
    .replace(/æ/g, 'ae')
    .replace(/œ/g, 'oe')
    .replace(/ß/g, 'ss')
    .replace(/ł/g, 'l')
    .replace(/đ/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function protectAmpersands(value: string): string {
  return value
    .replace(/\bm\s*&\s*s\b/g, '\uE000')
    .replace(/\bb\s*&\s*q\b/g, '\uE001')
    .replace(/\bh\s*&\s*m\b/g, '\uE002')
    .replace(/\bb\s*&\s*m\b/g, '\uE003');
}

function restoreAmpersands(value: string): string {
  return value
    .replace(/\uE000/g, 'm&s')
    .replace(/\uE001/g, 'b&q')
    .replace(/\uE002/g, 'h&m')
    .replace(/\uE003/g, 'b&m');
}

function toMerchantPhrase(input?: string | null): string {
  if (typeof input !== 'string') return '';
  const trimmed = input.trim();
  if (!trimmed) return '';
  let value = foldLatin(trimmed.slice(0, NAME_LIMIT).toLowerCase());
  value = protectAmpersands(value);
  value = value.replace(APOSTROPHES, '');
  value = value.replace(/[^a-z0-9\uE000-\uE003]+/g, ' ');
  value = restoreAmpersands(value);
  return value.replace(/\s+/g, ' ').trim();
}

function stripTrailingNoise(value: string): string {
  if (!value) return '';
  const parts = value.split(' ');
  while (parts.length > 0) {
    const last = parts[parts.length - 1] ?? '';
    if (TRAILING_NOISE.has(last) || /^\d+$/.test(last)) {
      parts.pop();
      continue;
    }
    break;
  }
  return parts.join(' ');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function readCache(key: string): string | null | undefined {
  if (!resolutionCache.has(key)) return undefined;
  const value = resolutionCache.get(key) ?? null;
  resolutionCache.delete(key);
  resolutionCache.set(key, value);
  return value;
}

function writeCache(key: string, value: string | null): string | null {
  if (resolutionCache.has(key)) resolutionCache.delete(key);
  resolutionCache.set(key, value);
  while (resolutionCache.size > CACHE_LIMIT) {
    const oldest = resolutionCache.keys().next().value;
    if (oldest === undefined) break;
    resolutionCache.delete(oldest);
  }
  return value;
}

export function brandfetchClientId(): string | null {
  const raw = process.env.EXPO_PUBLIC_BRANDFETCH_CLIENT_ID;
  const trimmed = raw?.trim() ?? '';
  return trimmed ? trimmed : null;
}

export function brandfetchIconUrl(domain: string, clientId: string): string {
  return `https://cdn.brandfetch.io/domain/${encodeURIComponent(domain)}/w/128/h/128/fallback/404/icon?c=${encodeURIComponent(clientId)}`;
}

export function isGenericMerchantName(input?: string | null): boolean {
  const name = normalizeMerchantName(input);
  return name.length === 0 || GENERIC_MERCHANT_NAMES.has(name);
}

export function merchantMonogram(input?: string | null): string {
  const phrase = normalizeMerchantName(input);
  if (!phrase || GENERIC_MERCHANT_NAMES.has(phrase)) return '';
  const words = phrase
    .split(' ')
    .map((word) => word.replace(/[^a-z0-9]/g, ''))
    .filter((word) => word.length > 0);
  const first = words[0];
  if (!first) return '';
  if (words.length === 1) return first.slice(0, 2).toUpperCase();
  const second = words[1];
  if (!second) return first.slice(0, 2).toUpperCase();
  return `${first.charAt(0)}${second.charAt(0)}`.toUpperCase();
}

export function monogramSurfaceColor(input?: string | null): string {
  const seed = normalizeMerchantName(input) || 'velor';
  let hash = 2166136261;
  for (let index = 0; index < seed.length; index += 1) {
    hash ^= seed.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  const surface = MONOGRAM_SURFACES[(hash >>> 0) % MONOGRAM_SURFACES.length];
  return surface ?? MONOGRAM_SURFACES[0];
}

const exactDomains = new Map<string, string>();
for (const [name, domain] of MERCHANTS) {
  const key = toMerchantPhrase(name);
  if (!key || TRAILING_NOISE.has(key) || /^\d+$/.test(key)) continue;
  const existing = exactDomains.get(key);
  if (existing && existing !== domain) {
    throw new Error(`Merchant key "${key}" maps to both ${existing} and ${domain}`);
  }
  exactDomains.set(key, domain);
}

const matchers: Matcher[] = [...exactDomains.entries()]
  .map(([key, domain]) => ({
    key,
    domain,
    pattern: new RegExp(`(?:^|\\s)${escapeRegExp(key)}(?:\\s|$)`),
  }))
  .sort((left, right) => {
    const byLength = right.key.length - left.key.length;
    if (byLength !== 0) return byLength;
    if (left.key < right.key) return -1;
    if (left.key > right.key) return 1;
    return 0;
  });

function lookupPhrase(phrase: string): string | null {
  if (!phrase) return null;
  const exact = exactDomains.get(phrase);
  if (exact) return exact;
  for (const matcher of matchers) {
    if (matcher.pattern.test(phrase)) return matcher.domain;
  }
  return null;
}

export const curatedMerchantDomainCount = new Set(exactDomains.values()).size;

export function normalizeMerchantName(input?: string | null): string {
  return stripTrailingNoise(toMerchantPhrase(input));
}

export function sanitizeDomain(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  let value = raw.trim().toLowerCase();
  if (!value) return null;
  value = value.replace(/^https?:\/\//, '');
  value = value.replace(/^www\./, '');
  const slash = value.indexOf('/');
  if (slash >= 0) value = value.slice(0, slash);
  const query = value.indexOf('?');
  if (query >= 0) value = value.slice(0, query);
  const hash = value.indexOf('#');
  if (hash >= 0) value = value.slice(0, hash);
  value = value.replace(/:\d+$/, '').trim();
  if (!HOSTNAME.test(value)) return null;
  return value;
}

export function resolveMerchantDomain(merchantName?: string | null, explicitDomain?: string | null): string | null {
  const explicit = sanitizeDomain(explicitDomain);
  const phrase = toMerchantPhrase(merchantName);
  const stripped = stripTrailingNoise(phrase);
  const cacheKey = `${phrase}\u0000${explicit ?? ''}`;
  const cached = readCache(cacheKey);
  if (cached !== undefined) return cached;
  if (explicit) return writeCache(cacheKey, explicit);

  const fromStripped = lookupPhrase(stripped);
  if (fromStripped) return writeCache(cacheKey, fromStripped);
  if (phrase !== stripped) {
    const fromPhrase = lookupPhrase(phrase);
    if (fromPhrase) return writeCache(cacheKey, fromPhrase);
  }
  return writeCache(cacheKey, null);
}

export function getMerchantLogoUrl(merchantName?: string | null, explicitDomain?: string | null): string | null {
  const clientId = brandfetchClientId();
  if (!clientId) return null;
  const domain = resolveMerchantDomain(merchantName, explicitDomain);
  if (!domain) return null;
  return brandfetchIconUrl(domain, clientId);
}
