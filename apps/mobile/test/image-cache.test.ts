/**
 * Photo URLs change every hour; the phone's cache must not.
 *
 * Every URL is re-signed with the next hour's expiry, and expo-image keys its
 * disk cache on the URL — so a roll opened after the hour turned downloaded
 * every picture in it again.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { cacheKeyOf, cachedSource } from '../src/imageCache';

const read = (name: string) =>
  readFileSync(fileURLToPath(new URL(`../${name}`, import.meta.url).href), 'utf8');

const signed = (expires: number) =>
  `https://img.parea.photos/img/3f1c9a2e-4b5d-4e6f-8a9b-0c1d2e3f4a5b/${'a'.repeat(64)}/card.jpg?v=1&e=${expires}&s=sig${expires}`;

describe('the cache key', () => {
  it('is the same photo across the hour, though the URL is not', () => {
    expect(signed(1800000000)).not.toBe(signed(1800003600));
    expect(cacheKeyOf(signed(1800000000))).toBe(cacheKeyOf(signed(1800003600)));
  });

  it('still tells two renditions of one photo apart', () => {
    const card = signed(1800000000);
    expect(cacheKeyOf(card)).not.toBe(cacheKeyOf(card.replace('/card.jpg', '/full.jpg')));
  });

  it('leaves a URL with no query alone, and keeps the URL it loads', () => {
    expect(cacheKeyOf('ph://ABC-123')).toBe('ph://ABC-123');
    expect(cachedSource(signed(1800000000))).toEqual({
      uri: signed(1800000000),
      cacheKey: cacheKeyOf(signed(1800000000)),
    });
  });
});

describe('roll photographs are drawn through it', () => {
  it('in the album grid, the viewer, the shelf, the rolls and the thread', () => {
    expect(read('App.tsx')).toMatch(/source=\{cachedSource\(item\.card \?\? item\.src\)\}/);
    expect(read('src/PhotoViewer.tsx')).toMatch(/source=\{cachedSource\(shown\)\}/);
    expect(read('src/Shelf.tsx')).toMatch(/source=\{cachedSource\(event\.cover\.src\)\}/);
    expect(read('src/Events.tsx')).toMatch(/source=\{cachedSource\(event\.cover\.src\)\}/);
    expect(read('src/Thread.tsx')).toMatch(/source=\{cachedSource\(about\.src\)\}/);
  });

  it('with the viewer keeping only a few pages loading at once', () => {
    const VIEWER = read('src/PhotoViewer.tsx');
    expect(VIEWER).toMatch(/windowSize=\{5\}/);
    expect(VIEWER).toMatch(/initialNumToRender=\{1\}/);
  });
});
