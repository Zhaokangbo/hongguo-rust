import test from "node:test";
import assert from "node:assert/strict";
import { isOverlayContext, parseOverlayDismissAction } from "../src/player/overlayContext.ts";
import {
  buildInitialRecommendFeed,
  mergeRecommendFeed,
  nextRecommendIndex,
  shouldPrefetchRecommendFeed,
} from "../src/player/recommendFeed.ts";
import { isVisibleProvider, visibleCatalogSeries } from "../src/catalog/discovery.ts";

test("overlay context validator accepts series, recommend, local and single payloads only", () => {
  assert.equal(isOverlayContext({
    kind: "series",
    seriesId: "manifest:s1",
    seriesTitle: "剧名",
    episodes: [{ id: "ep-1", number: 1, title: "第一集", runtimeLabel: "02:00", playable: true }],
    index: 0,
    sessionId: 7,
  }), true);

  assert.equal(isOverlayContext({
    kind: "recommend",
    seriesId: "hongguo:1001",
    seriesTitle: "推荐热剧",
    episodes: [{ id: "ep-1", number: 1, title: "第1集", runtimeLabel: "02:10", playable: true }],
    index: 0,
    sessionId: 12,
    feed: [{
      id: "hongguo:1001",
      title: "推荐热剧",
      description: "简介",
      genre: "都市",
      badge: "全 60 集",
      artwork: "studio",
      episodeCount: 60,
      providerId: "hongguo",
      metricText: "8888万热度",
      rank: 1,
    }],
    feedIndex: 0,
    nextOffset: 24,
  }), true);

  assert.equal(isOverlayContext({
    kind: "recommend",
    seriesId: "hongguo:1001",
    seriesTitle: "推荐热剧",
    episodes: [{ id: "ep-1", number: 1, title: "第1集", runtimeLabel: "02:10", playable: true }],
    index: 0,
    sessionId: 12,
    feed: [],
    feedIndex: 0,
    nextOffset: null,
  }), false);

  assert.equal(isOverlayContext({
    kind: "local",
    ids: [1, 2],
    titles: { "1": "A" },
    index: 1,
    origin: "本地片库",
    sessionId: 9,
  }), true);

  assert.equal(isOverlayContext({ kind: "single", title: "本地视频", sessionId: 3 }), true);

  assert.equal(isOverlayContext(null), false);
  assert.equal(isOverlayContext({ kind: "single", title: "bad", sessionId: 0 }), false);
  assert.equal(isOverlayContext({
    kind: "series",
    seriesId: "manifest:s1",
    seriesTitle: "剧名",
    episodes: [],
    index: 0,
    sessionId: 1,
  }), false);
});

test("dismiss action parser validates allowed nav targets and series ids", () => {
  assert.deepEqual(parseOverlayDismissAction({ nav: "rankings" }), { nav: "rankings" });
  assert.deepEqual(parseOverlayDismissAction({ detailSeriesId: "hongguo:7703" }), { detailSeriesId: "hongguo:7703" });
  assert.equal(parseOverlayDismissAction({ nav: "invalid-tab" }), null);
  assert.equal(parseOverlayDismissAction(null), null);
});

test("recommend feed builder filters reservation items, deduplicates and interleaves", () => {
  const hotItems = [
    {
      rank: 1,
      series: { id: "hongguo:1", providerId: "hongguo", title: "热播一", description: "d1", genre: "都市", badge: "全 60 集", artwork: "studio", episodeCount: 60 },
      primaryMetricText: "9999万热度",
      scoreText: "",
      favoriteText: "",
      likeText: "",
      statusTags: [],
      tags: ["都市", "逆袭"],
      reservationOnly: false,
    },
    {
      rank: 2,
      series: { id: "hongguo:res", providerId: "hongguo", title: "仅预约", description: "", genre: "", badge: "", artwork: "city", episodeCount: 0 },
      primaryMetricText: "预约中",
      scoreText: "",
      favoriteText: "",
      likeText: "",
      statusTags: [],
      tags: [],
      reservationOnly: true,
    },
    {
      rank: 3,
      series: { id: "hongguo:2", providerId: "hongguo", title: "热播二", description: "d2", genre: "甜宠", badge: "全 80 集", artwork: "forest", episodeCount: 80 },
      primaryMetricText: "7777万热度",
      scoreText: "",
      favoriteText: "",
      likeText: "",
      statusTags: [],
      tags: ["甜宠"],
      reservationOnly: false,
    },
  ];
  const catalogItems = [
    { id: "hongguo:1", providerId: "hongguo", title: "热播一", description: "d1", genre: "都市", badge: "全 60 集", artwork: "studio", episodeCount: 60 },
    { id: "hongguo:3", providerId: "hongguo", title: "精选三", description: "d3", genre: "古装", badge: "全 50 集", artwork: "city", episodeCount: 50 },
    { id: "demo:skip", providerId: "demo", title: "Demo", description: "", genre: "", badge: "", artwork: "forest", episodeCount: 1 },
  ];
  const feed = buildInitialRecommendFeed(hotItems, catalogItems, 0);
  assert.deepEqual(feed.map(item => item.id), ["hongguo:1", "hongguo:2", "hongguo:3"]);
  assert.equal(feed[0].metricText, "9999万热度");
  assert.equal(feed[0].rank, 1);

  const appended = mergeRecommendFeed(feed, [
    { id: "hongguo:3", providerId: "hongguo", title: "重复", description: "", genre: "", badge: "", artwork: "city", episodeCount: 50 },
    { id: "hongguo:4", providerId: "hongguo", title: "精选四", description: "", genre: "悬疑", badge: "全 40 集", artwork: "studio", episodeCount: 40 },
  ]);
  assert.deepEqual(appended.map(item => item.id), ["hongguo:1", "hongguo:2", "hongguo:3", "hongguo:4"]);

  assert.equal(nextRecommendIndex(0, -1, 4), 0);
  assert.equal(nextRecommendIndex(0, 1, 4), 1);
  assert.equal(nextRecommendIndex(3, 1, 4), 3);
  assert.equal(shouldPrefetchRecommendFeed(0, 10, true), false);
  assert.equal(shouldPrefetchRecommendFeed(6, 10, true), true);
  assert.equal(shouldPrefetchRecommendFeed(8, 10, false), false);
});

test("test demo provider is hidden while real providers stay visible on browse surfaces", () => {
  assert.equal(isVisibleProvider("demo"), false);
  assert.equal(isVisibleProvider("hongguo"), true);
  assert.equal(isVisibleProvider("local"), true);
  assert.equal(isVisibleProvider("manifest"), true);
  assert.equal(isVisibleProvider("hgcommunity"), true);

  const filtered = visibleCatalogSeries([
    { id: "demo:a", providerId: "demo", title: "A", description: "", genre: "", badge: "", artwork: "forest", episodeCount: 1 },
    { id: "local:1", providerId: "local", title: "B", description: "", genre: "", badge: "", artwork: "studio", episodeCount: 1 },
    { id: "manifest:m1", providerId: "manifest", title: "C", description: "", genre: "", badge: "", artwork: "city", episodeCount: 2 },
    { id: "hongguo:7703065438208412697", providerId: "hongguo", title: "D", description: "", genre: "短剧", badge: "全 60 集", artwork: "studio", episodeCount: 60 },
  ]);
  assert.deepEqual(filtered.map(item => item.id), ["local:1", "manifest:m1", "hongguo:7703065438208412697"]);
});
