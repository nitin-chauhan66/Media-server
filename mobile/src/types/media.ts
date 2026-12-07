export type MediaKind = 'photo' | 'video';

export interface MediaItem {
  id: string;
  sha256: string;
  filename: string;
  relative_path: string;
  mime_type: string;
  kind: MediaKind;
  size_bytes: number;
  width: number | null;
  height: number | null;
  duration_secs: number | null;
  taken_at: string;
  created_at: string;
  updated_at?: string;
  camera_make: string | null;
  camera_model: string | null;
  lens: string | null;
  iso: number | null;
  aperture: string | null;
  shutter_speed: string | null;
  focal_length: string | null;
  gps_lat: number | null;
  gps_lon: number | null;
  has_thumb: boolean;
  is_favorite: boolean;
  is_trashed: boolean;
  caption: string | null;
  owner_id?: string;
}

export interface Album {
  id: string;
  name: string;
  description: string | null;
  cover_media_id: string | null;
  item_count: number;
  created_at: string;
  is_shared?: boolean;
  owner_username?: string;
}

export interface UserInfo {
  id: string;
  username: string;
  display_name: string | null;
  is_admin: boolean;
  created_at: string;
  quota_bytes?: number | null;
}

export interface InviteInfo {
  id: string;
  is_admin: boolean;
  quota_bytes?: number | null;
  expires_at: string;
  created_at: string;
}

export interface AlbumShareInfo {
  user_id: string;
  username: string;
  display_name: string | null;
  role: string;
  created_at: string;
}

export interface ShareLinkInfo {
  id: string;
  token: string;
  expires_at: string | null;
  created_at: string;
}

export interface AccountProfile {
  id: string;
  serverUrl: string;
  user: UserInfo;
}

export interface AuthStatusResponse {
  authenticated: boolean;
  needs_setup: boolean;
  allow_registration?: boolean;
  user: UserInfo | null;
}

export interface AuthTokenResponse {
  token: string;
  user: UserInfo;
}

export interface PagedMediaResponse {
  items: MediaItem[];
  total: number;
  limit: number;
  offset: number;
}

export interface MediaSyncResponse {
  items: MediaItem[];
  deleted_ids: string[];
  server_time: string;
  total: number;
  has_more: boolean;
}

export interface TimelineBucket {
  date: string;
  count: number;
}

export interface LibraryStats {
  total_items: number;
  total_photos: number;
  total_videos: number;
  total_favorites: number;
  total_trashed: number;
  total_albums: number;
  total_size_bytes: number;
}

export interface SystemSpecs {
  device: {
    cpu_brand: string;
    cpu_cores: number;
    total_ram_mb: number;
    disk_available_gb: number;
    ffmpeg_available: boolean;
    tuning: {
      tier: string;
      async_workers: number;
      blocking_workers: number;
      thumb_concurrency: number;
      sqlite_cache_kb: number;
      stream_chunk_bytes: number;
      thumb_max_px: number;
    };
  };
  library: LibraryStats;
  paths: {
    config_file: string | null;
    media_dir: string;
    thumb_dir: string;
    temp_dir: string;
  };
}

export type ThumbSize = 'sm' | 'md' | 'lg';
export type GridDensity = 2 | 3 | 4 | 5;
export type ThemePreference = 'system' | 'light' | 'dark';
export type AppTab = 'photos' | 'device' | 'albums' | 'search';

export interface BackupSettings {
  enabled: boolean;
  wifiOnly: boolean;
  includeVideos: boolean;
  includedAlbumIds: string[] | null;
  lastBackupAt: string | null;
  lastUploadedCount: number;
  lastSkippedCount: number;
}

export interface BackupProgress {
  running: boolean;
  phase: 'idle' | 'scanning' | 'hashing' | 'uploading' | 'done' | 'paused' | 'error';
  message: string;
  processed: number;
  total: number;
  uploaded: number;
  skipped: number;
  hasMore?: boolean;
  currentFile?: string;
  pendingCount?: number;
  failedCount?: number;
  doneCount?: number;
}
