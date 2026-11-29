import { useEffect, useMemo, useRef, useState } from "react";
import { catalogErrorMessage, getCatalogRankings, isCatalogCancellation } from "./api";
import { CoverImage } from "./CoverImage";
import type { RankBoardInfo, RankPage, Series } from "./types";

interface Props {
  busy: boolean;
  favoriteIds: Set<string>;
  onToggleFavorite: (seriesId: string) => Promise<void>;
  onSelectSeries: (id: string) => void;
  onQuickPlaySeries: (series: Series) => void;
  onScrollTop?: () => void;
}

const DEFAULT_BOARDS: RankBoardInfo[] = [
  { id: "hot-drama", title: "热播榜", group: "hot", subtitle: "全站观看与互动综合热度排行" },
  { id: "hot-real-drama", title: "真人剧榜", group: "hot", subtitle: "真人实拍短剧热播排行" },
  { id: "hot-comic-drama", title: "漫剧榜", group: "hot", subtitle: "热门动态漫剧精选排行" },
  { id: "hot-ai-drama", title: "AI剧榜", group: "hot", subtitle: "AI 创意短剧热门排行" },
  { id: "new-drama", title: "新剧榜", group: "featured", subtitle: "近期上线高人气新剧" },
  { id: "hot-search-drama", title: "热搜榜", group: "featured", subtitle: "全站实时热搜飙升短剧" },
  { id: "must-watch-drama", title: "必看榜", group: "featured", subtitle: "高口碑高完播必看佳作" },
  { id: "followed-drama", title: "收藏榜", group: "featured", subtitle: "全站追剧收藏人气排行" },
  { id: "prestige-drama", title: "臻果榜", group: "featured", subtitle: "高分精选品质短剧榜单" },
  { id: "subscribe-drama", title: "预约榜", group: "featured", subtitle: "即将上线热门预约新剧" },
];

function rankTierClass(rank: number): string {
  if (rank === 1) return " is-gold";
  if (rank === 2) return " is-silver";
  if (rank === 3) return " is-bronze";
  return "";
}

export function RankingsView({
  busy,
  favoriteIds,
  onToggleFavorite,
  onSelectSeries,
  onQuickPlaySeries,
  onScrollTop,
}: Props) {
  const [boardId, setBoardId] = useState("hot-drama");
  const [pageNum, setPageNum] = useState(1);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [forceNext, setForceNext] = useState(false);
  const [data, setData] = useState<RankPage | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const controllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setLoading(true);
    setError("");
    const force = forceNext;
    if (force) setForceNext(false);

    void getCatalogRankings(boardId, pageNum, force, { signal: controller.signal })
      .then(result => {
        if (controller.signal.aborted) return;
        setData(result);
      })
      .catch(reason => {
        if (controller.signal.aborted || isCatalogCancellation(reason)) return;
        setError(catalogErrorMessage(reason));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => controller.abort();
  }, [boardId, pageNum, reloadNonce]);

  const boards = data?.boards?.length ? data.boards : DEFAULT_BOARDS;
  const hotBoards = useMemo(() => boards.filter(b => b.group === "hot"), [boards]);
  const featuredBoards = useMemo(() => boards.filter(b => b.group !== "hot"), [boards]);
  const activeBoard = boards.find(b => b.id === boardId) ?? boards[0];
  const totalPages = Math.max(1, data?.totalPages ?? 1);
  const pageNumbers = useMemo(
    () => Array.from({ length: totalPages }, (_, i) => i + 1),
    [totalPages],
  );

  function selectBoard(nextId: string) {
    if (nextId === boardId && pageNum === 1) return;
    setBoardId(nextId);
    setPageNum(1);
    onScrollTop?.();
  }

  function selectPage(nextPage: number) {
    const clamped = Math.max(1, Math.min(totalPages, nextPage));
    if (clamped === pageNum) return;
    setPageNum(clamped);
    onScrollTop?.();
  }

  function handleRefresh() {
    setForceNext(true);
    setReloadNonce(n => n + 1);
  }

  return (
    <div className="nf-page-container nf-rank-page">
      <div className="nf-page-header nf-rank-header">
        <div>
          <div className="nf-rank-title-row">
            <h1>红果榜单</h1>
            {activeBoard && <span className="nf-rank-active-pill">{activeBoard.title}</span>}
          </div>
          <p className="nf-page-subtitle">
            {data?.boardId === boardId && data.updatedText
              ? data.updatedText
              : activeBoard?.subtitle ?? "实时追踪红果热门短剧排行"}
          </p>
        </div>
        <button
          type="button"
          className="nf-btn-secondary"
          disabled={loading}
          onClick={handleRefresh}
        >
          {loading ? "加载中…" : "刷新榜单"}
        </button>
      </div>

      {/* Official Board Switcher */}
      <div className="nf-rank-switcher" role="tablist" aria-label="红果官方榜单分类">
        <div className="nf-rank-group">
          <span className="nf-rank-group-label">热播频道</span>
          <div className="nf-chip-group">
            {hotBoards.map(board => (
              <button
                key={board.id}
                type="button"
                role="tab"
                aria-selected={boardId === board.id}
                className={boardId === board.id ? "is-active" : ""}
                onClick={() => selectBoard(board.id)}
              >
                {board.title}
              </button>
            ))}
          </div>
        </div>
        <div className="nf-rank-group">
          <span className="nf-rank-group-label">精选专题</span>
          <div className="nf-chip-group">
            {featuredBoards.map(board => (
              <button
                key={board.id}
                type="button"
                role="tab"
                aria-selected={boardId === board.id}
                className={boardId === board.id ? "is-active" : ""}
                onClick={() => selectBoard(board.id)}
              >
                {board.title}
              </button>
            ))}
          </div>
        </div>
      </div>

      {error && (
        <div className="nf-empty-panel nf-rank-error" role="alert">
          <p>榜单加载失败：{error}</p>
          <button type="button" className="nf-btn-secondary" onClick={handleRefresh}>
            重试加载
          </button>
        </div>
      )}

      {loading && (!data || data.boardId !== boardId || data.pageNum !== pageNum) ? (
        <div className="nf-rank-grid" aria-busy="true">
          {Array.from({ length: 8 }, (_, idx) => (
            <div key={idx} className="nf-rank-card nf-rank-skeleton">
              <div className="nf-rank-skeleton-poster" />
              <div className="nf-rank-skeleton-lines">
                <span className="w-60" />
                <span className="w-40" />
                <span className="w-90" />
                <span className="w-75" />
              </div>
            </div>
          ))}
        </div>
      ) : data && data.items.length > 0 ? (
        <>
          <div className={"nf-rank-grid" + (loading ? " is-refreshing" : "")}>
            {data.items.map(item => {
              const isFav = favoriteIds.has(item.series.id);
              const tier = rankTierClass(item.rank);
              return (
                <article
                  key={item.series.id}
                  className={"nf-rank-card" + tier + (item.reservationOnly ? " is-upcoming" : "")}
                >
                  <button
                    type="button"
                    className={"nf-rank-poster artwork-" + item.series.artwork}
                    disabled={busy || item.reservationOnly}
                    onClick={() => {
                      if (!item.reservationOnly) onSelectSeries(item.series.id);
                    }}
                    aria-label={item.reservationOnly ? `${item.series.title}（预约待上线）` : `查看 ${item.series.title}`}
                  >
                    <span className={"nf-rank-medal" + tier}>
                      {item.rank <= 3 ? `TOP ${item.rank}` : item.rank}
                    </span>
                    <span className="nf-poster-fallback-title">{item.series.title}</span>
                    <CoverImage
                      url={item.series.coverUrl}
                      seriesId={item.series.id}
                      eager={item.rank <= 6}
                    />
                    {!item.reservationOnly && (
                      <span className="nf-rank-poster-play" aria-hidden="true">
                        <svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z" fill="currentColor" /></svg>
                      </span>
                    )}
                  </button>

                  <div className="nf-rank-body">
                    <div className="nf-rank-head">
                      <button
                        type="button"
                        className="nf-rank-name"
                        disabled={busy || item.reservationOnly}
                        onClick={() => {
                          if (!item.reservationOnly) onSelectSeries(item.series.id);
                        }}
                        title={item.series.title}
                      >
                        {item.series.title}
                      </button>
                      {item.statusTags.map(tag => (
                        <span key={tag} className="nf-rank-status-tag">{tag}</span>
                      ))}
                    </div>

                    <div className="nf-rank-metrics">
                      {item.primaryMetricText && (
                        <span className="nf-rank-hot">
                          <svg viewBox="0 0 24 24" aria-hidden="true">
                            <path
                              d="M13.5 2.5c.4 2.8-1.4 4.7-2.6 6.1-1.1 1.3-1.9 2.4-1.9 4.2 0 1.4.8 2.6 2 3.2-.4-1.1-.1-2.4.8-3.3.7 1.3 1.7 2.2 2.2 3.5.7-1.1 1-2.5.8-4 1.9 1.6 3.2 4 3.2 6.5 0 3.5-2.8 6.3-6.4 6.3S5.2 22.2 5.2 18.7c0-3.2 1.8-5.9 4.2-8.4 1.8-1.9 3.6-4.1 4.1-7.8z"
                              fill="currentColor"
                            />
                          </svg>
                          {item.primaryMetricText}
                        </span>
                      )}
                      {item.scoreText && item.scoreText !== item.primaryMetricText && (
                        <span className="nf-rank-score">{item.scoreText}</span>
                      )}
                      {item.favoriteText && (
                        <span className="nf-rank-stat">{item.favoriteText}</span>
                      )}
                      {item.likeText && (
                        <span className="nf-rank-stat">{item.likeText}</span>
                      )}
                    </div>

                    <div className="nf-rank-tags">
                      <span className="nf-rank-ep-badge">{item.series.badge}</span>
                      {item.tags.slice(0, 3).map(tag => (
                        <span key={tag} className="nf-rank-tag">{tag}</span>
                      ))}
                    </div>

                    <p className="nf-rank-desc">
                      {item.series.description || "点击查看分集目录与高清正片。"}
                    </p>

                    <div className="nf-rank-actions">
                      {item.reservationOnly ? (
                        <span className="nf-rank-upcoming-note">预约待上线 · 暂未开放正片</span>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="nf-rank-btn-play"
                            disabled={busy}
                            onClick={() => onQuickPlaySeries(item.series)}
                          >
                            <svg viewBox="0 0 24 24" aria-hidden="true">
                              <path d="M8 5v14l11-7z" fill="currentColor" />
                            </svg>
                            立即播放
                          </button>
                          <button
                            type="button"
                            className="nf-rank-btn-detail"
                            disabled={busy}
                            onClick={() => onSelectSeries(item.series.id)}
                          >
                            选集详情
                          </button>
                          <button
                            type="button"
                            className={"nf-rank-btn-fav" + (isFav ? " is-active" : "")}
                            disabled={busy}
                            onClick={() => void onToggleFavorite(item.series.id)}
                            title={isFav ? "取消收藏" : "加入收藏"}
                            aria-label={isFav ? `取消收藏 ${item.series.title}` : `收藏 ${item.series.title}`}
                          >
                            {isFav ? "★" : "☆"}
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                </article>
              );
            })}
          </div>

          {totalPages > 1 && (
            <nav className="nf-rank-pagination" aria-label="榜单分页">
              <button
                type="button"
                className="nf-btn-secondary"
                disabled={loading || pageNum <= 1}
                onClick={() => selectPage(pageNum - 1)}
              >
                上一页
              </button>
              <div className="nf-chip-group">
                {pageNumbers.map(num => {
                  const start = (num - 1) * 20 + 1;
                  const end = num * 20;
                  return (
                    <button
                      key={num}
                      type="button"
                      className={pageNum === num ? "is-active" : ""}
                      disabled={loading}
                      onClick={() => selectPage(num)}
                    >
                      {start}–{end}
                    </button>
                  );
                })}
              </div>
              <button
                type="button"
                className="nf-btn-secondary"
                disabled={loading || pageNum >= totalPages}
                onClick={() => selectPage(pageNum + 1)}
              >
                下一页
              </button>
            </nav>
          )}
        </>
      ) : !error ? (
        <div className="nf-empty-panel">
          <p>当前榜单暂无可展示内容。</p>
          <button type="button" className="nf-btn-secondary" onClick={handleRefresh}>
            重新加载
          </button>
        </div>
      ) : null}
    </div>
  );
}
