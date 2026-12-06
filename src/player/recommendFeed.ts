import type { RankItem, Series } from "../catalog/types";

export type RecommendChannel = "recommend" | "real" | "comic";

export interface OfficialRecommendPage {
  channel: RecommendChannel;
  items: RecommendFeedItem[];
  hasMore: boolean;
  personalized: boolean;
  seenCount: number;
}

export interface RecommendFeedItem {
  id: string;
  title: string;
  description: string;
  genre: string;
  badge: string;
  artwork: "forest" | "city" | "studio";
  coverUrl?: string | null;
  episodeCount: number;
  providerId: string;
  metricText?: string;
  rank?: number;
  tags?: string[];
  firstVid?: string;
}

export function isRecommendFeedItem(value: unknown): value is RecommendFeedItem {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return typeof item.id === "string"
    && item.id.length > 0
    && typeof item.title === "string"
    && typeof item.providerId === "string"
    && typeof item.episodeCount === "number";
}

export function rankItemToRecommendItem(item: RankItem): RecommendFeedItem | null {
  if (item.reservationOnly) return null;
  if (!item.series || !item.series.id || item.series.providerId === "demo") return null;
  return {
    id: item.series.id,
    title: item.series.title,
    description: item.series.description,
    genre: item.series.genre || item.tags[0] || "短剧",
    badge: item.series.badge || (item.series.episodeCount > 0 ? `全 ${item.series.episodeCount} 集` : "热播推荐"),
    artwork: item.series.artwork,
    coverUrl: item.series.coverUrl ?? null,
    episodeCount: item.series.episodeCount,
    providerId: item.series.providerId,
    metricText: item.primaryMetricText || undefined,
    rank: item.rank > 0 ? item.rank : undefined,
    tags: item.tags.length > 0 ? item.tags.slice(0, 4) : undefined,
  };
}

export function seriesToRecommendItem(series: Series): RecommendFeedItem | null {
  if (!series || !series.id || series.providerId === "demo") return null;
  return {
    id: series.id,
    title: series.title,
    description: series.description,
    genre: series.genre || "短剧",
    badge: series.badge || (series.episodeCount > 0 ? `全 ${series.episodeCount} 集` : "精选短剧"),
    artwork: series.artwork,
    coverUrl: series.coverUrl ?? null,
    episodeCount: series.episodeCount,
    providerId: series.providerId,
  };
}

export function mergeRecommendFeed(
  existing: RecommendFeedItem[],
  incoming: RecommendFeedItem[],
): RecommendFeedItem[] {
  const seen = new Set<string>();
  const merged: RecommendFeedItem[] = [];
  for (const item of existing) {
    if (!item.id || seen.has(item.id)) continue;
    seen.add(item.id);
    merged.push(item);
  }
  for (const item of incoming) {
    if (!item.id || seen.has(item.id)) continue;
    seen.add(item.id);
    merged.push(item);
  }
  return merged;
}

function deterministicShuffle<T>(items: T[], seed: number): T[] {
  const copy = items.slice();
  if (copy.length <= 1) return copy;
  let state = (Math.floor(seed * 2147483647) >>> 0) || 1;
  for (let i = copy.length - 1; i > 0; i -= 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const j = state % (i + 1);
    const tmp = copy[i];
    copy[i] = copy[j];
    copy[j] = tmp;
  }
  return copy;
}

/**
 * Build a fresh short-drama recommendation feed by combining live hot-drama
 * rankings with general HongGuo catalog entries. When `randomSeed` is omitted
 * or > 0, top hot items are lightly shuffled so each launch feels fresh while
 * staying heavily weighted toward popular, playable dramas.
 */
export function buildInitialRecommendFeed(
  hotItems: RankItem[],
  catalogItems: Series[],
  randomSeed = 0,
): RecommendFeedItem[] {
  const hotConverted = hotItems
    .map(rankItemToRecommendItem)
    .filter((item): item is RecommendFeedItem => item !== null);
  const catalogConverted = catalogItems
    .map(seriesToRecommendItem)
    .filter((item): item is RecommendFeedItem => item !== null);

  let orderedHot = hotConverted;
  let orderedCatalog = catalogConverted;
  if (randomSeed > 0) {
    // Keep top 8 hot dramas near the front, lightly shuffled so launch feels fresh.
    const head = deterministicShuffle(hotConverted.slice(0, 8), randomSeed);
    const tail = deterministicShuffle(hotConverted.slice(8), randomSeed + 0.37);
    orderedHot = [...head, ...tail];
    orderedCatalog = deterministicShuffle(catalogConverted, randomSeed + 0.71);
  }

  // Interleave 2 hot dramas + 1 general catalog drama for variety.
  const interleaved: RecommendFeedItem[] = [];
  let hi = 0;
  let ci = 0;
  while (hi < orderedHot.length || ci < orderedCatalog.length) {
    if (hi < orderedHot.length) interleaved.push(orderedHot[hi++]);
    if (hi < orderedHot.length) interleaved.push(orderedHot[hi++]);
    if (ci < orderedCatalog.length) interleaved.push(orderedCatalog[ci++]);
  }
  return mergeRecommendFeed([], interleaved);
}

export function nextRecommendIndex(current: number, delta: number, total: number): number {
  if (total <= 0) return 0;
  return Math.max(0, Math.min(total - 1, current + delta));
}

export function shouldPrefetchRecommendFeed(
  currentIndex: number,
  total: number,
  hasMore: boolean,
): boolean {
  return hasMore && total > 0 && currentIndex >= total - 4;
}
