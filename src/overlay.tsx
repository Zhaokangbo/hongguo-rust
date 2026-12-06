import {
  useCallback, useEffect, useRef, useState,
  type PointerEvent, type WheelEvent,
} from "react";
import { createRoot } from "react-dom/client";
import { getSnapshot, type PlayerSnapshot } from "./player/snapshot";
import { persistLocalAutoNext, readPlayerPreferences } from "./player/preferences";
import {
  changeMediaTrack, getMediaTracks, selectedTrackId, trackLabel, usableTrackList,
  type TrackKind, type TrackList,
} from "./player/mediaTracks";
import {
  fetchPreviewFrame, previewBucket, previewTimeAtPointer, validPreviewFrame, type PreviewFrame,
} from "./player/thumbnailPreview";
import { resolvePlayerShortcut, type PlayerShortcut } from "./player/keyboardShortcuts";
import { volumeAfterMute } from "./player/volume";
import { nextAtNaturalEof, type LocalPlaylist } from "./player/autoNext";
import {
  adjacentEpisode, currentEpisodeEnded, currentEpisodeFailed, type EpisodeQueue,
} from "./player/episodeQueue";
import {
  dismissPlayerOverlay, fetchPlayerOverlayContext, isOverlayContext,
  PLAYER_CONTEXT_EVENT, updatePlayerOverlayContext,
  type OverlayDismissAction, type OverlayNavTarget, type PlayerOverlayContext,
} from "./player/overlayContext";
import {
  mergeRecommendFeed, nextRecommendIndex,
  shouldPrefetchRecommendFeed, type RecommendChannel, type RecommendFeedItem,
} from "./player/recommendFeed";
import {
  catalogErrorMessage, getCatalogRecommendPage, getCatalogSeries, listFavoriteSeries,
  markRecommendSeen, preloadCatalogSeries, setFavoriteSeries,
} from "./catalog/api";
import {
  DANMAKU_LANES, fetchEpisodeDanmaku, fetchEpisodeQualities, pickDanmakuLane,
  type ActiveDanmaku, type DanmakuItem, type QualityOption,
} from "./player/danmaku";
import "./overlay.css";

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
const DANMAKU_OPACITIES = [
  { label: "清晰 (95%)", value: 0.95 },
  { label: "适中 (75%)", value: 0.75 },
  { label: "柔和 (50%)", value: 0.5 },
];
const RECOMMEND_NAV_ITEMS: Array<{ id: OverlayNavTarget; label: string }> = [
  { id: "recommend", label: "推荐" },
  { id: "home", label: "首页" },
  { id: "browse", label: "片库" },
  { id: "rankings", label: "榜单" },
  { id: "local", label: "本地视频" },
  { id: "favorites", label: "我的收藏" },
  { id: "history", label: "观看历史" },
];
const RECOMMEND_CHANNELS: Array<{ id: RecommendChannel; label: string }> = [
  { id: "recommend", label: "综合" },
  { id: "real", label: "真人" },
  { id: "comic", label: "漫剧" },
];

function formatClock(value?: number): string {
  if (value === undefined || !Number.isFinite(value)) return "00:00";
  const whole = Math.floor(Math.max(0, value));
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const seconds = whole % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

type PopoverKind = "none" | "speed" | "tracks" | "quality" | "danmaku" | "shortcuts";
type PulseKind = "play" | "pause" | "back" | "forward" | "mute" | "volume" | "info";

interface PulseState {
  id: number;
  kind: PulseKind;
  label?: string;
}

function OverlayApp() {
  const [context, setContext] = useState<PlayerOverlayContext | null>(null);
  const [snapshot, setSnapshot] = useState<PlayerSnapshot | null>(null);
  const [commandError, setCommandError] = useState("");
  const [busy, setBusy] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);

  // Preferences
  const [rate, setRate] = useState(1);
  const [volume, setVolume] = useState(100);
  const [volumeDraft, setVolumeDraft] = useState<number | null>(null);
  const [autoNext, setAutoNext] = useState(false);
  const [preferencesReady, setPreferencesReady] = useState(false);
  const lastAudibleVolumeRef = useRef(100);

  // Seek & thumbnail preview
  const [seekPreview, setSeekPreview] = useState<number | null>(null);
  const [previewHover, setPreviewHover] = useState<{ seconds: number; fraction: number } | null>(null);
  const [previewImage, setPreviewImage] = useState<PreviewFrame | null>(null);
  const [previewStatus, setPreviewStatus] = useState<"loading" | "ready" | "unavailable">("loading");
  const previewVersionRef = useRef(0);

  // Media tracks
  const [mediaTracks, setMediaTracks] = useState<TrackList | null>(null);
  const [trackBusy, setTrackBusy] = useState(false);
  const [trackError, setTrackError] = useState("");
  const trackGenerationRef = useRef(0);
  const trackFlightRef = useRef(false);
  const nativeSessionRef = useRef<number | null>(null);

  // Quality options (HongGuo CDN streams)
  const [qualities, setQualities] = useState<QualityOption[]>([]);
  const [qualityBusy, setQualityBusy] = useState(false);

  // Official timed danmaku
  const [danmakuEnabled, setDanmakuEnabled] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem("hgr_danmaku_enabled") !== "0";
    } catch {
      return true;
    }
  });
  const [danmakuOpacity, setDanmakuOpacity] = useState<number>(() => {
    try {
      const saved = Number(window.localStorage.getItem("hgr_danmaku_opacity"));
      return Number.isFinite(saved) && saved >= 0.3 && saved <= 1 ? saved : 0.95;
    } catch {
      return 0.95;
    }
  });
  const [danmakuItems, setDanmakuItems] = useState<DanmakuItem[]>([]);
  const [danmakuStatus, setDanmakuStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [activeDanmaku, setActiveDanmaku] = useState<ActiveDanmaku[]>([]);
  const danmakuCursorRef = useRef(0);
  const danmakuLastPosRef = useRef<number | null>(null);
  const danmakuLaneFreeRef = useRef<number[]>(Array(DANMAKU_LANES).fill(0));
  const danmakuSeqRef = useRef(0);

  // Chrome & panels
  const [hudVisible, setHudVisible] = useState(true);
  const [hoverChrome, setHoverChrome] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [popover, setPopover] = useState<PopoverKind>("none");
  const [pulse, setPulse] = useState<PulseState | null>(null);
  const hideTimerRef = useRef<number | null>(null);
  const clickTimerRef = useRef<number | null>(null);
  const pulseCounterRef = useRef(0);
  const pulseTimerRef = useRef<number | null>(null);
  const transitionRef = useRef(false);
  const shortcutFlightRef = useRef(false);
  const consumedEofRef = useRef<number | null>(null);

  // Recommend swipe feed state
  const [switchingTitle, setSwitchingTitle] = useState("");
  const [descExpanded, setDescExpanded] = useState(false);
  const [favoriteIds, setFavoriteIds] = useState<Set<string>>(() => new Set());
  const [favoriteBusy, setFavoriteBusy] = useState(false);
  const [dragDeltaY, setDragDeltaY] = useState(0);
  const wheelLockUntilRef = useRef(0);
  const prefetchFlightRef = useRef(false);
  const preloadedSeriesRef = useRef<Map<string, number>>(new Map());
  const dragStartRef = useRef<{ x: number; y: number; pointerId: number } | null>(null);
  const dragSuppressedClickRef = useRef(false);

  const showPulse = useCallback((kind: PulseKind, label?: string) => {
    const id = ++pulseCounterRef.current;
    setPulse({ id, kind, label });
    if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
    pulseTimerRef.current = window.setTimeout(() => {
      setPulse(current => (current?.id === id ? null : current));
    }, 650);
  }, []);

  const revealHud = useCallback(() => {
    setHudVisible(true);
    if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current);
    hideTimerRef.current = window.setTimeout(() => {
      setHudVisible(false);
    }, 2800);
  }, []);

  // Load initial context & subscribe to context updates from main window / Rust.
  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | null = null;

    void fetchPlayerOverlayContext().then(initial => {
      if (alive && initial) {
        setContext(initial);
        setDrawerOpen(false);
        setPopover("none");
        setCommandError("");
        revealHud();
      }
    }).catch(() => {});

    const listen = window.__TAURI__?.event?.listen;
    if (listen) {
      void listen<unknown>(PLAYER_CONTEXT_EVENT, event => {
        if (!alive) return;
        if (isOverlayContext(event.payload)) {
          setContext(event.payload);
          setCommandError("");
          setPopover("none");
          revealHud();
        } else {
          setContext(null);
          setDrawerOpen(false);
          setPopover("none");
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
  }, [revealHud]);

  // Poll native player snapshot while active.
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      let delay = context ? 200 : 800;
      try {
        const result = await getSnapshot();
        if (!active) return;
        setSnapshot(result);
      } catch {
        delay = 800;
      }
      timer = setTimeout(refresh, delay);
    }
    void refresh();
    return () => { active = false; clearTimeout(timer); };
  }, [context]);

  // Poll fullscreen state.
  useEffect(() => {
    let mounted = true;
    const syncFullscreen = () => {
      void window.__TAURI__?.core.invoke<boolean>("get_fullscreen").then(value => {
        if (mounted) setFullscreen(value);
      }).catch(() => {});
    };
    syncFullscreen();
    const timer = setInterval(syncFullscreen, 700);
    return () => { mounted = false; clearInterval(timer); };
  }, []);

  // Load persisted player preferences.
  useEffect(() => {
    let mounted = true;
    void readPlayerPreferences().then(saved => {
      if (!mounted) return;
      setRate(saved.playbackRate);
      setVolume(saved.volume);
      lastAudibleVolumeRef.current = saved.lastAudibleVolume;
      setAutoNext(saved.autoNext);
      setPreferencesReady(true);
    }).catch(() => {});
    return () => { mounted = false; };
  }, [context?.sessionId]);

  useEffect(() => {
    setSeekPreview(null);
    setPreviewHover(null);
    setPreviewImage(null);
  }, [snapshot?.sessionId]);

  // Cleanup timers on unmount.
  useEffect(() => () => {
    if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current);
    if (clickTimerRef.current !== null) window.clearTimeout(clickTimerRef.current);
    if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
  }, []);

  const invokePlayer = useCallback(async (cmd: string, args?: Record<string, unknown>): Promise<boolean> => {
    setBusy(true);
    setCommandError("");
    try {
      const core = window.__TAURI__?.core;
      if (!core) throw new Error("播放器桥接不可用");
      await core.invoke(cmd, args);
      return true;
    } catch (reason) {
      setCommandError(String(reason));
      return false;
    } finally {
      setBusy(false);
    }
  }, []);

  const active = snapshot?.state === "Playing" || snapshot?.state === "Paused" || snapshot?.state === "Buffering";
  const connected = snapshot !== null;
  const controllable = connected && active && !busy;
  const duration = snapshot?.durationSec ?? 0;
  const position = snapshot?.positionSec ?? 0;
  const displayPosition = seekPreview ?? position;
  const seekable = controllable && Number.isFinite(duration) && duration > 0;
  const progressRatio = duration > 0 ? Math.min(100, Math.max(0, (displayPosition / duration) * 100)) : 0;
  nativeSessionRef.current = snapshot?.sessionId ?? null;

  const isRecommend = context?.kind === "recommend";
  const isSeriesLike = context?.kind === "series" || context?.kind === "recommend";

  // Derived episode queue / local playlist
  const episodeQueue: EpisodeQueue | null = isSeriesLike && context ? {
    seriesId: context.seriesId,
    seriesTitle: context.seriesTitle,
    episodes: context.episodes,
    index: context.index,
    sessionId: context.sessionId,
  } : null;

  const localPlaylist: LocalPlaylist | null = context?.kind === "local" ? {
    ids: context.ids,
    index: context.index,
    origin: context.origin,
    sessionId: context.sessionId,
  } : null;

  const currentRecommendItem: RecommendFeedItem | null = context?.kind === "recommend"
    ? (context.feed[context.feedIndex] ?? null)
    : null;

  // Reset expanded synopsis whenever the active drama changes.
  useEffect(() => {
    setDescExpanded(false);
  }, [context?.kind === "recommend" ? context.seriesId : ""]);

  // Sync user favorites while in Recommend mode.
  useEffect(() => {
    if (!isRecommend) return;
    let alive = true;
    void listFavoriteSeries().then(items => {
      if (alive) setFavoriteIds(new Set(items.map(item => item.id)));
    }).catch(() => {});
    return () => { alive = false; };
  }, [isRecommend]);

  // Load media tracks for active session.
  useEffect(() => {
    const generation = ++trackGenerationRef.current;
    setMediaTracks(null);
    setTrackError("");
    const id = snapshot?.sessionId;
    if (!connected || !context || id === null || id === undefined
        || !["Playing", "Paused", "Buffering"].includes(snapshot?.state ?? "")) return;
    void getMediaTracks(id).then(result => {
      if (trackGenerationRef.current !== generation || nativeSessionRef.current !== id) return;
      if (usableTrackList(result, id)) setMediaTracks(result);
    }).catch(() => {
      if (trackGenerationRef.current === generation && nativeSessionRef.current === id) {
        setMediaTracks(null);
      }
    });
    return () => { trackGenerationRef.current++; };
  }, [connected, context, snapshot?.sessionId, snapshot?.state]);

  const activeSeriesId = isSeriesLike && context ? context.seriesId : null;
  const activeEpisodeId = isSeriesLike && context ? context.episodes[context.index]?.id ?? null : null;

  // Load available quality tiers for active series episode.
  useEffect(() => {
    let alive = true;
    setQualities([]);
    if (!activeSeriesId || !activeEpisodeId) return;
    void fetchEpisodeQualities(activeSeriesId, activeEpisodeId).then(rows => {
      if (alive) setQualities(rows);
    }).catch(() => {
      if (alive) setQualities([]);
    });
    return () => { alive = false; };
  }, [activeSeriesId, activeEpisodeId, context?.sessionId]);

  // Load official timed danmaku for active series episode.
  useEffect(() => {
    let alive = true;
    setDanmakuItems([]);
    setActiveDanmaku([]);
    danmakuCursorRef.current = 0;
    danmakuLastPosRef.current = null;
    danmakuLaneFreeRef.current = Array(DANMAKU_LANES).fill(0);
    if (!activeSeriesId || !activeEpisodeId || !activeSeriesId.startsWith("hongguo:")) {
      setDanmakuStatus("idle");
      return;
    }
    setDanmakuStatus("loading");
    void fetchEpisodeDanmaku(activeSeriesId, activeEpisodeId).then(rows => {
      if (!alive) return;
      setDanmakuItems(rows);
      setDanmakuStatus("ready");
      danmakuCursorRef.current = 0;
      danmakuLastPosRef.current = null;
    }).catch(() => {
      if (alive) setDanmakuStatus("error");
    });
    return () => { alive = false; };
  }, [activeSeriesId, activeEpisodeId]);

  // Schedule rolling danmaku synced to playback position, seek, and pause state.
  useEffect(() => {
    if (!danmakuEnabled || danmakuItems.length === 0 || snapshot?.state !== "Playing") {
      if (!danmakuEnabled) setActiveDanmaku([]);
      return;
    }
    const pos = snapshot.positionSec ?? 0;
    const prev = danmakuLastPosRef.current;
    // Reset cursor when starting playback or after a seek jump.
    if (prev === null || pos < prev - 0.5 || pos > prev + 2.5) {
      let idx = 0;
      while (idx < danmakuItems.length && danmakuItems[idx].timeSec < Math.max(0, pos - 0.4)) {
        idx++;
      }
      danmakuCursorRef.current = idx;
      danmakuLaneFreeRef.current = Array(DANMAKU_LANES).fill(0);
      if (prev !== null) setActiveDanmaku([]);
    }
    danmakuLastPosRef.current = pos;

    const toEmit: ActiveDanmaku[] = [];
    const nowMs = performance.now();
    const speedFactor = Math.max(0.5, Math.min(2.0, rate || 1));
    let cursor = danmakuCursorRef.current;
    while (cursor < danmakuItems.length && danmakuItems[cursor].timeSec <= pos + 0.15) {
      const item = danmakuItems[cursor];
      cursor++;
      if (item.timeSec < pos - 1.5) continue;
      if (toEmit.length >= 4) continue;
      const lane = pickDanmakuLane(danmakuLaneFreeRef.current, nowMs);
      const durationSec = Number(((8.5 + Math.min(4, item.text.length * 0.08)) / speedFactor).toFixed(2));
      danmakuLaneFreeRef.current[lane] = nowMs + Math.max(2200, (durationSec * 1000) * 0.36);
      toEmit.push({
        key: `${++danmakuSeqRef.current}-${item.id}`,
        text: item.text,
        color: item.color || "#FFFFFF",
        lane,
        durationSec,
      });
    }
    danmakuCursorRef.current = cursor;
    if (toEmit.length > 0) {
      setActiveDanmaku(current => [...current.slice(-48), ...toEmit]);
    }
  }, [danmakuEnabled, danmakuItems, snapshot?.positionSec, snapshot?.state, rate]);

  const toggleDanmaku = useCallback((next: boolean) => {
    setDanmakuEnabled(next);
    if (!next) setActiveDanmaku([]);
    try {
      window.localStorage.setItem("hgr_danmaku_enabled", next ? "1" : "0");
    } catch {}
  }, []);

  const updateDanmakuOpacity = useCallback((value: number) => {
    setDanmakuOpacity(value);
    try {
      window.localStorage.setItem("hgr_danmaku_opacity", String(value));
    } catch {}
  }, []);

  const switchQuality = useCallback(async (quality: number) => {
    if (!isSeriesLike || !context || transitionRef.current || busy || qualityBusy) return;
    const episode = context.episodes[context.index];
    if (!episode) return;
    transitionRef.current = true;
    setQualityBusy(true);
    setBusy(true);
    setCommandError("");
    setPopover("none");
    const resumeAt = Number.isFinite(position) && position >= 0.5 ? position : undefined;
    try {
      const core = window.__TAURI__?.core;
      if (!core) throw new Error("桌面桥接不可用");
      const sessionId = await core.invoke<number>("catalog_play_episode", {
        seriesId: context.seriesId,
        episodeId: episode.id,
        quality,
        resumeSec: resumeAt,
      });
      if (!Number.isSafeInteger(sessionId) || sessionId <= 0) {
        throw new Error("切换清晰度失败");
      }
      const nextContext: PlayerOverlayContext = {
        ...context,
        sessionId,
      };
      setContext(nextContext);
      await updatePlayerOverlayContext(nextContext);
      setQualities(prev => prev.map(q => ({ ...q, selected: q.quality === quality })));
      revealHud();
    } catch (reason) {
      setCommandError(String(reason));
    } finally {
      transitionRef.current = false;
      setQualityBusy(false);
      setBusy(false);
    }
  }, [isSeriesLike, context, busy, qualityBusy, position, revealHud]);

  // Thumbnail hover preview fetch.
  const previewEnabled = seekable;
  const hoveredBucket = previewHover === null ? null : previewBucket(previewHover.seconds);
  useEffect(() => {
    const version = ++previewVersionRef.current;
    setPreviewImage(null);
    if (!previewEnabled || hoveredBucket === null || snapshot?.sessionId == null) return;
    const sessionId = snapshot.sessionId;
    setPreviewStatus("loading");
    const timer = window.setTimeout(() => {
      void fetchPreviewFrame(sessionId, hoveredBucket).then(frame => {
        if (previewVersionRef.current !== version) return;
        if (validPreviewFrame(frame, sessionId)) {
          setPreviewImage(frame);
          setPreviewStatus("ready");
        } else {
          setPreviewStatus("unavailable");
        }
      }).catch(() => {
        if (previewVersionRef.current === version) setPreviewStatus("unavailable");
      });
    }, 240);
    return () => {
      window.clearTimeout(timer);
      previewVersionRef.current++;
    };
  }, [previewEnabled, hoveredBucket, snapshot?.sessionId]);

  const togglePlayPause = useCallback(async () => {
    if (!controllable) return;
    const willPause = snapshot?.state !== "Paused";
    const ok = await invokePlayer("set_paused", { paused: willPause });
    if (ok) {
      showPulse(willPause ? "pause" : "play");
      revealHud();
    }
  }, [controllable, snapshot?.state, invokePlayer, showPulse, revealHud]);

  const applySeek = useCallback(async (seconds: number, feedback?: "back" | "forward") => {
    if (!Number.isFinite(seconds)) return;
    const clamped = Math.max(0, duration > 0 ? Math.min(Math.max(0, duration - 0.25), seconds) : seconds);
    const ok = await invokePlayer("seek_to", { seconds: clamped });
    setSeekPreview(null);
    if (ok && feedback) showPulse(feedback, feedback === "back" ? "-10s" : "+10s");
  }, [duration, invokePlayer, showPulse]);

  const commitVolume = useCallback(async (next: number, showFeedback = false) => {
    const clamped = Math.round(Math.min(100, Math.max(0, next)));
    const ok = await invokePlayer("set_volume", { volume: clamped });
    setVolumeDraft(null);
    if (ok) {
      setVolume(clamped);
      if (clamped > 0) lastAudibleVolumeRef.current = clamped;
      if (showFeedback) showPulse(clamped === 0 ? "mute" : "volume", `${clamped}%`);
    }
  }, [invokePlayer, showPulse]);

  const toggleMute = useCallback(async () => {
    if (!controllable || !preferencesReady) return;
    const next = volumeAfterMute(volume, lastAudibleVolumeRef.current);
    await commitVolume(next, true);
  }, [controllable, preferencesReady, volume, commitVolume]);

  const toggleFullscreen = useCallback(async (target: boolean) => {
    const ok = await invokePlayer("set_fullscreen", { fullscreen: target });
    if (ok) setFullscreen(target);
  }, [invokePlayer]);

  const handleDismiss = useCallback(async (action?: OverlayDismissAction) => {
    if (transitionRef.current) return;
    transitionRef.current = true;
    try {
      setDrawerOpen(false);
      setPopover("none");
      await dismissPlayerOverlay(action);
      setContext(null);
    } catch (reason) {
      setCommandError(String(reason));
    } finally {
      transitionRef.current = false;
    }
  }, []);

  const openSeriesEpisode = useCallback(async (targetIndex: number) => {
    if (!isSeriesLike || !context || transitionRef.current || busy) return;
    const episode = context.episodes[targetIndex];
    if (!episode || episode.playable === false) return;
    transitionRef.current = true;
    setBusy(true);
    setCommandError("");
    try {
      const core = window.__TAURI__?.core;
      if (!core) throw new Error("桌面桥接不可用");
      const sessionId = await core.invoke<number>("catalog_play_episode", {
        seriesId: context.seriesId,
        episodeId: episode.id,
      });
      if (!Number.isSafeInteger(sessionId) || sessionId <= 0) {
        throw new Error("选集播放失败");
      }
      const nextContext: PlayerOverlayContext = {
        ...context,
        index: targetIndex,
        sessionId,
      };
      setContext(nextContext);
      setDrawerOpen(false);
      await updatePlayerOverlayContext(nextContext);
      revealHud();
    } catch (reason) {
      setCommandError(catalogErrorMessage(reason));
    } finally {
      transitionRef.current = false;
      setBusy(false);
    }
  }, [isSeriesLike, context, busy, revealHud]);

  const prefetchMoreRecommend = useCallback(async (
    feed: RecommendFeedItem[],
    channel: RecommendChannel,
    hasMore: boolean,
  ): Promise<{ feed: RecommendFeedItem[]; hasMore: boolean; personalized?: boolean }> => {
    if (!hasMore || prefetchFlightRef.current) {
      return { feed, hasMore };
    }
    prefetchFlightRef.current = true;
    try {
      const page = await getCatalogRecommendPage(channel, false);
      const merged = mergeRecommendFeed(feed, page.items);
      const stillHasMore = page.hasMore && merged.length > feed.length;
      return { feed: merged, hasMore: stillHasMore, personalized: page.personalized };
    } catch {
      return { feed, hasMore };
    } finally {
      prefetchFlightRef.current = false;
    }
  }, []);

  // Proactively warm up the next 2 recommended dramas (1080P stream + 512 KiB MP4 prefix + detail)
  // in RAM while the user watches the current drama so swiping down feels near-instant.
  useEffect(() => {
    if (context?.kind !== "recommend") return;
    const next1 = context.feed[context.feedIndex + 1];
    const next2 = context.feed[context.feedIndex + 2];
    const ttlMs = 4 * 60 * 1000;

    const triggerPreload = (item: RecommendFeedItem) => {
      const now = Date.now();
      const prev = preloadedSeriesRef.current.get(item.id);
      if (prev && now - prev < ttlMs) return;
      preloadedSeriesRef.current.set(item.id, now);
      void preloadCatalogSeries(item.id, item.firstVid).catch(() => {
        preloadedSeriesRef.current.delete(item.id);
      });
    };

    const timers: number[] = [];
    if (next1?.id) {
      timers.push(window.setTimeout(() => triggerPreload(next1), 120));
    }
    if (next2?.id) {
      timers.push(window.setTimeout(() => triggerPreload(next2), 750));
    }
    return () => {
      for (const t of timers) window.clearTimeout(t);
    };
  }, [context?.kind, context?.kind === "recommend" ? context.feedIndex : -1, context?.kind === "recommend" ? context.feed.length : 0]);

  // Background hydration: when a Recommend drama fast-started via `firstVid` (1 provisional episode),
  // fetch the full episode directory asynchronously without blocking playback.
  useEffect(() => {
    if (context?.kind !== "recommend") return;
    const currentItem = context.feed[context.feedIndex];
    const expectedCount = currentItem?.episodeCount ?? 1;
    if (context.episodes.length > 1 || expectedCount <= 1) return;
    let alive = true;
    const targetSeriesId = context.seriesId;
    const targetEpId = context.episodes[context.index]?.id;
    void getCatalogSeries(targetSeriesId).then(detail => {
      if (!alive || detail.episodes.length <= 1) return;
      setContext(curr => {
        if (!curr || curr.kind !== "recommend" || curr.seriesId !== targetSeriesId) return curr;
        const resolvedIdx = Math.max(0, detail.episodes.findIndex(ep => ep.id === targetEpId));
        const enrichedFeed = curr.feed.map(item => (
          item.id === targetSeriesId
            ? {
                ...item,
                title: detail.series.title || item.title,
                description: detail.series.description || item.description,
                genre: detail.series.genre || item.genre,
                badge: detail.series.badge || item.badge,
                coverUrl: detail.series.coverUrl ?? item.coverUrl ?? null,
                episodeCount: detail.episodes.length,
              }
            : item
        ));
        const updated: PlayerOverlayContext = {
          ...curr,
          seriesTitle: detail.series.title || curr.seriesTitle,
          episodes: detail.episodes,
          index: resolvedIdx,
          feed: enrichedFeed,
        };
        void updatePlayerOverlayContext(updated).catch(() => {});
        return updated;
      });
    }).catch(() => {});
    return () => { alive = false; };
  }, [
    context?.kind,
    context?.kind === "recommend" ? context.seriesId : "",
    context?.kind === "recommend" ? context.episodes.length : 0,
  ]);

  // Proactively prefetch the next official HongGuo recommendation batch as user nears queue end.
  useEffect(() => {
    if (context?.kind !== "recommend") return;
    const channel: RecommendChannel = context.channel ?? "recommend";
    const hasMore = context.hasMore ?? (context.nextOffset !== null);
    if (!shouldPrefetchRecommendFeed(context.feedIndex, context.feed.length, hasMore)) {
      return;
    }
    let alive = true;
    void prefetchMoreRecommend(context.feed, channel, hasMore).then(result => {
      if (!alive || result.feed.length <= context.feed.length) return;
      setContext(curr => {
        if (!curr || curr.kind !== "recommend" || (curr.channel ?? "recommend") !== channel) return curr;
        const merged = mergeRecommendFeed(curr.feed, result.feed);
        const updated: PlayerOverlayContext = {
          ...curr,
          feed: merged,
          hasMore: result.hasMore,
          nextOffset: result.hasMore ? merged.length : null,
          personalized: result.personalized ?? curr.personalized,
        };
        void updatePlayerOverlayContext(updated).catch(() => {});
        return updated;
      });
    });
    return () => { alive = false; };
  }, [context, prefetchMoreRecommend]);

  const switchRecommendChannel = useCallback(async (
    targetChannel: RecommendChannel,
    reset = false,
  ) => {
    if (context?.kind !== "recommend" || transitionRef.current || busy) return;
    transitionRef.current = true;
    setBusy(true);
    setCommandError("");
    setDrawerOpen(false);
    setPopover("none");
    const label = targetChannel === "real" ? "真人短剧" : targetChannel === "comic" ? "漫剧" : "官方推荐";
    setSwitchingTitle(reset ? `正在刷新${label}…` : `正在切换${label}…`);
    try {
      const core = window.__TAURI__?.core;
      if (!core) throw new Error("桌面桥接不可用");
      const page = await getCatalogRecommendPage(targetChannel, reset);
      if (page.items.length === 0) {
        throw new Error("未获取到新的推荐剧集，请稍后重试");
      }
      const maxAttempts = Math.min(3, page.items.length);
      let lastErr: unknown = null;
      for (let idx = 0; idx < maxAttempts; idx += 1) {
        const candidate = page.items[idx];
        try {
          const detail = await getCatalogSeries(candidate.id);
          const epIdx = detail.episodes.findIndex(ep => ep.playable !== false);
          if (epIdx < 0) continue;
          const firstEp = detail.episodes[epIdx];
          const sessionId = await core.invoke<number>("catalog_play_episode", {
            seriesId: detail.series.id,
            episodeId: firstEp.id,
          });
          if (!Number.isSafeInteger(sessionId) || sessionId <= 0) continue;
          void markRecommendSeen(detail.series.id).catch(() => {});
          const enrichedFeed = page.items.map((item, i) => (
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
          const nextContext: PlayerOverlayContext = {
            kind: "recommend",
            seriesId: detail.series.id,
            seriesTitle: detail.series.title || candidate.title,
            episodes: detail.episodes,
            index: epIdx,
            sessionId,
            feed: enrichedFeed,
            feedIndex: idx,
            nextOffset: page.hasMore ? enrichedFeed.length : null,
            channel: targetChannel,
            hasMore: page.hasMore,
            personalized: page.personalized,
          };
          setContext(nextContext);
          await updatePlayerOverlayContext(nextContext);
          showPulse("info", reset ? `已换一批 · ${nextContext.seriesTitle}` : `${label} · ${nextContext.seriesTitle}`);
          revealHud();
          return;
        } catch (err) {
          lastErr = err;
        }
      }
      throw lastErr ?? new Error("未能播放新批次推荐剧集");
    } catch (reason) {
      setCommandError(catalogErrorMessage(reason));
    } finally {
      setSwitchingTitle("");
      transitionRef.current = false;
      setBusy(false);
    }
  }, [context, busy, showPulse, revealHud]);

  const switchRecommendDrama = useCallback(async (delta: number) => {
    if (context?.kind !== "recommend" || transitionRef.current || busy) return;
    const channel: RecommendChannel = context.channel ?? "recommend";
    let workingFeed = context.feed;
    let workingHasMore = context.hasMore ?? (context.nextOffset !== null);
    let workingPersonalized = context.personalized;
    let targetIndex = nextRecommendIndex(context.feedIndex, delta, workingFeed.length);

    if (delta < 0 && context.feedIndex === 0) {
      showPulse("info", "已是第一部推荐");
      revealHud();
      return;
    }

    if (delta > 0 && targetIndex === context.feedIndex) {
      if (workingHasMore) {
        setSwitchingTitle("正在拉取下一批官方推荐…");
        const more = await prefetchMoreRecommend(workingFeed, channel, workingHasMore);
        workingFeed = more.feed;
        workingHasMore = more.hasMore;
        workingPersonalized = more.personalized ?? workingPersonalized;
        targetIndex = nextRecommendIndex(context.feedIndex, delta, workingFeed.length);
      }
      if (targetIndex === context.feedIndex) {
        setSwitchingTitle("");
        showPulse("info", "点击右上角「换一批」获取新推荐");
        revealHud();
        return;
      }
    }

    const targetItem = workingFeed[targetIndex];
    if (!targetItem) return;

    transitionRef.current = true;
    setBusy(true);
    setCommandError("");
    setDrawerOpen(false);
    setPopover("none");
    setSwitchingTitle(targetItem.title);

    try {
      const core = window.__TAURI__?.core;
      if (!core) throw new Error("桌面桥接不可用");
      if (targetItem.firstVid) {
        const sessionId = await core.invoke<number>("catalog_play_episode", {
          seriesId: targetItem.id,
          episodeId: targetItem.firstVid,
          episodeCount: Math.max(1, targetItem.episodeCount),
          episodeNumber: 1,
        });
        if (Number.isSafeInteger(sessionId) && sessionId > 0) {
          void markRecommendSeen(targetItem.id).catch(() => {});
          const nextContext: PlayerOverlayContext = {
            kind: "recommend",
            seriesId: targetItem.id,
            seriesTitle: targetItem.title,
            episodes: [{
              id: targetItem.firstVid,
              number: 1,
              title: `${targetItem.title} · 第 1 集`,
              runtimeLabel: "",
              playable: true,
            }],
            index: 0,
            sessionId,
            feed: workingFeed,
            feedIndex: targetIndex,
            nextOffset: workingHasMore ? workingFeed.length : null,
            channel,
            hasMore: workingHasMore,
            personalized: workingPersonalized,
          };
          setContext(nextContext);
          await updatePlayerOverlayContext(nextContext);
          showPulse("info", `${delta > 0 ? "↓ 下一部" : "↑ 上一部"} · ${nextContext.seriesTitle}`);
          revealHud();
          return;
        }
      }

      const detail = await getCatalogSeries(targetItem.id);
      const epIdx = detail.episodes.findIndex(ep => ep.playable !== false);
      if (epIdx < 0) {
        throw new Error("该剧暂无可播放剧集，请继续下滑切换");
      }
      const firstEp = detail.episodes[epIdx];
      const sessionId = await core.invoke<number>("catalog_play_episode", {
        seriesId: detail.series.id,
        episodeId: firstEp.id,
        episodeCount: detail.episodes.length,
        episodeNumber: firstEp.number,
      });
      if (!Number.isSafeInteger(sessionId) || sessionId <= 0) {
        throw new Error("切换推荐播放失败");
      }
      void markRecommendSeen(detail.series.id).catch(() => {});

      const enrichedFeed = workingFeed.map((item, idx) => (
        idx === targetIndex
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

      const nextContext: PlayerOverlayContext = {
        kind: "recommend",
        seriesId: detail.series.id,
        seriesTitle: detail.series.title || targetItem.title,
        episodes: detail.episodes,
        index: epIdx,
        sessionId,
        feed: enrichedFeed,
        feedIndex: targetIndex,
        nextOffset: workingHasMore ? enrichedFeed.length : null,
        channel,
        hasMore: workingHasMore,
        personalized: workingPersonalized,
      };
      setContext(nextContext);
      await updatePlayerOverlayContext(nextContext);
      showPulse("info", `${delta > 0 ? "↓ 下一部" : "↑ 上一部"} · ${nextContext.seriesTitle}`);
      revealHud();
    } catch (reason) {
      // Advance feedIndex even on error so "跳过看下一部" keeps moving forward smoothly.
      const fallbackContext: PlayerOverlayContext = {
        ...context,
        feed: workingFeed,
        feedIndex: targetIndex,
        hasMore: workingHasMore,
        nextOffset: workingHasMore ? workingFeed.length : null,
      };
      setContext(fallbackContext);
      setCommandError(catalogErrorMessage(reason));
    } finally {
      setSwitchingTitle("");
      transitionRef.current = false;
      setBusy(false);
    }
  }, [context, busy, prefetchMoreRecommend, showPulse, revealHud]);

  const toggleRecommendFavorite = useCallback(async () => {
    if (context?.kind !== "recommend" || favoriteBusy) return;
    const seriesId = context.seriesId;
    const nextFav = !favoriteIds.has(seriesId);
    setFavoriteBusy(true);
    try {
      const updated = await setFavoriteSeries(seriesId, nextFav);
      setFavoriteIds(new Set(updated.map(item => item.id)));
      showPulse("info", nextFav ? "已加入收藏" : "已取消收藏");
    } catch (reason) {
      setCommandError(catalogErrorMessage(reason));
    } finally {
      setFavoriteBusy(false);
    }
  }, [context, favoriteBusy, favoriteIds, showPulse]);

  const openLocalIndex = useCallback(async (targetIndex: number) => {
    if (context?.kind !== "local" || transitionRef.current || busy) return;
    if (targetIndex < 0 || targetIndex >= context.ids.length) return;
    transitionRef.current = true;
    setBusy(true);
    setCommandError("");
    try {
      const core = window.__TAURI__?.core;
      if (!core) throw new Error("桌面桥接不可用");
      const sessionId = await core.invoke<number>("library_play", { id: context.ids[targetIndex] });
      if (!Number.isSafeInteger(sessionId) || sessionId <= 0) {
        throw new Error("视频打开失败");
      }
      const nextContext: PlayerOverlayContext = {
        ...context,
        index: targetIndex,
        sessionId,
      };
      setContext(nextContext);
      await updatePlayerOverlayContext(nextContext);
      revealHud();
    } catch (reason) {
      setCommandError(String(reason));
    } finally {
      transitionRef.current = false;
      setBusy(false);
    }
  }, [context, busy, revealHud]);

  // Local playlist auto-next on natural EOF.
  useEffect(() => {
    if (transitionRef.current || busy) return;
    const nextIndex = nextAtNaturalEof(localPlaylist, snapshot, autoNext, consumedEofRef.current);
    if (nextIndex === null || !localPlaylist) return;
    consumedEofRef.current = localPlaylist.sessionId;
    void openLocalIndex(nextIndex);
  }, [localPlaylist, snapshot, autoNext, busy, openLocalIndex]);

  // Recommend mode: automatically continue to next episode (or next drama on final episode) at natural EOF.
  useEffect(() => {
    if (context?.kind !== "recommend" || transitionRef.current || busy) return;
    if (!currentEpisodeEnded(episodeQueue, snapshot)) return;
    if (consumedEofRef.current === context.sessionId) return;
    consumedEofRef.current = context.sessionId;
    const nextEpisode = adjacentEpisode(episodeQueue, 1);
    if (nextEpisode && nextEpisode.episode.playable !== false) {
      showPulse("info", `连播 · 第 ${nextEpisode.episode.number} 集`);
      void openSeriesEpisode(nextEpisode.index);
    } else {
      void switchRecommendDrama(1);
    }
  }, [context, episodeQueue, snapshot, busy, showPulse, openSeriesEpisode, switchRecommendDrama]);

  const selectMediaTrack = useCallback(async (kind: TrackKind, value: string) => {
    const id = snapshot?.sessionId;
    if (id == null || busy || trackBusy || trackFlightRef.current || !usableTrackList(mediaTracks, id)) return;
    const trackId = value === "off" && kind === "subtitle" ? null : Number(value);
    if (trackId !== null
        && (!Number.isSafeInteger(trackId) || trackId <= 0
          || !(kind === "audio" ? mediaTracks.audio : mediaTracks.subtitles)
            .some(item => item.id === trackId))) return;
    trackFlightRef.current = true;
    setTrackBusy(true);
    setTrackError("");
    const generation = ++trackGenerationRef.current;
    try {
      const updated = await changeMediaTrack(id, kind, trackId);
      if (nativeSessionRef.current === id && trackGenerationRef.current === generation
          && usableTrackList(updated, id)) {
        setMediaTracks(updated);
      }
    } catch (reason) {
      if (nativeSessionRef.current === id && trackGenerationRef.current === generation) {
        setTrackError(String(reason));
      }
    } finally {
      trackFlightRef.current = false;
      setTrackBusy(false);
    }
  }, [snapshot?.sessionId, busy, trackBusy, mediaTracks]);

  const runShortcut = useCallback(async (action: PlayerShortcut) => {
    if (action.type === "help") {
      setPopover(action.value ? "shortcuts" : "none");
      revealHud();
      return;
    }
    if (busy || shortcutFlightRef.current) return;
    shortcutFlightRef.current = true;
    try {
      switch (action.type) {
        case "pause":
          await togglePlayPause();
          break;
        case "seek": {
          const delta = action.seconds - position;
          await applySeek(action.seconds, delta < 0 ? "back" : "forward");
          break;
        }
        case "volume":
          await commitVolume(action.value, true);
          break;
        case "fullscreen":
          await toggleFullscreen(action.value);
          break;
      }
    } finally {
      shortcutFlightRef.current = false;
    }
  }, [busy, togglePlayPause, position, applySeek, commitVolume, toggleFullscreen, revealHud]);

  // Keyboard shortcuts on overlay window.
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      revealHud();
      if (event.key === "Escape") {
        if (popover !== "none") {
          event.preventDefault();
          setPopover("none");
          return;
        }
        if (drawerOpen) {
          event.preventDefault();
          setDrawerOpen(false);
          return;
        }
        if (!fullscreen) {
          event.preventDefault();
          void handleDismiss();
          return;
        }
      }
      const target = event.target instanceof Element ? event.target : null;
      const editable = target?.closest("input,textarea,select,button,a,summary,[contenteditable='true'],[role='textbox'],[role='searchbox'],[role='button'],[role='link'],[role='slider']");
      if (
        isRecommend
        && !editable
        && !drawerOpen
        && popover === "none"
        && !event.ctrlKey
        && !event.altKey
        && !event.metaKey
        && !event.repeat
        && (event.key === "ArrowDown" || event.key === "PageDown" || event.key === "ArrowUp" || event.key === "PageUp")
      ) {
        event.preventDefault();
        const delta = event.key === "ArrowDown" || event.key === "PageDown" ? 1 : -1;
        void switchRecommendDrama(delta);
        return;
      }
      const action = resolvePlayerShortcut({
        key: event.key,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        metaKey: event.metaKey,
        shiftKey: event.shiftKey,
        repeat: event.repeat,
        isComposing: event.isComposing,
        defaultPrevented: event.defaultPrevented,
        targetTag: target?.tagName,
        targetRole: editable?.getAttribute("role"),
        contentEditable: Boolean(editable),
      }, {
        catalogOpen: false,
        fullscreen,
        helpOpen: popover === "shortcuts",
        connected,
        controllable,
        positionSec: snapshot?.positionSec ?? null,
        durationSec: snapshot?.durationSec ?? null,
        volume,
        lastAudibleVolume: lastAudibleVolumeRef.current,
      });
      if (!action) return;
      event.preventDefault();
      void runShortcut(action);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isRecommend, popover, drawerOpen, fullscreen, connected, controllable, snapshot?.positionSec,
      snapshot?.durationSec, volume, runShortcut, handleDismiss, revealHud, switchRecommendDrama]);

  function onOverlayWheel(event: WheelEvent<HTMLDivElement>) {
    if (!isRecommend || drawerOpen || popover !== "none") return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest(".nf-drawer,.nf-popover,.nf-shortcuts-modal,.nf-rec-desc-scroll")) return;
    const now = performance.now();
    if (now < wheelLockUntilRef.current || transitionRef.current || busy) return;
    if (Math.abs(event.deltaY) < 28) return;
    wheelLockUntilRef.current = now + 680;
    void switchRecommendDrama(event.deltaY > 0 ? 1 : -1);
  }

  function onStagePointerDown(event: PointerEvent<HTMLDivElement>) {
    if (!isRecommend || event.button !== 0 || drawerOpen || popover !== "none") return;
    dragStartRef.current = { x: event.clientX, y: event.clientY, pointerId: event.pointerId };
    dragSuppressedClickRef.current = false;
    setDragDeltaY(0);
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {}
  }

  function onStagePointerMove(event: PointerEvent<HTMLDivElement>) {
    const start = dragStartRef.current;
    if (!start || start.pointerId !== event.pointerId) return;
    const dy = event.clientY - start.y;
    const dx = event.clientX - start.x;
    if (Math.abs(dy) > 16 && Math.abs(dy) > Math.abs(dx)) {
      setDragDeltaY(Math.max(-140, Math.min(140, dy)));
    }
  }

  function finishStageDrag(event: PointerEvent<HTMLDivElement>, cancelled: boolean) {
    const start = dragStartRef.current;
    if (!start || start.pointerId !== event.pointerId) return;
    dragStartRef.current = null;
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {}
    const dy = event.clientY - start.y;
    const dx = event.clientX - start.x;
    setDragDeltaY(0);
    if (!cancelled && Math.abs(dy) >= 65 && Math.abs(dy) > Math.abs(dx) * 1.15) {
      dragSuppressedClickRef.current = true;
      void switchRecommendDrama(dy < 0 ? 1 : -1);
    }
  }

  function onStageClick() {
    if (dragSuppressedClickRef.current) {
      dragSuppressedClickRef.current = false;
      return;
    }
    if (popover !== "none") {
      setPopover("none");
      return;
    }
    if (drawerOpen) {
      setDrawerOpen(false);
      return;
    }
    if (clickTimerRef.current !== null) window.clearTimeout(clickTimerRef.current);
    clickTimerRef.current = window.setTimeout(() => {
      clickTimerRef.current = null;
      void togglePlayPause();
    }, 210);
  }

  function onStageDoubleClick() {
    if (clickTimerRef.current !== null) {
      window.clearTimeout(clickTimerRef.current);
      clickTimerRef.current = null;
    }
    void toggleFullscreen(!fullscreen);
  }

  function updateHover(event: PointerEvent<HTMLInputElement>) {
    if (!previewEnabled) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    const seconds = previewTimeAtPointer(event.clientX, bounds.left, bounds.width, duration);
    if (seconds === null) return;
    setPreviewHover({
      seconds,
      fraction: Math.min(1, Math.max(0, seconds / duration)),
    });
  }

  function clearHover() {
    previewVersionRef.current++;
    setPreviewHover(null);
    setPreviewImage(null);
  }

  const isLoading = snapshot?.state === "Loading" || snapshot?.state === "Buffering";
  const isPaused = snapshot?.state === "Paused";
  const isEnded = snapshot?.state === "Ended";
  const playbackError = commandError || snapshot?.error?.message || "";
  const seriesEnded = currentEpisodeEnded(episodeQueue, snapshot);
  const seriesFailed = currentEpisodeFailed(episodeQueue, snapshot);
  const prevEp = adjacentEpisode(episodeQueue, -1);
  const nextEp = adjacentEpisode(episodeQueue, 1);

  const pinHud = isPaused || isLoading || isEnded || Boolean(playbackError)
    || drawerOpen || popover !== "none" || hoverChrome || seekPreview !== null;
  const chromeVisible = hudVisible || pinHud;

  const headingTitle = isSeriesLike && context
    ? context.seriesTitle
    : context?.kind === "local"
      ? (context.titles[String(context.ids[context.index])] || snapshot?.filename || "本地视频")
      : ((context?.title && context.title !== "本地视频" ? context.title : snapshot?.filename) || "本地视频");

  const headingSubtitle = isSeriesLike && context
    ? (() => {
        const ep = context.episodes[context.index];
        if (!ep) return "";
        if (ep.title.includes(`第 ${ep.number} 集`) || ep.title.includes(`第${ep.number}集`)) {
          return ep.title;
        }
        return `第 ${ep.number} 集 · ${ep.title}`;
      })()
    : context?.kind === "local" && context.ids.length > 1
      ? `${context.origin} · ${context.index + 1} / ${context.ids.length}`
      : "";

  const displayVolume = volumeDraft ?? volume;
  const hasTracks = Boolean(mediaTracks && (mediaTracks.audio.length > 1 || mediaTracks.subtitles.length > 0));
  const activeQuality = qualities.find(q => q.selected) ?? qualities[0] ?? null;
  const isHongGuoSeries = Boolean(activeSeriesId && activeSeriesId.startsWith("hongguo:"));
  const isCurrentFavorited = Boolean(activeSeriesId && favoriteIds.has(activeSeriesId));
  const currentEpisode = isSeriesLike && context ? context.episodes[context.index] ?? null : null;
  const activeRecommendChannel: RecommendChannel = context?.kind === "recommend"
    ? (context.channel ?? "recommend")
    : "recommend";

  // Keep transparent overlay completely empty when no active playback context is attached.
  if (!context) return null;

  return (
    <div
      className={
        "nf-overlay"
        + (isRecommend ? " is-recommend" : "")
        + (fullscreen ? " is-fullscreen" : "")
        + (chromeVisible ? " is-chrome-visible" : " is-chrome-hidden")
      }
      onPointerMove={revealHud}
      onPointerDown={revealHud}
      onWheel={onOverlayWheel}
    >
      {/* Clickable transparent video surface */}
      <div
        className="nf-stage"
        onPointerDown={onStagePointerDown}
        onPointerMove={onStagePointerMove}
        onPointerUp={event => finishStageDrag(event, false)}
        onPointerCancel={event => finishStageDrag(event, true)}
        onClick={onStageClick}
        onDoubleClick={onStageDoubleClick}
      />

      {/* Rolling Official Danmaku Layer */}
      {isHongGuoSeries && danmakuEnabled && activeDanmaku.length > 0 && (
        <div
          className={"nf-danmaku-stage" + (snapshot?.state !== "Playing" ? " is-paused" : "")}
          style={{ opacity: danmakuOpacity }}
          aria-hidden="true"
        >
          {activeDanmaku.map(item => (
            <span
              key={item.key}
              className="nf-danmaku-item"
              style={{
                top: `${8 + item.lane * 6.5}%`,
                color: item.color,
                animationDuration: `${item.durationSec}s`,
              }}
              onAnimationEnd={() => {
                setActiveDanmaku(curr => curr.filter(d => d.key !== item.key));
              }}
            >
              {item.text}
            </span>
          ))}
        </div>
      )}

      {/* Drag gesture indicator & switching banner (Recommend mode) */}
      {isRecommend && Math.abs(dragDeltaY) >= 24 && (
        <div className={"nf-rec-drag-hint" + (Math.abs(dragDeltaY) >= 65 ? " is-armed" : "")} aria-hidden="true">
          {dragDeltaY < 0
            ? (Math.abs(dragDeltaY) >= 65 ? "松开切换下一部 ↓" : "继续上滑切换下一部")
            : (Math.abs(dragDeltaY) >= 65 ? "松开返回上一部 ↑" : "继续下滑返回上一部")}
        </div>
      )}

      {isRecommend && switchingTitle && (
        <div className="nf-rec-switch-banner" role="status">
          <span className="nf-rec-mini-spin" aria-hidden="true" />
          <span>正在切换 · {switchingTitle}</span>
        </div>
      )}

      {/* Center transient HUD pulse */}
      {pulse && (
        <div key={pulse.id} className={"nf-pulse" + (pulse.kind === "info" ? " is-info" : "")} aria-hidden="true">
          {pulse.kind === "play" && (
            <svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z" fill="currentColor" /></svg>
          )}
          {pulse.kind === "pause" && (
            <svg viewBox="0 0 24 24"><path d="M6 5h4v14H6zm8 0h4v14h-4z" fill="currentColor" /></svg>
          )}
          {(pulse.kind === "back" || pulse.kind === "forward" || pulse.kind === "mute"
            || pulse.kind === "volume" || pulse.kind === "info") && (
            <span>{pulse.label}</span>
          )}
        </div>
      )}

      {/* Center Netflix red buffering spinner */}
      {(isLoading || Boolean(switchingTitle)) && !playbackError && (
        <div className="nf-spinner-wrap" role="status" aria-label="正在缓冲">
          <span className="nf-spinner" />
        </div>
      )}

      {/* Center error / end-of-episode card */}
      {(playbackError || seriesFailed) && (
        <div className="nf-center-card" role="alert">
          <h3>播放遇到问题</h3>
          <p>{playbackError || "当前剧集未能正常播放，你可以重试或切换其他剧集。"}</p>
          <div className="nf-center-actions">
            {isRecommend && (
              <button type="button" className="nf-btn-white" disabled={busy}
                onClick={() => void switchRecommendDrama(1)}>
                跳过看下一部
              </button>
            )}
            {isSeriesLike && context && (
              <button type="button" className={isRecommend ? "nf-btn-glass" : "nf-btn-white"} disabled={busy}
                onClick={() => void openSeriesEpisode(context.index)}>
                重试本集
              </button>
            )}
            {context?.kind === "local" && (
              <button type="button" className="nf-btn-white" disabled={busy}
                onClick={() => void openLocalIndex(context.index)}>
                重新打开
              </button>
            )}
            <button type="button" className="nf-btn-glass" onClick={() => void handleDismiss()}>
              {isRecommend ? "退出刷剧" : "返回片库"}
            </button>
          </div>
        </div>
      )}

      {!playbackError && !seriesFailed && !isRecommend && (seriesEnded || (isEnded && context?.kind !== "local")) && (
        <div className="nf-center-card" role="status">
          <span className="nf-center-kicker">{context?.kind === "series" && nextEp ? "即将观看" : "播放结束"}</span>
          <h3>
            {context?.kind === "series" && nextEp
              ? `第 ${nextEp.episode.number} 集 · ${nextEp.episode.title}`
              : "本集已观看完毕"}
          </h3>
          <div className="nf-center-actions">
            {context?.kind === "series" && nextEp && nextEp.episode.playable !== false && (
              <button type="button" className="nf-btn-white" disabled={busy}
                onClick={() => void openSeriesEpisode(nextEp.index)}>
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z" fill="currentColor" /></svg>
                播放下一集
              </button>
            )}
            {context?.kind === "series" && (
              <button type="button" className="nf-btn-glass" disabled={busy}
                onClick={() => void openSeriesEpisode(context.index)}>
                重播本集
              </button>
            )}
            <button type="button" className="nf-btn-glass" onClick={() => void handleDismiss()}>
              返回片库
            </button>
          </div>
        </div>
      )}

      {/* Top Gradient Header */}
      <header
        className={"nf-top-bar" + (isRecommend ? " is-recommend-bar" : "")}
        onPointerEnter={() => setHoverChrome(true)}
        onPointerLeave={() => setHoverChrome(false)}
      >
        {isRecommend && context ? (
          <>
            <div className="nf-top-left nf-rec-nav-wrap">
              <button
                type="button"
                className="nf-rec-brand"
                title="退出沉浸刷剧"
                onClick={() => void handleDismiss({ nav: "recommend" })}
              >
                HONGGUO
              </button>
              <nav className="nf-rec-nav" aria-label="应用主导航">
                {RECOMMEND_NAV_ITEMS.map(item => (
                  <button
                    key={item.id}
                    type="button"
                    className={"nf-rec-nav-btn" + (item.id === "recommend" ? " is-active" : "")}
                    onClick={() => {
                      if (item.id !== "recommend") {
                        void handleDismiss({ nav: item.id });
                      }
                    }}
                  >
                    {item.label}
                  </button>
                ))}
              </nav>
            </div>
            <div className="nf-top-right">
              <div className="nf-rec-channel-bar" role="tablist" aria-label="官方推荐频道">
                {RECOMMEND_CHANNELS.map(ch => (
                  <button
                    key={ch.id}
                    type="button"
                    role="tab"
                    aria-selected={activeRecommendChannel === ch.id}
                    className={"nf-rec-channel-btn" + (activeRecommendChannel === ch.id ? " is-active" : "")}
                    disabled={busy}
                    onClick={() => {
                      if (ch.id !== activeRecommendChannel) {
                        void switchRecommendChannel(ch.id, false);
                      }
                    }}
                  >
                    {ch.label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                className="nf-rec-refresh-btn"
                disabled={busy}
                title="向官方拉取一批全新的推荐短剧"
                onClick={() => void switchRecommendChannel(activeRecommendChannel, true)}
              >
                换一批
              </button>
              <span className="nf-rec-counter" title="使用鼠标滚轮、方向键 ↑↓ 或上下拖动切换推荐短剧">
                {context.personalized ? "个性化 · " : ""}第 {context.feedIndex + 1} 部
              </span>
              <button
                type="button"
                className={"nf-icon-btn" + (popover === "shortcuts" ? " is-active" : "")}
                aria-label="快捷键说明"
                title="快捷键 (?)"
                onClick={() => setPopover(p => (p === "shortcuts" ? "none" : "shortcuts"))}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <rect x="2.5" y="5.5" width="19" height="13" rx="2.5" fill="none" stroke="currentColor" strokeWidth="1.8" />
                  <path d="M6.5 9.5h1.5M10.5 9.5h1.5M14.5 9.5h1.5M7 14.5h10" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
                </svg>
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="nf-top-left">
              <button
                type="button"
                className="nf-icon-btn nf-back-btn"
                aria-label="返回片库"
                title="返回片库 (Esc)"
                onClick={() => void handleDismiss()}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M19 12H5m0 0 7 7m-7-7 7-7" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </button>
              <div className="nf-title-stack">
                <strong title={headingTitle}>{headingTitle}</strong>
                {headingSubtitle && <span title={headingSubtitle}>{headingSubtitle}</span>}
              </div>
            </div>

            <div className="nf-top-right">
              {context?.kind === "series" && (
                <button
                  type="button"
                  className={"nf-pill-btn" + (drawerOpen ? " is-active" : "")}
                  onClick={() => { setPopover("none"); setDrawerOpen(v => !v); }}
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M4 6h16M4 12h16M4 18h10" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                  </svg>
                  选集 ({context.index + 1}/{context.episodes.length})
                </button>
              )}
              <button
                type="button"
                className={"nf-icon-btn" + (popover === "shortcuts" ? " is-active" : "")}
                aria-label="快捷键说明"
                title="快捷键 (?)"
                onClick={() => setPopover(p => (p === "shortcuts" ? "none" : "shortcuts"))}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <rect x="2.5" y="5.5" width="19" height="13" rx="2.5" fill="none" stroke="currentColor" strokeWidth="1.8" />
                  <path d="M6.5 9.5h1.5M10.5 9.5h1.5M14.5 9.5h1.5M7 14.5h10" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
                </svg>
              </button>
            </div>
          </>
        )}
      </header>

      {/* Recommend Mode: Bottom-left drama metadata panel */}
      {isRecommend && context && (
        <section
          className={"nf-rec-info" + (chromeVisible ? " is-lifted" : "")}
          aria-label="当前推荐短剧信息"
          onPointerEnter={() => setHoverChrome(true)}
          onPointerLeave={() => setHoverChrome(false)}
        >
          <div className="nf-rec-tags">
            {currentRecommendItem?.rank && currentRecommendItem.rank <= 10 && (
              <span className="nf-rec-pill is-rank">热播 TOP {currentRecommendItem.rank}</span>
            )}
            {currentRecommendItem?.metricText && (
              <span className="nf-rec-pill is-hot">{currentRecommendItem.metricText}</span>
            )}
            {currentRecommendItem?.genre && (
              <span className="nf-rec-pill">{currentRecommendItem.genre}</span>
            )}
            <span className="nf-rec-pill">
              {currentEpisode ? `第 ${currentEpisode.number} 集` : "第 1 集"} / 共 {Math.max(context.episodes.length, currentRecommendItem?.episodeCount ?? 1)} 集
            </span>
          </div>
          <button
            type="button"
            className="nf-rec-title-btn"
            title="查看剧集详情与全部选集"
            onClick={() => void handleDismiss({ detailSeriesId: context.seriesId })}
          >
            {context.seriesTitle}
          </button>
          {currentRecommendItem?.description && (
            <button
              type="button"
              className={"nf-rec-desc" + (descExpanded ? " is-expanded nf-rec-desc-scroll" : "")}
              onClick={() => setDescExpanded(v => !v)}
              title={descExpanded ? "点击收起简介" : "点击展开完整简介"}
            >
              {currentRecommendItem.description}
            </button>
          )}
          <div className="nf-rec-swipe-tip">
            滚轮 / ↑↓ / 上下滑动切换推荐 · 点击画面暂停
          </div>
        </section>
      )}

      {/* Recommend Mode: Right-side Douyin/HongGuo vertical action rail */}
      {isRecommend && context && !drawerOpen && (
        <aside
          className="nf-rec-rail"
          aria-label="推荐快捷操作"
          onPointerEnter={() => setHoverChrome(true)}
          onPointerLeave={() => setHoverChrome(false)}
        >
          <div className="nf-rec-stepper">
            <button
              type="button"
              className="nf-rec-rail-btn is-compact"
              disabled={busy || context.feedIndex <= 0}
              aria-label="上一部推荐"
              title="上一部 (↑ / 向上滚动)"
              onClick={() => void switchRecommendDrama(-1)}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M6 14l6-6 6 6" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
            <button
              type="button"
              className="nf-rec-rail-btn is-compact"
              disabled={busy}
              aria-label="下一部推荐"
              title="下一部 (↓ / 向下滚动)"
              onClick={() => void switchRecommendDrama(1)}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M6 10l6 6 6-6" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
          </div>

          <button
            type="button"
            className={"nf-rec-rail-btn" + (isCurrentFavorited ? " is-favorited" : "")}
            disabled={favoriteBusy}
            aria-label={isCurrentFavorited ? "取消收藏" : "收藏本剧"}
            title={isCurrentFavorited ? "取消收藏" : "收藏本剧"}
            onClick={() => void toggleRecommendFavorite()}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path
                d="M12 3.5l2.6 5.3 5.9.9-4.3 4.2 1 5.9L12 17l-5.2 2.8 1-5.9-4.3-4.2 5.9-.9L12 3.5z"
                fill={isCurrentFavorited ? "currentColor" : "none"}
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinejoin="round"
              />
            </svg>
            <span>{isCurrentFavorited ? "已收藏" : "收藏"}</span>
          </button>

          <button
            type="button"
            className="nf-rec-rail-btn"
            aria-label="选集列表"
            title="展开全部选集"
            onClick={() => { setPopover("none"); setDrawerOpen(true); }}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M4 6h16M4 12h16M4 18h10" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" />
            </svg>
            <span>{context.index + 1}/{Math.max(context.episodes.length, currentRecommendItem?.episodeCount ?? 1)}</span>
          </button>

          <button
            type="button"
            className="nf-rec-rail-btn"
            aria-label="查看详情"
            title="前往剧集详情页"
            onClick={() => void handleDismiss({ detailSeriesId: context.seriesId })}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeWidth="1.9" />
              <path d="M12 10.5v5.5M12 7.5h.01" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
            </svg>
            <span>详情</span>
          </button>

          {isHongGuoSeries && (
            <button
              type="button"
              className={"nf-rec-rail-btn" + (danmakuEnabled ? " is-active" : "")}
              aria-label={danmakuEnabled ? "关闭弹幕" : "开启弹幕"}
              title={danmakuEnabled ? "关闭弹幕" : "开启弹幕"}
              onClick={() => toggleDanmaku(!danmakuEnabled)}
            >
              <strong className="nf-rec-danmaku-glyph">弹</strong>
              <span>{danmakuEnabled ? "弹幕开" : "弹幕关"}</span>
            </button>
          )}
        </aside>
      )}

      {/* Slim ambient bottom progress hairline when idle in Recommend mode */}
      {isRecommend && !chromeVisible && duration > 0 && (
        <div className="nf-rec-hairline" aria-hidden="true">
          <div className="nf-rec-hairline-fill" style={{ width: `${progressRatio}%` }} />
        </div>
      )}

      {/* Bottom Gradient Controls */}
      <footer
        className="nf-bottom-bar"
        onPointerEnter={() => setHoverChrome(true)}
        onPointerLeave={() => setHoverChrome(false)}
      >
        {/* Scrubbing Timeline */}
        <div className="nf-timeline-row">
          <div className="nf-scrub-wrap">
            {previewEnabled && previewHover !== null && (
              <div
                className="nf-preview-popover"
                style={{ left: `${Math.min(91, Math.max(9, previewHover.fraction * 100))}%` }}
              >
                <div className="nf-preview-frame">
                  {previewImage && previewStatus === "ready" ? (
                    <img src={previewImage.dataUrl} alt="" decoding="async" />
                  ) : (
                    <span>{previewStatus === "loading" ? "预览生成中…" : formatClock(previewHover.seconds)}</span>
                  )}
                </div>
                <strong>{formatClock(previewHover.seconds)}</strong>
              </div>
            )}
            <div className="nf-scrub-track" aria-hidden="true">
              <div className="nf-scrub-fill" style={{ width: `${progressRatio}%` }} />
            </div>
            <input
              type="range"
              className="nf-scrub-input"
              aria-label="播放进度"
              min={0}
              max={Math.max(1, duration)}
              step={0.25}
              disabled={!seekable}
              value={Math.min(displayPosition, Math.max(1, duration))}
              onPointerEnter={updateHover}
              onPointerMove={updateHover}
              onPointerLeave={clearHover}
              onBlur={clearHover}
              onChange={e => setSeekPreview(Number(e.target.value))}
              onPointerUp={() => { if (seekPreview !== null) void applySeek(seekPreview); }}
              onKeyUp={e => {
                if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key) && seekPreview !== null) {
                  void applySeek(seekPreview);
                }
              }}
            />
          </div>
          <span className="nf-time-readout">
            {formatClock(displayPosition)} <i>/</i> {formatClock(snapshot?.durationSec)}
          </span>
        </div>

        {/* Transport Controls Row */}
        <div className="nf-controls-row">
          <div className="nf-controls-left">
            <button
              type="button"
              className="nf-icon-btn nf-play-btn"
              disabled={!controllable}
              aria-label={isPaused ? "继续播放" : "暂停播放"}
              title={isPaused ? "继续 (Space)" : "暂停 (Space)"}
              onClick={() => void togglePlayPause()}
            >
              {isPaused ? (
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4.5v15l12.5-7.5z" fill="currentColor" /></svg>
              ) : (
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 4.5h4.2v15H6zm7.8 0H18v15h-4.2z" fill="currentColor" /></svg>
              )}
            </button>

            <button
              type="button"
              className="nf-icon-btn"
              disabled={!seekable}
              aria-label="后退 10 秒"
              title="后退 10 秒 (J)"
              onClick={() => void applySeek(position - 10, "back")}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M12 5a7 7 0 1 1-6.7 9" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                <path d="M8.5 5H12V1.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                <text x="12" y="14.5" textAnchor="middle" fill="currentColor" fontSize="6.8" fontWeight="700">10</text>
              </svg>
            </button>

            <button
              type="button"
              className="nf-icon-btn"
              disabled={!seekable}
              aria-label="前进 10 秒"
              title="前进 10 秒 (L)"
              onClick={() => void applySeek(position + 10, "forward")}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M12 5a7 7 0 1 0 6.7 9" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                <path d="M15.5 5H12V1.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                <text x="12" y="14.5" textAnchor="middle" fill="currentColor" fontSize="6.8" fontWeight="700">10</text>
              </svg>
            </button>

            {/* Series prev/next */}
            {isSeriesLike && (
              <>
                <button
                  type="button"
                  className="nf-icon-btn"
                  disabled={busy || !prevEp || prevEp.episode.playable === false}
                  aria-label="上一集"
                  title="上一集"
                  onClick={() => { if (prevEp) void openSeriesEpisode(prevEp.index); }}
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M6 5v14M18 5l-9 7 9 7V5z" fill="currentColor" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
                  </svg>
                </button>
                <button
                  type="button"
                  className="nf-icon-btn"
                  disabled={busy || !nextEp || nextEp.episode.playable === false}
                  aria-label="下一集"
                  title={nextEp ? `下一集：第 ${nextEp.episode.number} 集` : "已是最后一集"}
                  onClick={() => { if (nextEp) void openSeriesEpisode(nextEp.index); }}
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M18 5v14M6 5l9 7-9 7V5z" fill="currentColor" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
                  </svg>
                </button>
              </>
            )}

            {/* Local playlist prev/next */}
            {context?.kind === "local" && context.ids.length > 1 && (
              <>
                <button
                  type="button"
                  className="nf-icon-btn"
                  disabled={busy || context.index <= 0}
                  aria-label="上一部"
                  title="上一部"
                  onClick={() => void openLocalIndex(context.index - 1)}
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M6 5v14M18 5l-9 7 9 7V5z" fill="currentColor" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
                  </svg>
                </button>
                <button
                  type="button"
                  className="nf-icon-btn"
                  disabled={busy || context.index >= context.ids.length - 1}
                  aria-label="下一部"
                  title="下一部"
                  onClick={() => void openLocalIndex(context.index + 1)}
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M18 5v14M6 5l9 7-9 7V5z" fill="currentColor" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
                  </svg>
                </button>
              </>
            )}

            {/* Volume Cluster */}
            <div className="nf-volume-cluster">
              <button
                type="button"
                className="nf-icon-btn"
                disabled={!controllable || !preferencesReady}
                aria-label={displayVolume === 0 ? "取消静音" : "静音"}
                title={displayVolume === 0 ? "取消静音 (M)" : "静音 (M)"}
                onClick={() => void toggleMute()}
              >
                {displayVolume === 0 ? (
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M11 5 6 9H2v6h4l5 4V5z" fill="currentColor" />
                    <path d="m22 9-6 6m0-6 6 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                  </svg>
                ) : displayVolume < 50 ? (
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M11 5 6 9H2v6h4l5 4V5z" fill="currentColor" />
                    <path d="M15.5 8.5a5 5 0 0 1 0 7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                  </svg>
                ) : (
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M11 5 6 9H2v6h4l5 4V5z" fill="currentColor" />
                    <path d="M15.5 8.5a5 5 0 0 1 0 7m3.2-10.2a9.5 9.5 0 0 1 0 13.4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                  </svg>
                )}
              </button>
              <div className="nf-volume-slider-wrap">
                <div className="nf-volume-track" aria-hidden="true">
                  <div className="nf-volume-fill" style={{ width: `${displayVolume}%` }} />
                </div>
                <input
                  type="range"
                  className="nf-volume-input"
                  aria-label="音量"
                  min={0}
                  max={100}
                  step={1}
                  disabled={!controllable || !preferencesReady}
                  value={displayVolume}
                  onChange={e => setVolumeDraft(Number(e.target.value))}
                  onPointerUp={() => { if (volumeDraft !== null) void commitVolume(volumeDraft); }}
                  onKeyUp={() => { if (volumeDraft !== null) void commitVolume(volumeDraft); }}
                />
              </div>
            </div>
          </div>

          <div className="nf-controls-right">
            {context?.kind === "local" && context.ids.length > 1 && (
              <label className="nf-autonext-toggle" title="播完当前视频后自动播放下一部">
                <input
                  type="checkbox"
                  checked={autoNext}
                  disabled={!preferencesReady}
                  onChange={e => {
                    const checked = e.target.checked;
                    void persistLocalAutoNext(checked).then(saved => setAutoNext(saved.autoNext)).catch(() => {});
                  }}
                />
                <span>自动连播</span>
              </label>
            )}

            {/* Official Timed Danmaku Controls */}
            {isHongGuoSeries && (
              <div className="nf-popover-anchor">
                <button
                  type="button"
                  className={
                    "nf-text-btn"
                    + (popover === "danmaku" ? " is-active" : "")
                    + (danmakuEnabled ? " is-danmaku-on" : "")
                  }
                  onClick={() => setPopover(p => (p === "danmaku" ? "none" : "danmaku"))}
                  title={danmakuEnabled ? "弹幕已开启" : "弹幕已关闭"}
                >
                  {danmakuEnabled
                    ? (danmakuStatus === "loading" ? "弹幕…" : `弹幕${danmakuItems.length > 0 ? ` (${danmakuItems.length})` : ""}`)
                    : "弹幕 关"}
                </button>
                {popover === "danmaku" && (
                  <div className="nf-popover nf-danmaku-popover" role="dialog" aria-label="弹幕设置">
                    <div className="nf-popover-title">
                      原站弹幕
                      {danmakuStatus === "ready" && ` · ${danmakuItems.length} 条`}
                      {danmakuStatus === "loading" && " · 加载中"}
                      {danmakuStatus === "error" && " · 暂不可用"}
                    </div>
                    <button
                      type="button"
                      className={"nf-menu-item" + (danmakuEnabled ? " is-selected" : "")}
                      onClick={() => toggleDanmaku(!danmakuEnabled)}
                    >
                      <span>{danmakuEnabled ? "开启弹幕" : "已关闭弹幕"}</span>
                      <span className="nf-check">{danmakuEnabled ? "开" : "关"}</span>
                    </button>
                    <div className="nf-popover-sep" />
                    <div className="nf-popover-title">弹幕透明度</div>
                    {DANMAKU_OPACITIES.map(opt => (
                      <button
                        key={opt.value}
                        type="button"
                        className={"nf-menu-item" + (Math.abs(danmakuOpacity - opt.value) < 0.02 ? " is-selected" : "")}
                        onClick={() => updateDanmakuOpacity(opt.value)}
                      >
                        <span>{opt.label}</span>
                        {Math.abs(danmakuOpacity - opt.value) < 0.02 && <span className="nf-check">●</span>}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Video Quality Selector */}
            {qualities.length > 0 && (
              <div className="nf-popover-anchor">
                <button
                  type="button"
                  className={"nf-text-btn" + (popover === "quality" ? " is-active" : "")}
                  disabled={!controllable || qualityBusy}
                  onClick={() => setPopover(p => (p === "quality" ? "none" : "quality"))}
                >
                  {qualityBusy ? "切换中…" : (activeQuality?.label || "画质")}
                </button>
                {popover === "quality" && (
                  <div className="nf-popover nf-quality-popover" role="menu" aria-label="视频清晰度">
                    <div className="nf-popover-title">清晰度（默认最高）</div>
                    {qualities.map(q => (
                      <button
                        key={q.quality}
                        type="button"
                        role="menuitemradio"
                        aria-checked={q.selected}
                        className={"nf-menu-item" + (q.selected ? " is-selected" : "")}
                        disabled={qualityBusy}
                        onClick={() => {
                          if (!q.selected) void switchQuality(q.quality);
                          else setPopover("none");
                        }}
                      >
                        <span>
                          {q.label}
                          <small className="nf-quality-codec"> {q.codec}</small>
                        </span>
                        {q.selected && <span className="nf-check">●</span>}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Playback Speed */}
            <div className="nf-popover-anchor">
              <button
                type="button"
                className={"nf-text-btn" + (popover === "speed" ? " is-active" : "")}
                disabled={!controllable || !preferencesReady}
                onClick={() => setPopover(p => (p === "speed" ? "none" : "speed"))}
              >
                {rate === 1 ? "倍速" : `${rate}×`}
              </button>
              {popover === "speed" && (
                <div className="nf-popover nf-speed-popover" role="menu" aria-label="播放倍速">
                  <div className="nf-popover-title">播放速度</div>
                  {SPEEDS.map(speed => (
                    <button
                      key={speed}
                      type="button"
                      role="menuitemradio"
                      aria-checked={rate === speed}
                      className={"nf-menu-item" + (rate === speed ? " is-selected" : "")}
                      onClick={() => {
                        void invokePlayer("set_rate", { rate: speed }).then(ok => {
                          if (ok) setRate(speed);
                        });
                        setPopover("none");
                      }}
                    >
                      <span>{speed === 1 ? "1.0× 正常" : `${speed}×`}</span>
                      {rate === speed && <span className="nf-check">●</span>}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Audio & Subtitles */}
            {hasTracks && mediaTracks && (
              <div className="nf-popover-anchor">
                <button
                  type="button"
                  className={"nf-text-btn" + (popover === "tracks" ? " is-active" : "")}
                  disabled={!controllable || trackBusy}
                  onClick={() => setPopover(p => (p === "tracks" ? "none" : "tracks"))}
                >
                  音轨 / 字幕
                </button>
                {popover === "tracks" && (
                  <div className="nf-popover nf-tracks-popover" role="dialog" aria-label="音轨与字幕">
                    {mediaTracks.audio.length > 0 && (
                      <div className="nf-track-col">
                        <div className="nf-popover-title">音频</div>
                        {mediaTracks.audio.map((track, idx) => {
                          const selected = selectedTrackId(mediaTracks.audio, false) === String(track.id);
                          return (
                            <button
                              key={track.id}
                              type="button"
                              className={"nf-menu-item" + (selected ? " is-selected" : "")}
                              disabled={trackBusy}
                              onClick={() => void selectMediaTrack("audio", String(track.id))}
                            >
                              <span>{trackLabel(track, idx)}</span>
                              {selected && <span className="nf-check">●</span>}
                            </button>
                          );
                        })}
                      </div>
                    )}
                    {mediaTracks.subtitles.length > 0 && (
                      <div className="nf-track-col">
                        <div className="nf-popover-title">字幕</div>
                        <button
                          type="button"
                          className={"nf-menu-item" + (selectedTrackId(mediaTracks.subtitles, true) === "off" ? " is-selected" : "")}
                          disabled={trackBusy}
                          onClick={() => void selectMediaTrack("subtitle", "off")}
                        >
                          <span>关闭字幕</span>
                          {selectedTrackId(mediaTracks.subtitles, true) === "off" && <span className="nf-check">●</span>}
                        </button>
                        {mediaTracks.subtitles.map((track, idx) => {
                          const selected = selectedTrackId(mediaTracks.subtitles, true) === String(track.id);
                          return (
                            <button
                              key={track.id}
                              type="button"
                              className={"nf-menu-item" + (selected ? " is-selected" : "")}
                              disabled={trackBusy}
                              onClick={() => void selectMediaTrack("subtitle", String(track.id))}
                            >
                              <span>{trackLabel(track, idx)}</span>
                              {selected && <span className="nf-check">●</span>}
                            </button>
                          );
                        })}
                      </div>
                    )}
                    {trackError && <p className="nf-track-error">{trackError}</p>}
                  </div>
                )}
              </div>
            )}

            {/* Fullscreen */}
            <button
              type="button"
              className="nf-icon-btn"
              disabled={busy}
              aria-label={fullscreen ? "退出全屏" : "全屏"}
              title={fullscreen ? "退出全屏 (F)" : "全屏 (F)"}
              onClick={() => void toggleFullscreen(!fullscreen)}
            >
              {fullscreen ? (
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M9 4v5H4m11-5v5h5M9 20v-5H4m11 5v-5h5" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              ) : (
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M4 9V4h5m6 0h5v5m0 6v5h-5M9 20H4v-5" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              )}
            </button>
          </div>
        </div>
      </footer>

      {/* Right Slide-Over Episode Drawer */}
      {isSeriesLike && context && (
        <aside
          className={"nf-drawer" + (drawerOpen ? " is-open" : "")}
          aria-label="选集列表"
          aria-hidden={!drawerOpen}
          onPointerEnter={() => setHoverChrome(true)}
          onPointerLeave={() => setHoverChrome(false)}
        >
          <div className="nf-drawer-header">
            <div>
              <strong>{context.seriesTitle}</strong>
              <small>共 {context.episodes.length} 集</small>
            </div>
            <button type="button" className="nf-icon-btn" aria-label="关闭选集"
              onClick={() => setDrawerOpen(false)}>
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M6 6l12 12M18 6 6 18" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
              </svg>
            </button>
          </div>
          <div className="nf-drawer-list">
            {context.episodes.map((ep, idx) => {
              const isCurrent = idx === context.index;
              const disabled = busy || ep.playable === false;
              return (
                <button
                  key={ep.id}
                  type="button"
                  disabled={disabled}
                  className={"nf-drawer-ep" + (isCurrent ? " is-current" : "") + (ep.playable === false ? " is-disabled" : "")}
                  onClick={() => void openSeriesEpisode(idx)}
                >
                  <span className="nf-drawer-ep-num">{String(ep.number).padStart(2, "0")}</span>
                  <span className="nf-drawer-ep-copy">
                    <strong>{ep.title}</strong>
                    <small>{ep.playable === false ? "暂不可播" : isCurrent ? "正在播放" : ep.runtimeLabel}</small>
                  </span>
                </button>
              );
            })}
          </div>
        </aside>
      )}

      {/* Shortcuts Dialog */}
      {popover === "shortcuts" && (
        <aside className="nf-shortcuts-modal" role="dialog" aria-label="播放器快捷键">
          <div className="nf-shortcuts-head">
            <strong>快捷键</strong>
            <button type="button" onClick={() => setPopover("none")}>关闭</button>
          </div>
          <dl>
            <div><dt>空格 / K</dt><dd>播放 / 暂停</dd></div>
            {isRecommend && (
              <div><dt>↑ / ↓ / 滚轮</dt><dd>上一部 / 下一部推荐</dd></div>
            )}
            <div><dt>← / →</dt><dd>后退 / 前进 5 秒</dd></div>
            <div><dt>J / L</dt><dd>后退 / 前进 10 秒</dd></div>
            {!isRecommend && (
              <div><dt>↑ / ↓</dt><dd>音量调节</dd></div>
            )}
            <div><dt>M</dt><dd>静音切换</dd></div>
            <div><dt>F / 双击</dt><dd>全屏切换</dd></div>
            <div><dt>Esc</dt><dd>{isRecommend ? "退出全屏 / 退出刷剧" : "退出全屏 / 返回片库"}</dd></div>
          </dl>
        </aside>
      )}
    </div>
  );
}

createRoot(document.getElementById("overlay-root")!).render(<OverlayApp />);
