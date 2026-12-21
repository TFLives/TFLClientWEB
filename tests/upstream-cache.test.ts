import { test } from "node:test";
import assert from "node:assert/strict";
import { upstreamFetch } from "../src/lib/upstream-cache";

type FakeCache = {
  match: (key: Request) => Promise<Response | undefined>;
  put: (key: Request, response: Response) => Promise<void>;
};

async function withMockedWorkerCache(
  cache: FakeCache,
  mockFetch: typeof fetch,
  run: () => Promise<void>,
) {
  const prevEnv = process.env.TFL_CLOUDFLARE;
  const prevCaches = globalThis.caches;
  const prevFetch = globalThis.fetch;
  process.env.TFL_CLOUDFLARE = "1";
  Object.defineProperty(globalThis, "caches", {
    value: { default: cache },
    configurable: true,
    writable: true,
  });
  globalThis.fetch = mockFetch;
  try {
    await run();
  } finally {
    if (prevEnv === undefined) delete process.env.TFL_CLOUDFLARE;
    else process.env.TFL_CLOUDFLARE = prevEnv;
    Object.defineProperty(globalThis, "caches", {
      value: prevCaches,
      configurable: true,
      writable: true,
    });
    globalThis.fetch = prevFetch;
  }
}

test("caches OK upstream responses even when Content-Length is missing", async () => {
  const store = new Map<string, Response>();
  let putCalls = 0;
  let fetchCalls = 0;
  const cache: FakeCache = {
    match: async (key) => store.get(key.url)?.clone(),
    put: async (key, res) => {
      putCalls++;
      store.set(key.url, res.clone());
    },
  };
  const mockFetch = (async () => {
    fetchCalls++;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('[{"tag_name":"v1.0.0"}]'));
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  await withMockedWorkerCache(cache, mockFetch, async () => {
    const url = "https://api.github.com/repos/TFLivesStudio/TFLClient/releases?per_page=20&page=1";
    const first = await upstreamFetch(url, { next: { revalidate: 900 } });
    assert.equal(first.status, 200);
    assert.equal(await first.text(), '[{"tag_name":"v1.0.0"}]');
    assert.equal(putCalls, 1);
    assert.equal(fetchCalls, 1);

    const second = await upstreamFetch(url, { next: { revalidate: 900 } });
    assert.equal(second.status, 200);
    assert.equal(await second.text(), '[{"tag_name":"v1.0.0"}]');
    assert.equal(fetchCalls, 1);
    assert.equal(second.headers.get("cache-control"), "public, max-age=900");
    assert.equal(second.headers.get("content-length"), "23");
  });
});

test("skips caching when response exceeds 2 MiB or has set-cookie", async () => {
  let putCalls = 0;
  const cache: FakeCache = {
    match: async () => undefined,
    put: async () => {
      putCalls++;
    },
  };

  const oversizedFetch = (async () => {
    const chunk = new Uint8Array(2 * 1024 * 1024 + 1);
    return new Response(chunk, {
      status: 200,
      headers: { "Content-Type": "application/octet-stream" },
    });
  }) as typeof fetch;

  await withMockedWorkerCache(cache, oversizedFetch, async () => {
    const res = await upstreamFetch("https://example.com/big", {
      next: { revalidate: 900 },
    });
    assert.equal(res.status, 200);
    assert.equal((await res.arrayBuffer()).byteLength, 2 * 1024 * 1024 + 1);
    assert.equal(putCalls, 0);
  });

  const cookieFetch = (async () =>
    new Response("ok", {
      status: 200,
      headers: { "Set-Cookie": "a=b" },
    })) as typeof fetch;

  await withMockedWorkerCache(cache, cookieFetch, async () => {
    const res = await upstreamFetch("https://example.com/cookie", {
      next: { revalidate: 900 },
    });
    assert.equal(res.status, 200);
    assert.equal(putCalls, 0);
  });
});
