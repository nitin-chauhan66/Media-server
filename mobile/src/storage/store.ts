import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';
import type {
  AccountProfile,
  Album,
  BackupSettings,
  GridDensity,
  MediaItem,
  ThemePreference,
  UserInfo,
} from '../types/media';

const SECURE_TOKEN_KEY = 'lumina_auth_token_v1';
const KEYS = {
  SERVER_URL: 'lumina_server_url_v1',
  USER_INFO: 'lumina_user_info_v1',
  THEME_PREF: 'lumina_theme_pref_v1',
  GRID_DENSITY: 'lumina_grid_density_v1',
  MEDIA_CACHE: 'lumina_media_cache_v1',
  MEDIA_CACHE_TRUNCATED: 'lumina_media_cache_truncated_v1',
  ALBUMS_CACHE: 'lumina_albums_cache_v1',
  SYNC_CURSOR: 'lumina_sync_cursor_v1',
  BACKUP_SETTINGS: 'lumina_backup_settings_v1',
  BACKUP_LEDGER: 'lumina_backup_ledger_v1',
  ACCOUNT_PROFILES: 'lumina_account_profiles_v1',
};

const MAX_CACHED_MEDIA = 1500;

export const DEFAULT_BACKUP_SETTINGS: BackupSettings = {
  enabled: false,
  wifiOnly: true,
  includeVideos: true,
  includedAlbumIds: null,
  lastBackupAt: null,
  lastUploadedCount: 0,
  lastSkippedCount: 0,
};

export async function getAuthToken(): Promise<string | null> {
  if (Platform.OS === 'web') {
    return AsyncStorage.getItem(SECURE_TOKEN_KEY);
  }
  try {
    return await SecureStore.getItemAsync(SECURE_TOKEN_KEY);
  } catch {
    return null;
  }
}

export async function setAuthToken(token: string | null): Promise<void> {
  if (Platform.OS === 'web') {
    if (token) {
      await AsyncStorage.setItem(SECURE_TOKEN_KEY, token);
    } else {
      await AsyncStorage.removeItem(SECURE_TOKEN_KEY);
    }
    return;
  }
  try {
    if (token) {
      await SecureStore.setItemAsync(SECURE_TOKEN_KEY, token);
    } else {
      await SecureStore.deleteItemAsync(SECURE_TOKEN_KEY);
    }
  } catch {
    // Ignore SecureStore failures if Android Keystore state is unavailable
  }
}

export async function getServerUrl(): Promise<string | null> {
  return AsyncStorage.getItem(KEYS.SERVER_URL);
}

export async function setServerUrl(url: string | null): Promise<void> {
  if (url) {
    await AsyncStorage.setItem(KEYS.SERVER_URL, url);
  } else {
    await AsyncStorage.removeItem(KEYS.SERVER_URL);
  }
}

export async function getCachedUser(): Promise<UserInfo | null> {
  const raw = await AsyncStorage.getItem(KEYS.USER_INFO);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as UserInfo;
  } catch {
    return null;
  }
}

export async function setCachedUser(user: UserInfo | null): Promise<void> {
  if (user) {
    await AsyncStorage.setItem(KEYS.USER_INFO, JSON.stringify(user));
  } else {
    await AsyncStorage.removeItem(KEYS.USER_INFO);
  }
}

export async function getThemePreference(): Promise<ThemePreference> {
  const raw = await AsyncStorage.getItem(KEYS.THEME_PREF);
  if (raw === 'light' || raw === 'dark' || raw === 'system') return raw;
  return 'system';
}

export async function setThemePreference(pref: ThemePreference): Promise<void> {
  await AsyncStorage.setItem(KEYS.THEME_PREF, pref);
}

export async function getGridDensity(): Promise<GridDensity> {
  const raw = await AsyncStorage.getItem(KEYS.GRID_DENSITY);
  const parsed = raw ? Number(raw) : 3;
  if (parsed === 2 || parsed === 3 || parsed === 4 || parsed === 5) return parsed;
  return 3;
}

export async function setGridDensity(cols: GridDensity): Promise<void> {
  await AsyncStorage.setItem(KEYS.GRID_DENSITY, String(cols));
}

export async function getCachedMedia(): Promise<MediaItem[]> {
  const raw = await AsyncStorage.getItem(KEYS.MEDIA_CACHE);
  if (!raw) return [];
  try {
    return JSON.parse(raw) as MediaItem[];
  } catch {
    return [];
  }
}

export async function setCachedMedia(items: MediaItem[]): Promise<void> {
  const truncated = items.length > MAX_CACHED_MEDIA;
  const slice = truncated ? items.slice(0, MAX_CACHED_MEDIA) : items;
  await Promise.all([
    AsyncStorage.setItem(KEYS.MEDIA_CACHE, JSON.stringify(slice)),
    truncated
      ? AsyncStorage.setItem(KEYS.MEDIA_CACHE_TRUNCATED, '1')
      : AsyncStorage.removeItem(KEYS.MEDIA_CACHE_TRUNCATED),
  ]);
}

export async function isMediaCacheTruncated(): Promise<boolean> {
  const flag = await AsyncStorage.getItem(KEYS.MEDIA_CACHE_TRUNCATED);
  return flag === '1';
}

export async function getCachedAlbums(): Promise<Album[]> {
  const raw = await AsyncStorage.getItem(KEYS.ALBUMS_CACHE);
  if (!raw) return [];
  try {
    return JSON.parse(raw) as Album[];
  } catch {
    return [];
  }
}

export async function setCachedAlbums(albums: Album[]): Promise<void> {
  await AsyncStorage.setItem(KEYS.ALBUMS_CACHE, JSON.stringify(albums));
}

export async function getSyncCursor(): Promise<string | null> {
  return AsyncStorage.getItem(KEYS.SYNC_CURSOR);
}

export async function setSyncCursor(cursor: string | null): Promise<void> {
  if (cursor) {
    await AsyncStorage.setItem(KEYS.SYNC_CURSOR, cursor);
  } else {
    await AsyncStorage.removeItem(KEYS.SYNC_CURSOR);
  }
}

export async function getBackupSettings(): Promise<BackupSettings> {
  const raw = await AsyncStorage.getItem(KEYS.BACKUP_SETTINGS);
  if (!raw) return { ...DEFAULT_BACKUP_SETTINGS };
  try {
    return { ...DEFAULT_BACKUP_SETTINGS, ...(JSON.parse(raw) as Partial<BackupSettings>) };
  } catch {
    return { ...DEFAULT_BACKUP_SETTINGS };
  }
}

export async function setBackupSettings(settings: BackupSettings): Promise<void> {
  await AsyncStorage.setItem(KEYS.BACKUP_SETTINGS, JSON.stringify(settings));
}

export interface BackupLedgerEntry {
  sha256: string;
  serverMediaId?: string;
  backedUpAt: string;
}

export async function getBackupLedger(): Promise<Record<string, BackupLedgerEntry>> {
  const raw = await AsyncStorage.getItem(KEYS.BACKUP_LEDGER);
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Record<string, BackupLedgerEntry>;
  } catch {
    return {};
  }
}

export async function setBackupLedger(ledger: Record<string, BackupLedgerEntry>): Promise<void> {
  await AsyncStorage.setItem(KEYS.BACKUP_LEDGER, JSON.stringify(ledger));
}

export async function clearSessionCaches(): Promise<void> {
  await Promise.all([
    setAuthToken(null),
    setCachedUser(null),
    setSyncCursor(null),
    AsyncStorage.removeItem(KEYS.MEDIA_CACHE),
    AsyncStorage.removeItem(KEYS.MEDIA_CACHE_TRUNCATED),
    AsyncStorage.removeItem(KEYS.ALBUMS_CACHE),
    AsyncStorage.removeItem(KEYS.BACKUP_SETTINGS),
    AsyncStorage.removeItem(KEYS.BACKUP_LEDGER),
  ]);
}

function profileTokenKey(profileId: string): string {
  const clean = profileId.replace(/[^a-zA-Z0-9._-]/g, '_');
  return `lumina_profile_token_${clean}`;
}

export async function getSavedAccounts(): Promise<AccountProfile[]> {
  const raw = await AsyncStorage.getItem(KEYS.ACCOUNT_PROFILES);
  if (!raw) return [];
  try {
    return JSON.parse(raw) as AccountProfile[];
  } catch {
    return [];
  }
}

export async function saveAccountProfile(profile: AccountProfile, token: string): Promise<AccountProfile[]> {
  const existing = await getSavedAccounts();
  const next = [profile, ...existing.filter((p) => p.id !== profile.id)];
  await AsyncStorage.setItem(KEYS.ACCOUNT_PROFILES, JSON.stringify(next));
  const key = profileTokenKey(profile.id);
  if (Platform.OS === 'web') {
    await AsyncStorage.setItem(key, token);
  } else {
    try {
      await SecureStore.setItemAsync(key, token);
    } catch {
      // Ignore SecureStore failures
    }
  }
  return next;
}

export async function getProfileToken(profileId: string): Promise<string | null> {
  const key = profileTokenKey(profileId);
  if (Platform.OS === 'web') {
    return AsyncStorage.getItem(key);
  }
  try {
    return await SecureStore.getItemAsync(key);
  } catch {
    return null;
  }
}

export async function removeAccountProfile(profileId: string): Promise<AccountProfile[]> {
  const existing = await getSavedAccounts();
  const next = existing.filter((p) => p.id !== profileId);
  await AsyncStorage.setItem(KEYS.ACCOUNT_PROFILES, JSON.stringify(next));
  const key = profileTokenKey(profileId);
  if (Platform.OS === 'web') {
    await AsyncStorage.removeItem(key);
  } else {
    try {
      await SecureStore.deleteItemAsync(key);
    } catch {
      // Ignore SecureStore failures
    }
  }
  return next;
}
