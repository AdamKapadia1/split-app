/**
 * In-app notice that a bill's settlement changed.
 * Screens refetch. Services drop any in-memory read cache.
 */

type SettlementListener = (receiptId?: string) => void;

const listeners = new Set<SettlementListener>();
const cacheClears = new Set<() => void>();

export function registerSettlementCache(clear: () => void): () => void {
  cacheClears.add(clear);
  return () => {
    cacheClears.delete(clear);
  };
}

export function clearSettlementReadCaches(): void {
  for (const clear of cacheClears) {
    try {
      clear();
    } catch {
      // A cache clear must not block the other tabs.
    }
  }
}

export function emitSettlementChanged(receiptId?: string): void {
  clearSettlementReadCaches();
  const id = typeof receiptId === 'string' && receiptId.trim() ? receiptId.trim() : undefined;
  for (const listener of listeners) {
    try {
      listener(id);
    } catch {
      // One screen failing to refresh must not stop the others.
    }
  }
}

export function subscribeSettlementChanged(listener: SettlementListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
