export interface Series {
  id: string;
  title: string;
  description: string;
  genre: string;
  badge: string;
  artwork: "forest" | "city" | "studio";
  /** Optional validated CDN cover from the opt-in community SDK. */
  coverUrl?: string | null;
  episodeCount: number;
  providerId: string;
}

export interface CatalogProvider {
  id: string;
  name: string;
  supportsSearch: boolean;
  supportsDetail: boolean;
  supportsPlay: boolean;
}

export interface CatalogSearchPage {
  items: Series[];
  total: number;
  nextOffset: number | null;
}

export interface Episode {
  id: string;
  number: number;
  title: string;
  runtimeLabel: string;
  /** Provider says this episode can be selected, not a guarantee of DRM-free playback. */
  playable?: boolean;
}

export interface SeriesDetail {
  series: Series;
  episodes: Episode[];
}

export interface LocalMedia {
  id: number;
  title: string;
  filename: string;
  available: boolean;
  positionSec: number;
  durationSec: number | null;
  lastPlayedMs: number | null;
  completed: boolean;
  favorite: boolean;
}

export interface ProviderEpisodeProgress {
  seriesId: string;
  episodeId: string;
  positionSec: number;
  durationSec: number | null;
  lastPlayedMs: number;
  completed: boolean;
}

export interface RecentCatalogEpisode {
  series: Series;
  episode: Episode;
  progress: ProviderEpisodeProgress;
}

export interface ManifestSubscriptionInfo {
  url: string | null;
  seriesCount: number;
  lastSyncedMs: number | null;
}

export interface WebDavStatus {
  configured: boolean;
  name: string;
  baseUrl: string;
  username: string;
  hasPassword: boolean;
  seriesCount: number;
  episodeCount: number;
  lastSyncedMs: number | null;
}

export interface FavoriteSeries extends Series {
  addedAtMs: number;
}

export interface RankBoardInfo {
  id: string;
  title: string;
  group: "hot" | "featured" | string;
  subtitle: string;
}

export interface RankItem {
  rank: number;
  series: Series;
  primaryMetricText: string;
  scoreText: string;
  favoriteText: string;
  likeText: string;
  statusTags: string[];
  tags: string[];
  reservationOnly: boolean;
}

export interface RankPage {
  boardId: string;
  boardTitle: string;
  updatedText: string;
  pageNum: number;
  totalPages: number;
  boards: RankBoardInfo[];
  items: RankItem[];
}
