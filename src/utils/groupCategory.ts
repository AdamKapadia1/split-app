export type GroupGlyph = {
  fill: string;
  stroke: string;
};

export type GroupCategoryKey =
  | 'takeaway'
  | 'dining'
  | 'travel'
  | 'coffee'
  | 'drinks'
  | 'home'
  | 'groceries'
  | 'entertainment'
  | 'general';

export type ResolvedGroupCategory = {
  key: GroupCategoryKey;
  accent: string;
  bright: string;
  glyph: GroupGlyph;
};

const TAKEAWAY: GroupGlyph = {
  fill: 'M5.2 11h13.6c-.35 4.7-3.1 7.8-6.8 7.8S5.55 15.7 5.2 11z',
  stroke: 'M5 10.8h14M6.2 10.8c.35 4.2 2.7 7 5.8 7s5.45-2.8 5.8-7M9 7.4c.45-1.05.15-1.8-.45-2.8M12 6.7c.45-1.05.15-1.8-.45-2.8M15 7.4c.45-1.05.15-1.8-.45-2.8',
};

const DINING: GroupGlyph = {
  fill: 'M8.1 3.6h1.15v4.3H8.1zm1.55 0h1.15v4.3H9.65zm1.55 0H12.3v4.3h-1.1zM8.4 7.8h3.5c.15 1.15.05 1.9-.15 2.5V20H8.55V10.3c-.2-.6-.3-1.35-.15-2.5zM15.15 3.8c1.7 1.45 2.15 3.7.85 5.7V20h1.7V9.1c.85-2.15.2-4.35-1.35-5.7h-1.2z',
  stroke: 'M8.4 3.8v4.4M9.9 3.8v4.4M11.4 3.8v4.4M8.4 8.2h3.2c.2 1.1.1 1.8 0 2.4V20M9.9 20V10.6M15.3 4c1.7 1.7 1.7 4.2 0 6.2V20',
};

const SKYLINE: GroupGlyph = {
  fill: 'M4.2 19.2V12.4L7.4 10v3.1l3.5-3.4 3.2 2.4V8.8l5.2 3.3v7.1H4.2zM17.6 3.6a1.7 1.7 0 0 0-1.7 1.7c0 1.25 1.7 3 1.7 3s1.7-1.75 1.7-3a1.7 1.7 0 0 0-1.7-1.7z',
  stroke: 'M4.2 19.4V12.4L7.4 10v3.1l3.5-3.4 3.2 2.4V8.8l5.2 3.3v7.3M3.4 19.4h17.2M17.6 5.3v.01M17.6 3.6a1.7 1.7 0 0 0-1.7 1.7c0 1.25 1.7 3 1.7 3s1.7-1.75 1.7-3a1.7 1.7 0 0 0-1.7-1.7z',
};

const PLANE: GroupGlyph = {
  fill: 'M3.2 12.4 20.8 7.2l-4.8 8.2-5.1-1.1-2.5 4.1-1.15-4.5-3.95-1.5z',
  stroke: 'M3.2 12.4 20.8 7.2l-4.8 8.2-5.1-1.1-2.5 4.1-1.15-4.5L3.2 12.4z',
};

const COFFEE: GroupGlyph = {
  fill: 'M7 9.2h8.2v4.2A3.1 3.1 0 0 1 12.1 16.5H10A3.1 3.1 0 0 1 7 13.4V9.2zM15.2 10.4h1.15a1.85 1.85 0 0 1 0 3.7H15.2v-3.7zM6.6 18.6h10.8v1.3H6.6z',
  stroke: 'M7 9.2h8.4v4.2A3.1 3.1 0 0 1 12.1 16.5H10A3.1 3.1 0 0 1 7 13.4V9.2zM15.4 10.6h1.1a1.8 1.8 0 0 1 0 3.6H15.4M6.6 19.2h10.8M9.2 6.6c.5-1 .15-1.7-.4-2.6M12.1 6.2c.5-1 .15-1.7-.4-2.6',
};

const DRINKS: GroupGlyph = {
  fill: 'M7.6 4.2h8.8L14 10.2a2.5 2.5 0 0 1-2.3 1.5h-.2A2.5 2.5 0 0 1 9.2 10.2L7.6 4.2zM11.1 11.6h1.8V17h-1.8zM9.2 18.4h5.6v1.4H9.2z',
  stroke: 'M7.4 4.2h9.2L14.2 10.4a2.6 2.6 0 0 1-2.35 1.6h-.1a2.6 2.6 0 0 1-2.35-1.6L7.4 4.2zM12 12v5.2M9.3 19.2h5.4',
};

const HOME: GroupGlyph = {
  fill: 'M4.2 11.2 12 4.4l7.8 6.8V20H4.2v-8.8zM10.2 20v-4.6h3.6V20h-3.6z',
  stroke: 'M4 11.4 12 4.4l8 7V20H4v-8.6zM10.2 20v-4.8h3.6V20',
};

const GROCERIES: GroupGlyph = {
  fill: 'M7.1 9.2h9.8l-.85 10.6H7.95L7.1 9.2z',
  stroke: 'M7.1 9.2h9.8l-.85 10.6H7.95L7.1 9.2zM9.4 9.2V7.1a2.6 2.6 0 0 1 5.2 0v2.1',
};

const TICKET: GroupGlyph = {
  fill: 'M5.2 8.4A1.8 1.8 0 0 0 7 6.6h10a1.8 1.8 0 0 0 1.8 1.8v6.6A1.8 1.8 0 0 0 17 16.8H7a1.8 1.8 0 0 0-1.8-1.8V8.4z',
  stroke: 'M5.2 8.6A1.8 1.8 0 0 0 7 6.8h10a1.8 1.8 0 0 0 1.8 1.8v6.4A1.8 1.8 0 0 0 17 16.8H7A1.8 1.8 0 0 0 5.2 15V8.6zM12 7.6v8.6M17.8 4.4l.45 1.05 1.05.45-1.05.45-.45 1.05-.45-1.05-1.05-.45 1.05-.45.45-1.05z',
};

const DIAMOND: GroupGlyph = {
  fill: 'M12 3.4 20.2 12 12 20.6 3.8 12 12 3.4z',
  stroke: 'M12 3.6 20 12 12 20.4 4 12 12 3.6zM17.7 4.2l.4 1 .95.4-1 .4-.4 1-.4-1-1-.4 1-.4.45-1z',
};

const GENERAL_PAIRS = [
  { accent: '#818CF8', bright: '#38BDF8' },
  { accent: '#6366F1', bright: '#22D3EE' },
  { accent: '#38BDF8', bright: '#818CF8' },
  { accent: '#A78BFA', bright: '#38BDF8' },
] as const;

const SHORT_WORDS = new Set([
  'bar', 'pub', 'tea', 'eat', 'gas', 'pre', 'gig', 'gym', 'uber', 'taxi', 'flat', 'home', 'rent',
  'wine', 'beer', 'club', 'film', 'city', 'away', 'shop', 'cafe', 'meal',
]);

type Rule = {
  key: Exclude<GroupCategoryKey, 'general'>;
  accent: string;
  bright: string;
  keywords: readonly string[];
  glyph: GroupGlyph;
  variant?: (name: string) => GroupGlyph | null;
};

const RULES: readonly Rule[] = [
  { key: 'coffee', accent: '#34D399', bright: '#10B981', keywords: ['coffee', 'cafe', 'café', 'tea', 'matcha', 'latte', 'pret', 'costa', 'starbucks', 'nero', 'bakery', 'cake', 'pastry'], glyph: COFFEE },
  { key: 'takeaway', accent: '#FB923C', bright: '#F59E0B', keywords: ['chippy', 'chips', 'fish', 'kebab', 'pizza', 'burger', 'nandos', 'curry', 'takeaway', 'deliveroo', 'uber eats', 'chinese', 'thai', 'sushi', 'wings', 'taco'], glyph: TAKEAWAY },
  { key: 'groceries', accent: '#2DD4BF', bright: '#14B8A6', keywords: ['groceries', 'shop', 'shopping', 'tesco', 'sainsbury', 'asda', 'aldi', 'lidl', 'waitrose', 'marks', 'm&s', 'morrisons', 'coop', 'supermarket', 'costco'], glyph: GROCERIES },
  { key: 'drinks', accent: '#A78BFA', bright: '#8B5CF6', keywords: ['pub', 'pint', 'drinks', 'bar', 'cocktail', 'wine', 'beer', 'spoons', 'night out', 'club', 'party', 'pre', 'birthday', 'festival'], glyph: DRINKS },
  { key: 'entertainment', accent: '#FB7185', bright: '#F43F5E', keywords: ['cinema', 'movie', 'film', 'gig', 'concert', 'tickets', 'theatre', 'theater', 'match', 'football', 'bowling', 'golf', 'padel', 'tennis', 'gym', 'sport'], glyph: TICKET },
  { key: 'home', accent: '#818CF8', bright: '#6366F1', keywords: ['house', 'flat', 'home', 'rent', 'bills', 'utilities', 'wifi', 'council', 'electric', 'gas', 'household', 'roommates', 'flatmates'], glyph: HOME },
  { key: 'dining', accent: '#F472B6', bright: '#E879F9', keywords: ['dinner', 'lunch', 'brunch', 'breakfast', 'supper', 'meal', 'restaurant', 'date', 'food', 'eat', 'steak', 'tapas', 'roast', 'sunday'], glyph: DINING },
  {
    key: 'travel',
    accent: '#38BDF8',
    bright: '#22D3EE',
    keywords: ['manchester', 'london', 'york', 'edinburgh', 'leeds', 'liverpool', 'bristol', 'brighton', 'dublin', 'paris', 'barcelona', 'amsterdam', 'ibiza', 'city', 'trip', 'holiday', 'vacation', 'flight', 'hotel', 'airbnb', 'weekend', 'away', 'roadtrip', 'train', 'uber', 'taxi'],
    glyph: SKYLINE,
    variant: (name) => (keywordsMatch(name, ['flight', 'holiday', 'vacation', 'airbnb', 'hotel']) ? PLANE : null),
  },
];

function normalize(value: string) {
  return value.toLowerCase().replace(/é/g, 'e');
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function keywordHits(name: string, keyword: string) {
  const haystack = normalize(name);
  const needle = normalize(keyword);
  if (needle.includes(' ') || (needle.length >= 5 && !SHORT_WORDS.has(needle))) return haystack.includes(needle);
  const pattern = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(needle)}(?:[^a-z0-9]|$)`);
  return pattern.test(haystack);
}

function keywordsMatch(name: string, keywords: readonly string[]) {
  return keywords.some((keyword) => keywordHits(name, keyword));
}

function hashSeed(value: string) {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) >>> 0;
  }
  return hash;
}

export function resolveGroupCategory(name: string, seed = '', iconKey?: string): ResolvedGroupCategory {
  const forced = RULES.find((rule) => rule.key === iconKey);
  if (forced) {
    return {
      key: forced.key,
      accent: forced.accent,
      bright: forced.bright,
      glyph: forced.variant?.(name) ?? forced.glyph,
    };
  }
  for (const rule of RULES) {
    if (!keywordsMatch(name, rule.keywords)) continue;
    return {
      key: rule.key,
      accent: rule.accent,
      bright: rule.bright,
      glyph: rule.variant?.(name) ?? rule.glyph,
    };
  }
  const pair = GENERAL_PAIRS[hashSeed(`${seed}:${name}`) % GENERAL_PAIRS.length] ?? GENERAL_PAIRS[0];
  return { key: 'general', accent: pair.accent, bright: pair.bright, glyph: DIAMOND };
}
