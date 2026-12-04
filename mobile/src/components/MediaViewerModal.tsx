import { MaterialIcons } from '@expo/vector-icons';
import { File, Paths } from 'expo-file-system';
import * as Haptics from 'expo-haptics';
import { Image } from 'expo-image';
import * as MediaLibrary from 'expo-media-library';
import {
  type Asset,
  type AssetInfo,
  type Location,
  MediaType,
} from 'expo-media-library';
import * as Sharing from 'expo-sharing';
import { useVideoPlayer, VideoView } from 'expo-video';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  KeyboardAvoidingView,
  Modal,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native';
import { Gesture, GestureDetector, GestureHandlerRootView } from 'react-native-gesture-handler';
import Animated, {
  runOnJS,
  type SharedValue,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  useAppActions,
  useAppAuth,
  useLibrary,
  useTheme,
  useTransferStatus,
} from '../context/AppContext';
import type { BackupLedgerEntry } from '../storage/store';
import type { LuminaColors } from '../theme/tokens';
import type { MediaItem } from '../types/media';
import { formatBytes, formatDuration, formatFullDateTime } from '../utils/format';
import { getCachedVideoThumbSync } from '../utils/videoThumbs';
import { AlbumPickerModal } from './AlbumPickerModal';

interface MediaViewerModalProps {
  visible: boolean;
  items?: MediaItem[];
  deviceAssets?: Asset[];
  ledger?: Record<string, BackupLedgerEntry>;
  initialIndex: number;
  onIndexChange: (index: number) => void;
  onAssetDeleted?: (assetId: string) => void;
  onClose: () => void;
}

type ViewerEntry =
  | { source: 'cloud'; id: string; item: MediaItem }
  | { source: 'device'; id: string; asset: Asset };

interface DeviceAssetDetails {
  info: AssetInfo;
  exif: Record<string, unknown> | null;
  location: Location | null;
  isFavorite: boolean;
}

const viewerKeyExtractor = (entry: ViewerEntry) => entry.id;

interface PhotoSlideProps {
  isActive: boolean;
  screenW: number;
  screenH: number;
  previewUri: string | null;
  originalUri: string | null;
  headers?: Record<string, string>;
  cacheKeyPreview?: string;
  cacheKeyOriginal?: string;
  loading?: boolean;
  error?: string | null;
  retryAsset?: Asset;
  onRetry?: (asset: Asset) => void;
  onSingleTap: () => void;
  onZoomChange: (zoomed: boolean) => void;
  onDismiss: () => void;
  backdropOpacity: SharedValue<number>;
}

const PhotoSlide = React.memo<PhotoSlideProps>(function PhotoSlide({
  isActive,
  screenW,
  screenH,
  previewUri,
  originalUri,
  headers,
  cacheKeyPreview,
  cacheKeyOriginal,
  loading,
  error,
  retryAsset,
  onRetry,
  onSingleTap,
  onZoomChange,
  onDismiss,
  backdropOpacity,
}) {
  const scale = useSharedValue(1);
  const savedScale = useSharedValue(1);
  const translateX = useSharedValue(0);
  const translateY = useSharedValue(0);
  const savedX = useSharedValue(0);
  const savedY = useSharedValue(0);
  const dismissY = useSharedValue(0);

  useEffect(() => {
    if (!isActive) {
      scale.set(1);
      savedScale.set(1);
      translateX.set(0);
      translateY.set(0);
      savedX.set(0);
      savedY.set(0);
      dismissY.set(0);
    }
  }, [isActive, scale, savedScale, translateX, translateY, savedX, savedY, dismissY]);

  const composed = useMemo(() => {
    const pinch = Gesture.Pinch()
      .onUpdate((e) => {
        const next = Math.max(1, Math.min(5, savedScale.get() * e.scale));
        scale.set(next);
      })
      .onEnd(() => {
        if (scale.get() <= 1.05) {
          scale.set(withSpring(1));
          savedScale.set(1);
          translateX.set(withSpring(0));
          translateY.set(withSpring(0));
          savedX.set(0);
          savedY.set(0);
          runOnJS(onZoomChange)(false);
        } else {
          savedScale.set(scale.get());
          runOnJS(onZoomChange)(true);
        }
      });

    const pan = Gesture.Pan()
      .activeOffsetY([-12, 12])
      .failOffsetX([-18, 18])
      .onUpdate((e) => {
        const currentSavedScale = savedScale.get();
        if (currentSavedScale > 1.05) {
          const maxX = ((currentSavedScale - 1) * screenW) / 2;
          const maxY = ((currentSavedScale - 1) * screenH) / 2;
          translateX.set(Math.max(-maxX, Math.min(maxX, savedX.get() + e.translationX)));
          translateY.set(Math.max(-maxY, Math.min(maxY, savedY.get() + e.translationY)));
        } else if (e.translationY > 0) {
          dismissY.set(e.translationY);
          backdropOpacity.set(Math.max(0.25, 1 - e.translationY / 380));
        }
      })
      .onEnd((e) => {
        if (savedScale.get() > 1.05) {
          savedX.set(translateX.get());
          savedY.set(translateY.get());
        } else if (dismissY.get() > 120 || e.velocityY > 900) {
          backdropOpacity.set(withTiming(0, { duration: 150 }));
          dismissY.set(
            withTiming(screenH, { duration: 160 }, (done) => {
              if (done) {
                runOnJS(onDismiss)();
              }
            }),
          );
        } else {
          dismissY.set(withSpring(0));
          backdropOpacity.set(withTiming(1, { duration: 150 }));
        }
      });

    const doubleTap = Gesture.Tap()
      .numberOfTaps(2)
      .onEnd((e) => {
        if (savedScale.get() > 1.05) {
          scale.set(withSpring(1));
          savedScale.set(1);
          translateX.set(withSpring(0));
          translateY.set(withSpring(0));
          savedX.set(0);
          savedY.set(0);
          runOnJS(onZoomChange)(false);
        } else {
          const target = 2.5;
          const dx = (screenW / 2 - e.x) * (target - 1);
          const dy = (screenH / 2 - e.y) * (target - 1);
          const maxX = ((target - 1) * screenW) / 2;
          const maxY = ((target - 1) * screenH) / 2;
          const clampedX = Math.max(-maxX, Math.min(maxX, dx));
          const clampedY = Math.max(-maxY, Math.min(maxY, dy));
          scale.set(withSpring(target));
          savedScale.set(target);
          translateX.set(withSpring(clampedX));
          translateY.set(withSpring(clampedY));
          savedX.set(clampedX);
          savedY.set(clampedY);
          runOnJS(onZoomChange)(true);
        }
      });

    const singleTap = Gesture.Tap()
      .numberOfTaps(1)
      .requireExternalGestureToFail(doubleTap)
      .onEnd(() => {
        runOnJS(onSingleTap)();
      });

    return Gesture.Simultaneous(pinch, pan, Gesture.Exclusive(doubleTap, singleTap));
  }, [
    screenW,
    screenH,
    scale,
    savedScale,
    translateX,
    translateY,
    savedX,
    savedY,
    dismissY,
    backdropOpacity,
    onZoomChange,
    onDismiss,
    onSingleTap,
  ]);

  const animStyle = useAnimatedStyle(() => ({
    transform: [
      { translateX: translateX.get() },
      { translateY: translateY.get() + dismissY.get() },
      { scale: scale.get() },
    ],
  }));

  const slideDims = useMemo(() => ({ width: screenW, height: screenH }), [screenW, screenH]);

  const imageSource = useMemo(() => {
    const uri = isActive ? originalUri : previewUri;
    if (!uri) return null;
    return {
      uri,
      ...(headers ? { headers } : {}),
      ...(cacheKeyOriginal || cacheKeyPreview
        ? { cacheKey: isActive ? cacheKeyOriginal : cacheKeyPreview }
        : {}),
    };
  }, [isActive, originalUri, previewUri, headers, cacheKeyOriginal, cacheKeyPreview]);

  const placeholderSource = useMemo(() => {
    if (!previewUri) return undefined;
    return {
      uri: previewUri,
      ...(headers ? { headers } : {}),
      ...(cacheKeyPreview ? { cacheKey: cacheKeyPreview } : {}),
    };
  }, [previewUri, headers, cacheKeyPreview]);

  const handleRetry = useCallback(() => {
    if (retryAsset && onRetry) {
      onRetry(retryAsset);
    }
  }, [retryAsset, onRetry]);

  if (error) {
    return (
      <Pressable onPress={onSingleTap} style={[styles.slide, slideDims]}>
        <View style={styles.fallbackBox}>
          <MaterialIcons name="error-outline" size={48} color="#ffffff" />
          <Text style={styles.fallbackText}>{error}</Text>
          {retryAsset && onRetry ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Retry opening media"
              onPress={handleRetry}
              style={styles.retryBtn}
            >
              <Text style={styles.retryText}>Try again</Text>
            </Pressable>
          ) : null}
        </View>
      </Pressable>
    );
  }

  if (loading || !imageSource) {
    return (
      <Pressable onPress={onSingleTap} style={[styles.slide, slideDims]}>
        <ActivityIndicator size="large" color="#ffffff" />
      </Pressable>
    );
  }

  return (
    <View style={[styles.slide, slideDims]}>
      <GestureDetector gesture={composed}>
        <Animated.View style={[styles.slideInner, slideDims, animStyle]}>
          <Image
            source={imageSource}
            placeholder={placeholderSource}
            placeholderContentFit="contain"
            style={slideDims}
            contentFit="contain"
            cachePolicy="memory-disk"
            transition={150}
          />
        </Animated.View>
      </GestureDetector>
    </View>
  );
});

interface VideoSlideProps {
  isActive: boolean;
  screenW: number;
  screenH: number;
  videoUri: string | null;
  posterUri?: string | null;
  headers?: Record<string, string>;
  cacheKeyPoster?: string;
  onSingleTap: () => void;
  onDismiss: () => void;
  backdropOpacity: SharedValue<number>;
}

const VideoSlide = React.memo<VideoSlideProps>(function VideoSlide({
  isActive,
  screenW,
  screenH,
  videoUri,
  posterUri,
  headers,
  cacheKeyPoster,
  onSingleTap,
  onDismiss,
  backdropOpacity,
}) {
  const dismissY = useSharedValue(0);

  const playerSource = useMemo(() => {
    if (!isActive || !videoUri) return null;
    return headers ? { uri: videoUri, headers } : { uri: videoUri };
  }, [isActive, videoUri, headers]);

  const player = useVideoPlayer(playerSource, (p) => {
    p.loop = false;
    if (isActive && videoUri) {
      p.play();
    }
  });

  useEffect(() => {
    if (!isActive) {
      dismissY.set(0);
    }
    try {
      if (isActive && videoUri) {
        player.play();
      } else {
        player.pause();
      }
    } catch {
      // Ignore if released
    }
  }, [isActive, videoUri, player, dismissY]);

  const dismissPan = useMemo(
    () =>
      Gesture.Pan()
        .activeOffsetY([20, 9999])
        .failOffsetX([-20, 20])
        .onUpdate((e) => {
          if (e.translationY > 0) {
            dismissY.set(e.translationY);
            backdropOpacity.set(Math.max(0.25, 1 - e.translationY / 380));
          }
        })
        .onEnd((e) => {
          if (dismissY.get() > 120 || e.velocityY > 900) {
            backdropOpacity.set(withTiming(0, { duration: 150 }));
            dismissY.set(
              withTiming(screenH, { duration: 160 }, (done) => {
                if (done) {
                  runOnJS(onDismiss)();
                }
              }),
            );
          } else {
            dismissY.set(withSpring(0));
            backdropOpacity.set(withTiming(1, { duration: 150 }));
          }
        }),
    [dismissY, backdropOpacity, screenH, onDismiss],
  );

  const animStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: dismissY.get() }],
  }));

  const slideDims = useMemo(() => ({ width: screenW, height: screenH }), [screenW, screenH]);
  const videoDims = useMemo(
    () => ({ width: screenW, height: screenH * 0.78 }),
    [screenW, screenH],
  );
  const posterSource = useMemo(() => {
    if (!posterUri) return null;
    return {
      uri: posterUri,
      ...(headers ? { headers } : {}),
      ...(cacheKeyPoster ? { cacheKey: cacheKeyPoster } : {}),
    };
  }, [posterUri, headers, cacheKeyPoster]);

  if (!isActive || !videoUri) {
    return (
      <Pressable onPress={onSingleTap} style={[styles.slide, slideDims]}>
        {posterSource ? (
          <Image
            source={posterSource}
            style={slideDims}
            contentFit="contain"
            cachePolicy="memory-disk"
          />
        ) : null}
        <View style={styles.videoPlayOverlay}>
          <MaterialIcons name="play-circle-outline" size={64} color="#ffffff" />
        </View>
      </Pressable>
    );
  }

  return (
    <GestureDetector gesture={dismissPan}>
      <Animated.View style={[styles.slide, slideDims, animStyle]}>
        <VideoView
          player={player}
          style={videoDims}
          contentFit="contain"
          nativeControls
          fullscreenOptions={{ enable: true }}
        />
      </Animated.View>
    </GestureDetector>
  );
});

function formatDeviceExifSummary(exif: Record<string, unknown> | null): {
  cameraTitle: string | null;
  cameraSpecs: string;
} {
  if (!exif) return { cameraTitle: null, cameraSpecs: '' };
  const make = typeof exif.Make === 'string' ? exif.Make.trim() : '';
  const model = typeof exif.Model === 'string' ? exif.Model.trim() : '';
  const cameraTitle = [make, model].filter(Boolean).join(' ') || null;
  if (!cameraTitle) return { cameraTitle: null, cameraSpecs: '' };

  const lens = typeof exif.LensModel === 'string' ? exif.LensModel.trim() : null;
  const fNumber =
    typeof exif.FNumber === 'number'
      ? `f/${exif.FNumber}`
      : typeof exif.ApertureValue === 'number'
        ? `f/${exif.ApertureValue.toFixed(1)}`
        : null;
  const exposure =
    typeof exif.ExposureTime === 'number' && exif.ExposureTime > 0
      ? exif.ExposureTime < 1
        ? `1/${Math.round(1 / exif.ExposureTime)}s`
        : `${exif.ExposureTime.toFixed(1)}s`
      : null;
  const focal = typeof exif.FocalLength === 'number' ? `${Math.round(exif.FocalLength)}mm` : null;
  const isoRaw = Array.isArray(exif.ISOSpeedRatings)
    ? exif.ISOSpeedRatings[0]
    : exif.ISOSpeedRatings;
  const iso = typeof isoRaw === 'number' ? `ISO ${isoRaw}` : null;

  const cameraSpecs =
    [lens, fNumber, exposure, focal, iso].filter(Boolean).join('  •  ') || 'Camera EXIF';
  return { cameraTitle, cameraSpecs };
}

export const MediaViewerModal: React.FC<MediaViewerModalProps> = ({
  visible,
  items,
  deviceAssets,
  ledger,
  initialIndex,
  onIndexChange,
  onAssetDeleted,
  onClose,
}) => {
  const { colors } = useTheme();
  const { client } = useAppAuth();
  const { activeMedia } = useLibrary();
  const { isBackupRunning } = useTransferStatus();
  const {
    toggleFavorite,
    batchTrash,
    deleteMediaPermanently,
    updateCaption,
    triggerBackup,
  } = useAppActions();
  const insets = useSafeAreaInsets();
  const { width: screenW, height: screenH } = useWindowDimensions();
  const listRef = useRef<FlatList<ViewerEntry>>(null);
  const lastTempFileRef = useRef<File | null>(null);

  const entries = useMemo<ViewerEntry[]>(() => {
    if (deviceAssets) {
      return deviceAssets.map((asset) => ({ source: 'device', id: asset.id, asset }));
    }
    return (items ?? []).map((item) => ({ source: 'cloud', id: item.id, item }));
  }, [deviceAssets, items]);

  const cleanupLastTempFile = useCallback(() => {
    const prev = lastTempFileRef.current;
    lastTempFileRef.current = null;
    if (prev) {
      try {
        if (prev.exists) prev.delete();
      } catch {
        // Ignore cleanup failure
      }
    }
  }, []);

  useEffect(() => {
    if (!visible) {
      cleanupLastTempFile();
    }
    return cleanupLastTempFile;
  }, [visible, cleanupLastTempFile]);

  const currentIndex = Math.max(0, Math.min(initialIndex, Math.max(entries.length - 1, 0)));
  const [chromeVisible, setChromeVisible] = useState(true);
  const [isZoomed, setIsZoomed] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const [albumPickerOpen, setAlbumPickerOpen] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [captionDraftState, setCaptionDraftState] = useState<{
    itemId: string;
    value: string;
  } | null>(null);

  // Device asset metadata cache
  const [deviceDetailsById, setDeviceDetailsById] = useState<Record<string, DeviceAssetDetails>>(
    {},
  );
  const [deviceLoadingById, setDeviceLoadingById] = useState<Record<string, boolean>>({});
  const [deviceErrorById, setDeviceErrorById] = useState<Record<string, string>>({});

  const backdropOpacity = useSharedValue(1);
  const backdropStyle = useAnimatedStyle(() => ({
    opacity: backdropOpacity.get(),
  }));

  useEffect(() => {
    if (visible) {
      backdropOpacity.set(1);
    } else {
      setInfoOpen(false);
      setAlbumPickerOpen(false);
      setIsZoomed(false);
      setChromeVisible(true);
    }
  }, [visible, backdropOpacity]);

  const loadDeviceAssetDetails = useCallback(async (asset: Asset) => {
    setDeviceLoadingById((prev) => ({ ...prev, [asset.id]: true }));
    setDeviceErrorById((prev) => {
      if (!prev[asset.id]) return prev;
      const next = { ...prev };
      delete next[asset.id];
      return next;
    });

    try {
      const [info, isFavorite, location, exif] = await Promise.all([
        asset.getInfo(),
        asset.getFavorite().catch(() => null),
        asset.getLocation().catch(() => null),
        asset.getExif().catch(() => null),
      ]);
      setDeviceDetailsById((prev) => ({
        ...prev,
        [asset.id]: {
          info,
          exif,
          location,
          isFavorite: typeof isFavorite === 'boolean' ? isFavorite : Boolean(info.isFavorite),
        },
      }));
    } catch (err) {
      setDeviceErrorById((prev) => ({
        ...prev,
        [asset.id]: err instanceof Error ? err.message : 'Could not open this item',
      }));
    } finally {
      setDeviceLoadingById((prev) => ({ ...prev, [asset.id]: false }));
    }
  }, []);

  useEffect(() => {
    if (!visible || entries.length === 0) return;
    const indicesToLoad = [currentIndex - 1, currentIndex, currentIndex + 1].filter(
      (idx) => idx >= 0 && idx < entries.length,
    );
    for (const idx of indicesToLoad) {
      const entry = entries[idx];
      if (
        entry?.source === 'device' &&
        !deviceDetailsById[entry.id] &&
        !deviceLoadingById[entry.id]
      ) {
        void loadDeviceAssetDetails(entry.asset);
      }
    }
  }, [
    visible,
    currentIndex,
    entries,
    deviceDetailsById,
    deviceLoadingById,
    loadDeviceAssetDetails,
  ]);

  const currentEntry = entries[currentIndex] ?? null;
  const currentCloudItem = currentEntry?.source === 'cloud' ? currentEntry.item : null;
  const currentDeviceAsset = currentEntry?.source === 'device' ? currentEntry.asset : null;
  const currentDeviceDetails = currentDeviceAsset
    ? deviceDetailsById[currentDeviceAsset.id] ?? null
    : null;
  const currentLedger = currentDeviceAsset ? ledger?.[currentDeviceAsset.id] : undefined;

  const syncedServerMediaItem = useMemo(() => {
    if (currentCloudItem) return currentCloudItem;
    if (!currentLedger?.serverMediaId) return null;
    return activeMedia.find((m) => m.id === currentLedger.serverMediaId) ?? null;
  }, [currentCloudItem, currentLedger?.serverMediaId, activeMedia]);

  const albumTargetMediaId = currentCloudItem
    ? !currentCloudItem.is_trashed
      ? currentCloudItem.id
      : null
    : currentLedger?.serverMediaId ?? null;

  const captionDraft =
    currentCloudItem && captionDraftState?.itemId === currentCloudItem.id
      ? captionDraftState.value
      : currentCloudItem?.caption ?? '';

  const authHeaders = useMemo(() => client.getAuthHeaders(), [client]);

  const toggleChrome = useCallback(() => {
    setChromeVisible((v) => !v);
  }, []);

  const handleDownloadToTemp = useCallback(
    async (item: MediaItem) => {
      cleanupLastTempFile();
      const url = client.getFileUrl(item.id);
      const safeName = item.filename.replace(/[^a-zA-Z0-9._-]/g, '_');
      const target = new File(Paths.cache, `share_${item.id}_${safeName}`);
      const downloaded = await File.downloadFileAsync(url, target, {
        headers: authHeaders,
        idempotent: true,
      });
      lastTempFileRef.current = target;
      return downloaded;
    },
    [client, authHeaders, cleanupLastTempFile],
  );

  const handleShare = useCallback(async () => {
    if (!currentEntry || busyAction) return;
    setBusyAction('Sharing...');
    try {
      const available = await Sharing.isAvailableAsync();
      if (!available) {
        Alert.alert('Sharing unavailable', 'System share sheet is not available on this device.');
        return;
      }
      if (currentEntry.source === 'cloud') {
        const downloaded = await handleDownloadToTemp(currentEntry.item);
        await Sharing.shareAsync(downloaded.uri, { mimeType: currentEntry.item.mime_type });
      } else {
        const info = currentDeviceDetails?.info ?? (await currentEntry.asset.getInfo());
        await Sharing.shareAsync(info.uri);
      }
    } catch (err) {
      Alert.alert('Share failed', err instanceof Error ? err.message : 'Unable to share file');
    } finally {
      setBusyAction(null);
    }
  }, [currentEntry, currentDeviceDetails, busyAction, handleDownloadToTemp]);

  const handleSaveToDevice = useCallback(async () => {
    if (!currentCloudItem || busyAction) return;
    setBusyAction('Saving...');
    try {
      const perm = await MediaLibrary.requestPermissionsAsync();
      if (!perm.granted) {
        Alert.alert('Permission needed', 'Allow photo library access to save files to your device.');
        return;
      }
      const downloaded = await handleDownloadToTemp(currentCloudItem);
      try {
        await MediaLibrary.Asset.create(downloaded.uri);
        Alert.alert('Saved', `${currentCloudItem.filename} saved to your device library.`);
      } finally {
        cleanupLastTempFile();
      }
    } catch (err) {
      Alert.alert('Save failed', err instanceof Error ? err.message : 'Unable to save file');
    } finally {
      setBusyAction(null);
    }
  }, [currentCloudItem, busyAction, handleDownloadToTemp, cleanupLastTempFile]);

  const handleBackupNow = useCallback(async () => {
    if (isBackupRunning || busyAction) return;
    setBusyAction('Backing up...');
    try {
      await triggerBackup(true);
    } catch (err) {
      Alert.alert('Backup failed', err instanceof Error ? err.message : 'Unable to run backup');
    } finally {
      setBusyAction(null);
    }
  }, [isBackupRunning, busyAction, triggerBackup]);

  const handleTrashOrRestore = useCallback(async () => {
    if (!currentCloudItem) return;
    const nextTrashed = !currentCloudItem.is_trashed;
    await batchTrash([currentCloudItem.id], nextTrashed);
    if (entries.length <= 1) {
      onClose();
    }
  }, [currentCloudItem, batchTrash, entries.length, onClose]);

  const handleDeleteForever = useCallback(() => {
    if (!currentCloudItem) return;
    Alert.alert(
      'Delete permanently?',
      `This will permanently delete "${currentCloudItem.filename}" from the server.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: async () => {
            await deleteMediaPermanently(currentCloudItem.id);
            if (entries.length <= 1) {
              onClose();
            }
          },
        },
      ],
    );
  }, [currentCloudItem, deleteMediaPermanently, entries.length, onClose]);

  const handleDeleteFromDevice = useCallback(() => {
    if (!currentDeviceAsset || busyAction) return;
    const filename = currentDeviceDetails?.info.filename ?? 'this item';
    Alert.alert(
      'Delete from device?',
      `This will delete "${filename}" from your device library.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: async () => {
            setBusyAction('Deleting...');
            try {
              await currentDeviceAsset.delete();
              const deletedId = currentDeviceAsset.id;
              onAssetDeleted?.(deletedId);
              if (entries.length <= 1) {
                onClose();
              }
            } catch (err) {
              Alert.alert(
                'Delete failed',
                err instanceof Error ? err.message : 'Could not delete this item from device',
              );
            } finally {
              setBusyAction(null);
            }
          },
        },
      ],
    );
  }, [
    currentDeviceAsset,
    currentDeviceDetails,
    busyAction,
    onAssetDeleted,
    entries.length,
    onClose,
  ]);

  const handleSaveCaption = useCallback(async () => {
    if (!currentCloudItem) return;
    setBusyAction('Saving caption...');
    try {
      await updateCaption(currentCloudItem.id, captionDraft);
    } finally {
      setBusyAction(null);
    }
  }, [currentCloudItem, updateCaption, captionDraft]);

  const handleToggleFav = useCallback(async () => {
    if (!currentEntry || busyAction) return;
    Haptics.selectionAsync().catch(() => {});
    if (currentEntry.source === 'cloud') {
      await toggleFavorite(currentEntry.item);
      return;
    }

    const asset = currentEntry.asset;
    const prevFav = currentDeviceDetails?.isFavorite ?? false;
    const nextFav = !prevFav;
    setDeviceDetailsById((prev) => {
      const existing = prev[asset.id];
      if (!existing) return prev;
      return { ...prev, [asset.id]: { ...existing, isFavorite: nextFav } };
    });
    try {
      await asset.setFavorite(nextFav);
      if (syncedServerMediaItem && syncedServerMediaItem.is_favorite !== nextFav) {
        await toggleFavorite(syncedServerMediaItem);
      }
    } catch (err) {
      setDeviceDetailsById((prev) => {
        const existing = prev[asset.id];
        if (!existing) return prev;
        return { ...prev, [asset.id]: { ...existing, isFavorite: prevFav } };
      });
      Alert.alert(
        'Favorite failed',
        err instanceof Error ? err.message : 'Could not update favorite status',
      );
    }
  }, [currentEntry, currentDeviceDetails, busyAction, syncedServerMediaItem, toggleFavorite]);

  const getItemLayout = useCallback(
    (_: ArrayLike<ViewerEntry> | null | undefined, index: number) => ({
      length: screenW,
      offset: screenW * index,
      index,
    }),
    [screenW],
  );

  const handleMomentumScrollEnd = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      const idx = Math.round(e.nativeEvent.contentOffset.x / Math.max(1, screenW));
      if (idx >= 0 && idx < entries.length) {
        onIndexChange(idx);
        setIsZoomed(false);
      }
    },
    [screenW, entries.length, onIndexChange],
  );

  const handleRetryDeviceAsset = useCallback(
    (asset: Asset) => {
      void loadDeviceAssetDetails(asset);
    },
    [loadDeviceAssetDetails],
  );

  const renderSlide = useCallback(
    ({ item: entry, index }: { item: ViewerEntry; index: number }) => {
      const active = index === currentIndex;

      if (entry.source === 'cloud') {
        const { item } = entry;
        if (item.kind === 'video') {
          return (
            <VideoSlide
              isActive={active}
              screenW={screenW}
              screenH={screenH}
              videoUri={client.getFileUrl(item.id)}
              posterUri={client.getThumbUrl(item.id, 'lg')}
              headers={authHeaders}
              cacheKeyPoster={`${item.sha256}-lg`}
              onSingleTap={toggleChrome}
              onDismiss={onClose}
              backdropOpacity={backdropOpacity}
            />
          );
        }
        return (
          <PhotoSlide
            isActive={active}
            screenW={screenW}
            screenH={screenH}
            previewUri={client.getThumbUrl(item.id, 'lg')}
            originalUri={client.getFileUrl(item.id)}
            headers={authHeaders}
            cacheKeyPreview={`${item.sha256}-lg`}
            cacheKeyOriginal={`${item.sha256}-orig`}
            onSingleTap={toggleChrome}
            onZoomChange={setIsZoomed}
            onDismiss={onClose}
            backdropOpacity={backdropOpacity}
          />
        );
      }

      const details = deviceDetailsById[entry.id];
      const loading = Boolean(deviceLoadingById[entry.id]);
      const error = deviceErrorById[entry.id] ?? null;

      if (details?.info.mediaType === MediaType.VIDEO) {
        return (
          <VideoSlide
            isActive={active}
            screenW={screenW}
            screenH={screenH}
            videoUri={details.info.uri}
            posterUri={getCachedVideoThumbSync(entry.id) ?? undefined}
            onSingleTap={toggleChrome}
            onDismiss={onClose}
            backdropOpacity={backdropOpacity}
          />
        );
      }

      return (
        <PhotoSlide
          isActive={active}
          screenW={screenW}
          screenH={screenH}
          previewUri={details?.info.uri ?? null}
          originalUri={details?.info.uri ?? null}
          loading={loading}
          error={error}
          retryAsset={entry.asset}
          onRetry={handleRetryDeviceAsset}
          onSingleTap={toggleChrome}
          onZoomChange={setIsZoomed}
          onDismiss={onClose}
          backdropOpacity={backdropOpacity}
        />
      );
    },
    [
      currentIndex,
      screenW,
      screenH,
      client,
      authHeaders,
      toggleChrome,
      onClose,
      backdropOpacity,
      deviceDetailsById,
      deviceLoadingById,
      deviceErrorById,
      handleRetryDeviceAsset,
    ],
  );

  const topBarStyle = useMemo(
    () => [styles.topBar, { paddingTop: insets.top + 8 }],
    [insets.top],
  );
  const bottomBarStyle = useMemo(
    () => [styles.bottomBar, { paddingBottom: Math.max(insets.bottom, 14) }],
    [insets.bottom],
  );
  const infoSheetStyle = useMemo(
    () => [
      styles.infoSheet,
      { backgroundColor: colors.surface, paddingBottom: Math.max(insets.bottom, 20) },
    ],
    [colors.surface, insets.bottom],
  );
  const infoScrollStyle = useMemo(() => ({ maxHeight: screenH * 0.68 }), [screenH]);

  const openInfo = useCallback(() => setInfoOpen(true), []);
  const closeInfo = useCallback(() => setInfoOpen(false), []);
  const openAlbumPicker = useCallback(() => setAlbumPickerOpen(true), []);
  const closeAlbumPicker = useCallback(() => setAlbumPickerOpen(false), []);

  if (!visible || entries.length === 0 || !currentEntry) {
    return null;
  }

  const isFavorite = currentCloudItem
    ? currentCloudItem.is_favorite
    : Boolean(currentDeviceDetails?.isFavorite);

  const takenLabel = currentCloudItem
    ? formatFullDateTime(currentCloudItem.taken_at)
    : currentDeviceDetails?.info.creationTime
      ? formatFullDateTime(new Date(currentDeviceDetails.info.creationTime).toISOString())
      : currentDeviceDetails?.info.filename ?? 'Device media';

  const deviceExifSummary = formatDeviceExifSummary(currentDeviceDetails?.exif ?? null);

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose} statusBarTranslucent>
      <GestureHandlerRootView style={styles.modalRoot}>
        <Animated.View style={[styles.backdrop, backdropStyle]}>
          <FlatList
            ref={listRef}
            data={entries}
            horizontal
            pagingEnabled
            scrollEnabled={!isZoomed}
            showsHorizontalScrollIndicator={false}
            keyExtractor={viewerKeyExtractor}
            initialScrollIndex={Math.max(0, Math.min(entries.length - 1, initialIndex))}
            getItemLayout={getItemLayout}
            windowSize={3}
            initialNumToRender={1}
            maxToRenderPerBatch={2}
            removeClippedSubviews
            onMomentumScrollEnd={handleMomentumScrollEnd}
            renderItem={renderSlide}
          />

          {/* Top Bar */}
          {chromeVisible ? (
            <View style={topBarStyle}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Close viewer"
                onPress={onClose}
                style={styles.iconBtn}
                hitSlop={10}
              >
                <MaterialIcons name="arrow-back" size={24} color="#ffffff" />
              </Pressable>

              <View style={styles.topCenter}>
                <Text style={styles.topDate} numberOfLines={1}>
                  {takenLabel}
                </Text>
                <Text style={styles.topSub} numberOfLines={1}>
                  {currentIndex + 1} / {entries.length}
                </Text>
              </View>

              <View style={styles.topRight}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={isFavorite ? 'Remove favorite' : 'Favorite'}
                  onPress={handleToggleFav}
                  style={styles.iconBtn}
                  hitSlop={10}
                >
                  <MaterialIcons
                    name={isFavorite ? 'star' : 'star-border'}
                    size={24}
                    color={isFavorite ? '#fbbc04' : '#ffffff'}
                  />
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Media details"
                  onPress={openInfo}
                  style={styles.iconBtn}
                  hitSlop={10}
                >
                  <MaterialIcons name="info-outline" size={24} color="#ffffff" />
                </Pressable>
              </View>
            </View>
          ) : null}

          {/* Bottom Action Bar */}
          {chromeVisible ? (
            <View style={bottomBarStyle}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Share"
                onPress={handleShare}
                style={styles.bottomAction}
              >
                <MaterialIcons name="share" size={22} color="#ffffff" />
                <Text style={styles.bottomLabel}>Share</Text>
              </Pressable>

              {albumTargetMediaId ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Add to album"
                  onPress={openAlbumPicker}
                  style={styles.bottomAction}
                >
                  <MaterialIcons name="add-photo-alternate" size={22} color="#ffffff" />
                  <Text style={styles.bottomLabel}>Album</Text>
                </Pressable>
              ) : null}

              {currentCloudItem ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Save to device"
                  onPress={handleSaveToDevice}
                  style={styles.bottomAction}
                >
                  <MaterialIcons name="download" size={22} color="#ffffff" />
                  <Text style={styles.bottomLabel}>Save</Text>
                </Pressable>
              ) : (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={currentLedger ? 'Backed up' : 'Back up now'}
                  onPress={currentLedger ? undefined : handleBackupNow}
                  style={styles.bottomAction}
                >
                  <MaterialIcons
                    name={currentLedger ? 'cloud-done' : 'cloud-upload'}
                    size={22}
                    color={currentLedger ? '#81c995' : '#ffffff'}
                  />
                  <Text style={[styles.bottomLabel, currentLedger ? styles.backedUpLabel : null]}>
                    {currentLedger ? 'Backed up' : 'Back up'}
                  </Text>
                </Pressable>
              )}

              {currentCloudItem ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={currentCloudItem.is_trashed ? 'Restore' : 'Move to trash'}
                  onPress={handleTrashOrRestore}
                  style={styles.bottomAction}
                >
                  <MaterialIcons
                    name={currentCloudItem.is_trashed ? 'restore-from-trash' : 'delete-outline'}
                    size={22}
                    color="#ffffff"
                  />
                  <Text style={styles.bottomLabel}>
                    {currentCloudItem.is_trashed ? 'Restore' : 'Trash'}
                  </Text>
                </Pressable>
              ) : (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Delete from device"
                  onPress={handleDeleteFromDevice}
                  style={styles.bottomAction}
                >
                  <MaterialIcons name="delete-outline" size={22} color="#ffffff" />
                  <Text style={styles.bottomLabel}>Delete</Text>
                </Pressable>
              )}

              {currentCloudItem?.is_trashed ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Delete permanently"
                  onPress={handleDeleteForever}
                  style={styles.bottomAction}
                >
                  <MaterialIcons name="delete-forever" size={22} color="#f2b8b5" />
                  <Text style={[styles.bottomLabel, styles.destructiveLabel]}>Delete</Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}

          {busyAction ? (
            <View style={styles.busyToast}>
              <ActivityIndicator size="small" color="#ffffff" />
              <Text style={styles.busyText}>{busyAction}</Text>
            </View>
          ) : null}
        </Animated.View>

        {/* EXIF & Metadata Info Sheet (in-modal overlay avoids iOS nested Modal conflicts) */}
        {infoOpen ? (
          <KeyboardAvoidingView
            behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
            keyboardVerticalOffset={insets.top}
            style={styles.infoOverlay}
          >
            <Pressable
              style={[styles.infoBackdrop, { backgroundColor: colors.scrim }]}
              onPress={closeInfo}
            >
              <Pressable style={infoSheetStyle} onPress={(e) => e.stopPropagation()}>
                <View style={styles.infoHandle} />
                <View style={styles.infoHeader}>
                  <Text style={[styles.infoTitle, { color: colors.onSurface }]}>Details</Text>
                  <Pressable onPress={closeInfo} hitSlop={8}>
                    <MaterialIcons name="close" size={22} color={colors.onSurfaceVariant} />
                  </Pressable>
                </View>

                {currentCloudItem ? (
                  <ScrollView
                    showsVerticalScrollIndicator={false}
                    keyboardShouldPersistTaps="handled"
                    keyboardDismissMode="on-drag"
                    style={infoScrollStyle}
                  >
                    <View style={styles.captionBox}>
                      <TextInput
                        value={captionDraft}
                        onChangeText={(value) => {
                          setCaptionDraftState({ itemId: currentCloudItem.id, value });
                        }}
                        placeholder="Add a description"
                        placeholderTextColor={colors.onSurfaceVariant}
                        style={[
                          styles.captionInput,
                          { color: colors.onSurface, borderColor: colors.outlineVariant },
                        ]}
                        multiline
                      />
                      {captionDraft.trim() !== (currentCloudItem.caption ?? '') ? (
                        <Pressable
                          onPress={handleSaveCaption}
                          style={[styles.saveCaptionBtn, { backgroundColor: colors.primary }]}
                        >
                          <Text style={{ color: colors.onPrimary, fontWeight: '600', fontSize: 13 }}>
                            Save
                          </Text>
                        </Pressable>
                      ) : null}
                    </View>

                    <InfoRow
                      icon="event"
                      label="Taken"
                      value={formatFullDateTime(currentCloudItem.taken_at)}
                      colors={colors}
                    />
                    <InfoRow
                      icon="insert-drive-file"
                      label={currentCloudItem.filename}
                      value={`${currentCloudItem.width ?? '?'} × ${currentCloudItem.height ?? '?'}  •  ${formatBytes(currentCloudItem.size_bytes)}  •  ${currentCloudItem.mime_type}`}
                      colors={colors}
                    />
                    {currentCloudItem.camera_make || currentCloudItem.camera_model ? (
                      <InfoRow
                        icon="photo-camera"
                        label={[currentCloudItem.camera_make, currentCloudItem.camera_model]
                          .filter(Boolean)
                          .join(' ')}
                        value={
                          [
                            currentCloudItem.lens,
                            currentCloudItem.aperture,
                            currentCloudItem.shutter_speed,
                            currentCloudItem.focal_length,
                            currentCloudItem.iso ? `ISO ${currentCloudItem.iso}` : null,
                          ]
                            .filter(Boolean)
                            .join('  •  ') || 'Camera EXIF'
                        }
                        colors={colors}
                      />
                    ) : null}
                    {currentCloudItem.gps_lat !== null && currentCloudItem.gps_lon !== null ? (
                      <InfoRow
                        icon="location-on"
                        label="GPS Coordinates"
                        value={`${currentCloudItem.gps_lat.toFixed(5)}, ${currentCloudItem.gps_lon.toFixed(5)}`}
                        colors={colors}
                      />
                    ) : null}
                    <InfoRow
                      icon="fingerprint"
                      label="SHA-256"
                      value={currentCloudItem.sha256}
                      colors={colors}
                    />
                  </ScrollView>
                ) : currentDeviceDetails ? (
                  <ScrollView showsVerticalScrollIndicator={false} style={infoScrollStyle}>
                    <InfoRow
                      icon="event"
                      label="Taken"
                      value={
                        currentDeviceDetails.info.creationTime
                          ? formatFullDateTime(
                              new Date(currentDeviceDetails.info.creationTime).toISOString(),
                            )
                          : 'Unknown'
                      }
                      colors={colors}
                    />
                    <InfoRow
                      icon="insert-drive-file"
                      label={currentDeviceDetails.info.filename}
                      value={[
                        `${currentDeviceDetails.info.width} × ${currentDeviceDetails.info.height}`,
                        currentDeviceDetails.info.mediaType === MediaType.VIDEO &&
                        currentDeviceDetails.info.duration
                          ? formatDuration(currentDeviceDetails.info.duration)
                          : null,
                        currentDeviceDetails.info.mediaType,
                      ]
                        .filter(Boolean)
                        .join('  •  ')}
                      colors={colors}
                    />
                    <InfoRow
                      icon={currentLedger ? 'cloud-done' : 'cloud-off'}
                      label={currentLedger ? 'Backed up to Lumina' : 'On device only'}
                      value={
                        currentLedger
                          ? `Backed up ${formatFullDateTime(currentLedger.backedUpAt)}`
                          : 'Not yet backed up to server'
                      }
                      colors={colors}
                    />
                    {deviceExifSummary.cameraTitle ? (
                      <InfoRow
                        icon="photo-camera"
                        label={deviceExifSummary.cameraTitle}
                        value={deviceExifSummary.cameraSpecs}
                        colors={colors}
                      />
                    ) : null}
                    {currentDeviceDetails.location ? (
                      <InfoRow
                        icon="location-on"
                        label="GPS Coordinates"
                        value={`${currentDeviceDetails.location.latitude.toFixed(5)}, ${currentDeviceDetails.location.longitude.toFixed(5)}`}
                        colors={colors}
                      />
                    ) : null}
                  </ScrollView>
                ) : (
                  <ActivityIndicator size="small" color={colors.primary} style={{ marginVertical: 20 }} />
                )}
              </Pressable>
            </Pressable>
          </KeyboardAvoidingView>
        ) : null}

        {albumTargetMediaId ? (
          <AlbumPickerModal
            visible={albumPickerOpen}
            mediaIds={[albumTargetMediaId]}
            inline
            onClose={closeAlbumPicker}
          />
        ) : null}
      </GestureHandlerRootView>
    </Modal>
  );
};

const InfoRow: React.FC<{
  icon: keyof typeof MaterialIcons.glyphMap;
  label: string;
  value: string;
  colors: LuminaColors;
}> = React.memo(function InfoRow({ icon, label, value, colors }) {
  return (
    <View style={styles.infoRow}>
      <MaterialIcons name={icon} size={20} color={colors.onSurfaceVariant} style={{ marginTop: 2 }} />
      <View style={{ flex: 1 }}>
        <Text style={[styles.infoLabel, { color: colors.onSurface }]}>{label}</Text>
        <Text style={[styles.infoValue, { color: colors.onSurfaceVariant }]} selectable>
          {value}
        </Text>
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  modalRoot: {
    flex: 1,
  },
  backdrop: {
    flex: 1,
    backgroundColor: '#000000',
  },
  slide: {
    justifyContent: 'center',
    alignItems: 'center',
  },
  slideInner: {
    justifyContent: 'center',
    alignItems: 'center',
  },
  videoPlayOverlay: {
    position: 'absolute',
    alignItems: 'center',
    justifyContent: 'center',
  },
  fallbackBox: {
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
    paddingHorizontal: 24,
  },
  fallbackText: {
    color: '#ffffff',
    fontSize: 14,
    textAlign: 'center',
  },
  retryBtn: {
    paddingHorizontal: 18,
    paddingVertical: 10,
    borderRadius: 18,
    backgroundColor: 'rgba(255,255,255,0.16)',
  },
  retryText: {
    color: '#ffffff',
    fontSize: 13,
    fontWeight: '600',
  },
  topBar: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    paddingHorizontal: 12,
    paddingBottom: 14,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(0,0,0,0.45)',
  },
  topCenter: {
    flex: 1,
    marginHorizontal: 8,
  },
  topDate: {
    color: '#ffffff',
    fontSize: 15,
    fontWeight: '600',
  },
  topSub: {
    color: 'rgba(255,255,255,0.75)',
    fontSize: 12,
    marginTop: 1,
  },
  topRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  iconBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  bottomBar: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    paddingTop: 12,
    paddingHorizontal: 16,
    flexDirection: 'row',
    justifyContent: 'space-around',
    backgroundColor: 'rgba(0,0,0,0.52)',
  },
  bottomAction: {
    alignItems: 'center',
    gap: 4,
    minWidth: 56,
  },
  bottomLabel: {
    color: '#ffffff',
    fontSize: 11,
    fontWeight: '500',
  },
  backedUpLabel: {
    color: '#81c995',
  },
  destructiveLabel: {
    color: '#f2b8b5',
  },
  busyToast: {
    position: 'absolute',
    alignSelf: 'center',
    top: '48%',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: 'rgba(0,0,0,0.78)',
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: 20,
    borderCurve: 'continuous',
  },
  busyText: {
    color: '#ffffff',
    fontSize: 13,
    fontWeight: '500',
  },
  infoOverlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 30,
  },
  infoBackdrop: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  infoSheet: {
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    borderCurve: 'continuous',
    paddingHorizontal: 20,
    paddingTop: 10,
  },
  infoHandle: {
    width: 36,
    height: 4,
    borderRadius: 2,
    backgroundColor: 'rgba(128,128,128,0.45)',
    alignSelf: 'center',
    marginBottom: 12,
  },
  infoHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 14,
  },
  infoTitle: {
    fontSize: 18,
    fontWeight: '600',
  },
  captionBox: {
    marginBottom: 16,
    gap: 8,
  },
  captionInput: {
    borderWidth: 1,
    borderRadius: 12,
    borderCurve: 'continuous',
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
    minHeight: 44,
  },
  saveCaptionBtn: {
    alignSelf: 'flex-end',
    paddingHorizontal: 16,
    paddingVertical: 7,
    borderRadius: 16,
    borderCurve: 'continuous',
  },
  infoRow: {
    flexDirection: 'row',
    gap: 14,
    paddingVertical: 10,
  },
  infoLabel: {
    fontSize: 14,
    fontWeight: '500',
  },
  infoValue: {
    fontSize: 12,
    marginTop: 2,
    lineHeight: 17,
  },
});
