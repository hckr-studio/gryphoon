import { SELF, env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// Behavioral contract of the ArticlesShare DO. Every test runs against a
// fresh tenant (unique DO name), so tests never share storage. The first
// describe block pins the contract that survived the KV-to-SQL storage
// migration unchanged; the migration-ops block covers the backfill, purge,
// bumpStats and the admin gate, and pins the two deliberate behavior changes
// (stale tags now leave with a replaced article; an empty tag no longer
// creates an index entry).

const newTenant = () => env.articlesShare.getByName(crypto.randomUUID());

const put = (tenant, url, published, tags = "", stats = { clicks: 0, likes: 0 }) =>
  tenant.putArticle(url, {
    entry: { url, published, tags, hostname: new URL(url).hostname },
    stats,
  });

describe("ArticlesShare", () => {
  it("getArticle returns {} for an absent article", async () => {
    const tenant = newTenant();
    expect(await tenant.getArticle("https://example.org/absent")).toEqual({});
  });

  it("putArticle round-trips the stored document, stats included", async () => {
    const tenant = newTenant();
    const data = {
      entry: {
        url: "https://example.org/a",
        published: "2026-01-15T10:00:00Z",
        tags: "css, webdev",
        title: "A",
        hostname: "example.org",
        author: "Someone",
        lang: "en",
        image: "https://example.org/a.png",
      },
      stats: { clicks: 2, likes: 1 },
    };
    await tenant.putArticle("https://example.org/a", data);
    expect(await tenant.getArticle("https://example.org/a")).toEqual(data);
  });

  it("builds the global index sorted by published descending, entries exactly {url, published}", async () => {
    const tenant = newTenant();
    await put(tenant, "https://example.org/old", "2025-01-01T00:00:00Z");
    await put(tenant, "https://example.org/new", "2026-01-01T00:00:00Z");
    await put(tenant, "https://example.org/mid", "2025-06-01T00:00:00Z");
    expect(await tenant.getIndex()).toEqual([
      { url: "https://example.org/new", published: "2026-01-01T00:00:00Z" },
      { url: "https://example.org/mid", published: "2025-06-01T00:00:00Z" },
      { url: "https://example.org/old", published: "2025-01-01T00:00:00Z" },
    ]);
  });

  it("re-putting the same url updates the global index in place", async () => {
    const tenant = newTenant();
    await put(tenant, "https://example.org/a", "2025-01-01T00:00:00Z");
    await put(tenant, "https://example.org/b", "2025-06-01T00:00:00Z");
    await put(tenant, "https://example.org/a", "2026-06-01T00:00:00Z");
    const index = await tenant.getIndex();
    expect(index).toHaveLength(2);
    expect(index[0]).toEqual({ url: "https://example.org/a", published: "2026-06-01T00:00:00Z" });
  });

  it("serves per-tag indexes filtered and sorted, case-insensitively", async () => {
    const tenant = newTenant();
    await put(tenant, "https://example.org/css-1", "2025-01-01T00:00:00Z", "CSS");
    await put(tenant, "https://example.org/css-2", "2026-01-01T00:00:00Z", "css");
    await put(tenant, "https://example.org/js", "2025-09-01T00:00:00Z", "javascript");
    expect(await tenant.getIndex("css")).toEqual([
      { url: "https://example.org/css-2", published: "2026-01-01T00:00:00Z" },
      { url: "https://example.org/css-1", published: "2025-01-01T00:00:00Z" },
    ]);
    expect(await tenant.getIndex("javascript")).toEqual([
      { url: "https://example.org/js", published: "2025-09-01T00:00:00Z" },
    ]);
  });

  it("trims whitespace around tags", async () => {
    const tenant = newTenant();
    await put(tenant, "https://example.org/a", "2025-01-01T00:00:00Z", " indieweb , dx ");
    expect((await tenant.getIndex("indieweb")).map(x => x.url)).toEqual(["https://example.org/a"]);
    expect((await tenant.getIndex("dx")).map(x => x.url)).toEqual(["https://example.org/a"]);
  });

  it("collects the union of tags, lowercased and deduplicated", async () => {
    const tenant = newTenant();
    await put(tenant, "https://example.org/a", "2025-01-01T00:00:00Z", "Css, Webdev");
    await put(tenant, "https://example.org/b", "2025-02-01T00:00:00Z", "WEBDEV, indieweb");
    expect((await tenant.getTags()).sort()).toEqual(["css", "indieweb", "webdev"]);
  });

  it("accepts an article without tags without breaking the global index", async () => {
    const tenant = newTenant();
    await tenant.putArticle("https://example.org/a", {
      entry: { url: "https://example.org/a", published: "2025-01-01T00:00:00Z" },
      stats: { clicks: 0, likes: 0 },
    });
    expect(await tenant.getTags()).toEqual([]);
    expect(await tenant.getIndex()).toEqual([{ url: "https://example.org/a", published: "2025-01-01T00:00:00Z" }]);
  });

  it("empty tags contribute nothing to the tag list", async () => {
    const tenant = newTenant();
    await put(tenant, "https://example.org/a", "2025-01-01T00:00:00Z", "");
    await put(tenant, "https://example.org/b", "2025-02-01T00:00:00Z", " , ");
    expect(await tenant.getTags()).toEqual([]);
  });

  it("collapses duplicate tags within one article into single rows", async () => {
    const tenant = newTenant();
    await put(tenant, "https://example.org/dup", "2025-01-01T00:00:00Z", "css, css, webdev");
    expect(await tenant.getTags()).toEqual(["css", "webdev"]);
    expect(await tenant.getIndex("css")).toHaveLength(1);
  });

  it("returns empty defaults for a fresh tenant", async () => {
    const tenant = newTenant();
    expect(await tenant.getIndex("nonexistent")).toEqual([]);
    expect(await tenant.getTags()).toEqual([]);
    expect(await tenant.getFeed()).toEqual({});
  });

  it("round-trips the feed metadata", async () => {
    const tenant = newTenant();
    const feed = { id: "https://example.org", title: "Feed", link: "https://example.org" };
    await tenant.putFeed(feed);
    expect(await tenant.getFeed()).toEqual(feed);
  });

  it("isolates tenants from each other", async () => {
    const one = newTenant();
    const two = newTenant();
    await put(one, "https://example.org/a", "2025-01-01T00:00:00Z", "css");
    expect(await two.getArticle("https://example.org/a")).toEqual({});
    expect(await two.getIndex()).toEqual([]);
    expect(await two.getTags()).toEqual([]);
    expect(await one.getIndex()).toHaveLength(1);
  });

  it("handles urls with query strings and fragments as opaque keys", async () => {
    const tenant = newTenant();
    const url = "https://example.org/a?x=1#frag";
    await put(tenant, url, "2025-01-01T00:00:00Z");
    expect(await tenant.getArticle(url)).toEqual({
      entry: { url, published: "2025-01-01T00:00:00Z", tags: "", hostname: "example.org" },
      stats: { clicks: 0, likes: 0 },
    });
    expect(await tenant.getIndex()).toEqual([{ url, published: "2025-01-01T00:00:00Z" }]);
  });
});

describe("ArticlesShare migration ops", () => {
  const legacyDocument = {
    entry: {
      url: "https://example.org/legacy",
      published: "2025-01-01T00:00:00Z",
      tags: "Old, Tag",
      hostname: "example.org",
      title: "Legacy",
    },
    stats: { clicks: 5, likes: 2 },
  };

  // The KV era wrote values with structured serialization (objects), not JSON
  // strings — seed that shape for real; one string-shaped entry pins the
  // defensive dual-shape decode (JSON.parse on an object threw error 1101 on
  // the first tenant read after the migration deploy).
  const seedLegacyKv = (stub, extra = {}) =>
    runInDurableObject(stub, (_instance, state) => {
      state.storage.put("articles/entries/https://example.org/legacy", legacyDocument);
      state.storage.put(
        "articles/entries/https://example.org/stringy",
        JSON.stringify({
          entry: {
            url: "https://example.org/stringy",
            published: "2024-06-01T00:00:00Z",
            tags: "json",
            hostname: "example.org",
          },
          stats: { clicks: 0, likes: 0 },
        }),
      );
      state.storage.put("articles/feed", { title: "Legacy Feed" });
      // derived keys must be skipped and rebuilt, never copied
      state.storage.put("articles/tags", ["stale"]);
      state.storage.put("articles/index", [{ url: "https://example.org/ghost" }]);
      for (const [key, value] of Object.entries(extra)) {
        state.storage.put(key, value);
      }
    });

  it("backfills lazily from legacy KV keys on first access", async () => {
    const tenant = newTenant();
    await seedLegacyKv(tenant);
    expect(await tenant.getArticle("https://example.org/legacy")).toEqual(legacyDocument);
    expect(await tenant.getArticle("https://example.org/stringy")).toEqual({
      entry: {
        url: "https://example.org/stringy",
        published: "2024-06-01T00:00:00Z",
        tags: "json",
        hostname: "example.org",
      },
      stats: { clicks: 0, likes: 0 },
    });
    expect(await tenant.getIndex()).toEqual([
      { url: "https://example.org/legacy", published: "2025-01-01T00:00:00Z" },
      { url: "https://example.org/stringy", published: "2024-06-01T00:00:00Z" },
    ]);
    expect(await tenant.getIndex("old")).toEqual([
      { url: "https://example.org/legacy", published: "2025-01-01T00:00:00Z" },
    ]);
    expect(await tenant.getTags()).toEqual(["json", "old", "tag"]);
    expect(await tenant.getFeed()).toEqual({ title: "Legacy Feed" });
  });

  it("backfills once and survives eviction", async () => {
    const tenant = newTenant();
    await seedLegacyKv(tenant);
    expect(await tenant.getArticle("https://example.org/legacy")).toEqual(legacyDocument);
    await evictDurableObject(tenant);
    expect(await tenant.getArticle("https://example.org/legacy")).toEqual(legacyDocument);
    expect(await tenant.getIndex()).toHaveLength(2);
  });

  it("purge wipes SQL tables, the flag and the legacy keys", async () => {
    const tenant = newTenant();
    await put(tenant, "https://example.org/a", "2025-01-01T00:00:00Z", "css");
    await seedLegacyKv(tenant);
    await tenant.purge();
    expect(await tenant.getArticle("https://example.org/legacy")).toEqual({});
    expect(await tenant.getArticle("https://example.org/a")).toEqual({});
    expect(await tenant.getIndex()).toEqual([]);
    expect(await tenant.getTags()).toEqual([]);
    expect(await tenant.getFeed()).toEqual({});
    // a post-purge read re-runs the migration path; the legacy keys are gone,
    // so nothing resurrects
    expect(await tenant.status()).toEqual({ articles: 0, tags: 0, hasFeed: false });
  });

  it("bumpStats increments atomically and ignores unknown events", async () => {
    const tenant = newTenant();
    await put(tenant, "https://example.org/a", "2025-01-01T00:00:00Z");
    await tenant.bumpStats("https://example.org/a", "clicks");
    await tenant.bumpStats("https://example.org/a", "clicks");
    await tenant.bumpStats("https://example.org/a", "likes");
    await tenant.bumpStats("https://example.org/a", "shares");
    await tenant.bumpStats("https://example.org/absent", "clicks");
    const doc = await tenant.getArticle("https://example.org/a");
    expect(doc.stats).toEqual({ clicks: 2, likes: 1 });
  });

  it("status reports row and feed counts", async () => {
    const tenant = newTenant();
    await put(tenant, "https://example.org/a", "2025-01-01T00:00:00Z", "a, b");
    await put(tenant, "https://example.org/b", "2025-02-01T00:00:00Z", "b, c");
    expect(await tenant.status()).toEqual({ articles: 2, tags: 3, hasFeed: false });
    await tenant.putFeed({ title: "x" });
    expect(await tenant.status()).toEqual({ articles: 2, tags: 3, hasFeed: true });
  });

  it("replacing an article drops its old tags", async () => {
    const tenant = newTenant();
    await put(tenant, "https://example.org/a", "2025-01-01T00:00:00Z", "css, old");
    await put(tenant, "https://example.org/a", "2025-01-01T00:00:00Z", "css");
    expect(await tenant.getTags()).toEqual(["css"]);
    expect(await tenant.getIndex("old")).toEqual([]);
    expect(await tenant.getIndex("css")).toHaveLength(1);
  });

  it("an empty tag creates no index entry", async () => {
    const tenant = newTenant();
    await put(tenant, "https://example.org/a", "2025-01-01T00:00:00Z", "");
    expect(await tenant.getIndex("")).toEqual([]);
    expect(await tenant.getTags()).toEqual([]);
  });
});

describe("ArticlesShare admin lane", () => {
  it("404s unknown routes", async () => {
    const resp = await SELF.fetch(new Request("https://gryphoon-articles-share.workers.dev/nope"));
    expect(resp.status).toBe(404);
  });

  it("401s admin routes without the token", async () => {
    for (const path of ["/admin/purge?tenant=x", "/admin/status?tenant=x"]) {
      const resp = await SELF.fetch(
        new Request(`https://gryphoon-articles-share.workers.dev${path}`, {
          method: "POST",
        }),
      );
      expect(resp.status).toBe(401);
    }
  });
});
