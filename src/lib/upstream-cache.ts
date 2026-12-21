type RevalidatingInit = RequestInit & { next?: { revalidate: number } };
const MAX_CACHE_BYTES = 2 * 1024 * 1024;

async function readBoundedBody(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      void reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/** Cache only successful public upstream responses; never store authentication headers. */
export async function upstreamFetch(
  url: string,
  init: RevalidatingInit,
  fetcher: typeof fetch = fetch,
): Promise<Response> {
  // Preserve Next's native cache and injected test fetchers outside Workers.
  const workerCache = (
    globalThis.caches as (CacheStorage & { default?: Cache }) | undefined
  )?.default;
  if (process.env.TFL_CLOUDFLARE !== "1" || !workerCache || fetcher !== fetch) {
    return fetcher(url, init);
  }
  const { next, ...requestInit } = init;
  const ttl = next?.revalidate ?? 0;
  if (!ttl) return fetcher(url, requestInit);
  // Synthetic, canonical cache key: no API key, query from visitors, or credentials.
  const key = new Request(
    "https://launcher.tflives.com/__tfl_upstream_cache/v1/" +
      encodeURIComponent(url),
  );
  try {
    const hit = await workerCache.match(key);
    if (hit) return hit;
  } catch {
    /* Cache failures must not break the upstream request. */
  }
  const response = await fetcher(url, requestInit);
  const contentLengthHeader = response.headers.get("content-length");
  const declaredSize =
    contentLengthHeader !== null ? Number(contentLengthHeader) : null;
  const exceedsDeclaredLimit =
    declaredSize !== null &&
    Number.isFinite(declaredSize) &&
    declaredSize > MAX_CACHE_BYTES;
  // Cache bounded public responses even when upstream omits Content-Length (e.g. GitHub API).
  if (
    response.ok &&
    !exceedsDeclaredLimit &&
    !response.headers.has("set-cookie")
  ) {
    try {
      const copy = response.clone();
      const body = copy.body
        ? await readBoundedBody(copy.body, MAX_CACHE_BYTES)
        : new Uint8Array(new ArrayBuffer(0));
      if (body) {
        const headers = new Headers(copy.headers);
        headers.set("Cache-Control", "public, max-age=" + ttl);
        headers.delete("Vary");
        headers.delete("Content-Encoding");
        headers.set("Content-Length", String(body.byteLength));
        await workerCache.put(
          key,
          new Response(body, {
            status: copy.status,
            statusText: copy.statusText,
            headers,
          }),
        );
      }
    } catch {
      /* Cache is an optimization, not a source of truth. */
    }
  }
  return response;
}
