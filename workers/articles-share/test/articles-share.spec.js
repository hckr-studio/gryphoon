import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// Behavioral contract of the ArticlesShare DO, pinned before the KV-to-SQL
// storage migration. Every test runs against a fresh tenant (unique DO name),
// so tests never share storage. The two known quirks of the KV-era shape are
// deliberately NOT pinned (they change by design in the SQL migration):
// stale tag-union entries after an article replacement, and the empty-tag
// index entry created by `tags: ""`.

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
