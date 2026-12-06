/**
 * An image source that the phone's cache recognises from one hour to the next.
 *
 * Photo URLs are signed with an expiry snapped to the hour, so every viewer in
 * that hour shares one URL and the edge cache works (`@parea/urls`). The same
 * photograph therefore has a new URL each hour, and expo-image keys its disk
 * cache on the URL: a roll opened after the hour turned downloaded every
 * picture in it again, and a photo looked at yesterday loaded as if it never
 * had been.
 *
 * The key is the URL without its query. What is left is the path — the event,
 * the photo's content hash and which rendition, or the storage key where the
 * image Worker is not in front — and none of it changes while the bytes stay
 * the same. The query carries only the signature, its expiry and the event's
 * link epoch. A rotated link still stops the *server* answering: what this
 * keeps is a copy the phone was already shown.
 */
export function cachedSource(uri: string): { uri: string; cacheKey: string } {
  return { uri, cacheKey: cacheKeyOf(uri) };
}

export function cacheKeyOf(uri: string): string {
  const query = uri.indexOf('?');
  return query === -1 ? uri : uri.slice(0, query);
}
