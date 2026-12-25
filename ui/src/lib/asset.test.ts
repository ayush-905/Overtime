// An asset's bytes (asset.ts): one the build inlined is read without fetch(),
// which the page's policy would refuse for a data: address, and one it left as
// a file is fetched.

import { afterEach, expect, test, vi } from 'vitest';
import { assetBlob } from './asset';

/** A blob's contents, read the way every browser (and the tests' one) can. */
const read = <T>(blob: Blob, how: 'readAsText' | 'readAsArrayBuffer') =>
  new Promise<T>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as T);
    reader.onerror = () => reject(reader.error);
    reader[how](blob);
  });

afterEach(() => vi.unstubAllGlobals());

test('an inlined SVG is decoded without a request, as the build writes it', async () => {
  const fetched = vi.fn();
  vi.stubGlobal('fetch', fetched);
  // Vite's way with a small SVG: percent-encoded, its quotes turned to '.
  const blob = await assetBlob(
    "data:image/svg+xml,%3csvg%20viewBox='0%200%20248%20248'%3e%3cpath%20d='M52%20162L98%20136Z'/%3e%3c/svg%3e",
  );
  expect(blob.type).toBe('image/svg+xml');
  expect(await read<string>(blob, 'readAsText')).toBe("<svg viewBox='0 0 248 248'><path d='M52 162L98 136Z'/></svg>");
  expect(fetched).not.toHaveBeenCalled();
});

test('an inlined image in base64 comes back byte for byte', async () => {
  const fetched = vi.fn();
  vi.stubGlobal('fetch', fetched);
  const bytes = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff];
  const blob = await assetBlob(`data:image/png;base64,${btoa(String.fromCharCode(...bytes))}`);
  expect(blob.type).toBe('image/png');
  expect([...new Uint8Array(await read<ArrayBuffer>(blob, 'readAsArrayBuffer'))]).toEqual(bytes);
  expect(fetched).not.toHaveBeenCalled();
});

test('an asset the build left as a file is fetched', async () => {
  const file = new Blob(['png'], { type: 'image/png' });
  const fetched = vi.fn(async () => ({ blob: async () => file }));
  vi.stubGlobal('fetch', fetched);
  expect(await assetBlob('./assets/codex-B5S5NuP7.png')).toBe(file);
  expect(fetched).toHaveBeenCalledWith('./assets/codex-B5S5NuP7.png');
});
