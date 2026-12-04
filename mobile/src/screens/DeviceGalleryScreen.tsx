import { MaterialIcons } from '@expo/vector-icons';
import { FlashList } from '@shopify/flash-list';
import * as Haptics from 'expo-haptics';
import {
  Album,
  Asset,
  AssetField,
  MediaType,
  Query,
  getPermissionsAsync,
  requestPermissionsAsync,
} from 'expo-media-library';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  Linking,
  Pressable,
  StyleSheet,
  Switch,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { runOnJS, useSharedValue } from 'react-native-reanimated';
import { BackupProgressBanner } from '../components/BackupProgressBanner';
import { FolderGridCard } from '../components/FolderGridCard';
import { LuminaLogo } from '../components/LuminaLogo';
import { MediaTile } from '../components/MediaTile';
import { MediaViewerModal } from '../components/MediaViewerModal';
import { ProfileAvatarButton } from '../components/ProfileAvatarButton';
import {
  useAppActions,
  useAppAuth,
  useLibrary,
  useTheme,
  useTransferStatus,
} from '../context/AppContext';
import {
  getFolderBackupBadgeState,
  type BackupQueueStatus,
  type FolderBackupBadgeState,
} from '../services/backupCore';
import {
  getAssetStatusForIds,
  getDoneLedgerForAssetIds,
  getFolderBackupStats,
  type FolderBackupStats,
} from '../storage/backupDb';
import { type BackupLedgerEntry } from '../storage/store';
import type { LuminaColors } from '../theme/tokens';
import type { GridDensity } from '../types/media';
import {
  getDefaultBackupFolderIds,
  isBackupFolderEnabled,
  isCameraRollFolder,
} from '../utils/backupFolders';
import {
  getCachedAssetMetaSync,
  getCachedVideoThumbSync,
  resolveVideoThumbnail,
  setCachedAssetMeta,
} from '../utils/videoThumbs';

const PAGE_SIZE = 72;
const GRID_GAP = 2;
const DENSITIES: GridDensity[] = [2, 3, 4, 5];

interface DeviceAlbum {
  album: Album;
  title: string;
  assetCount: number;
  coverUri: string | null;
}

type FolderViewMode = 'grid' | 'list';

async function getDeviceAlbums(): Promise<DeviceAlbum[]> {
  const deviceAlbums = await Album.getAll();
  const details = await Promise.all(
    deviceAlbums.map(async (album) => {
      const [title, assetCount, latestAssets] = await Promise.all([
        album.getTitle(),
        album.getAssetCount(),
        new Query()
          .album(album)
          .within(AssetField.MEDIA_TYPE, [MediaType.IMAGE, MediaType.VIDEO])
          .orderBy({ key: AssetField.CREATION_TIME, ascending: false })
          .limit(1)
          .exe()
          .catch(() => [] as Asset[]),
      ]);
      let coverUri: string | null = null;
      if (latestAssets[0]) {
        const [rawUri, mediaType] = await Promise.all([
          latestAssets[0].getUri().catch(() => null),
          latestAssets[0].getMediaType().catch(() => MediaType.IMAGE),
        ]);
        if (rawUri) {
          coverUri =
            mediaType === MediaType.VIDEO
              ? await resolveVideoThumbnail(latestAssets[0].id, rawUri, 240)
              : rawUri;
        }
      }
      return {
        album,
        title,
        assetCount,
        coverUri,
      };
    }),
  );
  return details.sort((a, b) => a.title.localeCompare(b.title));
}

const DeviceMediaTile = React.memo<{
  asset: Asset;
  backupStatus?: 'done' | 'uploading' | 'pending' | 'failed';
  size: number;
  colors: LuminaColors;
  onPressId: (id: string) => void;
}>(function DeviceMediaTile({ asset, backupStatus, size, colors, onPressId }) {
  const [mediaSource, setMediaSource] = useState<{
    id: string;
    uri: string | null;
    isVideo: boolean;
    durationSecs: number | null;
  } | null>(() => {
    const cachedMeta = getCachedAssetMetaSync(asset.id);
    if (!cachedMeta) return null;
    if (!cachedMeta.isVideo) {
      return { id: asset.id, ...cachedMeta };
    }
    const cachedThumb = getCachedVideoThumbSync(asset.id);
    return {
      id: asset.id,
      uri: cachedThumb ?? null,
      isVideo: true,
      durationSecs: cachedMeta.durationSecs,
    };
  });
  const uri = mediaSource?.id === asset.id ? mediaSource.uri : null;
  const isVideo = mediaSource?.id === asset.id && mediaSource.isVideo;
  const durationSecs = mediaSource?.id === asset.id ? mediaSource.durationSecs : null;

  useEffect(() => {
    let active = true;
    const controller = new AbortController();

    const load = async () => {
      const cachedMeta = getCachedAssetMetaSync(asset.id);
      let resolvedUri: string | null;
      let video: boolean;
      let duration: number | null;

      if (cachedMeta) {
        resolvedUri = cachedMeta.uri;
        video = cachedMeta.isVideo;
        duration = cachedMeta.durationSecs;
      } else {
        const mediaType = await asset.getMediaType();
        video = mediaType === MediaType.VIDEO;
        const [assetUri, dur] = await Promise.all([
          asset.getUri(),
          video ? asset.getDuration().catch(() => null) : Promise.resolve(null),
        ]);
        resolvedUri = assetUri;
        duration = dur;
        setCachedAssetMeta(asset.id, {
          uri: resolvedUri,
          isVideo: video,
          durationSecs: duration,
        });
      }

      if (!video) {
        if (active) {
          setMediaSource({ id: asset.id, uri: resolvedUri, isVideo: false, durationSecs: null });
        }
        return;
      }

      const cachedThumb = getCachedVideoThumbSync(asset.id);
      if (cachedThumb !== undefined) {
        if (active) {
          setMediaSource({
            id: asset.id,
            uri: cachedThumb,
            isVideo: true,
            durationSecs: duration,
          });
        }
        return;
      }

      if (active) {
        setMediaSource({
          id: asset.id,
          uri: null,
          isVideo: true,
          durationSecs: duration,
        });
      }

      const thumbUri = await resolveVideoThumbnail(
        asset.id,
        resolvedUri,
        240,
        controller.signal,
      );
      if (active && !controller.signal.aborted) {
        setMediaSource({
          id: asset.id,
          uri: thumbUri,
          isVideo: true,
          durationSecs: duration,
        });
      }
    };

    load().catch(() => {
      if (active) setMediaSource({ id: asset.id, uri: null, isVideo: false, durationSecs: null });
    });

    return () => {
      active = false;
      controller.abort();
    };
  }, [asset]);

  const tileWrapStyle = useMemo(
    () => ({ marginRight: GRID_GAP, marginBottom: GRID_GAP }),
    [],
  );

  return (
    <View style={tileWrapStyle}>
      <MediaTile
        id={asset.id}
        kind={isVideo ? 'video' : 'photo'}
        durationSecs={durationSecs}
        hasThumb={Boolean(uri)}
        backupStatus={backupStatus}
        sizePx={size}
        thumbUrl={uri}
        colors={colors}
        onPressId={onPressId}
      />
    </View>
  );
});

const DeviceFolderGridItem = React.memo<{
  folder: DeviceAlbum;
  cardWidth: number;
  isRightCol: boolean;
  badgeState: FolderBackupBadgeState;
  colors: LuminaColors;
  onPress: (folder: DeviceAlbum) => void;
}>(function DeviceFolderGridItem({
  folder,
  cardWidth,
  isRightCol,
  badgeState,
  colors,
  onPress,
}) {
  const handlePress = useCallback(() => onPress(folder), [onPress, folder]);

  const badge = useMemo(() => {
    const bg =
      badgeState === 'done'
        ? colors.valid
        : badgeState === 'syncing' || badgeState === 'partial'
          ? colors.star
          : 'rgba(0,0,0,0.55)';
    const iconName =
      badgeState === 'done'
        ? 'cloud-done'
        : badgeState === 'syncing'
          ? 'cloud-upload'
          : badgeState === 'partial'
            ? 'warning'
            : 'cloud-off';
    const iconColor = badgeState === 'done' ? colors.onValid : '#ffffff';
    return (
      <View style={[styles.folderBackupPill, { backgroundColor: bg }]}>
        <MaterialIcons name={iconName} size={14} color={iconColor} />
      </View>
    );
  }, [badgeState, colors.valid, colors.onValid, colors.star]);

  return (
    <FolderGridCard
      title={folder.title}
      subtitle={`${folder.assetCount} item${folder.assetCount === 1 ? '' : 's'}`}
      cardWidth={cardWidth}
      isRightCol={isRightCol}
      coverUri={folder.coverUri}
      fallbackIcon="folder"
      topRightBadge={badge}
      colors={colors}
      onPress={handlePress}
    />
  );
});

const DeviceFolderListItem = React.memo<{
  folder: DeviceAlbum;
  backupEnabled: boolean;
  backupLocked: boolean;
  colors: LuminaColors;
  onPress: (folder: DeviceAlbum) => void;
  onToggleBackup: (folder: DeviceAlbum) => void;
}>(function DeviceFolderListItem({
  folder,
  backupEnabled,
  backupLocked,
  colors,
  onPress,
  onToggleBackup,
}) {
  const handlePress = useCallback(() => onPress(folder), [onPress, folder]);
  const handleToggle = useCallback(() => onToggleBackup(folder), [onToggleBackup, folder]);

  return (
    <FolderRow
      title={folder.title}
      count={folder.assetCount}
      backupEnabled={backupEnabled}
      backupLocked={backupLocked}
      colors={colors}
      onPress={handlePress}
      onToggleBackup={handleToggle}
    />
  );
});

interface DeviceGalleryScreenProps {
  onOpenSettings: () => void;
  isActive?: boolean;
  cameraRollOnly?: boolean;
  onOpenServerPhotos?: () => void;
}

export const DeviceGalleryScreen: React.FC<DeviceGalleryScreenProps> = ({
  onOpenSettings,
  isActive = true,
  cameraRollOnly = false,
  onOpenServerPhotos,
}) => {
  const { colors } = useTheme();
  const { user } = useAppAuth();
  const { gridColumns, setGridColumns } = useLibrary();
  const { backupSettings, isBackupRunning, uploadStatus } = useTransferStatus();
  const { updateBackupSettings } = useAppActions();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const pinchHandledSV = useSharedValue(false);

  const [permissionReady, setPermissionReady] = useState(false);
  const [permissionDenied, setPermissionDenied] = useState(false);
  const [permissionCanAskAgain, setPermissionCanAskAgain] = useState(true);
  const [albums, setAlbums] = useState<DeviceAlbum[]>([]);
  const [selectedAlbum, setSelectedAlbum] = useState<DeviceAlbum | null>(null);
  const [folderViewMode, setFolderViewMode] = useState<FolderViewMode>('grid');
  const [items, setItems] = useState<Asset[]>([]);
  const [ledger, setLedger] = useState<Record<string, BackupLedgerEntry>>({});
  const [assetStatuses, setAssetStatuses] = useState<Record<string, BackupQueueStatus>>({});
  const [folderStatsMap, setFolderStatsMap] = useState<Record<string, FolderBackupStats>>({});
  const [viewerIndex, setViewerIndex] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(true);
  const offsetRef = useRef(0);
  const loadingMoreRef = useRef(false);
  const requestIdRef = useRef(0);
  const ledgerLoadIdRef = useRef(0);

  const showingFolderBrowser = !cameraRollOnly && selectedAlbum === null;
  const tileSize = Math.floor((width - GRID_GAP * (gridColumns - 1)) / gridColumns);
  const folderCardWidth = useMemo(() => Math.floor((width - 32 - 12) / 2), [width]);

  const cycleDensity = useCallback(() => {
    const idx = DENSITIES.indexOf(gridColumns);
    const next = DENSITIES[(idx + 1) % DENSITIES.length];
    setGridColumns(next);
  }, [gridColumns, setGridColumns]);

  const stepDensity = useCallback(
    (direction: 'in' | 'out') => {
      const idx = DENSITIES.indexOf(gridColumns);
      const nextIdx =
        direction === 'in'
          ? Math.min(DENSITIES.length - 1, idx + 1)
          : Math.max(0, idx - 1);
      if (nextIdx !== idx) {
        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
        setGridColumns(DENSITIES[nextIdx]);
      }
    },
    [gridColumns, setGridColumns],
  );

  const pinchGesture = useMemo(
    () =>
      Gesture.Pinch()
        .onStart(() => {
          pinchHandledSV.set(false);
        })
        .onUpdate((e) => {
          if (pinchHandledSV.get()) return;
          if (e.scale < 0.78) {
            pinchHandledSV.set(true);
            runOnJS(stepDensity)('in');
          } else if (e.scale > 1.28) {
            pinchHandledSV.set(true);
            runOnJS(stepDensity)('out');
          }
        }),
    [pinchHandledSV, stepDensity],
  );

  const initials = (user?.display_name || user?.username || 'L')
    .slice(0, 1)
    .toUpperCase();

  const toggleFolderViewMode = useCallback(() => {
    setFolderViewMode((prev) => (prev === 'grid' ? 'list' : 'grid'));
  }, []);

  useEffect(() => {
    if (!isActive) return;
    let active = true;
    (async () => {
      try {
        let permission = await getPermissionsAsync();
        if (!permission.granted) {
          permission = await requestPermissionsAsync();
        }
        if (!active) return;
        setPermissionCanAskAgain(permission.canAskAgain);
        if (!permission.granted) {
          setPermissionDenied(true);
          setLoading(false);
          return;
        }

        const albumDetails = await getDeviceAlbums();
        if (!active) return;
        setAlbums(albumDetails);
        if (cameraRollOnly) {
          setSelectedAlbum(albumDetails.find((album) => isCameraRollFolder(album.title)) ?? null);
        } else {
          setLoading(false);
        }
        setPermissionReady(true);
      } catch (err) {
        if (!active) return;
        setError(err instanceof Error ? err.message : 'Could not read the device gallery');
        setLoading(false);
      }
    })();

    return () => {
      active = false;
    };
  }, [cameraRollOnly, isActive]);

  const loadAssets = useCallback(
    async (reset: boolean, preserveItems = false) => {
      if (showingFolderBrowser) return;
      const requestId = reset ? ++requestIdRef.current : requestIdRef.current;
      if (!permissionReady || (loadingMoreRef.current && !reset)) return;
      const offset = reset ? 0 : offsetRef.current;
      loadingMoreRef.current = true;
      setError(null);
      if (reset) {
        setLoading(true);
        setLoadingMore(false);
        if (!preserveItems) setItems([]);
        setHasMore(true);
      } else {
        setLoadingMore(true);
      }

      try {
        const query = new Query()
          .within(AssetField.MEDIA_TYPE, [MediaType.IMAGE, MediaType.VIDEO])
          .orderBy({ key: AssetField.CREATION_TIME, ascending: false })
          .offset(offset)
          .limit(PAGE_SIZE);
        if (selectedAlbum) query.album(selectedAlbum.album);
        const page = await query.exe();
        if (requestId !== requestIdRef.current) return;
        setItems((previous) => {
          if (reset) return page;
          const knownIds = new Set(previous.map((asset) => asset.id));
          return [...previous, ...page.filter((asset) => !knownIds.has(asset.id))];
        });
        offsetRef.current = offset + page.length;
        setHasMore(page.length === PAGE_SIZE);
      } catch (err) {
        if (requestId === requestIdRef.current) {
          setError(err instanceof Error ? err.message : 'Could not load photos and videos');
        }
      } finally {
        if (requestId === requestIdRef.current) {
          loadingMoreRef.current = false;
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [permissionReady, selectedAlbum, showingFolderBrowser],
  );

  const refreshFolders = useCallback(async () => {
    if (!permissionReady) return;
    setLoading(true);
    setError(null);
    try {
      setAlbums(await getDeviceAlbums());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load device folders');
    } finally {
      setLoading(false);
    }
  }, [permissionReady]);

  useEffect(() => {
    if (!permissionReady || showingFolderBrowser) return;
    let active = true;
    Promise.resolve().then(() => {
      if (active) return loadAssets(true);
    });
    return () => {
      active = false;
      requestIdRef.current += 1;
    };
  }, [permissionReady, selectedAlbum, showingFolderBrowser, loadAssets]);

  useEffect(() => {
    if (!isActive || !permissionDenied) return;
    const subscription = AppState.addEventListener('change', (state) => {
      if (state !== 'active') return;
      getPermissionsAsync()
        .then(async (permission) => {
          setPermissionCanAskAgain(permission.canAskAgain);
          if (!permission.granted) return;
          setPermissionDenied(false);
          setError(null);
          const albumDetails = await getDeviceAlbums();
          setAlbums(albumDetails);
          if (cameraRollOnly) {
            setSelectedAlbum(albumDetails.find((album) => isCameraRollFolder(album.title)) ?? null);
          } else {
            setLoading(false);
          }
          setPermissionReady(true);
        })
        .catch(() => {});
    });
    return () => subscription.remove();
  }, [cameraRollOnly, isActive, permissionDenied]);

  useEffect(() => {
    const loadId = ++ledgerLoadIdRef.current;
    let active = true;
    const ids = items.map((item) => item.id);
    const refreshStatuses = () => {
      Promise.all([getDoneLedgerForAssetIds(ids), getAssetStatusForIds(ids)])
        .then(([nextLedger, nextStatuses]) => {
          if (active && loadId === ledgerLoadIdRef.current) {
            setLedger(nextLedger);
            setAssetStatuses(nextStatuses);
          }
        })
        .catch((err) => {
          if (active && loadId === ledgerLoadIdRef.current) {
            setError(err instanceof Error ? err.message : 'Could not load backup status');
          }
        });
    };

    refreshStatuses();
    const timer =
      isActive && isBackupRunning && ids.length > 0
        ? setInterval(refreshStatuses, 1500)
        : null;

    return () => {
      active = false;
      if (timer) clearInterval(timer);
    };
  }, [isActive, items, backupSettings.lastBackupAt, isBackupRunning, uploadStatus.active]);

  useEffect(() => {
    let active = true;
    getFolderBackupStats()
      .then((stats) => {
        if (active) setFolderStatsMap(stats);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [albums, backupSettings.lastBackupAt, isBackupRunning]);

  const handleSelectAlbum = useCallback((album: DeviceAlbum | null) => {
    setSelectedAlbum(album);
  }, []);

  const handleBackToFolders = useCallback(() => {
    setSelectedAlbum(null);
    setItems([]);
  }, []);

  const retryPermission = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const permission = await requestPermissionsAsync();
      setPermissionCanAskAgain(permission.canAskAgain);
      if (!permission.granted) {
        setPermissionDenied(true);
        return;
      }
      setPermissionDenied(false);
      const albumDetails = await getDeviceAlbums();
      setAlbums(albumDetails);
      if (cameraRollOnly) {
        setSelectedAlbum(albumDetails.find((album) => isCameraRollFolder(album.title)) ?? null);
      }
      setPermissionReady(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not read the device gallery');
    } finally {
      setLoading(false);
    }
  }, [cameraRollOnly]);

  const openDeviceSettings = useCallback(async () => {
    try {
      await Linking.openSettings();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not open device settings');
    }
  }, []);

  const handleOpenAssetById = useCallback(
    (assetId: string) => {
      const idx = items.findIndex((item) => item.id === assetId);
      setViewerIndex(idx >= 0 ? idx : 0);
    },
    [items],
  );
  const closeViewer = useCallback(() => {
    setViewerIndex(null);
  }, []);
  const handleAssetDeleted = useCallback((assetId: string) => {
    setItems((prev) => {
      const next = prev.filter((item) => item.id !== assetId);
      setViewerIndex((idx) => {
        if (idx === null) return null;
        if (next.length === 0) return null;
        return Math.min(idx, next.length - 1);
      });
      return next;
    });
  }, []);
  const loadMore = useCallback(() => {
    if (hasMore && !loading && !loadingMore) loadAssets(false);
  }, [hasMore, loading, loadingMore, loadAssets]);

  const renderMediaItem = useCallback(
    ({ item }: { item: Asset }) => {
      const qStatus = assetStatuses[item.id];
      const tileStatus: 'done' | 'uploading' | 'pending' | 'failed' | undefined =
        ledger[item.id] || qStatus === 'done'
          ? 'done'
          : qStatus === 'uploading'
            ? 'uploading'
            : qStatus === 'failed_permanent'
              ? 'failed'
              : qStatus === 'pending' || qStatus === 'deferred_icloud'
                ? 'pending'
                : undefined;

      return (
        <DeviceMediaTile
          asset={item}
          backupStatus={tileStatus}
          size={tileSize}
          colors={colors}
          onPressId={handleOpenAssetById}
        />
      );
    },
    [ledger, assetStatuses, tileSize, colors, handleOpenAssetById],
  );

  const backupFolders = useMemo(
    () => albums.map((item) => ({ id: item.album.id, title: item.title })),
    [albums],
  );
  const defaultIncludedIds = useMemo(
    () => getDefaultBackupFolderIds(backupFolders),
    [backupFolders],
  );

  const toggleFolderBackup = useCallback(
    (folder: DeviceAlbum) => {
      if (isCameraRollFolder(folder.title)) return;
      const includedIds = new Set(backupSettings.includedAlbumIds ?? defaultIncludedIds);
      if (includedIds.has(folder.album.id)) {
        includedIds.delete(folder.album.id);
      } else {
        includedIds.add(folder.album.id);
      }
      void updateBackupSettings({ includedAlbumIds: [...includedIds] });
    },
    [backupSettings.includedAlbumIds, defaultIncludedIds, updateBackupSettings],
  );

  const toggleGlobalBackup = useCallback(() => {
    void updateBackupSettings({ enabled: !backupSettings.enabled });
  }, [backupSettings.enabled, updateBackupSettings]);

  const renderFolderGridItem = useCallback(
    ({ item, index }: { item: DeviceAlbum; index: number }) => {
      const enabled =
        backupSettings.enabled &&
        isBackupFolderEnabled(
          { id: item.album.id, title: item.title },
          backupSettings.includedAlbumIds,
          defaultIncludedIds,
        );
      const stats = folderStatsMap[item.album.id];
      const badgeState = getFolderBackupBadgeState({
        backupEnabled: enabled,
        deviceAssetCount: item.assetCount,
        initialScanDone: stats?.initialScanDone ?? false,
        done: stats?.done ?? 0,
        pending: stats?.pending ?? 0,
        uploading: stats?.uploading ?? 0,
        failed: stats?.failed ?? 0,
      });

      return (
        <DeviceFolderGridItem
          folder={item}
          cardWidth={folderCardWidth}
          isRightCol={index % 2 === 1}
          badgeState={badgeState}
          colors={colors}
          onPress={handleSelectAlbum}
        />
      );
    },
    [
      folderCardWidth,
      backupSettings.enabled,
      backupSettings.includedAlbumIds,
      defaultIncludedIds,
      folderStatsMap,
      colors,
      handleSelectAlbum,
    ],
  );

  const renderFolderListItem = useCallback(
    ({ item }: { item: DeviceAlbum }) => (
      <DeviceFolderListItem
        folder={item}
        backupEnabled={isBackupFolderEnabled(
          { id: item.album.id, title: item.title },
          backupSettings.includedAlbumIds,
          defaultIncludedIds,
        )}
        backupLocked={isCameraRollFolder(item.title)}
        colors={colors}
        onPress={handleSelectAlbum}
        onToggleBackup={toggleFolderBackup}
      />
    ),
    [
      backupSettings.includedAlbumIds,
      defaultIncludedIds,
      colors,
      handleSelectAlbum,
      toggleFolderBackup,
    ],
  );

  const headerStyle = useMemo(
    () => [
      styles.header,
      {
        paddingTop: insets.top + 8,
        borderBottomColor: colors.outlineVariant,
        backgroundColor: colors.background,
      },
    ],
    [insets.top, colors.outlineVariant, colors.background],
  );

  const headerTitle = cameraRollOnly
    ? 'Photos'
    : selectedAlbum
      ? selectedAlbum.title
      : 'On device';

  const selectedFolderBackupEnabled = selectedAlbum
    ? isBackupFolderEnabled(
        { id: selectedAlbum.album.id, title: selectedAlbum.title },
        backupSettings.includedAlbumIds,
        defaultIncludedIds,
      )
    : false;
  const selectedFolderBackupLocked = selectedAlbum
    ? isCameraRollFolder(selectedAlbum.title)
    : false;

  return (
    <View style={[styles.root, { backgroundColor: colors.background }]}>
      <View style={headerStyle}>
        <View style={styles.headerLeft}>
          {!cameraRollOnly && selectedAlbum ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Back to device folders"
              onPress={handleBackToFolders}
              style={styles.backBtn}
              hitSlop={8}
            >
              <MaterialIcons name="arrow-back" size={24} color={colors.onSurface} />
            </Pressable>
          ) : cameraRollOnly ? (
            <LuminaLogo size={26} />
          ) : null}
          <Text style={[styles.screenTitle, { color: colors.onSurface }]} numberOfLines={1}>
            {cameraRollOnly ? 'Lumina' : headerTitle}
          </Text>
        </View>

        <View style={styles.headerActions}>
          {showingFolderBrowser ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={
                folderViewMode === 'grid' ? 'Switch to list view' : 'Switch to grid view'
              }
              onPress={toggleFolderViewMode}
              style={[styles.settingsButton, { backgroundColor: colors.surfaceContainer }]}
              hitSlop={6}
            >
              <MaterialIcons
                name={folderViewMode === 'grid' ? 'view-list' : 'grid-view'}
                size={20}
                color={colors.onSurfaceVariant}
              />
            </Pressable>
          ) : (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Grid density ${gridColumns} columns`}
              onPress={cycleDensity}
              style={[styles.pillBtn, { backgroundColor: colors.surfaceContainer }]}
              hitSlop={6}
            >
              <MaterialIcons name="grid-view" size={16} color={colors.onSurfaceVariant} />
              <Text style={[styles.pillText, { color: colors.onSurfaceVariant }]}>
                {gridColumns}×
              </Text>
            </Pressable>
          )}

          {!cameraRollOnly && selectedAlbum ? (
            <Pressable
              accessibilityRole="switch"
              accessibilityState={{ checked: selectedFolderBackupEnabled }}
              accessibilityLabel={`Back up ${selectedAlbum.title}`}
              disabled={selectedFolderBackupLocked}
              onPress={() => toggleFolderBackup(selectedAlbum)}
              style={[
                styles.backupState,
                { backgroundColor: colors.surfaceContainer },
              ]}
            >
              <MaterialIcons
                name={selectedFolderBackupEnabled ? 'cloud-done' : 'cloud-off'}
                size={16}
                color={selectedFolderBackupEnabled ? colors.valid : colors.onSurfaceVariant}
              />
              <Text style={[styles.backupStateText, { color: colors.onSurfaceVariant }]}>
                {selectedFolderBackupEnabled ? 'Backed up' : 'Backup off'}
              </Text>
            </Pressable>
          ) : (
            <Pressable
              accessibilityRole="switch"
              accessibilityState={{ checked: backupSettings.enabled }}
              accessibilityLabel="Automatic photo backup"
              onPress={toggleGlobalBackup}
              style={[
                styles.backupState,
                { backgroundColor: colors.surfaceContainer },
              ]}
            >
              <MaterialIcons
                name={backupSettings.enabled ? 'cloud-done' : 'cloud-off'}
                size={16}
                color={backupSettings.enabled ? colors.valid : colors.onSurfaceVariant}
              />
              <Text style={[styles.backupStateText, { color: colors.onSurfaceVariant }]}>
                Backup {backupSettings.enabled ? 'on' : 'off'}
              </Text>
            </Pressable>
          )}

          {cameraRollOnly && onOpenServerPhotos ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="View server photos"
              onPress={onOpenServerPhotos}
              style={[styles.settingsButton, { backgroundColor: colors.surfaceContainer }]}
              hitSlop={6}
            >
              <MaterialIcons name="cloud-queue" size={20} color={colors.onSurfaceVariant} />
            </Pressable>
          ) : null}
          {cameraRollOnly ? (
            <ProfileAvatarButton initials={initials} onPress={onOpenSettings} />
          ) : (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Open settings"
              onPress={onOpenSettings}
              style={[styles.settingsButton, { backgroundColor: colors.surfaceContainer }]}
              hitSlop={6}
            >
              <MaterialIcons name="settings" size={20} color={colors.onSurfaceVariant} />
            </Pressable>
          )}
        </View>
      </View>

      {uploadStatus.active ? (
        <View style={[styles.statusBanner, { backgroundColor: colors.primaryContainer }]}>
          <ActivityIndicator size="small" color={colors.onPrimaryContainer} />
          <Text style={[styles.statusText, { color: colors.onPrimaryContainer }]} numberOfLines={1}>
            Uploading {uploadStatus.completed + 1}/{uploadStatus.total}: {uploadStatus.currentName}{' '}
            ({Math.round(uploadStatus.currentFraction * 100)}%)
          </Text>
        </View>
      ) : (
        <BackupProgressBanner />
      )}

      {error ? (
        <View style={[styles.errorBanner, { backgroundColor: colors.errorContainer }]}>
          <MaterialIcons name="error-outline" size={18} color={colors.onErrorContainer} />
          <Text style={[styles.errorText, { color: colors.onErrorContainer }]}>{error}</Text>
          <Pressable
            onPress={() =>
              permissionReady
                ? showingFolderBrowser
                  ? refreshFolders()
                  : loadAssets(true)
                : retryPermission()
            }
            hitSlop={8}
          >
            <MaterialIcons name="refresh" size={20} color={colors.onErrorContainer} />
          </Pressable>
        </View>
      ) : null}

      {permissionDenied ? (
        <View style={styles.emptyState}>
          <MaterialIcons name="photo-library" size={48} color={colors.outline} />
          <Text style={[styles.emptyTitle, { color: colors.onSurface }]}>
            Photo access is off
          </Text>
          <Text style={[styles.emptySubtitle, { color: colors.onSurfaceVariant }]}>
            Allow access to browse folders and photos stored on this device.
          </Text>
          <Pressable
            accessibilityRole="button"
            onPress={permissionCanAskAgain ? retryPermission : openDeviceSettings}
            style={[styles.retryButton, { backgroundColor: colors.primary }]}
          >
            <Text style={[styles.retryButtonText, { color: colors.onPrimary }]}>
              {permissionCanAskAgain ? 'Try again' : 'Open Settings'}
            </Text>
          </Pressable>
        </View>
      ) : showingFolderBrowser ? (
        loading && albums.length === 0 ? (
          <View style={styles.emptyState}>
            <ActivityIndicator size="large" color={colors.primary} />
            <Text style={[styles.emptySubtitle, { color: colors.onSurfaceVariant }]}>
              Loading device folders…
            </Text>
          </View>
        ) : albums.length === 0 ? (
          <View style={styles.emptyState}>
            <MaterialIcons name="folder-open" size={48} color={colors.outline} />
            <Text style={[styles.emptyTitle, { color: colors.onSurface }]}>No folders found</Text>
            <Text style={[styles.emptySubtitle, { color: colors.onSurfaceVariant }]}>
              Folders with photos or videos on this device will appear here.
            </Text>
          </View>
        ) : folderViewMode === 'grid' ? (
          <FlashList
            key="folders-grid"
            data={albums}
            numColumns={2}
            keyExtractor={(item) => item.album.id}
            renderItem={renderFolderGridItem}
            extraData={{
              folderCardWidth,
              backupEnabled: backupSettings.enabled,
              includedAlbumIds: backupSettings.includedAlbumIds,
              folderStatsMap,
              colors,
            }}
            onRefresh={refreshFolders}
            refreshing={loading}
            contentContainerStyle={styles.folderGridContent}
            showsVerticalScrollIndicator={false}
          />
        ) : (
          <FlashList
            key="folders-list"
            data={albums}
            keyExtractor={(item) => item.album.id}
            renderItem={renderFolderListItem}
            extraData={{
              includedAlbumIds: backupSettings.includedAlbumIds,
              colors,
            }}
            onRefresh={refreshFolders}
            refreshing={loading}
            contentContainerStyle={styles.folderListContent}
            showsVerticalScrollIndicator={false}
          />
        )
      ) : loading && items.length === 0 ? (
        <View style={styles.emptyState}>
          <ActivityIndicator size="large" color={colors.primary} />
          <Text style={[styles.emptySubtitle, { color: colors.onSurfaceVariant }]}>
            Loading device photos…
          </Text>
        </View>
      ) : items.length === 0 ? (
        <View style={styles.emptyState}>
          <MaterialIcons name="photo-library" size={48} color={colors.outline} />
          <Text style={[styles.emptyTitle, { color: colors.onSurface }]}>No media found</Text>
          <Text style={[styles.emptySubtitle, { color: colors.onSurfaceVariant }]}>
            Photos and videos on this device will appear here, including when you are offline.
          </Text>
        </View>
      ) : (
        <GestureDetector gesture={pinchGesture}>
          <View style={styles.root}>
            <FlashList
              key={`media-${gridColumns}`}
              data={items}
              numColumns={gridColumns}
              keyExtractor={(item) => item.id}
              renderItem={renderMediaItem}
              extraData={{ ledger, assetStatuses, tileSize, colors }}
              onEndReached={loadMore}
              onEndReachedThreshold={0.5}
              onRefresh={() => loadAssets(true, true)}
              refreshing={loading}
              ListFooterComponent={
                loadingMore ? (
                  <ActivityIndicator style={styles.footerLoader} color={colors.primary} />
                ) : null
              }
              contentContainerStyle={styles.gridContent}
              showsVerticalScrollIndicator={false}
            />
          </View>
        </GestureDetector>
      )}

      <MediaViewerModal
        visible={viewerIndex !== null}
        deviceAssets={items}
        initialIndex={viewerIndex ?? 0}
        ledger={ledger}
        onIndexChange={setViewerIndex}
        onAssetDeleted={handleAssetDeleted}
        onClose={closeViewer}
      />
    </View>
  );
};

const FolderRow: React.FC<{
  title: string;
  count: number | null;
  backupEnabled?: boolean;
  backupLocked?: boolean;
  colors: LuminaColors;
  onPress: () => void;
  onToggleBackup?: () => void;
}> = React.memo(function FolderRow({
  title,
  count,
  backupEnabled,
  backupLocked,
  colors,
  onPress,
  onToggleBackup,
}) {
  return (
    <View style={[styles.folderRow, { borderBottomColor: colors.outlineVariant }]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={count === null ? title : `${title}, ${count} items`}
        onPress={onPress}
        style={styles.folderSelect}
      >
        <MaterialIcons name="folder" size={24} color={colors.primary} />
        <View style={styles.folderRowText}>
          <Text style={[styles.folderRowTitle, { color: colors.onSurface }]} numberOfLines={1}>
            {title}
          </Text>
          {count !== null ? (
            <Text style={[styles.folderRowCount, { color: colors.onSurfaceVariant }]}>
              {count} item{count === 1 ? '' : 's'}
            </Text>
          ) : null}
        </View>
      </Pressable>
      {backupEnabled !== undefined && onToggleBackup ? (
        <Switch
          accessibilityLabel={`Back up ${title}`}
          accessibilityHint={
            backupLocked
              ? 'Camera Roll is always included when automatic backup is on.'
              : `Include ${title} in automatic backup.`
          }
          value={backupEnabled}
          disabled={backupLocked}
          onValueChange={onToggleBackup}
          trackColor={{ true: colors.primary, false: colors.outlineVariant }}
        />
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingBottom: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  headerLeft: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  backBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
  },
  screenTitle: {
    flex: 1,
    fontSize: 21,
    fontWeight: '600',
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  pillBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 16,
  },
  pillText: {
    fontSize: 12,
    fontWeight: '600',
  },
  backupState: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 7,
    borderRadius: 16,
  },
  backupStateText: {
    fontSize: 12,
    fontWeight: '600',
  },
  settingsButton: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
  },
  statusBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  statusText: {
    flex: 1,
    fontSize: 12,
    fontWeight: '500',
  },
  errorBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 9,
  },
  errorText: {
    flex: 1,
    fontSize: 12,
  },
  gridContent: {
    paddingBottom: 8,
  },
  folderGridContent: {
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 28,
  },
  folderListContent: {
    paddingHorizontal: 16,
    paddingBottom: 28,
  },
  folderBackupPill: {
    width: 26,
    height: 26,
    borderRadius: 13,
    alignItems: 'center',
    justifyContent: 'center',
  },
  emptyState: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 32,
    gap: 10,
  },
  emptyTitle: {
    fontSize: 17,
    fontWeight: '600',
  },
  emptySubtitle: {
    fontSize: 13,
    lineHeight: 19,
    textAlign: 'center',
  },
  retryButton: {
    marginTop: 6,
    paddingHorizontal: 18,
    paddingVertical: 10,
    borderRadius: 20,
  },
  retryButtonText: {
    fontSize: 13,
    fontWeight: '600',
  },
  footerLoader: {
    paddingVertical: 18,
  },
  folderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 14,
    minHeight: 62,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  folderSelect: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
  },
  folderRowText: {
    flex: 1,
  },
  folderRowTitle: {
    fontSize: 15,
    fontWeight: '500',
  },
  folderRowCount: {
    fontSize: 12,
    marginTop: 2,
  },
});
