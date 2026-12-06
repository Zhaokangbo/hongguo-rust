import { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { CatalogView } from "./catalog/CatalogView";
import { catalogErrorMessage, getCatalogSeries, markRecommendSeen } from "./catalog/api";
import type { SeriesDetail } from "./catalog/types";
import { createEpisodeQueue } from "./player/episodeQueue";
import {
  parseOverlayDismissAction, PLAYER_DISMISSED_EVENT, presentPlayerOverlay,
  type OverlayDismissAction, type PlayerOverlayContext,
} from "./player/overlayContext";
import type { RecommendChannel, RecommendFeedItem } from "./player/recommendFeed";
import "./style.css";

function App() {
  const [playerError, setPlayerError] = useState("");
  const [playerActive, setPlayerActive] = useState(false);
  const [refreshSignal, setRefreshSignal] = useState(0);
  const [startupReady, setStartupReady] = useState(false);
  const [dismissIntent, setDismissIntent] = useState<{ id: number; action: OverlayDismissAction } | null>(null);
  const transitionRef = useRef(false);
  const startupCheckedRef = useRef(false);
  const dismissSeqRef = useRef(0);

  // Refresh watch progress whenever the user returns from the overlay player.
  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | null = null;
    const listen = window.__TAURI__?.event?.listen;
    if (listen) {
      void listen<unknown>(PLAYER_DISMISSED_EVENT, event => {
        if (!alive) return;
        setPlayerActive(false);
        setRefreshSignal(v => v + 1);
        const action = parseOverlayDismissAction(event.payload);
        if (action) {
          setDismissIntent({ id: ++dismissSeqRef.current, action });
        }
      }).then(fn => {
        if (alive) unlisten = fn;
        else fn();
      }).catch(() => {});
    }
    return () => {
      alive = false;
      unlisten?.();
    };
  }, []);

  const launchOverlay = useCallback(async (context: PlayerOverlayContext) => {
    setPlayerActive(true);
    try {
      await presentPlayerOverlay(context);
    } catch (reason) {
      setPlayerActive(false);
      throw reason;
    }
  }, []);

  // Auto-play a local video file passed via Windows Explorer "Open with" / CLI argument.
  // Only signal startupReady for Recommend auto-play when no CLI video file was opened.
  useEffect(() => {
    if (startupCheckedRef.current) return;
    startupCheckedRef.current = true;
    const core = window.__TAURI__?.core;
    if (!core) {
      setStartupReady(true);
      return;
    }
    void core
      .invoke<{ sessionId: number; title: string } | null>("open_startup_media")
      .then(async result => {
        if (result && Number.isSafeInteger(result.sessionId) && result.sessionId > 0) {
          await launchOverlay({
            kind: "single",
            title: result.title,
            sessionId: result.sessionId,
          });
          return;
        }
        setStartupReady(true);
      })
      .catch(reason => {
        setPlayerError(String(reason));
        setStartupReady(true);
      });
  }, [launchOverlay]);

  const playRecommendFeed = useCallback(async (
    feed: RecommendFeedItem[],
    startIndex: number,
    options: {
      channel: RecommendChannel;
      hasMore: boolean;
      personalized: boolean;
    },
  ): Promise<boolean> => {
    if (transitionRef.current || feed.length === 0) return false;
    const core = window.__TAURI__?.core;
    if (!core) {
      setPlayerError("桌面桥接不可用");
      return false;
    }
    transitionRef.current = true;
    setPlayerError("");
    try {
      const clampedStart = Math.max(0, Math.min(feed.length - 1, startIndex));
      const maxAttempts = Math.min(3, feed.length - clampedStart);
      let lastError: unknown = null;

      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        const idx = clampedStart + attempt;
        const candidate = feed[idx];
        if (!candidate) break;
        try {
          // Fast-start path: when the official feed already provides `firstVid`, start 1080P
          // playback immediately without blocking ~620ms on full episode-directory fetches.
          // The overlay hydrates the complete episode list in the background right after launch.
          if (candidate.firstVid) {
            const sessionId = await core.invoke<number>("catalog_play_episode", {
              seriesId: candidate.id,
              episodeId: candidate.firstVid,
              episodeCount: Math.max(1, candidate.episodeCount),
              episodeNumber: 1,
            });
            if (Number.isSafeInteger(sessionId) && sessionId > 0) {
              void markRecommendSeen(candidate.id).catch(() => {});
              await launchOverlay({
                kind: "recommend",
                seriesId: candidate.id,
                seriesTitle: candidate.title,
                episodes: [{
                  id: candidate.firstVid,
                  number: 1,
                  title: `${candidate.title} · 第 1 集`,
                  runtimeLabel: "",
                  playable: true,
                }],
                index: 0,
                sessionId,
                feed,
                feedIndex: idx,
                nextOffset: options.hasMore ? feed.length : null,
                channel: options.channel,
                hasMore: options.hasMore,
                personalized: options.personalized,
              });
              return true;
            }
          }

          const detail = await getCatalogSeries(candidate.id);
          const epIdx = detail.episodes.findIndex(ep => ep.playable !== false);
          if (epIdx < 0) {
            lastError = new Error("当前推荐剧集暂无可播放内容");
            continue;
          }
          const firstEp = detail.episodes[epIdx];
          const sessionId = await core.invoke<number>("catalog_play_episode", {
            seriesId: detail.series.id,
            episodeId: firstEp.id,
            episodeCount: detail.episodes.length,
            episodeNumber: firstEp.number,
          });
          if (!Number.isSafeInteger(sessionId) || sessionId <= 0) {
            lastError = new Error("播放器启动失败");
            continue;
          }
          void markRecommendSeen(detail.series.id).catch(() => {});
          const enrichedFeed = feed.map((item, i) => (
            i === idx
              ? {
                  ...item,
                  title: detail.series.title || item.title,
                  description: detail.series.description || item.description,
                  genre: detail.series.genre || item.genre,
                  badge: detail.series.badge || item.badge,
                  coverUrl: detail.series.coverUrl ?? item.coverUrl ?? null,
                  episodeCount: detail.episodes.length || item.episodeCount,
                }
              : item
          ));
          await launchOverlay({
            kind: "recommend",
            seriesId: detail.series.id,
            seriesTitle: detail.series.title || candidate.title,
            episodes: detail.episodes,
            index: epIdx,
            sessionId,
            feed: enrichedFeed,
            feedIndex: idx,
            nextOffset: options.hasMore ? enrichedFeed.length : null,
            channel: options.channel,
            hasMore: options.hasMore,
            personalized: options.personalized,
          });
          return true;
        } catch (reason) {
          lastError = reason;
        }
      }

      if (lastError) {
        setPlayerError(catalogErrorMessage(lastError));
      }
      return false;
    } finally {
      transitionRef.current = false;
    }
  }, [launchOverlay]);

  async function playFromCatalog(
    seriesId: string, episodeId: string, detail: SeriesDetail,
  ): Promise<boolean> {
    if (transitionRef.current) return false;
    if (detail.series.id !== seriesId || !detail.episodes.some(ep => ep.id === episodeId)) {
      setPlayerError("选集数据已过期，请重新进入详情");
      return false;
    }
    let queue;
    try {
      queue = createEpisodeQueue(detail, episodeId, 1);
    } catch (reason) {
      setPlayerError(String(reason));
      return false;
    }
    transitionRef.current = true;
    setPlayerError("");
    try {
      const core = window.__TAURI__?.core;
      if (!core) throw new Error("桌面桥接不可用");
      const sessionId = await core.invoke<number>("catalog_play_episode", { seriesId, episodeId });
      if (!Number.isSafeInteger(sessionId) || sessionId <= 0) {
        throw new Error("播放器启动失败");
      }
      const context: PlayerOverlayContext = {
        kind: "series",
        seriesId: queue.seriesId,
        seriesTitle: queue.seriesTitle,
        episodes: queue.episodes,
        index: queue.index,
        sessionId,
      };
      await launchOverlay(context);
      return true;
    } catch (reason) {
      setPlayerError(String(reason));
      return false;
    } finally {
      transitionRef.current = false;
    }
  }

  async function playFromLocal(
    id: number, orderedIds: number[], origin: string, titles?: Record<string, string>,
  ): Promise<boolean> {
    if (transitionRef.current) return false;
    const index = orderedIds.indexOf(id);
    const ids = index < 0 ? [id] : [...orderedIds];
    const resolvedIndex = index < 0 ? 0 : index;
    transitionRef.current = true;
    setPlayerError("");
    try {
      const core = window.__TAURI__?.core;
      if (!core) throw new Error("桌面桥接不可用");
      const sessionId = await core.invoke<number>("library_play", { id });
      if (!Number.isSafeInteger(sessionId) || sessionId <= 0) {
        throw new Error("视频打开失败");
      }
      const context: PlayerOverlayContext = {
        kind: "local",
        ids,
        titles: titles ?? {},
        index: resolvedIndex,
        origin,
        sessionId,
      };
      await launchOverlay(context);
      return true;
    } catch (reason) {
      setPlayerError(String(reason));
      return false;
    } finally {
      transitionRef.current = false;
    }
  }

  async function openLocalFile(): Promise<void> {
    if (transitionRef.current) return;
    transitionRef.current = true;
    setPlayerError("");
    try {
      const core = window.__TAURI__?.core;
      if (!core) throw new Error("桌面桥接不可用");
      const sessionId = await core.invoke<number | null>("open_local");
      if (sessionId === null) return;
      if (!Number.isSafeInteger(sessionId) || sessionId <= 0) {
        throw new Error("本地视频打开失败");
      }
      const context: PlayerOverlayContext = {
        kind: "single",
        title: "本地视频",
        sessionId,
      };
      await launchOverlay(context);
    } catch (reason) {
      setPlayerError(String(reason));
    } finally {
      transitionRef.current = false;
    }
  }

  return (
    <>
      <CatalogView
        onPlay={playFromCatalog}
        onPlayLocal={playFromLocal}
        onOpenLocalFile={openLocalFile}
        onPlayRecommend={playRecommendFeed}
        startupReady={startupReady}
        dismissIntent={dismissIntent}
        onConsumeDismissIntent={() => setDismissIntent(null)}
        playerError={playerError}
        onClearPlayerError={() => setPlayerError("")}
        refreshSignal={refreshSignal}
      />
      {playerActive && <div className="nf-player-blackout" aria-hidden="true" />}
    </>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
