import { useCallback, useEffect, useRef, useState } from "react";
import { catalogErrorMessage, getCatalogRankings, searchCatalogPage } from "./api";
import { CoverImage } from "./CoverImage";
import { buildInitialRecommendFeed, type RecommendFeedItem } from "../player/recommendFeed";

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
    nextOffset: number | null,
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
  const [feed, setFeed] = useState<RecommendFeedItem[]>([]);
  const [nextOffset, setNextOffset] = useState<number | null>(24);
  const [loading, setLoading] = useState(true);
  const [launching, setLaunching] = useState(false);
  const [error, setError] = useState("");

  const lastLaunchSignalRef = useRef(launchSignal);
  const fetchVersionRef = useRef(0);

  const loadFeed = useCallback(async (forceRefresh = false) => {
    const version = ++fetchVersionRef.current;
    setLoading(true);
    setError("");
    try {
      const [hotResult, catalogResult] = await Promise.allSettled([
        getCatalogRankings("hot-drama", 1, forceRefresh),
        searchCatalogPage("", "hongguo", 0, 24),
      ]);
      if (fetchVersionRef.current !== version) return;

      const hotItems = hotResult.status === "fulfilled" ? hotResult.value.items : [];
      const catalogPage = catalogResult.status === "fulfilled" ? catalogResult.value : null;
      const catalogItems = catalogPage?.items ?? [];
      const resolvedNextOffset = catalogPage?.nextOffset ?? null;

      const seed = Math.random() * 0.98 + 0.01;
      const built = buildInitialRecommendFeed(hotItems, catalogItems, seed);
      if (built.length === 0) {
        const firstReason = hotResult.status === "rejected"
          ? hotResult.reason
          : catalogResult.status === "rejected"
            ? catalogResult.reason
            : "暂时没有获取到可播放的推荐短剧";
        setError(catalogErrorMessage(firstReason));
        setFeed([]);
        setNextOffset(null);
        return;
      }
      setFeed(built);
      setNextOffset(resolvedNextOffset);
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
    void loadFeed(false);
  }, [loadFeed]);

  const startImmersiveAt = useCallback(async (index: number) => {
    if (feed.length === 0 || launching || busy) return;
    setLaunching(true);
    setError("");
    try {
      const ok = await onStartRecommend(feed, index, nextOffset);
      if (!ok) {
        setError("未能启动推荐播放，请重试或从下方任选一部短剧开始观看。");
      }
    } finally {
      setLaunching(false);
    }
  }, [feed, nextOffset, launching, busy, onStartRecommend]);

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
        <span className="nf-red-loader" />
        <h2>{launching ? "正在进入红果沉浸推荐…" : "正在为你挑选热播短剧…"}</h2>
        <p>进入后可使用鼠标滚轮、方向键 ↑↓ 或上下滑动随时切换短剧</p>
        <button type="button" className="nf-btn-secondary" onClick={onGoHome}>
          先逛逛首页
        </button>
      </section>
    );
  }

  return (
    <div className="nf-page-container nf-rec-page">
      <div className="nf-page-header nf-rec-header">
        <div>
          <h1>推荐刷剧</h1>
          <p className="nf-rec-subtitle">
            精选当下热播红果短剧 · 进入沉浸模式后支持滚轮 / ↑↓ / 上下滑动无缝切剧
          </p>
        </div>
        <div className="nf-rec-header-actions">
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
            onClick={() => void loadFeed(true)}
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
            <button type="button" className="nf-btn-play" onClick={() => void loadFeed(true)}>
              重新加载推荐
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
                <span className="nf-rec-badge-hot">今日首推</span>
                {featured.metricText && <span className="nf-rec-badge-metric">{featured.metricText}</span>}
                {featured.genre && <span className="nf-rec-badge-meta">{featured.genre}</span>}
                {featured.badge && <span className="nf-rec-badge-meta">{featured.badge}</span>}
              </div>
              <h2>{featured.title}</h2>
              <p>{featured.description || "热播高能短剧，点击立即开启沉浸式上下滑刷剧体验。"}</p>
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
        <section className="nf-rec-queue-section" aria-label="推荐剧单">
          <div className="nf-rec-queue-head">
            <h2>推荐剧单（点击任意一部从此处开始刷）</h2>
            <span>共 {feed.length} 部候选 · 刷到底部自动加载更多</span>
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
                      <span>{item.genre || "推荐短剧"} · {item.episodeCount} 集</span>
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
