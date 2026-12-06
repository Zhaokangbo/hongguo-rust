//! Official HongGuo App Recommendation Feed Engine.
//! Adapted from N3urda/hongguoTV (GPL-3.0-only): RecommendationFeed.kt + DramaFeed.kt.
//!
//! Fetches real App recommendation batches rather than static website page 1:
//! - `"recommend"`: `/reading/bookapi/bookmall/tab/v1/` -> infinite continuation via
//!   `/reading/bookapi/bookmall/cell/change/v1/` with server-side `filter_ids` deduplication
//!   and optional signed-in account Cookie for true personalized recommendations.
//! - `"real"`: `/reading/distribution/category/landpage/v/` (`short_play`, 真人短剧推荐流)
//! - `"comic"`: `/reading/distribution/category/landpage/v/` (`comic_series`, 漫剧推荐流)
//!
//! Persists only bounded numeric seen series IDs (never credentials or URLs) so repeated
//! launches and swipes stay genuinely fresh.

use super::hg_signer::{now_millis, query_encode_component, PlaybackDeviceSession, Signer};
use super::http_client::{request_with_options, RequestOptions};
use super::CatalogService;
use crate::account::cloud::normalize_cover_url;
use crate::platform::{app_data_dir_or_temp, atomic_replace};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

const FEED_HOSTS: [&str; 3] = [
    "https://api5-normal-sinfonlinea.fqnovel.com",
    "https://api5-normal-hl.fqnovel.com",
    "https://api5-normal-lf.fqnovel.com",
];
const MAX_FEED_BYTES: usize = 16 * 1024 * 1024;
const MAX_SEEN_IDS: usize = 540;
const MAX_FILTER_IDS_SENT: usize = 120;
const MAX_STARTER_ITEMS: usize = 16;
const STARTER_MAX_AGE_MS: u64 = 48 * 60 * 60 * 1000;
const UNSIGNED_UA: &str = "com.dragon.read/73532 (Linux; U; Android 16; zh_CN; 25053RT47C)";
const SIGNED_UA: &str =
    "com.phoenix.read/74332 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3)";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RecommendChannel {
    Recommend,
    Real,
    Comic,
}

impl RecommendChannel {
    pub fn from_ipc(raw: Option<&str>) -> Self {
        match raw
            .unwrap_or("recommend")
            .trim()
            .to_ascii_lowercase()
            .as_str()
        {
            "real" | "short_play" => Self::Real,
            "comic" | "comic_series" => Self::Comic,
            _ => Self::Recommend,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Recommend => "recommend",
            Self::Real => "real",
            Self::Comic => "comic",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecommendItem {
    pub id: String,
    pub title: String,
    pub description: String,
    pub genre: String,
    pub badge: String,
    pub artwork: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cover_url: Option<String>,
    pub episode_count: usize,
    pub provider_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metric_text: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    /// First playable episode video ID returned directly by HongGuo App feed (`first_vid`).
    /// Enables instant 1080P stream launch without waiting for a separate directory request.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_vid: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StarterCacheFile {
    saved_at_ms: u64,
    personalized: bool,
    items: Vec<RecommendItem>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecommendPage {
    pub channel: String,
    pub items: Vec<RecommendItem>,
    pub has_more: bool,
    pub personalized: bool,
    pub seen_count: usize,
}

#[derive(Debug, Clone)]
struct CellFlow {
    cell_id: String,
    plan_id: String,
    version_tag: String,
}

#[derive(Debug, Default, Clone)]
struct ChannelCursor {
    session_id: String,
    offset: usize,
    cell_flow: Option<CellFlow>,
    unsigned_fallback: bool,
    last_device_id: String,
}

impl ChannelCursor {
    fn restart_server(&mut self) {
        self.session_id.clear();
        self.offset = 0;
        self.cell_flow = None;
    }
}

struct RecommendState {
    cursors: HashMap<RecommendChannel, ChannelCursor>,
    seen_order: VecDeque<String>,
    seen_set: HashSet<String>,
    dispatched_set: HashSet<String>,
    seen_path: Option<PathBuf>,
    starter_path: Option<PathBuf>,
    starter_items: Vec<RecommendItem>,
    starter_personalized: bool,
}

impl RecommendState {
    fn load(seen_path: Option<PathBuf>, starter_path: Option<PathBuf>) -> Self {
        let mut seen_order = VecDeque::new();
        let mut seen_set = HashSet::new();
        if let Some(ref path) = seen_path {
            if let Ok(raw) = fs::read_to_string(path) {
                if let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(&raw) {
                    for val in arr.into_iter().take(MAX_SEEN_IDS) {
                        if let Some(id) = val.as_str().map(str::trim) {
                            if is_numeric_id(id) && seen_set.insert(id.to_owned()) {
                                seen_order.push_back(id.to_owned());
                            }
                        }
                    }
                }
            }
        }
        let mut starter_items = Vec::new();
        let mut starter_personalized = false;
        if let Some(ref path) = starter_path {
            if let Ok(raw) = fs::read_to_string(path) {
                if let Ok(cache) = serde_json::from_str::<StarterCacheFile>(&raw) {
                    let age = now_millis().saturating_sub(cache.saved_at_ms);
                    if age <= STARTER_MAX_AGE_MS {
                        starter_personalized = cache.personalized;
                        let mut uniq = HashSet::new();
                        for item in cache.items.into_iter().take(MAX_STARTER_ITEMS) {
                            let raw_id = item.id.strip_prefix("hongguo:").unwrap_or(&item.id);
                            if is_numeric_id(raw_id)
                                && !seen_set.contains(raw_id)
                                && uniq.insert(raw_id.to_owned())
                            {
                                starter_items.push(item);
                            }
                        }
                    }
                }
            }
        }
        Self {
            cursors: HashMap::new(),
            seen_order,
            seen_set,
            dispatched_set: HashSet::new(),
            seen_path,
            starter_path,
            starter_items,
            starter_personalized,
        }
    }

    fn remember(&mut self, ids: &[String]) {
        let mut changed = false;
        let mut starter_changed = false;
        for id in ids {
            if !is_numeric_id(id) {
                continue;
            }
            if self.seen_set.insert(id.clone()) {
                self.seen_order.push_back(id.clone());
                changed = true;
            }
            self.dispatched_set.insert(id.clone());
            let before = self.starter_items.len();
            self.starter_items
                .retain(|item| item.id.strip_prefix("hongguo:").unwrap_or(&item.id) != id.as_str());
            if self.starter_items.len() != before {
                starter_changed = true;
            }
            while self.seen_order.len() > MAX_SEEN_IDS {
                if let Some(oldest) = self.seen_order.pop_front() {
                    self.seen_set.remove(&oldest);
                }
            }
        }
        if changed {
            self.persist_seen();
        }
        if starter_changed {
            self.persist_starter();
        }
    }

    fn save_starter_candidates(&mut self, items: &[RecommendItem], personalized: bool) {
        if self.starter_path.is_none() || items.is_empty() {
            return;
        }
        let mut next = Vec::with_capacity(MAX_STARTER_ITEMS);
        let mut uniq = HashSet::new();
        for item in items.iter().chain(self.starter_items.iter()) {
            let raw_id = item.id.strip_prefix("hongguo:").unwrap_or(&item.id);
            if is_numeric_id(raw_id)
                && !self.seen_set.contains(raw_id)
                && uniq.insert(raw_id.to_owned())
            {
                next.push(item.clone());
                if next.len() >= MAX_STARTER_ITEMS {
                    break;
                }
            }
        }
        self.starter_items = next;
        self.starter_personalized = personalized;
        self.persist_starter();
    }

    fn take_starter_page(&mut self, personalized: bool) -> Option<RecommendPage> {
        if self.starter_items.is_empty() || self.starter_personalized != personalized {
            return None;
        }
        let mut fresh = Vec::new();
        for item in &self.starter_items {
            let raw_id = item.id.strip_prefix("hongguo:").unwrap_or(&item.id);
            if !self.seen_set.contains(raw_id) && !self.dispatched_set.contains(raw_id) {
                self.dispatched_set.insert(raw_id.to_owned());
                fresh.push(item.clone());
            }
        }
        if fresh.is_empty() {
            return None;
        }
        Some(RecommendPage {
            channel: RecommendChannel::Recommend.as_str().to_owned(),
            items: fresh,
            has_more: true,
            personalized,
            seen_count: self.seen_set.len(),
        })
    }

    fn recent_filter_ids(&self) -> String {
        let mut combined: Vec<String> = Vec::with_capacity(MAX_FILTER_IDS_SENT);
        let mut seen = HashSet::new();
        let skip = self.seen_order.len().saturating_sub(MAX_FILTER_IDS_SENT);
        for id in self.seen_order.iter().skip(skip) {
            if seen.insert(id.clone()) {
                combined.push(id.clone());
            }
        }
        for id in &self.dispatched_set {
            if combined.len() >= MAX_FILTER_IDS_SENT {
                break;
            }
            if seen.insert(id.clone()) {
                combined.push(id.clone());
            }
        }
        combined.join(",")
    }

    fn persist_seen(&self) {
        let Some(ref path) = self.seen_path else {
            return;
        };
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let rows: Vec<&String> = self.seen_order.iter().collect();
        if let Ok(bytes) = serde_json::to_vec(&rows) {
            let tmp = path.with_extension("json.tmp");
            if fs::write(&tmp, &bytes).is_ok() {
                let _ = atomic_replace(&tmp, path);
            }
        }
    }

    fn persist_starter(&self) {
        let Some(ref path) = self.starter_path else {
            return;
        };
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let payload = StarterCacheFile {
            saved_at_ms: now_millis(),
            personalized: self.starter_personalized,
            items: self.starter_items.clone(),
        };
        if let Ok(bytes) = serde_json::to_vec(&payload) {
            let tmp = path.with_extension("json.tmp");
            if fs::write(&tmp, &bytes).is_ok() {
                let _ = atomic_replace(&tmp, path);
            }
        }
    }
}

#[derive(Default)]
struct StartupWarmupSlot {
    in_flight: bool,
    ready_page: Option<RecommendPage>,
}

pub struct RecommendFeedEngine {
    device_session: Arc<PlaybackDeviceSession>,
    v5_signer: Signer,
    v3_signer: Signer,
    state: Mutex<RecommendState>,
    startup_slot: Mutex<StartupWarmupSlot>,
    startup_cv: Condvar,
}

impl Default for RecommendFeedEngine {
    fn default() -> Self {
        Self::new()
    }
}

impl RecommendFeedEngine {
    pub fn new() -> Self {
        Self::with_device_session(Arc::new(PlaybackDeviceSession::default()))
    }

    pub fn with_device_session(device_session: Arc<PlaybackDeviceSession>) -> Self {
        let dir = app_data_dir_or_temp();
        Self::with_paths(
            device_session,
            Some(dir.join("recommend-seen.json")),
            Some(dir.join("recommend-starter.json")),
        )
    }

    fn with_paths(
        device_session: Arc<PlaybackDeviceSession>,
        seen_path: Option<PathBuf>,
        starter_path: Option<PathBuf>,
    ) -> Self {
        Self {
            device_session,
            v5_signer: Signer::new(true),
            v3_signer: Signer::new(false),
            state: Mutex::new(RecommendState::load(seen_path, starter_path)),
            startup_slot: Mutex::new(StartupWarmupSlot::default()),
            startup_cv: Condvar::new(),
        }
    }

    /// Runs on a background thread at process startup (concurrently with WebView2 boot):
    /// 1. Prepares the initial Recommend batch (instant from unseen starter cache, or 1 fast live fetch).
    /// 2. Immediately pre-warms drama #0's 1080P stream + 512 KiB MP4 prefix into RAM so playback
    ///    starts almost immediately once the frontend mounts.
    pub fn warmup_startup(&self, catalog: &CatalogService, account_cookie: Option<&str>) {
        let cookie_clean = account_cookie.map(str::trim).filter(|s| !s.is_empty());
        let personalized = cookie_clean.is_some();

        {
            let Ok(mut slot) = self.startup_slot.lock() else {
                return;
            };
            if slot.in_flight || slot.ready_page.is_some() {
                return;
            }
            slot.in_flight = true;
        }

        // Fast path: reuse unseen dramas remaining from the previous session's official feed.
        let starter_page = self
            .state
            .lock()
            .ok()
            .and_then(|mut g| g.take_starter_page(personalized));

        let page_result = match starter_page {
            Some(page) => Ok(page),
            None => {
                self.fetch_next_page_inner(RecommendChannel::Recommend, false, cookie_clean, true)
            }
        };

        let first_drama = page_result
            .as_ref()
            .ok()
            .and_then(|p| p.items.first().cloned());

        // Publish the page immediately so the UI does not have to wait for stream preloading.
        if let Ok(mut slot) = self.startup_slot.lock() {
            slot.ready_page = page_result.ok();
            slot.in_flight = false;
            self.startup_cv.notify_all();
        }

        // Now warm drama #0's 1080P stream in RAM while WebView2 finishes booting / rendering!
        if let Some(first) = first_drama {
            if let Some(ref vid) = first.first_vid {
                let _ = catalog.preload_episode(&first.id, vid);
            } else {
                let _ = catalog.preload_series(&first.id);
            }
        }
    }

    /// Record a watched/displayed series ID (scoped `hongguo:<id>` or raw `<id>`)
    /// so future recommendation batches avoid repeating it across sessions.
    pub fn mark_seen(&self, series_id: &str) {
        let raw = series_id
            .trim()
            .strip_prefix("hongguo:")
            .unwrap_or(series_id.trim());
        if !is_numeric_id(raw) {
            return;
        }
        if let Ok(mut guard) = self.state.lock() {
            guard.remember(&[raw.to_owned()]);
        }
    }

    /// Fetch the next fresh official recommendation batch for `channel`.
    /// When `reset` is true, starts a fresh server cursor while keeping `seen` IDs
    /// so "换一批" genuinely fetches unseen recommendations instead of repeating page 1.
    pub fn next_page(
        &self,
        channel: RecommendChannel,
        reset: bool,
        account_cookie: Option<&str>,
    ) -> Result<RecommendPage, String> {
        let cookie_clean = account_cookie.map(str::trim).filter(|s| !s.is_empty());
        let personalized = cookie_clean.is_some();

        // On cold launch into Recommend, consume the startup warm-up page if ready or in-flight.
        if channel == RecommendChannel::Recommend && !reset {
            if let Ok(mut slot) = self.startup_slot.lock() {
                if let Some(ready) = slot.ready_page.take() {
                    if ready.personalized == personalized {
                        return Ok(ready);
                    }
                }
                if slot.in_flight {
                    let (mut waited, _) = self
                        .startup_cv
                        .wait_timeout_while(slot, Duration::from_secs(4), |s| s.in_flight)
                        .unwrap_or_else(|e| e.into_inner());
                    if let Some(ready) = waited.ready_page.take() {
                        if ready.personalized == personalized {
                            return Ok(ready);
                        }
                    }
                }
            }
        }

        let is_first_for_channel = !reset
            && self
                .state
                .lock()
                .ok()
                .map(|g| !g.cursors.contains_key(&channel))
                .unwrap_or(false);

        self.fetch_next_page_inner(channel, reset, cookie_clean, is_first_for_channel)
    }

    fn fetch_next_page_inner(
        &self,
        channel: RecommendChannel,
        reset: bool,
        cookie_clean: Option<&str>,
        fast_initial: bool,
    ) -> Result<RecommendPage, String> {
        let personalized = cookie_clean.is_some();

        if reset {
            if let Ok(mut guard) = self.state.lock() {
                let cursor = guard.cursors.entry(channel).or_default();
                cursor.restart_server();
                cursor.unsigned_fallback = false;
            }
        }

        let mut last_err = "hg_recommend: 推荐接口暂时不可用，请稍后重试".to_string();
        let mut collected: Vec<RecommendItem> = Vec::new();
        let mut collected_ids: HashSet<String> = HashSet::new();
        let mut final_has_more = true;
        let mut final_seen_count = 0usize;
        // Return the initial cold-start batch immediately (1 HTTP call) instead of blocking
        // startup to aggregate multiple continuation pages.
        let min_batch_target = if fast_initial || channel != RecommendChannel::Recommend {
            1
        } else {
            6
        };

        // Up to 4 attempts across hosts / continuation offsets to guarantee fresh unseen dramas.
        for attempt in 0..4usize {
            let (mut cursor_snapshot, filter_ids, skip_snapshot) = {
                let mut guard = self
                    .state
                    .lock()
                    .map_err(|_| "recommend state poisoned".to_string())?;
                let cur = guard.cursors.entry(channel).or_default().clone();
                let filter = guard.recent_filter_ids();
                let mut skip = guard.seen_set.clone();
                skip.extend(guard.dispatched_set.iter().cloned());
                (cur, filter, skip)
            };

            let host = FEED_HOSTS[attempt % FEED_HOSTS.len()];
            let outcome = match channel {
                RecommendChannel::Recommend => {
                    self.fetch_mall_batch(host, &mut cursor_snapshot, &filter_ids, cookie_clean)
                }
                RecommendChannel::Real | RecommendChannel::Comic => self.fetch_category_batch(
                    host,
                    channel,
                    &mut cursor_snapshot,
                    &filter_ids,
                    cookie_clean,
                ),
            };

            let (raw_items, has_more) = match outcome {
                Ok(pair) => pair,
                Err(FetchBatchErr::Retryable {
                    message,
                    updated_cursor,
                }) => {
                    last_err = message;
                    if let Ok(mut guard) = self.state.lock() {
                        guard.cursors.insert(channel, updated_cursor);
                    }
                    continue;
                }
                Err(FetchBatchErr::Fatal(msg)) => {
                    last_err = msg;
                    if !collected.is_empty() {
                        break;
                    }
                    continue;
                }
            };

            let mut dispatched_now: Vec<String> = Vec::with_capacity(raw_items.len());
            for mut item in raw_items {
                dispatched_now.push(item.id.clone());
                if !skip_snapshot.contains(&item.id) && collected_ids.insert(item.id.clone()) {
                    item.id = format!("hongguo:{}", item.id);
                    collected.push(item);
                }
            }

            final_has_more = has_more;
            final_seen_count = {
                let mut guard = self
                    .state
                    .lock()
                    .map_err(|_| "recommend state poisoned".to_string())?;
                guard.cursors.insert(channel, cursor_snapshot);
                for id in dispatched_now {
                    guard.dispatched_set.insert(id);
                }
                guard.seen_set.len()
            };

            if collected.len() >= min_batch_target || (!has_more && !collected.is_empty()) {
                break;
            }
            if collected.is_empty() {
                // Entire batch was already seen; server offset has advanced so try next batch immediately.
                last_err = "hg_recommend: 推荐批次均已看过，正在获取新批次".into();
            }
        }

        if !collected.is_empty() {
            if channel == RecommendChannel::Recommend {
                if let Ok(mut guard) = self.state.lock() {
                    guard.save_starter_candidates(&collected, personalized);
                }
            }
            return Ok(RecommendPage {
                channel: channel.as_str().to_owned(),
                items: collected,
                has_more: final_has_more,
                personalized,
                seen_count: final_seen_count,
            });
        }

        // If every single drama in the recent pool was already seen, clear old seen memory once
        // on explicit reset so the user is never deadlocked on an empty screen.
        if reset {
            if let Ok(mut guard) = self.state.lock() {
                guard.seen_order.clear();
                guard.seen_set.clear();
                guard.dispatched_set.clear();
                guard.persist_seen();
                guard.cursors.entry(channel).or_default().restart_server();
            }
            if let Ok(page) = self.fetch_once_after_reset(channel, cookie_clean) {
                return Ok(page);
            }
        }

        Err(last_err)
    }

    fn fetch_once_after_reset(
        &self,
        channel: RecommendChannel,
        cookie_clean: Option<&str>,
    ) -> Result<RecommendPage, String> {
        let mut cursor = ChannelCursor::default();
        let outcome = match channel {
            RecommendChannel::Recommend => {
                self.fetch_mall_batch(FEED_HOSTS[0], &mut cursor, "", cookie_clean)
            }
            RecommendChannel::Real | RecommendChannel::Comic => {
                self.fetch_category_batch(FEED_HOSTS[0], channel, &mut cursor, "", cookie_clean)
            }
        };
        let (raw_items, has_more) = outcome.map_err(|e| match e {
            FetchBatchErr::Fatal(m) | FetchBatchErr::Retryable { message: m, .. } => m,
        })?;
        let raw_ids: Vec<String> = raw_items.iter().map(|i| i.id.clone()).collect();
        let scoped: Vec<RecommendItem> = raw_items
            .into_iter()
            .map(|mut item| {
                item.id = format!("hongguo:{}", item.id);
                item
            })
            .collect();
        let seen_count = {
            let mut guard = self
                .state
                .lock()
                .map_err(|_| "recommend state poisoned".to_string())?;
            guard.cursors.insert(channel, cursor);
            guard.remember(&raw_ids);
            guard.seen_set.len()
        };
        Ok(RecommendPage {
            channel: channel.as_str().to_owned(),
            items: scoped,
            has_more,
            personalized: cookie_clean.is_some(),
            seen_count,
        })
    }

    fn fetch_mall_batch(
        &self,
        host: &str,
        cursor: &mut ChannelCursor,
        filter_ids: &str,
        account_cookie: Option<&str>,
    ) -> Result<(Vec<RecommendItem>, bool), FetchBatchErr> {
        // When signed in with an account Cookie, use the Cookie-only 73532 path directly:
        // mixing an anonymous registered device_id with an account Cookie triggers `110 ILLEGAL_ACCESS`
        // and wastes ~350ms on a guaranteed retry.
        let use_signed = account_cookie.is_none() && !cursor.unsigned_fallback;
        let identity = if use_signed {
            match self.device_session.obtain() {
                Ok(id) => {
                    if !cursor.last_device_id.is_empty()
                        && cursor.last_device_id != id.device_id
                        && (!cursor.session_id.is_empty() || cursor.offset > 0)
                    {
                        cursor.restart_server();
                    }
                    cursor.last_device_id = id.device_id.clone();
                    Some(id)
                }
                Err(_) => None,
            }
        } else {
            None
        };

        let is_signed = identity.is_some();
        let req_version = if is_signed { "74332" } else { "73532" };
        let version_name = if is_signed { "7.4.3.32" } else { "7.3.5.32" };

        let mut params: Vec<(String, String)> = vec![
            ("aid".into(), "8662".into()),
            ("app_name".into(), "novelread".into()),
            ("channel".into(), "update_64".into()),
            ("device_platform".into(), "android".into()),
            ("os".into(), "android".into()),
            ("ssmix".into(), "a".into()),
            ("device_type".into(), "25053RT47C".into()),
            ("device_brand".into(), "Redmi".into()),
            ("language".into(), "zh".into()),
            ("os_api".into(), "36".into()),
            ("os_version".into(), "16".into()),
            ("resolution".into(), "1280*2772".into()),
            ("dpi".into(), "520".into()),
            ("ac".into(), "wifi".into()),
            ("version_code".into(), req_version.into()),
            ("version_name".into(), version_name.into()),
            ("manifest_version_code".into(), req_version.into()),
            ("update_version_code".into(), req_version.into()),
            ("tab_type".into(), "16".into()),
            ("bottom_tab_type".into(), "7".into()),
            ("landing_bottom_tab_type".into(), "7".into()),
            ("offset".into(), cursor.offset.to_string()),
            (
                "client_req_type".into(),
                if cursor.offset == 0 { "1" } else { "2" }.into(),
            ),
        ];
        if !cursor.session_id.is_empty() {
            params.push(("session_id".into(), cursor.session_id.clone()));
        }

        let is_cell_flow = cursor.cell_flow.is_some();
        let path = if let Some(ref flow) = cursor.cell_flow {
            params.push(("cell_id".into(), flow.cell_id.clone()));
            params.push(("plan_id".into(), flow.plan_id.clone()));
            params.push(("version_tag".into(), flow.version_tag.clone()));
            params.push(("client_template".into(), "7".into()));
            params.push(("change_type".into(), "0".into()));
            // Overwrite client_req_type=2 for continuation
            if let Some(slot) = params.iter_mut().find(|(k, _)| k == "client_req_type") {
                slot.1 = "2".into();
            }
            if !filter_ids.is_empty() {
                params.push(("filter_ids".into(), filter_ids.to_owned()));
            }
            "/reading/bookapi/bookmall/cell/change/v1/"
        } else {
            "/reading/bookapi/bookmall/tab/v1/"
        };

        let base_url = format!("{host}{path}");
        let mut owned_headers: Vec<(String, String)> = vec![
            ("Accept".into(), "application/json".into()),
            ("X-XS-From-Web".into(), "0".into()),
            ("Sdk-Version".into(), "2".into()),
        ];

        let (final_url, ua) = if let Some(ref id) = identity {
            let mut signed_params = params;
            // Attach registered device identifiers when NOT using a signed-in cookie
            // (see RecommendationFeed.kt: mixing fixed device_id with account cookie triggers 110).
            if account_cookie.is_none() {
                signed_params.push(("iid".into(), id.install_id.clone()));
                signed_params.push(("cdid".into(), id.cdid.clone()));
                signed_params.push(("device_id".into(), id.device_id.clone()));
            } else {
                signed_params.push(("iid".into(), id.install_id.clone()));
                signed_params.push(("cdid".into(), id.cdid.clone()));
                signed_params.push(("device_id".into(), id.device_id.clone()));
            }
            signed_params.push(("pv_player".into(), "74332".into()));
            let signed = self
                .v5_signer
                .sign_v5_playback(&base_url, &signed_params, Some(&[]), now_millis())
                .map_err(FetchBatchErr::Fatal)?;
            for (k, v) in signed.headers {
                owned_headers.push((k, v));
            }
            (signed.url, SIGNED_UA)
        } else {
            params.push(("_rticket".into(), now_millis().to_string()));
            let query = params
                .iter()
                .map(|(k, v)| {
                    format!(
                        "{}={}",
                        query_encode_component(k),
                        query_encode_component(v)
                    )
                })
                .collect::<Vec<_>>()
                .join("&");
            (format!("{base_url}?{query}"), UNSIGNED_UA)
        };

        owned_headers.push(("User-Agent".into(), ua.into()));
        if let Some(cookie) = account_cookie {
            owned_headers.push(("Cookie".into(), cookie.to_owned()));
        }

        let header_refs: Vec<(&str, &str)> = owned_headers
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect();

        let resp = request_with_options(
            "GET",
            &final_url,
            &header_refs,
            None,
            MAX_FEED_BYTES,
            RequestOptions {
                user_agent: Some(ua),
                timeout_ms: 10_000,
                decompress: true,
                disable_cookies: true,
            },
        )
        .map_err(FetchBatchErr::Fatal)?;

        if !(200..300).contains(&resp.status) {
            return Err(FetchBatchErr::Fatal(format!(
                "hg_recommend: 推荐请求失败（HTTP {}）",
                resp.status
            )));
        }
        let text = String::from_utf8_lossy(&resp.body);
        if text.trim().is_empty() {
            return Err(FetchBatchErr::Fatal(
                "hg_recommend: 推荐接口返回空响应，请稍后重试".into(),
            ));
        }
        let root: Value = serde_json::from_str(text.trim())
            .map_err(|_| FetchBatchErr::Fatal("hg_recommend: 推荐数据格式异常".into()))?;
        let code = root.get("code").and_then(Value::as_i64).unwrap_or(-1);
        if code != 0 {
            if is_signed && code == 110 {
                cursor.unsigned_fallback = true;
                cursor.restart_server();
                return Err(FetchBatchErr::Retryable {
                    message: "hg_recommend: 触发 110 校验，自动切换免签兼容路径".into(),
                    updated_cursor: cursor.clone(),
                });
            }
            if !cursor.session_id.is_empty() || cursor.cell_flow.is_some() {
                cursor.restart_server();
                return Err(FetchBatchErr::Retryable {
                    message: format!("hg_recommend: 推荐会话已过期（错误码 {code}），重新拉取"),
                    updated_cursor: cursor.clone(),
                });
            }
            return Err(FetchBatchErr::Fatal(format!(
                "hg_recommend: 推荐暂不可用（错误码 {code}）"
            )));
        }

        let parsed = if is_cell_flow {
            parse_cell_response(&root)
        } else {
            parse_tab_response(&root)
        }
        .map_err(FetchBatchErr::Fatal)?;

        let discovered_flow = if !is_cell_flow {
            extract_cell_flow(&root)
        } else {
            None
        };

        if !parsed.session_id.is_empty() {
            cursor.session_id = parsed.session_id;
        }
        if is_cell_flow {
            let next_off = root
                .get("data")
                .and_then(|d| d.get("next_offset"))
                .and_then(Value::as_u64)
                .unwrap_or(0) as usize;
            if next_off > cursor.offset && next_off <= 1_000_000 {
                cursor.offset = next_off;
            } else {
                cursor.offset = cursor.offset.saturating_add(parsed.items.len().max(1));
            }
        } else if let Some(flow) = discovered_flow {
            cursor.cell_flow = Some(flow);
            cursor.offset = 0;
        } else {
            let raw_cnt = raw_tab_video_count(&root).max(parsed.items.len()).max(1);
            cursor.offset = cursor.offset.saturating_add(raw_cnt);
        }

        Ok((parsed.items, true))
    }

    fn fetch_category_batch(
        &self,
        host: &str,
        channel: RecommendChannel,
        cursor: &mut ChannelCursor,
        filter_ids: &str,
        account_cookie: Option<&str>,
    ) -> Result<(Vec<RecommendItem>, bool), FetchBatchErr> {
        let is_comic = channel == RecommendChannel::Comic;
        let genre = if is_comic {
            "comic_series"
        } else {
            "short_play"
        };
        let req_scene = if is_comic { "comic_series" } else { "default" };

        let body_json = json!({
            "req_scene": req_scene,
            "offset": cursor.offset,
            "limit": 24,
            "req_type": "only_content",
            "need_selector_panel": false,
            "client_req_type": if cursor.offset == 0 { 3 } else { 2 },
            "session_id": cursor.session_id,
            "filter_ids": filter_ids,
            "select_items": {
                "genre": [genre],
                "sort": [],
                "gender": [],
                "category_dim_theme": [],
                "category_dim_role": [],
                "category_dim_epoch": [],
                "online_time": [],
                "creation_status": []
            }
        });
        let body_bytes = body_json.to_string().into_bytes();

        let query_params: Vec<(String, String)> = vec![
            ("aid".into(), "8662".into()),
            ("app_name".into(), "novelread".into()),
            ("channel".into(), "update_64".into()),
            ("device_platform".into(), "android".into()),
            ("os".into(), "android".into()),
            ("ssmix".into(), "a".into()),
            ("device_type".into(), "25053RT47C".into()),
            ("device_brand".into(), "Redmi".into()),
            ("language".into(), "zh".into()),
            ("os_api".into(), "36".into()),
            ("os_version".into(), "16".into()),
            ("resolution".into(), "1280*2772".into()),
            ("dpi".into(), "520".into()),
            ("ac".into(), "wifi".into()),
            ("version_code".into(), "73532".into()),
            ("version_name".into(), "7.3.5.32".into()),
            ("manifest_version_code".into(), "73532".into()),
            ("update_version_code".into(), "73532".into()),
        ];

        let base_url = format!("{host}/reading/distribution/category/landpage/v/");
        let signed = self
            .v3_signer
            .sign_v3_request(&base_url, &query_params, Some(&body_bytes), now_millis())
            .map_err(FetchBatchErr::Fatal)?;

        let mut owned_headers: Vec<(String, String)> = vec![
            (
                "Content-Type".into(),
                "application/json; charset=utf-8".into(),
            ),
            ("Accept".into(), "application/json".into()),
            ("X-XS-From-Web".into(), "0".into()),
            ("Sdk-Version".into(), "2".into()),
        ];
        for (k, v) in signed.headers {
            if !k.eq_ignore_ascii_case("user-agent") && !k.eq_ignore_ascii_case("accept") {
                owned_headers.push((k, v));
            }
        }
        owned_headers.push(("User-Agent".into(), UNSIGNED_UA.into()));
        if let Some(cookie) = account_cookie {
            owned_headers.push(("Cookie".into(), cookie.to_owned()));
        }

        let header_refs: Vec<(&str, &str)> = owned_headers
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect();

        let resp = request_with_options(
            "POST",
            &signed.url,
            &header_refs,
            Some(&body_bytes),
            MAX_FEED_BYTES,
            RequestOptions {
                user_agent: Some(UNSIGNED_UA),
                timeout_ms: 10_000,
                decompress: true,
                disable_cookies: true,
            },
        )
        .map_err(FetchBatchErr::Fatal)?;

        if !(200..300).contains(&resp.status) {
            return Err(FetchBatchErr::Fatal(format!(
                "hg_recommend: 分类推荐请求失败（HTTP {}）",
                resp.status
            )));
        }
        let text = String::from_utf8_lossy(&resp.body);
        if text.trim().is_empty() {
            return Err(FetchBatchErr::Fatal(
                "hg_recommend: 分类推荐返回空响应".into(),
            ));
        }
        let root: Value = serde_json::from_str(text.trim())
            .map_err(|_| FetchBatchErr::Fatal("hg_recommend: 分类推荐格式异常".into()))?;
        let code = root.get("code").and_then(Value::as_i64).unwrap_or(-1);
        if code != 0 {
            if !cursor.session_id.is_empty() {
                cursor.restart_server();
                return Err(FetchBatchErr::Retryable {
                    message: format!("hg_recommend: 分类推荐会话重置（错误码 {code}）"),
                    updated_cursor: cursor.clone(),
                });
            }
            return Err(FetchBatchErr::Fatal(format!(
                "hg_recommend: 分类推荐暂不可用（错误码 {code}）"
            )));
        }

        let parsed = parse_category_response(&root, is_comic).map_err(FetchBatchErr::Fatal)?;
        if !parsed.session_id.is_empty() {
            cursor.session_id = parsed.session_id;
        }
        let next_off = root
            .get("data")
            .and_then(|d| d.get("next_offset"))
            .and_then(Value::as_u64)
            .map(|v| v as usize)
            .unwrap_or_else(|| cursor.offset.saturating_add(parsed.items.len().max(1)));
        cursor.offset = next_off;
        Ok((parsed.items, parsed.has_more))
    }
}

enum FetchBatchErr {
    Retryable {
        message: String,
        updated_cursor: ChannelCursor,
    },
    Fatal(String),
}

struct ParsedFeedBatch {
    items: Vec<RecommendItem>,
    session_id: String,
    has_more: bool,
}

fn is_numeric_id(value: &str) -> bool {
    !value.is_empty() && value.len() <= 30 && value.bytes().all(|b| b.is_ascii_digit())
}

fn sanitize_text(raw: &str, max_chars: usize) -> String {
    raw.chars()
        .filter(|c| !c.is_control() || *c == '\n')
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(max_chars)
        .collect()
}

fn val_str(obj: &Value, key: &str) -> String {
    match obj.get(key) {
        Some(Value::String(s)) => s.trim().to_owned(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}

fn val_usize(obj: &Value, key: &str) -> usize {
    match obj.get(key) {
        Some(Value::Number(n)) => n.as_u64().unwrap_or(0) as usize,
        Some(Value::String(s)) => s.trim().parse().unwrap_or(0),
        _ => 0,
    }
}

fn extract_cell_flow(root: &Value) -> Option<CellFlow> {
    let tab = root
        .get("data")
        .and_then(|d| d.get("tab_item"))
        .and_then(Value::as_array)?
        .iter()
        .find(|t| val_str(t, "tab_type") == "16")?;
    if !tab
        .get("bottom_unlimited")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        return None;
    }
    if tab.get("client_template").and_then(Value::as_i64) != Some(7) {
        return None;
    }
    let cell_id = tab
        .get("cell_data")
        .and_then(Value::as_array)
        .and_then(|a| a.first())
        .map(|first| {
            let s = val_str(first, "cell_id_str");
            if s.is_empty() {
                val_str(first, "cell_id")
            } else {
                s
            }
        })
        .unwrap_or_default();
    let plan_id = val_str(tab, "bookstore_id");
    let version_tag = val_str(tab, "version_tag");
    if !is_numeric_id(&cell_id)
        || !is_numeric_id(&plan_id)
        || version_tag.len() > 4096
        || version_tag.chars().any(char::is_control)
    {
        return None;
    }
    Some(CellFlow {
        cell_id,
        plan_id,
        version_tag,
    })
}

fn raw_tab_video_count(root: &Value) -> usize {
    let Some(tab) = root
        .get("data")
        .and_then(|d| d.get("tab_item"))
        .and_then(Value::as_array)
        .and_then(|arr| arr.iter().find(|t| val_str(t, "tab_type") == "16"))
    else {
        return 0;
    };
    let Some(cells) = tab.get("cell_data").and_then(Value::as_array) else {
        return 0;
    };
    let mut count = 0usize;
    for cell in cells {
        if let Some(inner) = cell.get("cell_data").and_then(Value::as_array) {
            for card in inner {
                if let Some(videos) = card.get("video_data").and_then(Value::as_array) {
                    count += videos.len();
                }
            }
        }
    }
    count
}

fn parse_video_rows(rows: &[&Value], default_genre: &str) -> Vec<RecommendItem> {
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(rows.len());
    for &entry in rows {
        let row = entry
            .get("video_detail")
            .filter(|v| v.is_object())
            .unwrap_or(entry);
        let id = [
            val_str(row, "series_id"),
            val_str(row, "book_id"),
            val_str(entry, "series_id"),
            val_str(entry, "book_id"),
        ]
        .into_iter()
        .find(|s| is_numeric_id(s));
        let Some(id) = id else { continue };
        if !seen.insert(id.clone()) {
            continue;
        }
        let raw_title = [
            val_str(row, "series_title"),
            val_str(row, "series_name"),
            val_str(row, "book_name"),
            val_str(row, "title"),
        ]
        .into_iter()
        .find(|s| !s.is_empty());
        let Some(raw_title) = raw_title else { continue };
        let title = sanitize_text(&raw_title, 100);
        if title.is_empty() {
            continue;
        }

        let cover_raw = [
            val_str(row, "series_cover"),
            val_str(row, "series_cover_url"),
            val_str(row, "cover"),
            val_str(row, "thumb_url"),
        ]
        .into_iter()
        .find(|s| !s.is_empty())
        .unwrap_or_default();
        let cover_url = normalize_cover_url(&cover_raw);

        let desc_raw = [
            val_str(row, "series_intro"),
            val_str(row, "video_desc"),
            val_str(row, "abstract"),
        ]
        .into_iter()
        .find(|s| !s.is_empty())
        .unwrap_or_default();
        let description = sanitize_text(&desc_raw, 360);

        let episode_count = val_usize(row, "episode_cnt")
            .max(val_usize(row, "episode_count"))
            .max(val_usize(row, "drama_chapter_number"));

        let mut tags: Vec<String> = Vec::new();
        if let Some(arr) = row.get("tags").and_then(Value::as_array) {
            for t in arr.iter().take(4) {
                let s = t
                    .as_str()
                    .or_else(|| t.get("name").and_then(Value::as_str))
                    .unwrap_or("");
                let clean = sanitize_text(s, 24);
                if !clean.is_empty() && !tags.contains(&clean) {
                    tags.push(clean);
                }
            }
        }
        if tags.is_empty() {
            let cat_schema = val_str(row, "category_schema");
            if let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(&cat_schema) {
                for t in arr.iter().take(4) {
                    let s = t
                        .get("name")
                        .and_then(Value::as_str)
                        .or_else(|| t.as_str())
                        .unwrap_or("");
                    let clean = sanitize_text(s, 24);
                    if !clean.is_empty() && !tags.contains(&clean) {
                        tags.push(clean);
                    }
                }
            }
        }
        let genre = tags
            .first()
            .cloned()
            .or_else(|| {
                let g = sanitize_text(&val_str(row, "sub_title"), 24);
                (!g.is_empty()).then_some(g)
            })
            .or_else(|| {
                let g = sanitize_text(&val_str(row, "category"), 24);
                (!g.is_empty()).then_some(g)
            })
            .unwrap_or_else(|| default_genre.to_owned());

        let metric_text = [
            val_str(row, "hot_text"),
            val_str(row, "sub_info"),
            val_str(row, "score_text"),
            val_str(entry, "hot_text"),
        ]
        .into_iter()
        .map(|s| sanitize_text(&s, 28))
        .find(|s| !s.is_empty());

        let badge = if episode_count > 0 {
            format!("全 {episode_count} 集")
        } else {
            "官方推荐".into()
        };

        let first_vid = {
            let direct = val_str(row, "first_vid");
            if is_numeric_id(&direct) {
                Some(direct)
            } else {
                row.get("video_list")
                    .and_then(Value::as_array)
                    .and_then(|arr| {
                        arr.iter()
                            .find(|v| val_usize(v, "vid_index") == 1)
                            .or_else(|| arr.first())
                    })
                    .and_then(|v| {
                        ["vid", "item_id", "video_id"]
                            .iter()
                            .map(|k| val_str(v, k))
                            .find(|s| is_numeric_id(s))
                    })
            }
        };

        out.push(RecommendItem {
            id,
            title,
            description,
            genre,
            badge,
            artwork: "studio".into(),
            cover_url,
            episode_count: episode_count.max(1),
            provider_id: "hongguo".into(),
            metric_text,
            tags,
            first_vid,
        });
    }
    out
}

fn parse_tab_response(root: &Value) -> Result<ParsedFeedBatch, String> {
    let tab = root
        .get("data")
        .and_then(|d| d.get("tab_item"))
        .and_then(Value::as_array)
        .and_then(|arr| arr.iter().find(|t| val_str(t, "tab_type") == "16"))
        .ok_or_else(|| "hg_recommend: 推荐数据格式已变化".to_string())?;
    let session_id = val_str(tab, "session_id");
    let mut rows: Vec<&Value> = Vec::new();
    if let Some(cells) = tab.get("cell_data").and_then(Value::as_array) {
        for cell in cells {
            if let Some(inner) = cell.get("cell_data").and_then(Value::as_array) {
                for card in inner {
                    if let Some(videos) = card.get("video_data").and_then(Value::as_array) {
                        for v in videos {
                            if v.is_object() {
                                rows.push(v);
                            }
                        }
                    }
                }
            }
        }
    }
    let items = parse_video_rows(&rows, "短剧");
    if items.is_empty() {
        return Err("hg_recommend: 推荐未返回可播放的剧集".into());
    }
    Ok(ParsedFeedBatch {
        items,
        session_id,
        has_more: true,
    })
}

fn parse_cell_response(root: &Value) -> Result<ParsedFeedBatch, String> {
    let data = root
        .get("data")
        .filter(|v| v.is_object())
        .ok_or_else(|| "hg_recommend: 推荐续刷数据缺失".to_string())?;
    let view = data
        .get("cell_view")
        .filter(|v| v.is_object())
        .ok_or_else(|| "hg_recommend: 推荐续刷单元缺失".to_string())?;
    let session_id = val_str(data, "session_id");
    let mut rows: Vec<&Value> = Vec::new();
    if let Some(inner) = view.get("cell_data").and_then(Value::as_array) {
        for card in inner {
            if let Some(videos) = card.get("video_data").and_then(Value::as_array) {
                for v in videos {
                    if v.is_object() {
                        rows.push(v);
                    }
                }
            }
        }
    } else if let Some(videos) = view.get("video_data").and_then(Value::as_array) {
        for v in videos {
            if v.is_object() {
                rows.push(v);
            }
        }
    }
    let items = parse_video_rows(&rows, "短剧");
    if items.is_empty() {
        return Err("hg_recommend: 推荐续刷未返回新剧集".into());
    }
    Ok(ParsedFeedBatch {
        items,
        session_id,
        has_more: true,
    })
}

fn parse_category_response(root: &Value, is_comic: bool) -> Result<ParsedFeedBatch, String> {
    let data = root
        .get("data")
        .filter(|v| v.is_object())
        .ok_or_else(|| "hg_recommend: 分类推荐数据缺失".to_string())?;
    let session_id = val_str(data, "session_id");
    let has_more = data
        .get("has_more")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let videos = data
        .get("video_data")
        .and_then(Value::as_array)
        .ok_or_else(|| "hg_recommend: 分类推荐列表缺失".to_string())?;
    let rows: Vec<&Value> = videos.iter().filter(|v| v.is_object()).collect();
    let items = parse_video_rows(&rows, if is_comic { "漫剧" } else { "真人短剧" });
    if items.is_empty() {
        return Err("hg_recommend: 分类推荐未返回剧集".into());
    }
    Ok(ParsedFeedBatch {
        items,
        session_id,
        has_more,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_tab_cell_flow_and_continuation_payloads() {
        let tab_json = json!({
            "code": 0,
            "data": {
                "tab_item": [
                    {
                        "tab_type": "16",
                        "session_id": "sess-abc",
                        "bottom_unlimited": true,
                        "client_template": 7,
                        "bookstore_id": "10086",
                        "version_tag": "v-tag-1",
                        "cell_data": [
                            {
                                "cell_id_str": "778899",
                                "cell_data": [
                                    {
                                        "video_data": [
                                            {
                                                "video_detail": {
                                                    "series_id": "7710001",
                                                    "series_title": "天命神婿",
                                                    "series_intro": "逆袭高燃短剧",
                                                    "episode_cnt": 88,
                                                    "series_cover": "https://p3-reading-sign.fqnovelpic.com/novel-pic/abcdef1234567890~tplv-noop.heic?x-signature=abc",
                                                    "tags": ["都市", "逆袭"]
                                                }
                                            }
                                        ]
                                    }
                                ]
                            }
                        ]
                    }
                ]
            }
        });
        let flow = extract_cell_flow(&tab_json).expect("should detect unlimited cell flow");
        assert_eq!(flow.cell_id, "778899");
        assert_eq!(flow.plan_id, "10086");
        assert_eq!(flow.version_tag, "v-tag-1");

        let batch = parse_tab_response(&tab_json).unwrap();
        assert_eq!(batch.session_id, "sess-abc");
        assert_eq!(batch.items.len(), 1);
        assert_eq!(batch.items[0].id, "7710001");
        assert_eq!(batch.items[0].genre, "都市");
        assert_eq!(batch.items[0].episode_count, 88);
        assert_eq!(
            batch.items[0].cover_url.as_deref(),
            Some("https://p3-novel.byteimg.com/novel-pic/abcdef1234567890~tplv-shrink:640:0.image")
        );

        let cell_json = json!({
            "code": 0,
            "data": {
                "session_id": "sess-abc",
                "next_offset": 12,
                "cell_view": {
                    "cell_data": [
                        {
                            "video_data": [
                                {
                                    "series_id": "7710002",
                                    "series_title": "绝世医妃",
                                    "episode_cnt": 72
                                }
                            ]
                        }
                    ]
                }
            }
        });
        let cell_batch = parse_cell_response(&cell_json).unwrap();
        assert_eq!(cell_batch.items.len(), 1);
        assert_eq!(cell_batch.items[0].id, "7710002");
    }

    #[test]
    fn seen_ring_bounds_capacity_and_emits_filter_ids() {
        let mut state = RecommendState::load(None, None);
        let ids: Vec<String> = (1..=600).map(|i| format!("{}", 7000000 + i)).collect();
        state.remember(&ids);
        assert_eq!(state.seen_order.len(), MAX_SEEN_IDS);
        assert_eq!(state.seen_set.len(), MAX_SEEN_IDS);
        assert!(!state.seen_set.contains("7000001"));
        assert!(state.seen_set.contains("7000600"));
        let filter_str = state.recent_filter_ids();
        let filters: Vec<&str> = filter_str.split(',').collect();
        assert_eq!(filters.len(), MAX_FILTER_IDS_SENT);
    }

    #[test]
    #[ignore = "live network check against official HongGuo App recommend & category feed endpoints"]
    fn live_probe_official_recommend_feed() {
        let engine =
            RecommendFeedEngine::with_paths(Arc::new(PlaybackDeviceSession::default()), None, None);
        for channel in [
            RecommendChannel::Recommend,
            RecommendChannel::Real,
            RecommendChannel::Comic,
        ] {
            let p1 = engine
                .next_page(channel, false, None)
                .unwrap_or_else(|e| panic!("channel {:?} page 1 failed: {e}", channel));
            let p2 = engine
                .next_page(channel, false, None)
                .unwrap_or_else(|e| panic!("channel {:?} page 2 failed: {e}", channel));
            let ids1: HashSet<&str> = p1.items.iter().map(|i| i.id.as_str()).collect();
            let overlap = p2
                .items
                .iter()
                .filter(|i| ids1.contains(i.id.as_str()))
                .count();
            println!(
                "CHANNEL {:?}: p1={} ({:?}), p2={} ({:?}), overlap={}",
                channel,
                p1.items.len(),
                p1.items
                    .iter()
                    .take(3)
                    .map(|i| i.title.as_str())
                    .collect::<Vec<_>>(),
                p2.items.len(),
                p2.items
                    .iter()
                    .take(3)
                    .map(|i| i.title.as_str())
                    .collect::<Vec<_>>(),
                overlap
            );
            assert!(!p1.items.is_empty());
            assert!(!p2.items.is_empty());
            assert_eq!(overlap, 0, "page 2 must contain fresh unseen dramas");
        }
    }
}
