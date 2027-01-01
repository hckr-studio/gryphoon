import { DurableObject } from "cloudflare:workers";

/**
 * ArticlesShare — per-tenant article storage on SQLite-backed Durable Objects.
 *
 * The namespace was created with `new_sqlite_classes` (wrangler.jsonc), so the
 * SQLite API is native; the KV-style `storage.put/get` calls this replaces were
 * the emulated legacy layer. Storage shape:
 *
 * - `articles` — one row per article: query columns (hostname, title, author,
 *   lang, description, image, published, clicks, likes) plus `payload`, the
 *   canonical `{entry, stats}` document JSON, so unknown entry fields survive
 *   round-trips without schema changes.
 * - `article_tags` — normalized (url, tag) rows, tag lowercased and trimmed;
 *   replaced per article on put, so stale tags leave with the article.
 * - `feed` — single-row feed metadata document.
 * - `meta` — the `kv_migrated` flag driving the one-shot backfill.
 *
 * Migration: on first access per tenant, `#init` creates the schema and, if
 * the `kv_migrated` flag is absent, backfills from the legacy KV-era keys
 * (`articles/entries/*` documents and `articles/feed`; the `articles/index*`
 * and `articles/tags` keys are derived and skipped). The backfill is
 * idempotent (INSERT OR REPLACE) and runs once; legacy keys are left in place
 * until a verified cleanup.
 *
 * Deliberate behavior changes vs the KV era (the behavioral suite pins the
 * contract, not the quirks):
 * - `getTags` returns alphabetically ordered, deduplicated tags.
 * - Replacing an article drops its old tags (the KV-era union only grew).
 * - An empty tag no longer creates an `articles/index/byTag/` entry.
 * - `bumpStats` ignores unknown event names and missing articles instead of
 *   throwing (the beacon path relied on that crash as a 500).
 */

const ARTICLE_KEY_PREFIX = "articles/entries/";

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS articles (
    url TEXT PRIMARY KEY,
    hostname TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    author TEXT NOT NULL DEFAULT '',
    lang TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    image TEXT NOT NULL DEFAULT '',
    published TEXT NOT NULL DEFAULT '',
    clicks INTEGER NOT NULL DEFAULT 0,
    likes INTEGER NOT NULL DEFAULT 0,
    payload TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS article_tags (
    url TEXT NOT NULL,
    tag TEXT NOT NULL,
    PRIMARY KEY (url, tag)
  )`,
  "CREATE INDEX IF NOT EXISTS article_tags_tag_idx ON article_tags (tag)",
  "CREATE INDEX IF NOT EXISTS articles_published_idx ON articles (published DESC)",
  `CREATE TABLE IF NOT EXISTS feed (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    value TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
];

// Deduplicated: article_tags has PRIMARY KEY (url, tag), so a tag string with
// repeats ("posts, posts, tech" — real KV-era data) would violate the
// constraint and fail the whole write. The KV-era Set union hid the repeats.
function parseTags(tags) {
  const parsed = (tags ?? "")
    .split(",")
    .map(x => x.trim().toLowerCase())
    .filter(Boolean);
  return [...new Set(parsed)];
}

// Legacy KV-era values were written with structured serialization
// (storage.put(key, object)), not JSON strings — the backfill must accept
// both shapes. JSON.parse on a structured object throws (this was error 1101
// on the first tenant read after the SQL migration deploy).
function decodeLegacy(value) {
  return typeof value === "string" ? JSON.parse(value) : value;
}

function articleColumns(url, data) {
  const entry = data?.entry ?? {};
  return [
    url,
    entry.hostname ?? "",
    entry.title ?? "",
    entry.author ?? "",
    entry.lang ?? "",
    entry.description ?? "",
    entry.image ?? "",
    entry.published ?? "",
    data?.stats?.clicks ?? 0,
    data?.stats?.likes ?? 0,
    JSON.stringify(data),
  ];
}

export class ArticlesShare extends DurableObject {
  #ready = false;

  constructor(ctx, env) {
    super(ctx, env);
  }

  #ensureSchema() {
    for (const statement of SCHEMA) {
      this.ctx.storage.sql.exec(statement);
    }
  }

  #insertArticle(url, data) {
    const columns = articleColumns(url, data);
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO articles (url, hostname, title, author, lang, description, image, published, clicks, likes, payload)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`,
      ...columns,
    );
    this.ctx.storage.sql.exec("DELETE FROM article_tags WHERE url = ?1", url);
    for (const tag of parseTags(data?.entry?.tags)) {
      this.ctx.storage.sql.exec("INSERT INTO article_tags (url, tag) VALUES (?1, ?2)", url, tag);
    }
  }

  async #backfillFromKv() {
    const legacy = await this.ctx.storage.list({ prefix: "articles/" });
    const entries = [];
    let feed = null;
    for (const [key, value] of legacy) {
      if (key.startsWith(ARTICLE_KEY_PREFIX)) {
        entries.push({ url: key.slice(ARTICLE_KEY_PREFIX.length), data: decodeLegacy(value) });
      } else if (key === "articles/feed") {
        feed = decodeLegacy(value);
      }
      // articles/index, articles/index/byTag/* and articles/tags are derived
      // from the entries — the backfill rebuilds them, never copies them.
    }
    this.ctx.storage.transactionSync(() => {
      for (const { url, data } of entries) {
        this.#insertArticle(url, data);
      }
      if (feed !== null) {
        this.ctx.storage.sql.exec("INSERT OR REPLACE INTO feed (id, value) VALUES (1, ?1)", JSON.stringify(feed));
      }
      this.ctx.storage.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('kv_migrated', '1')");
    });
  }

  async #init() {
    if (this.#ready) return;
    this.#ensureSchema();
    let migrated = false;
    for (const row of this.ctx.storage.sql.exec("SELECT value FROM meta WHERE key = 'kv_migrated'")) {
      migrated = row.value === "1";
    }
    if (!migrated) {
      await this.#backfillFromKv();
    }
    this.#ready = true;
  }

  /**
   * @param {String} key
   * @returns {Promise<Object>} the stored `{entry, stats}` document, or `{}`
   */
  async getArticle(key) {
    await this.#init();
    for (const row of this.ctx.storage.sql.exec("SELECT payload FROM articles WHERE url = ?1", key)) {
      return JSON.parse(row.payload);
    }
    return {};
  }

  /**
   * @param {String} url
   * @param {{entry: Object, stats?: Object}} data
   * @returns {Promise<void>}
   */
  async putArticle(url, data) {
    await this.#init();
    this.ctx.storage.transactionSync(() => this.#insertArticle(url, data));
  }

  async getFeed() {
    await this.#init();
    for (const row of this.ctx.storage.sql.exec("SELECT value FROM feed WHERE id = 1")) {
      return JSON.parse(row.value);
    }
    return {};
  }

  async putFeed(feed) {
    await this.#init();
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO feed (id, value) VALUES (1, ?1)", JSON.stringify(feed));
  }

  /**
   * @returns {Promise<String[]>} deduplicated tags, alphabetically ordered
   */
  async getTags() {
    await this.#init();
    const tags = [];
    for (const row of this.ctx.storage.sql.exec("SELECT DISTINCT tag FROM article_tags ORDER BY tag")) {
      tags.push(row.tag);
    }
    return tags;
  }

  /**
   * @param {String} [tag] — omit for the global index
   * @returns {Promise<{url: String, published: String}[]>} published-descending
   */
  async getIndex(tag) {
    await this.#init();
    const byTag = typeof tag === "string";
    const sql = byTag
      ? `SELECT a.url, a.published FROM article_tags t JOIN articles a ON a.url = t.url
         WHERE t.tag = ?1 ORDER BY a.published DESC`
      : "SELECT url, published FROM articles ORDER BY published DESC";
    const items = [];
    for (const row of this.ctx.storage.sql.exec(sql, ...(byTag ? [tag] : []))) {
      items.push({ url: row.url, published: row.published });
    }
    return items;
  }

  /**
   * Atomic stats increment — the KV-era beacon path was a read-modify-write
   * that could lose concurrent updates.
   *
   * @param {String} url
   * @param {String} event — `clicks` or `likes`; anything else is ignored
   * @returns {Promise<void>}
   */
  async bumpStats(url, event) {
    await this.#init();
    if (event !== "clicks" && event !== "likes") return;
    const column = event === "clicks" ? "clicks" : "likes";
    this.ctx.storage.transactionSync(() => {
      let payload = null;
      for (const row of this.ctx.storage.sql.exec("SELECT payload FROM articles WHERE url = ?1", url)) {
        payload = row.payload;
      }
      if (payload === null) return;
      const data = JSON.parse(payload);
      data.stats = data.stats ?? {};
      data.stats[event] = (data.stats[event] ?? 0) + 1;
      this.ctx.storage.sql.exec(
        `UPDATE articles SET ${column} = ${column} + 1, payload = ?1 WHERE url = ?2`,
        JSON.stringify(data),
        url,
      );
    });
  }

  /**
   * Wipes the tenant: SQL tables, the migration flag and the legacy KV-era
   * keys. Irreversible — callers must dump first.
   *
   * @returns {Promise<void>}
   */
  async purge() {
    this.#ensureSchema();
    this.ctx.storage.transactionSync(() => {
      for (const table of ["articles", "article_tags", "feed", "meta"]) {
        this.ctx.storage.sql.exec(`DELETE FROM ${table}`);
      }
    });
    await this.ctx.storage.deleteAll();
    this.#ready = false;
  }

  /**
   * @returns {Promise<{articles: Number, tags: Number, hasFeed: Boolean}>}
   */
  async status() {
    await this.#init();
    let articles = 0;
    let tags = 0;
    let hasFeed = false;
    for (const row of this.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM articles")) articles = row.n;
    for (const row of this.ctx.storage.sql.exec("SELECT COUNT(DISTINCT tag) AS n FROM article_tags")) tags = row.n;
    for (const row of this.ctx.storage.sql.exec("SELECT value FROM feed WHERE id = 1")) hasFeed = true;
    return { articles, tags, hasFeed };
  }
}

export default {
  /**
   * Gated admin lane for tenant operations (purge, status). The tenant API in
   * gryphoon.work is unauthenticated; these destructive/observational routes
   * require `Bearer $ADMIN_TOKEN` (set via `wrangler secret put ADMIN_TOKEN`).
   *
   * @param {Request} request
   * @param {Env} env
   * @returns {Promise<Response>}
   */
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== "/admin/purge" && url.pathname !== "/admin/status") {
      return new Response(null, { status: 404 });
    }
    const authorization = request.headers.get("authorization") ?? "";
    if (!env.ADMIN_TOKEN || authorization !== `Bearer ${env.ADMIN_TOKEN}`) {
      return new Response(null, { status: 401 });
    }
    if (request.method !== "POST") {
      return new Response(null, { status: 405 });
    }
    const tenant = url.searchParams.get("tenant");
    if (!tenant) {
      return new Response(null, { status: 400 });
    }
    const stub = env.articlesShare.getByName(tenant);
    if (url.pathname === "/admin/purge") {
      await stub.purge();
      return new Response("purged\n");
    }
    return Response.json(await stub.status());
  },
};
