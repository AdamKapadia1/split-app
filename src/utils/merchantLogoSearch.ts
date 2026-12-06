/**
 * Brandfetch search for merchants that are not in the local UK domain map.
 * Misses and network errors resolve to null so the row can fall back to a monogram.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';

import {
  brandfetchClientId,
  brandfetchIconUrl,
  isGenericMerchantName,
  normalizeMerchantName,
  resolveMerchantDomain,
  sanitizeDomain,
} from './merchantLogos';

export const MERCHANT_LOGO_STORAGE_PREFIX = 'velor:merchant_logo:v1:';

const SEARCH_TIMEOUT_MS = 4000;
const SEARCH_CACHE_LIMIT = 500;
const SEARCH_RESULT_LIMIT = 8;

export type MerchantLogoStore = {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
};

const searchMemory = new Map<string, string | null>();
const searchInflight = new Map<string, Promise<string | null>>();
const searchListeners = new Set<() => void>();
let persistenceOverride: MerchantLogoStore | null = null;

export function subscribeMerchantLogoSearch(listener: () => void): () => void {
  searchListeners.add(listener);
  return () => {
    searchListeners.delete(listener);
  };
}

export function readMerchantLogoSearchCache(merchantName?: string | null): string | null | undefined {
  const key = normalizeMerchantName(merchantName);
  if (!key || !searchMemory.has(key)) return undefined;
  return searchMemory.get(key) ?? null;
}

export function clearMerchantLogoSearchMemoryForTests(): void {
  searchMemory.clear();
  searchInflight.clear();
}

export function setMerchantLogoSearchPersistenceForTests(store: MerchantLogoStore | null): void {
  persistenceOverride = store;
}

export function resetMerchantLogoSearchForTests(): void {
  clearMerchantLogoSearchMemoryForTests();
  persistenceOverride = null;
}

function emitSearchCache(): void {
  searchListeners.forEach((listener) => listener());
}

function writeSearchCache(key: string, value: string | null): void {
  const previous = searchMemory.has(key) ? (searchMemory.get(key) ?? null) : undefined;
  if (searchMemory.has(key)) searchMemory.delete(key);
  searchMemory.set(key, value);
  while (searchMemory.size > SEARCH_CACHE_LIMIT) {
    const oldest = searchMemory.keys().next().value;
    if (oldest === undefined) break;
    searchMemory.delete(oldest);
  }
  if (previous !== value) emitSearchCache();
}

function touchSearchCache(key: string): string | null {
  const value = searchMemory.get(key) ?? null;
  searchMemory.delete(key);
  searchMemory.set(key, value);
  return value;
}

function storageKey(name: string): string {
  return `${MERCHANT_LOGO_STORAGE_PREFIX}${name}`;
}

function activeStore(): MerchantLogoStore {
  return persistenceOverride ?? AsyncStorage;
}

function isDirectLogoUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2048) return false;
  try {
    const url = new URL(trimmed);
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.hostname.length > 0;
  } catch {
    return false;
  }
}

function pickSearchLogo(payload: unknown, clientId: string): string | null {
  if (!Array.isArray(payload)) return null;
  const limit = Math.min(payload.length, SEARCH_RESULT_LIMIT);
  for (let index = 0; index < limit; index += 1) {
    const entry = payload[index];
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as { icon?: unknown; domain?: unknown };
    if (isDirectLogoUrl(record.icon)) return record.icon.trim();
    const domain = typeof record.domain === 'string' ? sanitizeDomain(record.domain) : null;
    if (domain) return brandfetchIconUrl(domain, clientId);
  }
  return null;
}

async function readStoredLogo(name: string): Promise<string | null> {
  try {
    const raw = await activeStore().getItem(storageKey(name));
    if (!isDirectLogoUrl(raw)) return null;
    return raw.trim();
  } catch {
    return null;
  }
}

async function writeStoredLogo(name: string, url: string): Promise<void> {
  if (!isDirectLogoUrl(url)) return;
  try {
    await activeStore().setItem(storageKey(name), url.trim());
  } catch {
    // Memory still serves this session when persistence is unavailable.
  }
}

async function removeStoredLogoIfMatch(name: string, url: string): Promise<void> {
  try {
    const key = storageKey(name);
    const stored = await activeStore().getItem(key);
    if (stored?.trim() === url) await activeStore().removeItem(key);
  } catch {
    // The session cache already treats this logo as failed.
  }
}

async function requestBrandLogo(query: string, clientId: string): Promise<string | null> {
  const endpoint = `https://api.brandfetch.io/v2/search/${encodeURIComponent(query)}?c=${encodeURIComponent(clientId)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS);
  try {
    const response = await fetch(endpoint, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const payload: unknown = await response.json();
    return pickSearchLogo(payload, clientId);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function loadSearchedLogo(key: string, clientId: string): Promise<string | null> {
  try {
    const stored = await readStoredLogo(key);
    if (stored) {
      writeSearchCache(key, stored);
      return stored;
    }
    const url = await requestBrandLogo(key, clientId);
    writeSearchCache(key, url);
    if (url) await writeStoredLogo(key, url);
    return url;
  } catch {
    writeSearchCache(key, null);
    return null;
  }
}

export function searchMerchantLogo(merchantName?: string | null): Promise<string | null> {
  try {
    const clientId = brandfetchClientId();
    const key = normalizeMerchantName(merchantName);
    if (!clientId || !key || isGenericMerchantName(key)) return Promise.resolve(null);
    if (resolveMerchantDomain(merchantName)) return Promise.resolve(null);
    if (searchMemory.has(key)) return Promise.resolve(touchSearchCache(key));
    const inflight = searchInflight.get(key);
    if (inflight) return inflight;

    const pending = loadSearchedLogo(key, clientId).finally(() => {
      searchInflight.delete(key);
    });
    searchInflight.set(key, pending);
    return pending;
  } catch {
    return Promise.resolve(null);
  }
}

export function invalidateSearchedMerchantLogo(merchantName?: string | null, url?: string | null): void {
  if (!url) return;
  const matches: string[] = [];
  for (const [name, cached] of searchMemory) {
    if (cached === url) matches.push(name);
  }
  for (const name of matches) writeSearchCache(name, null);
  const key = normalizeMerchantName(merchantName);
  if (key) void removeStoredLogoIfMatch(key, url);
}
