import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const sourceUrl = process.env.POSTHOG_SHARED_INSIGHT_URL;
const outputPath = process.env.VISITOR_MAP_OUTPUT || "assets/data/visitor-map.json";
const knownTestPageviews = new Map([
  // Browser and deployment checks routed through a US proxy on 2026-08-02–04.
  ["US", 130],
]);

if (!sourceUrl) {
  throw new Error("POSTHOG_SHARED_INSIGHT_URL is not configured");
}

const refreshUrl = new URL(sourceUrl);
refreshUrl.pathname = refreshUrl.pathname.replace(/\/$/, "");

if (!refreshUrl.pathname.endsWith(".json")) {
  refreshUrl.pathname = `${refreshUrl.pathname}.json`;
}

refreshUrl.searchParams.set("refresh", "force_blocking");

async function fetchInsight() {
  const response = await fetch(refreshUrl, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(30000),
  });

  if (!response.ok) {
    throw new Error(`PostHog returned HTTP ${response.status}`);
  }

  let payload;
  try {
    payload = await response.json();
    while (typeof payload === "string") {
      payload = JSON.parse(payload);
    }
  } catch {
    throw new Error("PostHog returned invalid JSON");
  }

  const insight = payload?.insight || payload?.data?.insight;
  if (insight?.query_status?.error) {
    throw new Error("PostHog query failed");
  }
  return insight;
}

async function fetchVisitorMap() {
  const startedAt = Date.now();
  let insight = await fetchInsight();
  const firstRefresh = Date.parse(insight?.last_refresh || "");

  // A shared insight can return the previous snapshot while starting a refresh.
  if (!Number.isFinite(firstRefresh) || firstRefresh < startedAt - 60_000) {
    console.log("Waiting 5 seconds for PostHog to refresh the shared insight.");
    await sleep(5000);
    const retry = await fetchInsight().catch(() => null);
    const retryRefresh = Date.parse(retry?.last_refresh || "");
    if (Number.isFinite(retryRefresh) && (!Number.isFinite(firstRefresh) || retryRefresh > firstRefresh)) {
      insight = retry;
    }
  }

  const rows = insight?.result;
  const lastRefresh = Date.parse(insight?.last_refresh || "");

  if (!Number.isFinite(lastRefresh)) {
    throw new Error("PostHog returned a missing or invalid last_refresh");
  }
  if (Date.now() - lastRefresh > 60 * 60 * 1000) {
    throw new Error(`PostHog data is stale (last refresh: ${new Date(lastRefresh).toISOString()})`);
  }

  if (!Array.isArray(rows)) {
    throw new Error("PostHog country breakdown was not found");
  }

  if (rows.length === 0) {
    throw new Error("PostHog returned no country data");
  }

  const mergedCounts = new Map();

  for (const row of rows) {
    const rawCode = String(row.breakdown_value || "")
      .trim()
      .toUpperCase();
    const code = rawCode === "TW" ? "CN" : rawCode;
    const count = Number(row.aggregated_value ?? row.count ?? 0);

    if (!/^[A-Z]{2}$/.test(code) || !Number.isFinite(count) || count <= 0) {
      continue;
    }

    mergedCounts.set(code, (mergedCounts.get(code) || 0) + count);
  }

  for (const [code, testCount] of knownTestPageviews) {
    const correctedCount = Math.max(0, (mergedCounts.get(code) || 0) - testCount);

    if (correctedCount > 0) {
      mergedCounts.set(code, correctedCount);
    } else {
      mergedCounts.delete(code);
    }
  }

  const countries = Object.fromEntries([...mergedCounts.entries()].sort(([left], [right]) => left.localeCompare(right)));

  if (Object.keys(countries).length === 0) {
    throw new Error("PostHog returned no valid country data");
  }

  const totalPageviews = Object.values(countries).reduce((sum, count) => sum + count, 0);
  console.log(`Using PostHog visitor data from ${new Date(lastRefresh).toISOString()}.`);
  return { updated_at: insight.last_refresh, total_pageviews: totalPageviews, countries };
}

async function fetchPublishedMap(fallbackUrl) {
  // The copy in master is a seed. Only reuse a validated, already published map.
  const published = await fetch(fallbackUrl, { signal: AbortSignal.timeout(15000) });
  if (!published.ok) throw new Error(`Published visitor map returned HTTP ${published.status}`);
  const map = await published.json();
  const counts = Object.entries(map?.countries ?? {});
  if (
    !Number.isFinite(Date.parse(map?.updated_at)) ||
    !counts.length ||
    !counts.every(([code, count]) => /^[A-Z]{2}$/.test(code) && Number.isSafeInteger(count) && count > 0) ||
    counts.reduce((sum, [, count]) => sum + count, 0) !== map.total_pageviews
  ) {
    throw new Error("Published visitor map is invalid; stopping to avoid overwriting it");
  }
  return map;
}

let nextData;
try {
  nextData = await fetchVisitorMap();
} catch (error) {
  const fallbackUrl = process.env.VISITOR_MAP_FALLBACK_URL;
  if (!fallbackUrl) throw error;

  console.warn(`::warning::${error.message}. Trying the last published visitor map.`);
  nextData = await fetchPublishedMap(fallbackUrl);
  console.log(`Reusing published visitor map from ${nextData.updated_at}.`);
}

let previousData;

try {
  previousData = JSON.parse(await fs.readFile(outputPath, "utf8"));
} catch (error) {
  if (error.code !== "ENOENT") {
    throw error;
  }
}

const unchanged =
  previousData?.updated_at === nextData.updated_at &&
  previousData.total_pageviews === nextData.total_pageviews &&
  JSON.stringify(previousData.countries) === JSON.stringify(nextData.countries);

if (unchanged) {
  process.stdout.write("Visitor map is unchanged.\n");
} else {
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  await fs.writeFile(outputPath, `${JSON.stringify(nextData, null, 2)}\n`);
  process.stdout.write(`Updated ${outputPath}.\n`);
}
