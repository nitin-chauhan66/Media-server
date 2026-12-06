import { Image } from 'expo-image';
import * as ImagePicker from 'expo-image-picker';
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, type AppStateStatus, useColorScheme } from 'react-native';
import { ApiError, LuminaClient, normalizeServerUrl } from '../api/client';
import {
  cancelBackupCycle,
  runBackupCycle,
  subscribeToMediaLibraryChanges,
  syncBackgroundBackupRegistration,
} from '../services/backup';
import { compareMediaDesc, mergeSortedMediaDesc } from '../services/backupCore';
import { clearBackupDb, getQueueStats, markAssetDoneFromManualUpload } from '../storage/backupDb';
import {
  clearSessionCaches,
  DEFAULT_BACKUP_SETTINGS,
  getAuthToken,
  getBackupSettings,
  getCachedAlbums,
  getCachedMedia,
  getCachedUser,
  getGridDensity,
  getProfileToken,
  getSavedAccounts,
  getServerUrl,
  getSyncCursor,
  getThemePreference,
  isMediaCacheTruncated,
  removeAccountProfile,
  saveAccountProfile,
  setAuthToken,
  setBackupSettings,
  setCachedAlbums,
  setCachedMedia,
  setCachedUser,
  setGridDensity,
  setServerUrl,
  setSyncCursor,
  setThemePreference,
} from '../storage/store';
import { DARK_COLORS, LIGHT_COLORS, type LuminaColors } from '../theme/tokens';
import type {
  AccountProfile,
  Album,
  BackupProgress,
  BackupSettings,
  GridDensity,
  MediaItem,
  SystemSpecs,
  ThemePreference,
  TimelineBucket,
  UserInfo,
} from '../types/media';

export interface UploadStatus {
  active: boolean;
  completed: number;
  total: number;
  currentFraction: number;
  currentName?: string;
}

export interface ThemeContextValue {
  colors: LuminaColors;
  themePref: ThemePreference;
  setThemePref: (pref: ThemePreference) => Promise<void>;
}

export interface AppAuthContextValue {
  ready: boolean;
  serverUrl: string | null;
  user: UserInfo | null;
  client: LuminaClient;
  savedAccounts: AccountProfile[];
}

export interface LibraryContextValue {
  gridColumns: GridDensity;
  setGridColumns: (cols: GridDensity) => Promise<void>;
  allMedia: MediaItem[];
  activeMedia: MediaItem[];
  favoriteMedia: MediaItem[];
  videoMedia: MediaItem[];
  trashedMedia: MediaItem[];
  buckets: TimelineBucket[];
  albums: Album[];
}

export interface TransferStatusContextValue {
  systemSpecs: SystemSpecs | null;
  syncing: boolean;
  syncError: string | null;
  uploadStatus: UploadStatus;
  backupSettings: BackupSettings;
  isBackupRunning: boolean;
}

export interface AppActionsContextValue {
  connectAndSignIn: (params: {
    serverUrl: string;
    token: string;
    user: UserInfo;
  }) => Promise<void>;
  updateServerUrl: (rawUrl: string) => Promise<'connected' | 'needs_auth'>;
  signOut: () => Promise<void>;
  switchAccount: (profileId: string) => Promise<void>;
  removeSavedAccount: (profileId: string) => Promise<void>;
  refreshLibrary: (fullResync?: boolean) => Promise<void>;
  refreshSpecs: () => Promise<void>;
  toggleFavorite: (item: MediaItem) => Promise<void>;
  batchFavorite: (ids: string[], favorite: boolean) => Promise<void>;
  batchTrash: (ids: string[], trashed: boolean) => Promise<void>;
  deleteMediaPermanently: (id: string) => Promise<void>;
  emptyTrash: () => Promise<number>;
  updateCaption: (id: string, caption: string) => Promise<MediaItem | null>;
  createAlbum: (name: string, description?: string) => Promise<Album>;
  renameAlbum: (id: string, name: string) => Promise<Album>;
  deleteAlbum: (id: string) => Promise<void>;
  addItemsToAlbum: (albumId: string, mediaIds: string[]) => Promise<number>;
  removeItemFromAlbum: (albumId: string, mediaId: string) => Promise<void>;
  pickAndUploadMedia: () => Promise<{ uploaded: number; failed: number }>;
  updateBackupSettings: (patch: Partial<BackupSettings>) => Promise<void>;
  triggerBackup: (forceManual?: boolean) => Promise<BackupProgress>;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);
const AppAuthContext = createContext<AppAuthContextValue | null>(null);
const LibraryContext = createContext<LibraryContextValue | null>(null);
const TransferStatusContext = createContext<TransferStatusContextValue | null>(null);
const BackupProgressContext = createContext<BackupProgress | null>(null);
const AppActionsContext = createContext<AppActionsContextValue | null>(null);

function sortMediaDesc(items: MediaItem[]): MediaItem[] {
  return [...items].sort(compareMediaDesc);
}

function mergeDeltaMedia(existing: MediaItem[], incoming: MediaItem[], deletedIds: string[]): MediaItem[] {
  return mergeSortedMediaDesc(existing, incoming, deletedIds);
}

export const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const systemScheme = useColorScheme();
  const [ready, setReady] = useState(false);
  const [serverUrlState, setServerUrlState] = useState<string | null>(null);
  const [user, setUser] = useState<UserInfo | null>(null);
  const [savedAccounts, setSavedAccounts] = useState<AccountProfile[]>([]);
  const [themePref, setThemePrefState] = useState<ThemePreference>('system');
  const [gridColumns, setGridColumnsState] = useState<GridDensity>(3);

  const [allMedia, setAllMedia] = useState<MediaItem[]>([]);
  const [buckets, setBuckets] = useState<TimelineBucket[]>([]);
  const [albums, setAlbums] = useState<Album[]>([]);
  const [systemSpecs, setSystemSpecs] = useState<SystemSpecs | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);

  const [uploadStatus, setUploadStatus] = useState<UploadStatus>({
    active: false,
    completed: 0,
    total: 0,
    currentFraction: 0,
  });
  const [backupSettings, setBackupSettingsState] = useState<BackupSettings>(DEFAULT_BACKUP_SETTINGS);
  const [backupProgress, setBackupProgress] = useState<BackupProgress>({
    running: false,
    phase: 'idle',
    message: 'Idle',
    processed: 0,
    total: 0,
    uploaded: 0,
    skipped: 0,
  });

  const [client] = useState(() => new LuminaClient(''));
  const clientRef = useRef(client);
  const syncInFlightRef = useRef(false);
  const allMediaRef = useRef<MediaItem[]>([]);
  const backupSettingsRef = useRef<BackupSettings>(DEFAULT_BACKUP_SETTINGS);

  useEffect(() => {
    allMediaRef.current = allMedia;
  }, [allMedia]);
  useEffect(() => {
    backupSettingsRef.current = backupSettings;
  }, [backupSettings]);

  const commitMedia = useCallback((next: MediaItem[], persist = true) => {
    allMediaRef.current = next;
    setAllMedia(next);
    if (persist) {
      setCachedMedia(next).catch(() => {});
    }
  }, []);

  const runBackup = useCallback(
    async (forceManual = false, quickScanOnly = false) => {
      const pendingItems: MediaItem[] = [];
      let flushTimer: ReturnType<typeof setTimeout> | null = null;

      const flushUploadedItems = () => {
        if (flushTimer) {
          clearTimeout(flushTimer);
          flushTimer = null;
        }
        if (pendingItems.length === 0) return;
        const batch = pendingItems.splice(0, pendingItems.length);
        const next = mergeDeltaMedia(allMediaRef.current, batch, []);
        commitMedia(next, false);
        setCachedMedia(next).catch(() => {});
      };

      try {
        const res = await runBackupCycle({
          forceManual,
          drainRemaining: true,
          quickScanOnly,
          onProgress: setBackupProgress,
          onItemUploaded: (item) => {
            pendingItems.push(item);
            if (!flushTimer) {
              flushTimer = setTimeout(flushUploadedItems, 1500);
            }
          },
        });
        flushUploadedItems();
        const latest = await getBackupSettings();
        backupSettingsRef.current = latest;
        setBackupSettingsState(latest);
        setBackupProgress(res);
        return res;
      } catch (err) {
        flushUploadedItems();
        const progress: BackupProgress = {
          running: false,
          phase: 'error',
          message: err instanceof Error ? err.message : 'Backup failed',
          processed: 0,
          total: 0,
          uploaded: 0,
          skipped: 0,
        };
        setBackupProgress(progress);
        return progress;
      }
    },
    [commitMedia],
  );

  const colors = useMemo(() => {
    const useDark =
      themePref === 'dark' || (themePref === 'system' && systemScheme === 'dark');
    return useDark ? DARK_COLORS : LIGHT_COLORS;
  }, [themePref, systemScheme]);

  // Single-pass derivation of all media collections
  const { activeMedia, favoriteMedia, videoMedia, trashedMedia } = useMemo(() => {
    const active: MediaItem[] = [];
    const favorites: MediaItem[] = [];
    const videos: MediaItem[] = [];
    const trashed: MediaItem[] = [];
    for (let i = 0; i < allMedia.length; i++) {
      const m = allMedia[i];
      if (m.is_trashed) {
        trashed.push(m);
      } else {
        active.push(m);
        if (m.is_favorite) favorites.push(m);
        if (m.kind === 'video') videos.push(m);
      }
    }
    return {
      activeMedia: active,
      favoriteMedia: favorites,
      videoMedia: videos,
      trashedMedia: trashed,
    };
  }, [allMedia]);

  const signOut = useCallback(async () => {
    await cancelBackupCycle();
    await clientRef.current.logout();
    clientRef.current.setToken(null);
    await clearSessionCaches();
    await clearBackupDb().catch(() => {});
    await Image.clearDiskCache().catch(() => {});
    await Image.clearMemoryCache().catch(() => {});
    await syncBackgroundBackupRegistration(false);
    setBackupSettingsState(DEFAULT_BACKUP_SETTINGS);
    setUser(null);
    allMediaRef.current = [];
    setAllMedia([]);
    setAlbums([]);
    setBuckets([]);
    setSystemSpecs(null);
    setSyncError(null);
  }, []);

  const refreshLibrary = useCallback(
    async (fullResync = false) => {
      if (!clientRef.current.getBaseUrl() || !clientRef.current.getToken()) return;
      if (syncInFlightRef.current) return;
      syncInFlightRef.current = true;
      setSyncing(true);
      setSyncError(null);

      try {
        const storedCursor = fullResync ? null : await getSyncCursor();
        let nextCursor: string | null = storedCursor;
        let currentItems = fullResync ? [] : allMediaRef.current;

        if (!storedCursor || currentItems.length === 0) {
          const collected: MediaItem[] = [];
          let offset = 0;
          let hasMore = true;
          let serverTime = new Date().toISOString();

          while (hasMore) {
            const page = await clientRef.current.syncMedia({
              limit: 250,
              offset,
            });
            collected.push(...page.items);
            serverTime = page.server_time;
            hasMore = page.has_more;
            offset += page.items.length;
            if (page.items.length === 0) break;
          }

          currentItems = sortMediaDesc(collected);
          nextCursor = serverTime;
        } else {
          const changed: MediaItem[] = [];
          const deleted: string[] = [];
          let offset = 0;
          let hasMore = true;
          let serverTime = storedCursor;

          while (hasMore) {
            const page = await clientRef.current.syncMedia({
              updatedAfter: storedCursor,
              limit: 250,
              offset,
            });
            changed.push(...page.items);
            if (offset === 0) deleted.push(...page.deleted_ids);
            serverTime = page.server_time;
            hasMore = page.has_more;
            offset += page.items.length;
            if (page.items.length === 0) break;
          }

          if (changed.length > 0 || deleted.length > 0) {
            currentItems = mergeDeltaMedia(currentItems, changed, deleted);
          }
          nextCursor = serverTime;
        }

        const [albumList, bucketList] = await Promise.all([
          clientRef.current.listAlbums(),
          clientRef.current.getTimelineBuckets({ trashed: false }),
        ]);

        allMediaRef.current = currentItems;
        setAllMedia(currentItems);
        setAlbums(albumList);
        setBuckets(bucketList);
        await Promise.all([
          setCachedMedia(currentItems),
          setCachedAlbums(albumList),
          setSyncCursor(nextCursor),
        ]);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          await signOut();
          return;
        }
        setSyncError(err instanceof Error ? err.message : 'Sync failed');
      } finally {
        syncInFlightRef.current = false;
        setSyncing(false);
      }
    },
    [signOut],
  );

  const refreshSpecs = useCallback(async () => {
    if (!clientRef.current.getToken()) return;
    try {
      const specs = await clientRef.current.getSystemSpecs();
      setSystemSpecs(specs);
    } catch {
      // Optional
    }
  }, []);

  // Bootstrap from SecureStore + AsyncStorage for instant cold-start
  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        const [savedUrl, token, cachedUser, pref, cols, cachedMedia, cacheTruncated, cachedAlbums, bSettings] =
          await Promise.all([
            getServerUrl().catch(() => null),
            getAuthToken().catch(() => null),
            getCachedUser().catch(() => null),
            getThemePreference().catch(() => 'system' as ThemePreference),
            getGridDensity().catch(() => 3 as GridDensity),
            getCachedMedia().catch(() => [] as MediaItem[]),
            isMediaCacheTruncated().catch(() => false),
            getCachedAlbums().catch(() => [] as Album[]),
            getBackupSettings().catch(() => DEFAULT_BACKUP_SETTINGS),
          ]);

        if (!mounted) return;
        setThemePrefState(pref);
        setGridColumnsState(cols);
        backupSettingsRef.current = bSettings;
        setBackupSettingsState(bSettings);

        if (savedUrl) {
          const norm = normalizeServerUrl(savedUrl);
          if (norm) {
            clientRef.current.setBaseUrl(norm);
            setServerUrlState(norm);
          }
        }

        if (savedUrl && token && cachedUser) {
          clientRef.current.setToken(token);
          setUser(cachedUser);
          if (cachedMedia.length > 0) {
            allMediaRef.current = cachedMedia;
            setAllMedia(cachedMedia);
          }
          if (cachedAlbums.length > 0) setAlbums(cachedAlbums);
          setReady(true);

          try {
            const freshUser = await clientRef.current.me();
            if (!mounted) return;
            setUser(freshUser);
            await setCachedUser(freshUser);
            await refreshLibrary(cacheTruncated);
            if (bSettings.enabled) {
              const stats = await getQueueStats().catch(() => null);
              if (stats && mounted) {
                setBackupProgress((prev) =>
                  prev.running
                    ? prev
                    : {
                        ...prev,
                        pendingCount: stats.pending,
                        failedCount: stats.failedPermanent,
                        doneCount: stats.done,
                      },
                );
              }
            }
            await syncBackgroundBackupRegistration(bSettings.enabled);
            if (bSettings.enabled) await runBackup(false);
          } catch (err) {
            if (err instanceof ApiError && err.status === 401) {
              await signOut();
            }
          }
        }
      } finally {
        if (mounted) {
          setReady(true);
        }
      }
    })();

    return () => {
      mounted = false;
    };
  }, [refreshLibrary, runBackup, signOut]);

  // Foreground delta sync & optional backup on app resume
  useEffect(() => {
    const sub = AppState.addEventListener('change', (nextState: AppStateStatus) => {
      if (nextState === 'active' && user && clientRef.current.getToken()) {
        refreshLibrary(false);
        if (backupSettings.enabled) {
          setTimeout(() => {
            void runBackup(false);
          }, 400);
        }
      }
    });
    return () => sub.remove();
  }, [user, backupSettings.enabled, refreshLibrary, runBackup]);

  // Trigger quick incremental backup when new media arrives on device
  useEffect(() => {
    if (!user || !backupSettings.enabled) return;
    return subscribeToMediaLibraryChanges(() => {
      void runBackup(false, true);
    });
  }, [user, backupSettings.enabled, runBackup]);

  useEffect(() => {
    getSavedAccounts().then(setSavedAccounts).catch(() => {});
  }, []);

  const connectAndSignIn = useCallback(
    async ({
      serverUrl,
      token,
      user: nextUser,
    }: {
      serverUrl: string;
      token: string;
      user: UserInfo;
    }) => {
      const norm = normalizeServerUrl(serverUrl);
      if (!norm) {
        throw new Error('Invalid server URL');
      }
      clientRef.current.setBaseUrl(norm);
      clientRef.current.setToken(token);
      setServerUrlState(norm);
      setUser(nextUser);
      allMediaRef.current = [];
      setAllMedia([]);
      setAlbums([]);
      setBuckets([]);
      setSystemSpecs(null);
      const profile: AccountProfile = {
        id: `${norm}::${nextUser.id}`,
        serverUrl: norm,
        user: nextUser,
      };
      const [, , , , nextProfiles] = await Promise.all([
        setServerUrl(norm),
        setAuthToken(token),
        setCachedUser(nextUser),
        setSyncCursor(null),
        saveAccountProfile(profile, token),
      ]);
      setSavedAccounts(nextProfiles);
      await refreshLibrary(true);
      const bSettings = await getBackupSettings();
      await syncBackgroundBackupRegistration(bSettings.enabled);
      if (bSettings.enabled) await runBackup(false);
    },
    [refreshLibrary, runBackup],
  );

  const switchAccount = useCallback(
    async (profileId: string) => {
      const target = savedAccounts.find((p) => p.id === profileId);
      if (!target) {
        throw new Error('Saved account not found');
      }
      const token = await getProfileToken(profileId);
      if (!token) {
        throw new Error('Saved session expired. Please sign in again.');
      }
      const probe = new LuminaClient(target.serverUrl, token);
      const freshUser = await probe.me();
      await cancelBackupCycle();
      await clearSessionCaches();
      await clearBackupDb().catch(() => {});
      await Image.clearDiskCache().catch(() => {});
      await Image.clearMemoryCache().catch(() => {});
      setBackupSettingsState(DEFAULT_BACKUP_SETTINGS);
      await connectAndSignIn({
        serverUrl: target.serverUrl,
        token,
        user: freshUser,
      });
    },
    [savedAccounts, connectAndSignIn],
  );

  const removeSavedAccount = useCallback(async (profileId: string) => {
    const next = await removeAccountProfile(profileId);
    setSavedAccounts(next);
  }, []);

  const updateServerUrl = useCallback(
    async (rawUrl: string): Promise<'connected' | 'needs_auth'> => {
      const norm = normalizeServerUrl(rawUrl);
      if (!norm) {
        throw new Error('Enter a valid server URL (e.g. http://192.168.1.50:8181)');
      }

      const token = clientRef.current.getToken();
      const probe = new LuminaClient(norm, token);
      await probe.health();

      if (token) {
        try {
          const freshUser = await probe.me();
          clientRef.current.setBaseUrl(norm);
          setServerUrlState(norm);
          setUser(freshUser);
          await Promise.all([setServerUrl(norm), setCachedUser(freshUser)]);
          await refreshLibrary(false);
          return 'connected';
        } catch (err) {
          if (!(err instanceof ApiError && err.status === 401)) {
            throw err;
          }
        }
      }

      // Different server or expired token: switch to AuthScreen prefilled with new URL
      clientRef.current.setBaseUrl(norm);
      clientRef.current.setToken(null);
      await clearSessionCaches();
      await syncBackgroundBackupRegistration(false);
      await setServerUrl(norm);
      setServerUrlState(norm);
      setUser(null);
      allMediaRef.current = [];
      setAllMedia([]);
      setAlbums([]);
      setBuckets([]);
      setSystemSpecs(null);
      setSyncError(null);
      return 'needs_auth';
    },
    [refreshLibrary],
  );

  const setThemePref = useCallback(async (pref: ThemePreference) => {
    setThemePrefState(pref);
    await setThemePreference(pref);
  }, []);

  const setGridColumns = useCallback(async (cols: GridDensity) => {
    setGridColumnsState(cols);
    await setGridDensity(cols);
  }, []);

  const toggleFavorite = useCallback(
    async (item: MediaItem) => {
      const nextFav = !item.is_favorite;
      const optimistic = allMediaRef.current.map((m) =>
        m.id === item.id ? { ...m, is_favorite: nextFav } : m,
      );
      commitMedia(optimistic, false);
      try {
        const updated = await clientRef.current.updateMedia(item.id, { is_favorite: nextFav });
        const committed = allMediaRef.current.map((m) => (m.id === item.id ? updated : m));
        commitMedia(committed);
      } catch {
        const reverted = allMediaRef.current.map((m) =>
          m.id === item.id ? { ...m, is_favorite: item.is_favorite } : m,
        );
        commitMedia(reverted, false);
      }
    },
    [commitMedia],
  );

  const batchFavorite = useCallback(
    async (ids: string[], favorite: boolean) => {
      if (ids.length === 0) return;
      const idSet = new Set(ids);
      const previous = allMediaRef.current;
      const next = previous.map((m) =>
        idSet.has(m.id) ? { ...m, is_favorite: favorite } : m,
      );
      commitMedia(next, false);
      try {
        await clientRef.current.batchUpdateMedia(ids, { is_favorite: favorite });
        await setCachedMedia(next);
      } catch (err) {
        commitMedia(previous, false);
        throw err;
      }
    },
    [commitMedia],
  );

  const batchTrash = useCallback(
    async (ids: string[], trashed: boolean) => {
      if (ids.length === 0) return;
      const idSet = new Set(ids);
      const previous = allMediaRef.current;
      const next = previous.map((m) =>
        idSet.has(m.id) ? { ...m, is_trashed: trashed } : m,
      );
      commitMedia(next, false);
      try {
        await clientRef.current.batchUpdateMedia(ids, { is_trashed: trashed });
        await setCachedMedia(next);
      } catch (err) {
        commitMedia(previous, false);
        throw err;
      }
    },
    [commitMedia],
  );

  const deleteMediaPermanently = useCallback(
    async (id: string) => {
      await clientRef.current.deleteMedia(id);
      const next = allMediaRef.current.filter((m) => m.id !== id);
      commitMedia(next, false);
      await setCachedMedia(next);
    },
    [commitMedia],
  );

  const emptyTrash = useCallback(async () => {
    const res = await clientRef.current.emptyTrash();
    const next = allMediaRef.current.filter((m) => !m.is_trashed);
    commitMedia(next, false);
    await setCachedMedia(next);
    return res.deleted_count;
  }, [commitMedia]);

  const updateCaption = useCallback(
    async (id: string, caption: string) => {
      try {
        const updated = await clientRef.current.updateMedia(id, { caption });
        const next = allMediaRef.current.map((m) => (m.id === id ? updated : m));
        commitMedia(next);
        return updated;
      } catch {
        return null;
      }
    },
    [commitMedia],
  );

  const createAlbum = useCallback(async (name: string, description?: string) => {
    const created = await clientRef.current.createAlbum(name, description);
    setAlbums((prev) => [created, ...prev]);
    return created;
  }, []);

  const renameAlbum = useCallback(async (id: string, name: string) => {
    const updated = await clientRef.current.updateAlbum(id, { name });
    setAlbums((prev) => prev.map((a) => (a.id === id ? updated : a)));
    return updated;
  }, []);

  const deleteAlbum = useCallback(async (id: string) => {
    await clientRef.current.deleteAlbum(id);
    setAlbums((prev) => prev.filter((a) => a.id !== id));
  }, []);

  const addItemsToAlbum = useCallback(async (albumId: string, mediaIds: string[]) => {
    const res = await clientRef.current.addAlbumItems(albumId, mediaIds);
    const refreshed = await clientRef.current.listAlbums();
    setAlbums(refreshed);
    return res.added;
  }, []);

  const removeItemFromAlbum = useCallback(async (albumId: string, mediaId: string) => {
    await clientRef.current.removeAlbumItem(albumId, mediaId);
    const refreshed = await clientRef.current.listAlbums();
    setAlbums(refreshed);
  }, []);

  const pickAndUploadMedia = useCallback(async () => {
    const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!perm.granted) {
      throw new Error('Media library permission is required to upload photos and videos.');
    }

    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images', 'videos'],
      allowsMultipleSelection: true,
      quality: 1,
    });

    if (result.canceled || result.assets.length === 0) {
      return { uploaded: 0, failed: 0 };
    }

    const assets = result.assets;
    setUploadStatus({
      active: true,
      completed: 0,
      total: assets.length,
      currentFraction: 0,
      currentName: assets[0].fileName || 'media',
    });

    let uploaded = 0;
    let failed = 0;
    let ledgerError: unknown = null;
    const newItems: MediaItem[] = [];

    for (let i = 0; i < assets.length; i++) {
      const asset = assets[i];
      setUploadStatus({
        active: true,
        completed: i,
        total: assets.length,
        currentFraction: 0,
        currentName: asset.fileName || `item ${i + 1}`,
      });
      try {
        const item = await clientRef.current.uploadFile(
          asset.uri,
          asset.mimeType ?? undefined,
          (fraction) => {
            setUploadStatus((prev) => ({
              ...prev,
              currentFraction: fraction,
            }));
          },
        );
        newItems.push(item);
        uploaded += 1;
        if (asset.assetId) {
          try {
            await markAssetDoneFromManualUpload({
              assetId: asset.assetId,
              sha256: item.sha256,
              serverMediaId: item.id,
            });
          } catch (err) {
            ledgerError = err;
          }
        }
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          setUploadStatus({
            active: false,
            completed: i,
            total: assets.length,
            currentFraction: 0,
          });
          await signOut();
          throw new Error('Session expired. Please sign in again.');
        }
        failed += 1;
      }
    }

    if (newItems.length > 0) {
      const next = mergeDeltaMedia(allMediaRef.current, newItems, []);
      commitMedia(next, false);
      await setCachedMedia(next);
    }

    setUploadStatus({
      active: false,
      completed: assets.length,
      total: assets.length,
      currentFraction: 1,
    });

    if (ledgerError) {
      throw new Error(
        `Uploaded ${uploaded} file(s), but could not save local backup status: ${
          ledgerError instanceof Error ? ledgerError.message : 'storage error'
        }`,
      );
    }

    return { uploaded, failed };
  }, [commitMedia, signOut]);

  const triggerBackup = useCallback(
    (forceManual = true) => runBackup(forceManual),
    [runBackup],
  );

  const updateBackupSettings = useCallback(
    async (patch: Partial<BackupSettings>) => {
      const next = { ...backupSettingsRef.current, ...patch };
      backupSettingsRef.current = next;
      setBackupSettingsState(next);
      const cancellation = cancelBackupCycle();
      await setBackupSettings(next);
      if (patch.enabled !== undefined) {
        await syncBackgroundBackupRegistration(next.enabled);
      }
      await cancellation;
      if (next.enabled) {
        await runBackup(false);
      }
    },
    [runBackup],
  );

  const themeValue = useMemo<ThemeContextValue>(
    () => ({ colors, themePref, setThemePref }),
    [colors, themePref, setThemePref],
  );

  const authValue = useMemo<AppAuthContextValue>(
    () => ({ ready, serverUrl: serverUrlState, user, client, savedAccounts }),
    [ready, serverUrlState, user, client, savedAccounts],
  );

  const libraryValue = useMemo<LibraryContextValue>(
    () => ({
      gridColumns,
      setGridColumns,
      allMedia,
      activeMedia,
      favoriteMedia,
      videoMedia,
      trashedMedia,
      buckets,
      albums,
    }),
    [
      gridColumns,
      setGridColumns,
      allMedia,
      activeMedia,
      favoriteMedia,
      videoMedia,
      trashedMedia,
      buckets,
      albums,
    ],
  );

  const transferValue = useMemo<TransferStatusContextValue>(
    () => ({
      systemSpecs,
      syncing,
      syncError,
      uploadStatus,
      backupSettings,
      isBackupRunning: backupProgress.running,
    }),
    [systemSpecs, syncing, syncError, uploadStatus, backupSettings, backupProgress.running],
  );

  const actionsValue = useMemo<AppActionsContextValue>(
    () => ({
      connectAndSignIn,
      updateServerUrl,
      signOut,
      switchAccount,
      removeSavedAccount,
      refreshLibrary,
      refreshSpecs,
      toggleFavorite,
      batchFavorite,
      batchTrash,
      deleteMediaPermanently,
      emptyTrash,
      updateCaption,
      createAlbum,
      renameAlbum,
      deleteAlbum,
      addItemsToAlbum,
      removeItemFromAlbum,
      pickAndUploadMedia,
      updateBackupSettings,
      triggerBackup,
    }),
    [
      connectAndSignIn,
      updateServerUrl,
      signOut,
      switchAccount,
      removeSavedAccount,
      refreshLibrary,
      refreshSpecs,
      toggleFavorite,
      batchFavorite,
      batchTrash,
      deleteMediaPermanently,
      emptyTrash,
      updateCaption,
      createAlbum,
      renameAlbum,
      deleteAlbum,
      addItemsToAlbum,
      removeItemFromAlbum,
      pickAndUploadMedia,
      updateBackupSettings,
      triggerBackup,
    ],
  );

  return (
    <ThemeContext.Provider value={themeValue}>
      <AppAuthContext.Provider value={authValue}>
        <AppActionsContext.Provider value={actionsValue}>
          <LibraryContext.Provider value={libraryValue}>
            <TransferStatusContext.Provider value={transferValue}>
              <BackupProgressContext.Provider value={backupProgress}>
                {children}
              </BackupProgressContext.Provider>
            </TransferStatusContext.Provider>
          </LibraryContext.Provider>
        </AppActionsContext.Provider>
      </AppAuthContext.Provider>
    </ThemeContext.Provider>
  );
};

function requireContext<T>(ctx: T | null, name: string): T {
  if (!ctx) {
    throw new Error(`${name} must be used inside AppProvider`);
  }
  return ctx;
}

export function useTheme(): ThemeContextValue {
  return requireContext(useContext(ThemeContext), 'useTheme');
}

export function useAppAuth(): AppAuthContextValue {
  return requireContext(useContext(AppAuthContext), 'useAppAuth');
}

export function useLibrary(): LibraryContextValue {
  return requireContext(useContext(LibraryContext), 'useLibrary');
}

export function useTransferStatus(): TransferStatusContextValue {
  return requireContext(useContext(TransferStatusContext), 'useTransferStatus');
}

export function useBackupProgress(): BackupProgress {
  return requireContext(useContext(BackupProgressContext), 'useBackupProgress');
}

export function useAppActions(): AppActionsContextValue {
  return requireContext(useContext(AppActionsContext), 'useAppActions');
}

export function useApp() {
  const theme = useTheme();
  const auth = useAppAuth();
  const library = useLibrary();
  const status = useTransferStatus();
  const backupProgress = useBackupProgress();
  const actions = useAppActions();
  return {
    ...theme,
    ...auth,
    ...library,
    ...status,
    backupProgress,
    ...actions,
  };
}
