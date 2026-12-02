import * as ImagePicker from 'expo-image-picker';
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, type AppStateStatus, useColorScheme } from 'react-native';
import { ApiError, LuminaClient, normalizeServerUrl } from '../api/client';
import { runBackupCycle, syncBackgroundBackupRegistration } from '../services/backup';
import {
  clearSessionCaches,
  DEFAULT_BACKUP_SETTINGS,
  getAuthToken,
  getBackupSettings,
  getCachedAlbums,
  getCachedMedia,
  getCachedUser,
  getGridDensity,
  getServerUrl,
  getSyncCursor,
  getThemePreference,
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

interface UploadStatus {
  active: boolean;
  completed: number;
  total: number;
  currentFraction: number;
  currentName?: string;
}

interface AppContextValue {
  ready: boolean;
  serverUrl: string | null;
  user: UserInfo | null;
  client: LuminaClient;
  colors: LuminaColors;
  themePref: ThemePreference;
  setThemePref: (pref: ThemePreference) => Promise<void>;
  gridColumns: GridDensity;
  setGridColumns: (cols: GridDensity) => Promise<void>;

  allMedia: MediaItem[];
  activeMedia: MediaItem[];
  favoriteMedia: MediaItem[];
  videoMedia: MediaItem[];
  trashedMedia: MediaItem[];
  buckets: TimelineBucket[];
  albums: Album[];
  systemSpecs: SystemSpecs | null;
  syncing: boolean;
  syncError: string | null;

  uploadStatus: UploadStatus;
  backupSettings: BackupSettings;
  backupProgress: BackupProgress;

  connectAndSignIn: (params: {
    serverUrl: string;
    token: string;
    user: UserInfo;
  }) => Promise<void>;
  signOut: () => Promise<void>;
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

const AppContext = createContext<AppContextValue | null>(null);

function sortMediaDesc(items: MediaItem[]): MediaItem[] {
  return [...items].sort((a, b) => {
    const tCmp = (b.taken_at || '').localeCompare(a.taken_at || '');
    if (tCmp !== 0) return tCmp;
    return (b.created_at || '').localeCompare(a.created_at || '');
  });
}

function mergeDeltaMedia(existing: MediaItem[], incoming: MediaItem[], deletedIds: string[]): MediaItem[] {
  const map = new Map<string, MediaItem>();
  for (const item of existing) {
    map.set(item.id, item);
  }
  for (const delId of deletedIds) {
    map.delete(delId);
  }
  for (const item of incoming) {
    map.set(item.id, item);
  }
  return sortMediaDesc(Array.from(map.values()));
}

export const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const systemScheme = useColorScheme();
  const [ready, setReady] = useState(false);
  const [serverUrlState, setServerUrlState] = useState<string | null>(null);
  const [user, setUser] = useState<UserInfo | null>(null);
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

  const clientRef = useRef(new LuminaClient(''));
  const syncInFlightRef = useRef(false);
  const allMediaRef = useRef<MediaItem[]>([]);
  allMediaRef.current = allMedia;

  const colors = useMemo(() => {
    const useDark =
      themePref === 'dark' || (themePref === 'system' && systemScheme === 'dark');
    return useDark ? DARK_COLORS : LIGHT_COLORS;
  }, [themePref, systemScheme]);

  const activeMedia = useMemo(() => allMedia.filter((m) => !m.is_trashed), [allMedia]);
  const favoriteMedia = useMemo(
    () => allMedia.filter((m) => !m.is_trashed && m.is_favorite),
    [allMedia],
  );
  const videoMedia = useMemo(
    () => allMedia.filter((m) => !m.is_trashed && m.kind === 'video'),
    [allMedia],
  );
  const trashedMedia = useMemo(() => allMedia.filter((m) => m.is_trashed), [allMedia]);

  const signOut = useCallback(async () => {
    await clientRef.current.logout();
    clientRef.current.setToken(null);
    await clearSessionCaches();
    await syncBackgroundBackupRegistration(false);
    setUser(null);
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
          // Initial full paginated sync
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
          // Fast delta sync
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
      const [savedUrl, token, cachedUser, pref, cols, cachedMedia, cachedAlbums, bSettings] =
        await Promise.all([
          getServerUrl(),
          getAuthToken(),
          getCachedUser(),
          getThemePreference(),
          getGridDensity(),
          getCachedMedia(),
          getCachedAlbums(),
          getBackupSettings(),
        ]);

      if (!mounted) return;
      setThemePrefState(pref);
      setGridColumnsState(cols);
      setBackupSettingsState(bSettings);

      if (savedUrl) {
        const norm = normalizeServerUrl(savedUrl);
        clientRef.current.setBaseUrl(norm);
        setServerUrlState(norm);
      }

      if (savedUrl && token && cachedUser) {
        clientRef.current.setToken(token);
        setUser(cachedUser);
        if (cachedMedia.length > 0) setAllMedia(cachedMedia);
        if (cachedAlbums.length > 0) setAlbums(cachedAlbums);
        setReady(true);

        // Background verify & delta sync
        try {
          const freshUser = await clientRef.current.me();
          if (!mounted) return;
          setUser(freshUser);
          await setCachedUser(freshUser);
          await refreshLibrary(false);
          await syncBackgroundBackupRegistration(bSettings.enabled);
        } catch (err) {
          if (err instanceof ApiError && err.status === 401) {
            await signOut();
          }
        }
      } else {
        setReady(true);
      }
    })();

    return () => {
      mounted = false;
    };
  }, [refreshLibrary, signOut]);

  // Foreground delta sync & optional backup on app resume
  useEffect(() => {
    const sub = AppState.addEventListener('change', (nextState: AppStateStatus) => {
      if (nextState === 'active' && user && clientRef.current.getToken()) {
        refreshLibrary(false);
        if (backupSettings.enabled) {
          runBackupCycle({
            forceManual: false,
            onProgress: setBackupProgress,
            onItemUploaded: (item) => {
              setAllMedia((prev) => mergeDeltaMedia(prev, [item], []));
            },
          }).then(async () => {
            const latest = await getBackupSettings();
            setBackupSettingsState(latest);
          });
        }
      }
    });
    return () => sub.remove();
  }, [user, backupSettings.enabled, refreshLibrary]);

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
      clientRef.current.setBaseUrl(norm);
      clientRef.current.setToken(token);
      setServerUrlState(norm);
      setUser(nextUser);
      await Promise.all([
        setServerUrl(norm),
        setAuthToken(token),
        setCachedUser(nextUser),
        setSyncCursor(null),
      ]);
      await refreshLibrary(true);
      const bSettings = await getBackupSettings();
      await syncBackgroundBackupRegistration(bSettings.enabled);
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

  const toggleFavorite = useCallback(async (item: MediaItem) => {
    const nextFav = !item.is_favorite;
    setAllMedia((prev) =>
      prev.map((m) => (m.id === item.id ? { ...m, is_favorite: nextFav } : m)),
    );
    try {
      const updated = await clientRef.current.updateMedia(item.id, { is_favorite: nextFav });
      setAllMedia((prev) => prev.map((m) => (m.id === item.id ? updated : m)));
    } catch {
      setAllMedia((prev) =>
        prev.map((m) => (m.id === item.id ? { ...m, is_favorite: item.is_favorite } : m)),
      );
    }
  }, []);

  const batchFavorite = useCallback(async (ids: string[], favorite: boolean) => {
    if (ids.length === 0) return;
    const idSet = new Set(ids);
    setAllMedia((prev) =>
      prev.map((m) => (idSet.has(m.id) ? { ...m, is_favorite: favorite } : m)),
    );
    await clientRef.current.batchUpdateMedia(ids, { is_favorite: favorite });
    await setCachedMedia(allMediaRef.current);
  }, []);

  const batchTrash = useCallback(async (ids: string[], trashed: boolean) => {
    if (ids.length === 0) return;
    const idSet = new Set(ids);
    setAllMedia((prev) =>
      prev.map((m) => (idSet.has(m.id) ? { ...m, is_trashed: trashed } : m)),
    );
    await clientRef.current.batchUpdateMedia(ids, { is_trashed: trashed });
    await setCachedMedia(allMediaRef.current);
  }, []);

  const deleteMediaPermanently = useCallback(async (id: string) => {
    await clientRef.current.deleteMedia(id);
    setAllMedia((prev) => {
      const next = prev.filter((m) => m.id !== id);
      setCachedMedia(next);
      return next;
    });
  }, []);

  const emptyTrash = useCallback(async () => {
    const res = await clientRef.current.emptyTrash();
    setAllMedia((prev) => {
      const next = prev.filter((m) => !m.is_trashed);
      setCachedMedia(next);
      return next;
    });
    return res.deleted_count;
  }, []);

  const updateCaption = useCallback(async (id: string, caption: string) => {
    try {
      const updated = await clientRef.current.updateMedia(id, { caption });
      setAllMedia((prev) => prev.map((m) => (m.id === id ? updated : m)));
      return updated;
    } catch {
      return null;
    }
  }, []);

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

  const addItemsToAlbum = useCallback(
    async (albumId: string, mediaIds: string[]) => {
      const res = await clientRef.current.addAlbumItems(albumId, mediaIds);
      const refreshed = await clientRef.current.listAlbums();
      setAlbums(refreshed);
      return res.added;
    },
    [],
  );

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
      } catch {
        failed += 1;
      }
    }

    if (newItems.length > 0) {
      const next = mergeDeltaMedia(allMediaRef.current, newItems, []);
      setAllMedia(next);
      await setCachedMedia(next);
    }

    setUploadStatus({
      active: false,
      completed: assets.length,
      total: assets.length,
      currentFraction: 1,
    });

    return { uploaded, failed };
  }, []);

  const updateBackupSettings = useCallback(async (patch: Partial<BackupSettings>) => {
    setBackupSettingsState((prev) => {
      const next = { ...prev, ...patch };
      setBackupSettings(next);
      if (patch.enabled !== undefined) {
        syncBackgroundBackupRegistration(next.enabled);
      }
      return next;
    });
  }, []);

  const triggerBackup = useCallback(async (forceManual = true) => {
    const res = await runBackupCycle({
      forceManual,
      onProgress: setBackupProgress,
      onItemUploaded: (item) => {
        setAllMedia((prev) => {
          const next = mergeDeltaMedia(prev, [item], []);
          setCachedMedia(next);
          return next;
        });
      },
    });
    const latest = await getBackupSettings();
    setBackupSettingsState(latest);
    return res;
  }, []);

  const value = useMemo<AppContextValue>(
    () => ({
      ready,
      serverUrl: serverUrlState,
      user,
      client: clientRef.current,
      colors,
      themePref,
      setThemePref,
      gridColumns,
      setGridColumns,
      allMedia,
      activeMedia,
      favoriteMedia,
      videoMedia,
      trashedMedia,
      buckets,
      albums,
      systemSpecs,
      syncing,
      syncError,
      uploadStatus,
      backupSettings,
      backupProgress,
      connectAndSignIn,
      signOut,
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
      ready,
      serverUrlState,
      user,
      colors,
      themePref,
      setThemePref,
      gridColumns,
      setGridColumns,
      allMedia,
      activeMedia,
      favoriteMedia,
      videoMedia,
      trashedMedia,
      buckets,
      albums,
      systemSpecs,
      syncing,
      syncError,
      uploadStatus,
      backupSettings,
      backupProgress,
      connectAndSignIn,
      signOut,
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

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
};

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) {
    throw new Error('useApp must be used inside AppProvider');
  }
  return ctx;
}
