import type { Episode } from "../catalog/types";
import type { RecommendChannel, RecommendFeedItem } from "./recommendFeed";

export const PLAYER_CONTEXT_EVENT = "player://context";
export const PLAYER_DISMISSED_EVENT = "player://dismissed";

export type OverlayNavTarget =
  | "recommend"
  | "home"
  | "browse"
  | "rankings"
  | "local"
  | "favorites"
  | "history";

export interface OverlayDismissAction {
  nav?: OverlayNavTarget;
  detailSeriesId?: string;
}

const VALID_NAV_TARGETS = new Set<string>([
  "recommend",
  "home",
  "browse",
  "rankings",
  "local",
  "favorites",
  "history",
]);

export function parseOverlayDismissAction(value: unknown): OverlayDismissAction | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const action: OverlayDismissAction = {};
  if (typeof record.nav === "string" && VALID_NAV_TARGETS.has(record.nav)) {
    action.nav = record.nav as OverlayNavTarget;
  }
  if (typeof record.detailSeriesId === "string" && record.detailSeriesId.length > 0) {
    action.detailSeriesId = record.detailSeriesId;
  }
  return action.nav || action.detailSeriesId ? action : null;
}

export type PlayerOverlayContext =
  | {
      kind: "series";
      seriesId: string;
      seriesTitle: string;
      episodes: Episode[];
      index: number;
      sessionId: number;
    }
  | {
      kind: "recommend";
      seriesId: string;
      seriesTitle: string;
      episodes: Episode[];
      index: number;
      sessionId: number;
      feed: RecommendFeedItem[];
      feedIndex: number;
      nextOffset: number | null;
      channel?: RecommendChannel;
      hasMore?: boolean;
      personalized?: boolean;
    }
  | {
      kind: "local";
      ids: number[];
      titles: Record<string, string>;
      index: number;
      origin: string;
      sessionId: number;
    }
  | {
      kind: "single";
      title: string;
      sessionId: number;
    };

export function isOverlayContext(value: unknown): value is PlayerOverlayContext {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  if (typeof record.sessionId !== "number" || !Number.isSafeInteger(record.sessionId) || record.sessionId <= 0) {
    return false;
  }
  if (record.kind === "series") {
    return typeof record.seriesId === "string"
      && typeof record.seriesTitle === "string"
      && Array.isArray(record.episodes)
      && typeof record.index === "number"
      && record.index >= 0
      && record.index < record.episodes.length;
  }
  if (record.kind === "recommend") {
    return typeof record.seriesId === "string"
      && typeof record.seriesTitle === "string"
      && Array.isArray(record.episodes)
      && typeof record.index === "number"
      && record.index >= 0
      && record.index < record.episodes.length
      && Array.isArray(record.feed)
      && record.feed.length > 0
      && typeof record.feedIndex === "number"
      && record.feedIndex >= 0
      && record.feedIndex < record.feed.length
      && (record.nextOffset === null || (typeof record.nextOffset === "number" && record.nextOffset >= 0));
  }
  if (record.kind === "local") {
    return Array.isArray(record.ids)
      && typeof record.index === "number"
      && record.index >= 0
      && record.index < record.ids.length
      && typeof record.origin === "string";
  }
  if (record.kind === "single") {
    return typeof record.title === "string";
  }
  return false;
}

export async function presentPlayerOverlay(context: PlayerOverlayContext): Promise<void> {
  const core = window.__TAURI__?.core;
  if (!core) throw new Error("桌面桥接不可用");
  await core.invoke("player_present", { context });
}

export async function updatePlayerOverlayContext(context: PlayerOverlayContext): Promise<void> {
  const core = window.__TAURI__?.core;
  if (!core) return;
  await core.invoke("player_update_context", { context });
}

export async function dismissPlayerOverlay(action?: OverlayDismissAction): Promise<void> {
  const core = window.__TAURI__?.core;
  if (!core) return;
  await core.invoke("player_dismiss", action ? { action } : {});
}

export async function fetchPlayerOverlayContext(): Promise<PlayerOverlayContext | null> {
  const core = window.__TAURI__?.core;
  if (!core) return null;
  const raw = await core.invoke<unknown>("get_player_context");
  return isOverlayContext(raw) ? raw : null;
}
