import { CURRENCIES, REGIONS, type Region } from "./regions.ts";
import { fetchAppDetails, fetchDeckCategory, fetchFeaturedSales, fetchImagePaths, fetchPlatforms, fetchPrices, fetchSaleEvent, fetchSteamSpyDetails, fetchTopGames, fetchTopSellers, fetchUsdRates, TOP_SELLERS_PAGE_SIZE, type RegionalPrice, type SaleEvent } from "./steam.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const PRICE_BATCH = 150;
// Keeps each run under the free plan's 50 outbound requests: 1 rates call, 1 catalogue page, 15 price chunks, 1 image lookup,
// 3 for sale events, 2 platform lookups and 3 per game.
const TOP_SELLER_PAGES = 5;
const CATALOGUE_PAGES = 5;
const CATALOGUE_PAGE_SIZE = 1000;
const PRICE_REQUESTS_PER_RUN = 15;
const DETAILS_PER_RUN = 9;
const IMAGE_LOOKUPS_PER_RUN = 100;
const DETAILS_MAX_AGE_MS = 7 * DAY_MS;
const DETAILS_RETRY_MS = DAY_MS;
const DETAILS_RETRY_SLOTS = 3;
const STEAMSPY_GAP_MS = 1100;
const SALE_PAGES_PER_RUN = 2;
const PLATFORM_LOOKUPS_PER_RUN = 2;
const PLATFORM_BATCH = 100;
export const EVENTS_KEY = "sale_events";
const EVENT_GAME_RANK = 10_000;

type Task = (db: D1Database, now: Date) => Promise<void>;

export async function runSync(env: Env, now = new Date()): Promise<void> {
  const tasks: Task[] = [syncRates, syncCatalogue, syncPrices, syncImagePaths, syncPlatforms, syncEvents, syncDetails];
  const failed: string[] = [];
  for (const task of tasks) {
    try {
      await task(env.DB, now);
    } catch (err) {
      failed.push(task.name);
      console.error(`${task.name} failed`, err);
    }
  }
  await setState(env.DB, "last_run", JSON.stringify({ at: now.toISOString(), failed })).catch(() => {});
}

async function getState(db: D1Database, key: string): Promise<string | null> {
  const row = await db.prepare("SELECT value FROM sync_state WHERE key = ?").bind(key).first<{ value: string }>();
  return row?.value ?? null;
}

async function setState(db: D1Database, key: string, value: string): Promise<void> {
  await db.prepare("INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(key, value).run();
}

function isDue(lastRun: string | null, now: Date, everyMs: number): boolean {
  return !lastRun || now.getTime() - Date.parse(lastRun) >= everyMs;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function syncRates(db: D1Database, now: Date): Promise<void> {
  if (!isDue(await getState(db, "rates_at"), now, DAY_MS)) return;
  const rates = await fetchUsdRates();
  const wanted = Object.fromEntries(CURRENCIES.filter(c => rates[c.code]).map(c => [c.code, rates[c.code]]));
  await db.prepare(
    `INSERT INTO rates (currency, per_usd, updated_at)
     SELECT key, value, ?1 FROM json_each(?2) WHERE true
     ON CONFLICT(currency) DO UPDATE SET per_usd = excluded.per_usd, updated_at = excluded.updated_at`,
  ).bind(now.toISOString(), JSON.stringify(wanted)).run();
  await setState(db, "rates_at", now.toISOString());
}

// Events stay listed until they end, even after Steam stops featuring them, and each sale page is read once.
async function syncEvents(db: D1Database, now: Date): Promise<void> {
  if (!isDue(await getState(db, "events_at"), now, HOUR_MS)) return;
  const stored = JSON.parse(await getState(db, EVENTS_KEY) ?? "[]") as SaleEvent[];
  const events = stored.filter(e => Date.parse(e.end) > now.getTime());
  const known = new Set(stored.map(e => e.slug));
  const fresh = (await fetchFeaturedSales()).filter(slug => !known.has(slug.toLowerCase())).slice(0, SALE_PAGES_PER_RUN);
  const added: number[] = [];
  for (const slug of fresh) {
    const event = await fetchSaleEvent(slug).catch(err => console.error(`sale ${slug} failed`, err));
    if (!event || Date.parse(event.end) <= now.getTime()) continue;
    events.push({ ...event, slug: slug.toLowerCase() });
    added.push(...event.ids);
  }
  // Games new to the catalogue stay hidden until the details sync names them, then get prices like any other game.
  if (added.length) {
    await db.prepare(
      "INSERT INTO games (id, name, rank, listed) SELECT value, '', ?1, 0 FROM json_each(?2) WHERE true ON CONFLICT(id) DO NOTHING",
    ).bind(EVENT_GAME_RANK, JSON.stringify([...new Set(added)])).run();
  }
  if (fresh.length || events.length !== stored.length) await setState(db, EVENTS_KEY, JSON.stringify(events));
  await setState(db, "events_at", now.toISOString());
}

// The catalogue combines Steam's current top sellers, which catch new releases quickly,
// with SteamSpy's all-time most owned games. One page is read per run.
async function syncCatalogue(db: D1Database, now: Date): Promise<void> {
  const page = Number(await getState(db, "catalogue_source_page")) || 0;
  if (page === 0 && !isDue(await getState(db, "catalogue_round_at"), now, DAY_MS)) return;

  if (page < TOP_SELLER_PAGES) {
    const sellers = (await fetchTopSellers(page)).map((g, i) => ({ ...g, rank: page * TOP_SELLERS_PAGE_SIZE + i }));
    await db.prepare(
      `INSERT INTO games (id, name, rank)
       SELECT json_extract(value, '$.id'), json_extract(value, '$.name'), json_extract(value, '$.rank')
       FROM json_each(?1) WHERE true
       ON CONFLICT(id) DO UPDATE SET rank = excluded.rank WHERE games.rank IS NOT excluded.rank`,
    ).bind(JSON.stringify(sellers)).run();
  } else {
    const spyPage = page - TOP_SELLER_PAGES;
    const firstRank = TOP_SELLER_PAGES * TOP_SELLERS_PAGE_SIZE + spyPage * CATALOGUE_PAGE_SIZE;
    const games = (await fetchTopGames(spyPage))
      .map((g, i) => ({ ...g, rank: firstRank + i, isFree: g.isFree ? 1 : 0 }));
    // One statement for the whole page keeps us inside D1's per-invocation query limit.
    await db.prepare(
      `INSERT INTO games (id, name, rank, positive, negative, median_minutes, is_free)
       SELECT json_extract(value, '$.id'), json_extract(value, '$.name'), json_extract(value, '$.rank'),
              json_extract(value, '$.positive'), json_extract(value, '$.negative'), json_extract(value, '$.medianMinutes'),
              json_extract(value, '$.isFree')
       FROM json_each(?1) WHERE true
       ON CONFLICT(id) DO UPDATE SET rank = MIN(games.rank, excluded.rank), positive = excluded.positive,
         negative = excluded.negative, median_minutes = excluded.median_minutes, is_free = excluded.is_free
       WHERE games.positive IS NOT excluded.positive OR games.negative IS NOT excluded.negative
         OR games.median_minutes IS NOT excluded.median_minutes OR games.rank > excluded.rank
         OR games.is_free IS NOT excluded.is_free`,
    ).bind(JSON.stringify(games)).run();
  }

  const next = page + 1;
  if (next < TOP_SELLER_PAGES + CATALOGUE_PAGES) {
    await setState(db, "catalogue_source_page", String(next));
  } else {
    await setState(db, "catalogue_source_page", "0");
    await setState(db, "catalogue_round_at", now.toISOString());
  }
}

interface PriceCursor {
  region: number;
  offset: number;
}

type PriceSnapshot = Record<string, [regular: number, current: number]>;

const QUEUE_KEY = "price_queue";
const CURSOR_KEY = "prices_cursor";
const snapshotKey = (region: Region) => `prices:${region.code}`;

function stateStatement(db: D1Database, key: string, value: string): D1PreparedStatement {
  return db.prepare("INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(key, value);
}

// The ordered list of games to price is stored as one row and rebuilt at the start of each pass through
// the regions, so a normal run reads one row instead of thousands of games.
async function priceQueue(db: D1Database, rebuild: boolean): Promise<number[]> {
  if (!rebuild) {
    const saved = await getState(db, QUEUE_KEY);
    if (saved) return JSON.parse(saved);
  }
  const { results } = await db.prepare("SELECT id FROM games WHERE listed = 1 AND is_free = 0 ORDER BY rank, id").all<{ id: number }>();
  const ids = results.map(r => r.id);
  await setState(db, QUEUE_KEY, JSON.stringify(ids));
  return ids;
}

// Prices are fetched in chunks of 150 games and resume where the previous run stopped,
// so a catalogue too big for one run still cycles through every region.
async function syncPrices(db: D1Database, now: Date): Promise<void> {
  const saved = await getState(db, CURSOR_KEY);
  const parsed = saved ? JSON.parse(saved) : {};
  let cursor: PriceCursor = { region: Number(parsed.region) || 0, offset: Number(parsed.offset) || 0 };
  const ids = await priceQueue(db, cursor.region === 0 && cursor.offset === 0);
  if (!ids.length) return;

  let requests = PRICE_REQUESTS_PER_RUN;
  while (requests > 0) {
    const region = REGIONS[cursor.region % REGIONS.length];
    const fetched: RegionalPrice[] = [];
    while (requests > 0 && cursor.offset < ids.length) {
      const chunk = ids.slice(cursor.offset, cursor.offset + PRICE_BATCH);
      try {
        fetched.push(...await fetchPrices(chunk, region.steamCountry));
      } catch (err) {
        console.error(`prices for ${region.code} at ${cursor.offset} failed`, err);
      }
      cursor = { region: cursor.region, offset: cursor.offset + PRICE_BATCH };
      requests--;
    }
    const finishedRegion = cursor.offset >= ids.length;
    if (finishedRegion) cursor = { region: (cursor.region + 1) % REGIONS.length, offset: 0 };
    await savePrices(db, region, fetched, now, cursor);
    if (finishedRegion && cursor.region === 0) break;
  }
}

async function loadSnapshot(db: D1Database, region: Region): Promise<PriceSnapshot> {
  const saved = await getState(db, snapshotKey(region));
  if (saved) return JSON.parse(saved);
  const { results } = await db.prepare("SELECT game_id, regular, current FROM prices WHERE region = ?")
    .bind(region.code).all<{ game_id: number; regular: number; current: number }>();
  return Object.fromEntries(results.map(r => [r.game_id, [r.regular, r.current]]));
}

// Each region keeps a compact copy of its last seen prices in one row, so finding what changed reads
// one row instead of one per game. It is written in the same transaction as the prices it mirrors.
async function savePrices(db: D1Database, region: Region, fetched: RegionalPrice[], now: Date, cursor: PriceCursor): Promise<void> {
  const statements = [stateStatement(db, CURSOR_KEY, JSON.stringify(cursor))];
  const snapshot = fetched.length ? await loadSnapshot(db, region) : {};
  const added: RegionalPrice[] = [];
  const updated: RegionalPrice[] = [];
  for (const p of fetched) {
    const old = snapshot[p.id];
    if (!old) added.push(p);
    else if (old[0] !== p.regular || old[1] !== p.current) updated.push(p);
    snapshot[p.id] = [p.regular, p.current];
  }

  const changed = [...added, ...updated];
  if (changed.length) {
    const stamp = now.toISOString();
    statements.push(db.prepare(
      `INSERT INTO prices (game_id, region, currency, regular, current, lowest, first_price, tracked_since, updated_at)
       SELECT json_extract(value, '$.id'), ?1, json_extract(value, '$.currency'), json_extract(value, '$.regular'),
              json_extract(value, '$.current'), json_extract(value, '$.current'), json_extract(value, '$.current'), ?2, ?2
       FROM json_each(?3) WHERE true
       ON CONFLICT(game_id, region) DO UPDATE SET currency = excluded.currency, regular = excluded.regular,
         current = excluded.current, lowest = MIN(prices.lowest, excluded.current), updated_at = excluded.updated_at`,
    ).bind(region.code, stamp, JSON.stringify(changed)));
    if (updated.length) {
      statements.push(db.prepare(
        `INSERT OR IGNORE INTO price_changes (game_id, region, changed_at, price)
         SELECT json_extract(value, '$.id'), ?1, ?2, json_extract(value, '$.current') FROM json_each(?3)`,
      ).bind(region.code, stamp, JSON.stringify(updated)));
    }
    statements.push(stateStatement(db, snapshotKey(region), JSON.stringify(snapshot)));
  }
  await db.batch(statements);
}

async function syncDetails(db: D1Database, now: Date): Promise<void> {
  const staleBefore = new Date(now.getTime() - DETAILS_MAX_AGE_MS).toISOString();
  // Two indexed queries instead of one that scans the table. A few slots always go to games that are
  // due again, including ones whose last attempt failed, so they are not stuck behind every new game,
  // and due games take every slot that new games leave free.
  const { results: stale } = await db.prepare(
    "SELECT id FROM games WHERE details_synced_at IS NOT NULL AND details_synced_at < ? ORDER BY details_synced_at LIMIT ?",
  ).bind(staleBefore, DETAILS_PER_RUN).all<{ id: number }>();
  const { results: fresh } = await db.prepare("SELECT id FROM games WHERE details_synced_at IS NULL ORDER BY rank LIMIT ?")
    .bind(DETAILS_PER_RUN).all<{ id: number }>();
  const staleSlots = Math.max(DETAILS_RETRY_SLOTS, DETAILS_PER_RUN - fresh.length);
  const due = [...stale.slice(0, staleSlots), ...fresh].slice(0, DETAILS_PER_RUN);

  const updates: D1PreparedStatement[] = [];
  for (const { id } of due) {
    try {
      const details = await fetchAppDetails(id);
      if (!details) {
        updates.push(db.prepare("UPDATE games SET listed = 0, details_synced_at = ? WHERE id = ?").bind(now.toISOString(), id));
        continue;
      }
      await sleep(STEAMSPY_GAP_MS);
      const [spy, deck] = await Promise.all([fetchSteamSpyDetails(id), fetchDeckCategory(id)]);
      updates.push(db.prepare(
        `UPDATE games SET name = ?, developer = ?, description = ?, released = ?, tags = ?, coop = ?, deck = ?, platforms = ?,
           positive = MAX(positive, ?), negative = MAX(negative, ?), median_minutes = MAX(median_minutes, ?),
           is_free = ?, listed = 1, details_synced_at = ? WHERE id = ?`,
      ).bind(details.name, details.developer, details.description, details.released, JSON.stringify(spy.tags),
        details.coop ? 1 : 0, deck, details.platforms, spy.positive, spy.negative, spy.medianMinutes, details.isFree ? 1 : 0, now.toISOString(), id));
    } catch (err) {
      console.error(`details for ${id} failed`, err);
      // Push a failing game back in the queue so it cannot block the others, and keep it hidden until it has details.
      const retryAt = new Date(now.getTime() - DETAILS_MAX_AGE_MS + DETAILS_RETRY_MS).toISOString();
      updates.push(db.prepare(
        "UPDATE games SET listed = CASE WHEN details_synced_at IS NULL THEN 0 ELSE listed END, details_synced_at = ? WHERE id = ?",
      ).bind(retryAt, id));
    }
  }
  if (updates.length) await db.batch(updates);
}

// Fills in platforms for games detailed before they were stored, a hundred games per request.
async function syncPlatforms(db: D1Database): Promise<void> {
  const { results } = await db.prepare("SELECT id FROM games WHERE listed = 1 AND platforms IS NULL ORDER BY rank LIMIT ?")
    .bind(PLATFORM_LOOKUPS_PER_RUN * PLATFORM_BATCH).all<{ id: number }>();
  const found = [];
  for (let i = 0; i < results.length; i += PLATFORM_BATCH) {
    found.push(...await fetchPlatforms(results.slice(i, i + PLATFORM_BATCH).map(r => r.id)));
  }
  if (!found.length) return;
  await db.prepare(
    `UPDATE games SET platforms = json_extract(j.value, '$.platforms')
     FROM json_each(?) AS j WHERE games.id = json_extract(j.value, '$.id')`,
  ).bind(JSON.stringify(found)).run();
}

async function syncImagePaths(db: D1Database): Promise<void> {
  const { results } = await db.prepare("SELECT id FROM games WHERE listed = 1 AND capsule_path IS NULL ORDER BY rank LIMIT ?")
    .bind(IMAGE_LOOKUPS_PER_RUN).all<{ id: number }>();
  if (!results.length) return;
  const paths = await fetchImagePaths(results.map(r => r.id));
  await db.prepare(
    `UPDATE games SET capsule_path = json_extract(j.value, '$.capsule'), header_path = json_extract(j.value, '$.header')
     FROM json_each(?) AS j WHERE games.id = json_extract(j.value, '$.id')`,
  ).bind(JSON.stringify(paths)).run();
}
