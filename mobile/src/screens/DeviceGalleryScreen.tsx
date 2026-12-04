import { MaterialIcons } from '@expo/vector-icons';
import { FlashList } from '@shopify/flash-list';
import { Image } from 'expo-image';
import {
  Album,
  Asset,
  AssetField,
  MediaType,
  Query,
  type AssetInfo,
  getPermissionsAsync,
  requestPermissionsAsync,
} from 'expo-media-library';
import { useVideoPlayer, VideoView } from 'expo-video';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AppState,
  ActivityIndicator,
  Linking,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useAppActions, useLibrary, useTheme, useTransferStatus } from '../context/AppContext';
import { getBackupLedger, type BackupLedgerEntry } from '../storage/store';
import type { LuminaColors } from '../theme/tokens';
import {
  getDefaultBackupFolderIds,
  isBackupFolderEnabled,
  isCameraRollFolder,
} from '../utils/backupFolders';

const PAGE_SIZE = 72;
const GRID_GAP = 2;

interface DeviceAlbum {
  album: Album;
  title: string;
  assetCount: number;
}

interface DeviceMediaTileProps {
  asset: Asset;
  backedUp: boolean;
  size: number;
  colors: LuminaColors;
  onPress: (asset: Asset) => void;
}

async function getDeviceAlbums(): Promise<DeviceAlbum[]> {
  const deviceAlbums = await Album.getAll();
  const details = await Promise.all(
    deviceAlbums.map(async (album) => ({
      album,
      title: await album.getTitle(),
      assetCount: await album.getAssetCount(),
    })),
  );
  return details.sort((a, b) => a.title.localeCompare(b.title));
}

const DeviceMediaTile = React.memo<DeviceMediaTileProps>(function DeviceMediaTile({
  asset,
  backedUp,
  size,
  colors,
  onPress,
}) {
  const [mediaSource, setMediaSource] = useState<{
    id: string;
    uri: string | null;
    isVideo: boolean;
  } | null>(null);
  const uri = mediaSource?.id === asset.id ? mediaSource.uri : null;
  const isVideo = mediaSource?.id === asset.id && mediaSource.isVideo;

  useEffect(() => {
    let active = true;
    asset
      .getMediaType()
      .then(async (mediaType) => ({
        uri: await asset.getUri(),
        isVideo: mediaType === MediaType.VIDEO,
      }))
      .then((source) => {
        if (active) setMediaSource({ id: asset.id, ...source });
      })
      .catch(() => {
        if (active) setMediaSource({ id: asset.id, uri: null, isVideo: false });
      });
    return () => {
      active = false;
    };
  }, [asset]);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={backedUp ? 'Backed up photo or video' : 'Not backed up photo or video'}
      accessibilityHint="Open this item"
      onPress={() => onPress(asset)}
      style={[styles.tile, { width: size, height: size, backgroundColor: colors.placeholder }]}
    >
      {uri ? (
        isVideo ? (
          <View style={[styles.tileFallback, { backgroundColor: colors.surfaceContainer }]}>
            <MaterialIcons name="videocam" size={24} color={colors.onSurfaceVariant} />
          </View>
        ) : (
          <Image
            source={{ uri }}
            style={styles.tileImage}
            contentFit="cover"
            cachePolicy="memory-disk"
            recyclingKey={asset.id}
          />
        )
      ) : (
        <View style={[styles.tileFallback, { backgroundColor: colors.surfaceContainer }]}>
          <MaterialIcons
            name={isVideo ? 'videocam' : 'photo'}
            size={24}
            color={colors.onSurfaceVariant}
          />
        </View>
      )}
      {isVideo ? (
        <View style={styles.videoBadge}>
          <MaterialIcons name="play-circle-filled" size={15} color="#ffffff" />
        </View>
      ) : null}
      <View style={styles.tileBadges}>
        <View
          style={[
            styles.backupBadge,
            { backgroundColor: backedUp ? colors.valid : 'rgba(0,0,0,0.6)' },
          ]}
        >
          <MaterialIcons
            name={backedUp ? 'cloud-done' : 'cloud-upload'}
            size={14}
            color={backedUp ? colors.onValid : '#ffffff'}
          />
        </View>
      </View>
    </Pressable>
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
  const { gridColumns } = useLibrary();
  const { backupSettings, backupProgress, uploadStatus } = useTransferStatus();
  const { updateBackupSettings } = useAppActions();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();

  const [permissionReady, setPermissionReady] = useState(false);
  const [permissionDenied, setPermissionDenied] = useState(false);
  const [permissionCanAskAgain, setPermissionCanAskAgain] = useState(true);
  const [albums, setAlbums] = useState<DeviceAlbum[]>([]);
  const [selectedAlbum, setSelectedAlbum] = useState<DeviceAlbum | null>(null);
  const [items, setItems] = useState<Asset[]>([]);
  const [ledger, setLedger] = useState<Record<string, BackupLedgerEntry>>({});
  const [folderPickerOpen, setFolderPickerOpen] = useState(false);
  const [viewerAsset, setViewerAsset] = useState<Asset | null>(null);
  const [viewerInfo, setViewerInfo] = useState<AssetInfo | null>(null);
  const [viewerLoading, setViewerLoading] = useState(false);
  const [viewerError, setViewerError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(true);
  const offsetRef = useRef(0);
  const loadingMoreRef = useRef(false);
  const requestIdRef = useRef(0);
  const ledgerLoadIdRef = useRef(0);
  const viewerLoadIdRef = useRef(0);

  const tileSize = Math.floor((width - GRID_GAP * (gridColumns - 1)) / gridColumns);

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
    [permissionReady, selectedAlbum],
  );

  useEffect(() => {
    if (!permissionReady) return;
    let active = true;
    Promise.resolve().then(() => {
      if (active) return loadAssets(true);
    });
    return () => {
      active = false;
      requestIdRef.current += 1;
    };
  }, [permissionReady, selectedAlbum, loadAssets]);

  useEffect(() => {
    if (!isActive) return;
    let active = true;
    const subscription = AppState.addEventListener('change', (state) => {
      if (state !== 'active') return;
      void (async () => {
        try {
          const permission = await getPermissionsAsync();
          if (!active) return;
          setPermissionCanAskAgain(permission.canAskAgain);
          if (!permission.granted) {
            setPermissionDenied(true);
            setPermissionReady(false);
            setLoading(false);
            return;
          }
          setPermissionDenied(false);
          if (!permissionReady) {
            setAlbums(await getDeviceAlbums());
            if (active) setPermissionReady(true);
          } else {
            loadAssets(true, true);
          }
        } catch (err) {
          if (active) {
            setError(err instanceof Error ? err.message : 'Could not refresh device permissions');
          }
        }
      })();
    });
    return () => {
      active = false;
      subscription.remove();
    };
  }, [isActive, permissionReady, loadAssets]);

  useEffect(() => {
    let active = true;
    const requestId = ++ledgerLoadIdRef.current;
    getBackupLedger()
      .then((savedLedger) => {
        if (active && requestId === ledgerLoadIdRef.current) setLedger(savedLedger);
      })
      .catch((err: unknown) => {
        if (active && requestId === ledgerLoadIdRef.current) {
          setError(err instanceof Error ? err.message : 'Could not load backup status');
        }
      });
    return () => {
      active = false;
    };
  }, [backupSettings.lastBackupAt, backupProgress.running, uploadStatus.active]);

  const loadViewerInfo = useCallback(async (asset: Asset) => {
    const requestId = ++viewerLoadIdRef.current;
    setViewerInfo(null);
    setViewerError(null);
    setViewerLoading(true);
    try {
      const info = await asset.getInfo();
      if (requestId === viewerLoadIdRef.current) setViewerInfo(info);
    } catch (err) {
      if (requestId === viewerLoadIdRef.current) {
        setViewerError(err instanceof Error ? err.message : 'Could not open this item');
      }
    } finally {
      if (requestId === viewerLoadIdRef.current) setViewerLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!viewerAsset) return;
    void Promise.resolve().then(() => loadViewerInfo(viewerAsset));
    return () => {
      viewerLoadIdRef.current += 1;
    };
  }, [viewerAsset, loadViewerInfo]);

  const handleSelectAlbum = useCallback((album: DeviceAlbum | null) => {
    setSelectedAlbum(album);
    setFolderPickerOpen(false);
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
      setAlbums(await getDeviceAlbums());
      setPermissionReady(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not read the device gallery');
    } finally {
      setLoading(false);
    }
  }, []);

  const openDeviceSettings = useCallback(async () => {
    try {
      await Linking.openSettings();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not open device settings');
    }
  }, []);

  const handleOpenAsset = useCallback((asset: Asset) => {
    setViewerInfo(null);
    setViewerError(null);
    setViewerLoading(true);
    setViewerAsset(asset);
  }, []);
  const closeViewer = useCallback(() => {
    viewerLoadIdRef.current += 1;
    setViewerAsset(null);
    setViewerInfo(null);
    setViewerError(null);
    setViewerLoading(false);
  }, []);
  const loadMore = useCallback(() => {
    if (hasMore && !loading && !loadingMore) loadAssets(false);
  }, [hasMore, loading, loadingMore, loadAssets]);

  const renderItem = useCallback(
    ({ item }: { item: Asset }) => (
      <DeviceMediaTile
        asset={item}
        backedUp={Boolean(ledger[item.id])}
        size={tileSize}
        colors={colors}
        onPress={handleOpenAsset}
      />
    ),
    [ledger, tileSize, colors, handleOpenAsset],
  );

  const title = selectedAlbum?.title ?? 'All photos';
  const backupFolders = albums.map((item) => ({
    id: item.album.id,
    title: item.title,
  }));
  const defaultIncludedIds = getDefaultBackupFolderIds(backupFolders);

  const toggleFolderBackup = useCallback(
    (folder: DeviceAlbum) => {
      if (isCameraRollFolder(folder.title)) return;
      const includedIds = new Set(
        backupSettings.includedAlbumIds ??
          getDefaultBackupFolderIds(
            albums.map((item) => ({ id: item.album.id, title: item.title })),
          ),
      );
      if (includedIds.has(folder.album.id)) {
        includedIds.delete(folder.album.id);
      } else {
        includedIds.add(folder.album.id);
      }
      for (const album of albums) {
        if (isCameraRollFolder(album.title)) includedIds.add(album.album.id);
      }
      void updateBackupSettings({ includedAlbumIds: [...includedIds] }).catch((err: unknown) => {
        setError(err instanceof Error ? err.message : 'Could not update folder backup settings');
      });
    },
    [albums, backupSettings.includedAlbumIds, updateBackupSettings],
  );
  const toggleGlobalBackup = useCallback(() => {
    void updateBackupSettings({ enabled: !backupSettings.enabled }).catch((err: unknown) => {
      setError(err instanceof Error ? err.message : 'Could not update backup settings');
    });
  }, [backupSettings.enabled, updateBackupSettings]);

  return (
    <View style={[styles.root, { backgroundColor: colors.background }]}>
      <View
        style={[
          styles.header,
          {
            paddingTop: insets.top + 8,
            borderBottomColor: colors.outlineVariant,
            backgroundColor: colors.background,
          },
        ]}
      >
        <Text style={[styles.screenTitle, { color: colors.onSurface }]}>
          {cameraRollOnly ? 'Photos' : 'On device'}
        </Text>
        <View style={styles.headerActions}>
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
          <Pressable
            accessibilityLabel="Open settings"
            onPress={onOpenSettings}
            style={[styles.settingsButton, { backgroundColor: colors.surfaceContainer }]}
            hitSlop={6}
          >
            <MaterialIcons name="settings" size={20} color={colors.onSurfaceVariant} />
          </Pressable>
        </View>
      </View>

      {!cameraRollOnly ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Choose folder. Current folder: ${title}`}
          onPress={() => setFolderPickerOpen(true)}
          style={[styles.folderButton, { borderBottomColor: colors.outlineVariant }]}
        >
          <MaterialIcons name="folder-open" size={19} color={colors.primary} />
          <Text style={[styles.folderTitle, { color: colors.onSurface }]} numberOfLines={1}>
            {title}
          </Text>
          <MaterialIcons name="expand-more" size={22} color={colors.onSurfaceVariant} />
        </Pressable>
      ) : null}

      {error ? (
        <View style={[styles.errorBanner, { backgroundColor: colors.errorContainer }]}>
          <MaterialIcons name="error-outline" size={18} color={colors.onErrorContainer} />
          <Text style={[styles.errorText, { color: colors.onErrorContainer }]}>{error}</Text>
          <Pressable
            onPress={() => (permissionReady ? loadAssets(true) : retryPermission())}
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
        <FlashList
          key={gridColumns}
          data={items}
          numColumns={gridColumns}
          keyExtractor={(item) => item.id}
          renderItem={renderItem}
          onEndReached={loadMore}
          onEndReachedThreshold={0.5}
          onRefresh={() => loadAssets(true, true)}
          refreshing={loading}
          ListFooterComponent={
            loadingMore ? <ActivityIndicator style={styles.footerLoader} color={colors.primary} /> : null
          }
          contentContainerStyle={styles.gridContent}
          showsVerticalScrollIndicator={false}
        />
      )}

      <Modal
        visible={folderPickerOpen}
        transparent
        animationType="slide"
        onRequestClose={() => setFolderPickerOpen(false)}
      >
        <Pressable
          style={[styles.modalBackdrop, { backgroundColor: colors.scrim }]}
          onPress={() => setFolderPickerOpen(false)}
        >
          <View style={[styles.folderSheet, { backgroundColor: colors.surface }]}>
            <View style={styles.sheetHeader}>
              <Text style={[styles.sheetTitle, { color: colors.onSurface }]}>Choose a folder</Text>
              <Pressable onPress={() => setFolderPickerOpen(false)} hitSlop={8}>
                <MaterialIcons name="close" size={22} color={colors.onSurfaceVariant} />
              </Pressable>
            </View>
            <Text style={[styles.folderBackupHint, { color: colors.onSurfaceVariant }]}>
              Camera Roll is selected by default and always included when backup is on. Use the
              switches to include other folders.
            </Text>
            <ScrollView style={styles.folderList} keyboardShouldPersistTaps="handled">
              <FolderRow
                title="All photos"
                count={null}
                selected={!selectedAlbum}
                colors={colors}
                onPress={() => handleSelectAlbum(null)}
              />
              {albums.map((item) => (
                <FolderRow
                  key={item.album.id}
                  title={item.title}
                  count={item.assetCount}
                  selected={selectedAlbum?.album.id === item.album.id}
                  backupEnabled={isBackupFolderEnabled(
                    { id: item.album.id, title: item.title },
                    backupSettings.includedAlbumIds,
                    defaultIncludedIds,
                  )}
                  backupLocked={isCameraRollFolder(item.title)}
                  colors={colors}
                  onPress={() => handleSelectAlbum(item)}
                  onToggleBackup={() => toggleFolderBackup(item)}
                />
              ))}
            </ScrollView>
          </View>
        </Pressable>
      </Modal>

      <Modal
        visible={viewerAsset !== null}
        animationType="fade"
        presentationStyle="fullScreen"
        onRequestClose={closeViewer}
      >
        <View style={[styles.viewer, { backgroundColor: '#000000', paddingTop: insets.top + 8 }]}>
          <View style={styles.viewerHeader}>
            <Pressable onPress={closeViewer} hitSlop={10}>
              <MaterialIcons name="close" size={26} color="#ffffff" />
            </Pressable>
            <Text style={styles.viewerTitle} numberOfLines={1}>
              {viewerInfo?.filename ?? ''}
            </Text>
            <View style={styles.viewerStatus}>
              <MaterialIcons
                name={viewerAsset && ledger[viewerAsset.id] ? 'cloud-done' : 'cloud-upload'}
                size={18}
                color={viewerAsset && ledger[viewerAsset.id] ? '#81c995' : '#ffffff'}
              />
              <Text style={styles.viewerStatusText}>
                {viewerAsset && ledger[viewerAsset.id] ? 'Backed up' : 'Not backed up'}
              </Text>
            </View>
          </View>
          {viewerAsset && viewerInfo?.mediaType === MediaType.VIDEO ? (
            <LocalVideoPlayer uri={viewerInfo.uri} />
          ) : viewerAsset && viewerInfo ? (
            <Image
              source={{ uri: viewerInfo.uri }}
              style={styles.viewerImage}
              contentFit="contain"
              cachePolicy="memory-disk"
            />
          ) : viewerLoading ? (
            <View style={styles.viewerFallback}>
              <ActivityIndicator size="large" color="#ffffff" />
              <Text style={styles.viewerStatusText}>Loading media…</Text>
            </View>
          ) : viewerError ? (
            <View style={styles.viewerFallback}>
              <MaterialIcons name="error-outline" size={48} color="#ffffff" />
              <Text style={styles.viewerStatusText}>{viewerError}</Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Retry opening media"
                onPress={() => {
                  if (viewerAsset) void loadViewerInfo(viewerAsset);
                }}
                style={styles.viewerRetry}
              >
                <Text style={styles.viewerRetryText}>Try again</Text>
              </Pressable>
            </View>
          ) : (
            <View style={styles.viewerFallback}>
              <MaterialIcons name="play-circle-outline" size={64} color="#ffffff" />
              <Text style={styles.viewerStatusText}>Preview unavailable</Text>
            </View>
          )}
        </View>
      </Modal>
    </View>
  );
};

const LocalVideoPlayer: React.FC<{ uri: string }> = ({ uri }) => {
  const player = useVideoPlayer({ uri }, (instance) => {
    instance.loop = false;
  });

  return (
    <VideoView
      player={player}
      style={styles.viewerVideo}
      contentFit="contain"
      nativeControls
    />
  );
};

const FolderRow: React.FC<{
  title: string;
  count: number | null;
  selected: boolean;
  backupEnabled?: boolean;
  backupLocked?: boolean;
  colors: LuminaColors;
  onPress: () => void;
  onToggleBackup?: () => void;
}> = ({
  title,
  count,
  selected,
  backupEnabled,
  backupLocked,
  colors,
  onPress,
  onToggleBackup,
}) => (
  <View style={[styles.folderRow, { borderBottomColor: colors.outlineVariant }]}>
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={count === null ? title : `${title}, ${count} items`}
      accessibilityState={{ selected }}
      onPress={onPress}
      style={styles.folderSelect}
    >
      <MaterialIcons
        name={selected ? 'folder-open' : 'folder'}
        size={22}
        color={selected ? colors.primary : colors.onSurfaceVariant}
      />
      <View style={styles.folderRowText}>
        <Text style={[styles.folderRowTitle, { color: colors.onSurface }]} numberOfLines={1}>
          {title}
        </Text>
        {count !== null ? (
          <Text style={[styles.folderRowCount, { color: colors.onSurfaceVariant }]}>
            {count} items
          </Text>
        ) : null}
      </View>
      {selected ? <MaterialIcons name="check" size={20} color={colors.primary} /> : null}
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
  },
  screenTitle: {
    fontSize: 21,
    fontWeight: '600',
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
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
  folderButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  folderTitle: {
    flex: 1,
    fontSize: 15,
    fontWeight: '600',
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
  tile: {
    marginRight: GRID_GAP,
    marginBottom: GRID_GAP,
    overflow: 'hidden',
  },
  tileImage: {
    width: '100%',
    height: '100%',
  },
  tileFallback: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tileBadges: {
    position: 'absolute',
    right: 5,
    bottom: 5,
  },
  backupBadge: {
    width: 23,
    height: 23,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  videoBadge: {
    position: 'absolute',
    top: 5,
    left: 5,
    width: 23,
    height: 23,
    borderRadius: 12,
    backgroundColor: 'rgba(0,0,0,0.6)',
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
  modalBackdrop: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  folderSheet: {
    maxHeight: '75%',
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    paddingTop: 16,
    paddingBottom: 20,
  },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingBottom: 10,
  },
  sheetTitle: {
    fontSize: 18,
    fontWeight: '600',
  },
  folderList: {
    paddingHorizontal: 18,
  },
  folderBackupHint: {
    fontSize: 12,
    lineHeight: 17,
    paddingHorizontal: 18,
    paddingBottom: 8,
  },
  folderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 14,
    minHeight: 58,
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
  viewer: {
    flex: 1,
  },
  viewerHeader: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
  },
  viewerTitle: {
    flex: 1,
    color: '#ffffff',
    fontSize: 14,
    fontWeight: '500',
  },
  viewerStatus: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  viewerStatusText: {
    color: '#ffffff',
    fontSize: 12,
  },
  viewerImage: {
    flex: 1,
    width: '100%',
  },
  viewerVideo: {
    flex: 1,
  },
  viewerFallback: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
  },
  viewerRetry: {
    paddingHorizontal: 18,
    paddingVertical: 10,
    borderRadius: 20,
    backgroundColor: '#ffffff',
  },
  viewerRetryText: {
    color: '#000000',
    fontSize: 14,
    fontWeight: '600',
  },
});
