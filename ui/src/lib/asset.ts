// An imported asset's bytes, wherever the build put them. A file under 4 KB
// comes inlined, as a data: address, and the page's policy lets fetch() talk
// only to Overtime's own server (connect-src 'self' in lib/page-policy.js), so
// fetching one of those is refused. An inlined asset is decoded here instead;
// one the build left as a file is fetched as before.

/** The asset at `url`, as the build gives it: a file on the server, or the file itself in a data: address. */
export async function assetBlob(url: string): Promise<Blob> {
  if (!url.startsWith('data:')) return (await fetch(url)).blob();
  const comma = url.indexOf(',');
  const [type, ...flags] = url.slice('data:'.length, comma).split(';');
  const body = url.slice(comma + 1);
  if (!flags.includes('base64')) return new Blob([decodeURIComponent(body)], { type });
  return new Blob([Uint8Array.from(atob(body), (c) => c.charCodeAt(0))], { type });
}
