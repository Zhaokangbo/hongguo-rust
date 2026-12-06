import { useCallback, useEffect, useRef, useState } from "react";
import { catalogErrorMessage, getCatalogRecommendPage } from "./api";
import { CoverImage } from "./CoverImage";
import type { RecommendChannel, RecommendFeedItem } from "../player/recommendFeed";

const CHANNELS: Array<{ id: RecommendChannel; label: string }> = [
  { id: "recommend", label: "综合推荐" },
  { id: "real", label: "真人短剧" },
  { id: "comic", label: "漫剧" },
];

interface Props {
  startupReady: boolean;
  autoLaunch: boolean;
  launchSignal: number;
  busy: boolean;
  favoriteIds: Set<string>;
  onAutoLaunchConsumed: () => void;
  onToggleFavorite: (seriesId: string) => Promise<void>;
  onSelectSeries: (seriesId: string) => void;
  onStartRecommend: (
    feed: RecommendFeedItem[],
    startIndex: number,
    options: {
      channel: RecommendChannel;
      hasMore: boolean;
      personalized: boolean;
    },
  ) => Promise<boolean>;
  onGoHome: () => void;
}

export function RecommendView({
  startupReady,
  autoLaunch,
  launchSignal,
  busy,
  favoriteIds,
  onAutoLaunchConsumed,
  onToggleFavorite,
  onSelectSeries,
  onStartRecommend,
  onGoHome,
}: Props) {
  const [channel, setChannel] = useState<RecommendChannel>("recommend");
  const [feed, setFeed] = useState<RecommendFeedItem[]>([]);
  const [hasMore, setHasMore] = useState(true);
  const [personalized, setPersonalized] = useState(false);
  const [loading, setLoading] = useState(true);
  const [launching, setLaunching] = useState(false);
  const [error, setError] = useState("");

  const lastLaunchSignalRef = useRef(launchSignal);
  const fetchVersionRef = useRef(0);

  const loadFeed = useCallback(async (targetChannel: RecommendChannel, reset = false) => {
    const version = ++fetchVersionRef.current;
    setLoading(true);
    setError("");
    try {
      const page = await getCatalogRecommendPage(targetChannel, reset);
      if (fetchVersionRef.current !== version) return;
      if (page.items.length === 0) {
        setError("官方推荐流暂时没有返回新短剧，请点击「换一批推荐」重试。");
        setFeed([]);
        setHasMore(false);
        return;
      }
      setFeed(page.items);
      setHasMore(page.hasMore);
      setPersonalized(page.personalized);
    } catch (reason) {
      if (fetchVersionRef.current === version) {
        setError(catalogErrorMessage(reason));
      }
    } finally {
      if (fetchVersionRef.current === version) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadFeed(channel, false);
  }, [channel, loadFeed]);

  const startImmersiveAt = useCallback(async (index: number) => {
    if (feed.length === 0 || launching || busy) return;
    setLaunching(true);
    setError("");
    try {
      const ok = await onStartRecommend(feed, index, {
        channel,
        hasMore,
        personalized,
      });
      if (!ok) {
        setError("未能启动推荐播放，请重试或从下方任选一部短剧开始观看。");
      }
    } finally {
      setLaunching(false);
    }
  }, [feed, channel, hasMore, personalized, launching, busy, onStartRecommend]);

  // Auto-enter immersive swipe playback on cold app launch or explicit "推荐" tab click.
  useEffect(() => {
    if (!startupReady || !autoLaunch || loading || feed.length === 0) return;
    onAutoLaunchConsumed();
    void startImmersiveAt(0);
  }, [startupReady, autoLaunch, loading, feed.length, onAutoLaunchConsumed, startImmersiveAt]);

  // Re-enter immersive playback when user clicks "推荐" while already on RecommendView.
  useEffect(() => {
    if (launchSignal === lastLaunchSignalRef.current) return;
    lastLaunchSignalRef.current = launchSignal;
    if (!loading && feed.length > 0) {
      onAutoLaunchConsumed();
      void startImmersiveAt(0);
    }
  }, [launchSignal, loading, feed.length, onAutoLaunchConsumed, startImmersiveAt]);

  const featured = feed[0] ?? null;

  if ((loading || launching) && !error) {
    return (
      <section className="nf-rec-splash" role="status" aria-label="正在进入推荐刷剧">
        {featured && (
          <>
            <div className={"nf-rec-splash-bg artwork-" + featured.artwork} aria-hidden="true">
              <CoverImage url={featured.coverUrl} seriesId={featured.id} eager priority />
            </div>
            <div className="nf-rec-splash-scrim" aria-hidden="true" />
          </>
        )}
        <div className="nf-rec-splash-inner">
          <span className="nf-red-loader" />
          <h2>{featured ? `即将播放 · ${featured.title}` : (launching ? "正在进入红果官方推荐…" : "正在拉取红果官方推荐流…")}</h2>
          <p>
            {featured
              ? `${featured.genre || "官方推荐"} · ${featured.badge || `共 ${featured.episodeCount} 集`} · 正在秒开 1080P 画面`
              : "进入后支持鼠标滚轮、方向键 ↑↓ 或上下滑动无缝切剧，看过自动去重"}
          </p>
          <button type="button" className="nf-btn-secondary" onClick={onGoHome}>
            先逛逛首页
          </button>
        </div>
      </section>
    );
  }

  return (
    <div className="nf-page-container nf-rec-page">
      <div className="nf-page-header nf-rec-header">
        <div>
          <div className="nf-rec-title-row">
            <h1>官方推荐</h1>
            {personalized && (
              <span className="nf-rec-personal-tag" title="已结合当前登录的红果账号获取个性化推荐">
                个性化推荐
              </span>
            )}
          </div>
          <p className="nf-rec-subtitle">
            直连红果官方推荐流 · 自动记住已刷剧集避免重复 · 支持综合推荐 / 真人短剧 / 漫剧切换
          </p>
        </div>
        <div className="nf-rec-header-actions">
          <div className="nf-chip-group" role="tablist" aria-label="推荐频道">
            {CHANNELS.map(item => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={channel === item.id}
                className={channel === item.id ? "is-active" : ""}
                disabled={loading || launching}
                onClick={() => setChannel(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="nf-btn-play"
            disabled={busy || launching || feed.length === 0}
            onClick={() => void startImmersiveAt(0)}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4.5v15l12.5-7.5z" fill="currentColor" /></svg>
            进入沉浸刷剧
          </button>
          <button
            type="button"
            className="nf-btn-secondary"
            disabled={loading || launching}
            onClick={() => void loadFeed(channel, true)}
          >
            换一批推荐
          </button>
        </div>
      </div>

      {error && (
        <div className="nf-empty-panel nf-rec-error-box">
          <h3>推荐加载遇到问题</h3>
          <p>{error}</p>
          <div className="nf-empty-actions">
            <button type="button" className="nf-btn-play" onClick={() => void loadFeed(channel, true)}>
              重新拉取推荐
            </button>
            <button type="button" className="nf-btn-secondary" onClick={onGoHome}>
              前往首页
            </button>
          </div>
        </div>
      )}

      {featured && (
        <article className="nf-rec-featured">
          <div className={"nf-rec-featured-bg artwork-" + featured.artwork} aria-hidden="true">
            <CoverImage url={featured.coverUrl} seriesId={featured.id} eager priority />
          </div>
          <div className="nf-rec-featured-scrim" aria-hidden="true" />
          <div className="nf-rec-featured-body">
            <div className={"nf-rec-featured-poster artwork-" + featured.artwork}>
              <CoverImage url={featured.coverUrl} seriesId={featured.id} eager />
            </div>
            <div className="nf-rec-featured-copy">
              <div className="nf-rec-featured-badges">
                <span className="nf-rec-badge-hot">{personalized ? "为你推荐" : "官方推荐"}</span>
                {featured.metricText && <span className="nf-rec-badge-metric">{featured.metricText}</span>}
                {featured.genre && <span className="nf-rec-badge-meta">{featured.genre}</span>}
                {featured.badge && <span className="nf-rec-badge-meta">{featured.badge}</span>}
              </div>
              <h2>{featured.title}</h2>
              <p>{featured.description || "红果官方推荐短剧，点击立即开启沉浸式上下滑刷剧体验。"}</p>
              <div className="nf-rec-featured-actions">
                <button
                  type="button"
                  className="nf-btn-play"
                  disabled={busy || launching}
                  onClick={() => void startImmersiveAt(0)}
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4.5v15l12.5-7.5z" fill="currentColor" /></svg>
                  立即刷剧
                </button>
                <button
                  type="button"
                  className="nf-btn-secondary"
                  disabled={busy}
                  onClick={() => onSelectSeries(featured.id)}
                >
                  查看详情与选集
                </button>
                <button
                  type="button"
                  className={"nf-btn-secondary nf-btn-fav" + (favoriteIds.has(featured.id) ? " is-favorited" : "")}
                  disabled={busy}
                  onClick={() => void onToggleFavorite(featured.id)}
                >
                  {favoriteIds.has(featured.id) ? "★ 已收藏" : "☆ 收藏"}
                </button>
              </div>
            </div>
          </div>
        </article>
      )}

      {feed.length > 0 && (
        <section className="nf-rec-queue-section" aria-label="本批官方推荐">
          <div className="nf-rec-queue-head">
            <h2>本批官方推荐（点击任意一部从此处开始刷）</h2>
            <span>当前 {feed.length} 部全新剧集 · 下滑刷剧时自动向官方续刷下一批</span>
          </div>
          <div className="nf-poster-grid">
            {feed.map((item, idx) => {
              const isFav = favoriteIds.has(item.id);
              return (
                <div key={item.id} className="nf-poster-card-wrap">
                  <button
                    type="button"
                    className={"nf-poster-card artwork-" + item.artwork}
                    disabled={busy || launching}
                    onClick={() => void startImmersiveAt(idx)}
                  >
                    <CoverImage url={item.coverUrl} seriesId={item.id} />
                    <span className="nf-poster-title-fallback">{item.title}</span>
                    {item.metricText ? (
                      <span className="nf-card-badge nf-rec-card-metric">{item.metricText}</span>
                    ) : item.badge ? (
                      <span className="nf-card-badge">{item.badge}</span>
                    ) : null}
                    <div className="nf-poster-hover">
                      <strong>{item.title}</strong>
                      <span>{item.genre || "官方推荐"} · {item.episodeCount} 集</span>
                    </div>
                  </button>
                  <button
                    type="button"
                    className={"nf-card-fav-btn" + (isFav ? " is-favorited" : "")}
                    aria-label={isFav ? `取消收藏 ${item.title}` : `收藏 ${item.title}`}
                    title={isFav ? "取消收藏" : "加入收藏"}
                    onClick={e => {
                      e.stopPropagation();
                      void onToggleFavorite(item.id);
                    }}
                  >
                    {isFav ? "★" : "☆"}
                  </button>
                </div>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
