/** Must match the runtime cache name in vite.config.ts. */
export const OFFLINE_CACHE = 'api-read';

/**
 * Deletes the service worker's copy of the API answers, which belong to
 * the signed-in User, so the next User on this device never reads them.
 */
export function clearOfflineCache(): void {
  if (typeof caches === 'undefined') return;
  void caches.delete(OFFLINE_CACHE).catch(() => undefined);
}
