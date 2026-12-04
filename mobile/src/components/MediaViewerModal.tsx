import { MaterialIcons } from '@expo/vector-icons';
import { File, Paths } from 'expo-file-system';
import { Image } from 'expo-image';
import * as MediaLibrary from 'expo-media-library';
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
  Pressable,
  Platform,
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
import { useAppActions, useAppAuth, useTheme } from '../context/AppContext';
import type { LuminaColors } from '../theme/tokens';
import type { MediaItem } from '../types/media';
import { formatBytes, formatFullDateTime } from '../utils/format';
import { AlbumPickerModal } from './AlbumPickerModal';

interface MediaViewerModalProps {
  visible: boolean;
  items: MediaItem[];
  initialIndex: number;
  onIndexChange: (index: number) => void;
  onClose: () => void;
}

const viewerKeyExtractor = (item: MediaItem) => item.id;

interface PhotoSlideProps {
  sha256: string;
  isActive: boolean;
  screenW: number;
  screenH: number;
  previewUrl: string;
  originalUrl: string;
  authHeaders: Record<string, string>;
  onSingleTap: () => void;
  onZoomChange: (zoomed: boolean) => void;
  onDismiss: () => void;
  backdropOpacity: SharedValue<number>;
}

const PhotoSlide = React.memo<PhotoSlideProps>(function PhotoSlide({
  sha256,
  isActive,
  screenW,
  screenH,
  previewUrl,
  originalUrl,
  authHeaders,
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

  const imageSource = useMemo(
    () => ({
      uri: isActive ? originalUrl : previewUrl,
      headers: authHeaders,
      cacheKey: isActive ? `${sha256}-orig` : `${sha256}-lg`,
    }),
    [isActive, originalUrl, previewUrl, authHeaders, sha256],
  );

  const placeholderSource = useMemo(
    () => ({
      uri: previewUrl,
      headers: authHeaders,
      cacheKey: `${sha256}-lg`,
    }),
    [previewUrl, authHeaders, sha256],
  );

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
  sha256: string;
  isActive: boolean;
  screenW: number;
  screenH: number;
  videoUrl: string;
  posterUrl: string;
  authHeaders: Record<string, string>;
  onSingleTap: () => void;
  onDismiss: () => void;
  backdropOpacity: SharedValue<number>;
}

const VideoSlide = React.memo<VideoSlideProps>(function VideoSlide({
  sha256,
  isActive,
  screenW,
  screenH,
  videoUrl,
  posterUrl,
  authHeaders,
  onSingleTap,
  onDismiss,
  backdropOpacity,
}) {
  const dismissY = useSharedValue(0);

  const playerSource = useMemo(
    () => (isActive ? { uri: videoUrl, headers: authHeaders } : null),
    [isActive, videoUrl, authHeaders],
  );

  const player = useVideoPlayer(playerSource, (p) => {
    p.loop = false;
    if (isActive) {
      p.play();
    }
  });

  useEffect(() => {
    if (!isActive) {
      dismissY.set(0);
    }
    try {
      if (isActive) {
        player.play();
      } else {
        player.pause();
      }
    } catch {
      // Ignore if released
    }
  }, [isActive, player, dismissY]);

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
  const posterSource = useMemo(
    () => ({
      uri: posterUrl,
      headers: authHeaders,
      cacheKey: `${sha256}-lg`,
    }),
    [posterUrl, authHeaders, sha256],
  );

  if (!isActive) {
    return (
      <Pressable onPress={onSingleTap} style={[styles.slide, slideDims]}>
        <Image
          source={posterSource}
          style={slideDims}
          contentFit="contain"
          cachePolicy="memory-disk"
        />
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

export const MediaViewerModal: React.FC<MediaViewerModalProps> = ({
  visible,
  items,
  initialIndex,
  onIndexChange,
  onClose,
}) => {
  const { colors } = useTheme();
  const { client } = useAppAuth();
  const { toggleFavorite, batchTrash, deleteMediaPermanently, updateCaption } = useAppActions();
  const insets = useSafeAreaInsets();
  const { width: screenW, height: screenH } = useWindowDimensions();
  const listRef = useRef<FlatList<MediaItem>>(null);
  const lastTempFileRef = useRef<File | null>(null);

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

  const currentIndex = Math.max(0, Math.min(initialIndex, Math.max(items.length - 1, 0)));
  const [chromeVisible, setChromeVisible] = useState(true);
  const [isZoomed, setIsZoomed] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const [albumPickerOpen, setAlbumPickerOpen] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [captionDraftState, setCaptionDraftState] = useState<{
    itemId: string;
    value: string;
  } | null>(null);

  const backdropOpacity = useSharedValue(1);
  const backdropStyle = useAnimatedStyle(() => ({
    opacity: backdropOpacity.get(),
  }));

  const currentItem = items[currentIndex] ?? null;
  const captionDraft =
    currentItem && captionDraftState?.itemId === currentItem.id
      ? captionDraftState.value
      : currentItem?.caption ?? '';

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
    if (!currentItem || busyAction) return;
    setBusyAction('Sharing...');
    try {
      const downloaded = await handleDownloadToTemp(currentItem);
      const available = await Sharing.isAvailableAsync();
      if (available) {
        await Sharing.shareAsync(downloaded.uri, { mimeType: currentItem.mime_type });
      } else {
        Alert.alert('Sharing unavailable', 'System share sheet is not available on this device.');
      }
    } catch (err) {
      Alert.alert('Share failed', err instanceof Error ? err.message : 'Unable to share file');
    } finally {
      setBusyAction(null);
    }
  }, [currentItem, busyAction, handleDownloadToTemp]);

  const handleSaveToDevice = useCallback(async () => {
    if (!currentItem || busyAction) return;
    setBusyAction('Saving...');
    try {
      const perm = await MediaLibrary.requestPermissionsAsync();
      if (!perm.granted) {
        Alert.alert('Permission needed', 'Allow photo library access to save files to your device.');
        return;
      }
      const downloaded = await handleDownloadToTemp(currentItem);
      try {
        await MediaLibrary.Asset.create(downloaded.uri);
        Alert.alert('Saved', `${currentItem.filename} saved to your device library.`);
      } finally {
        cleanupLastTempFile();
      }
    } catch (err) {
      Alert.alert('Save failed', err instanceof Error ? err.message : 'Unable to save file');
    } finally {
      setBusyAction(null);
    }
  }, [currentItem, busyAction, handleDownloadToTemp, cleanupLastTempFile]);

  const handleTrashOrRestore = useCallback(async () => {
    if (!currentItem) return;
    const nextTrashed = !currentItem.is_trashed;
    await batchTrash([currentItem.id], nextTrashed);
    if (items.length <= 1) {
      onClose();
    }
  }, [currentItem, batchTrash, items.length, onClose]);

  const handleDeleteForever = useCallback(() => {
    if (!currentItem) return;
    Alert.alert(
      'Delete permanently?',
      `This will permanently delete "${currentItem.filename}" from the server.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: async () => {
            await deleteMediaPermanently(currentItem.id);
            if (items.length <= 1) {
              onClose();
            }
          },
        },
      ],
    );
  }, [currentItem, deleteMediaPermanently, items.length, onClose]);

  const handleSaveCaption = useCallback(async () => {
    if (!currentItem) return;
    setBusyAction('Saving caption...');
    try {
      await updateCaption(currentItem.id, captionDraft);
    } finally {
      setBusyAction(null);
    }
  }, [currentItem, updateCaption, captionDraft]);

  const getItemLayout = useCallback(
    (_: ArrayLike<MediaItem> | null | undefined, index: number) => ({
      length: screenW,
      offset: screenW * index,
      index,
    }),
    [screenW],
  );

  const handleMomentumScrollEnd = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      const idx = Math.round(e.nativeEvent.contentOffset.x / Math.max(1, screenW));
      if (idx >= 0 && idx < items.length) {
        onIndexChange(idx);
        setIsZoomed(false);
      }
    },
    [screenW, items.length, onIndexChange],
  );

  const renderSlide = useCallback(
    ({ item, index }: { item: MediaItem; index: number }) => {
      const active = index === currentIndex;
      if (item.kind === 'video') {
        return (
          <VideoSlide
            sha256={item.sha256}
            isActive={active}
            screenW={screenW}
            screenH={screenH}
            videoUrl={client.getFileUrl(item.id)}
            posterUrl={client.getThumbUrl(item.id, 'lg')}
            authHeaders={authHeaders}
            onSingleTap={toggleChrome}
            onDismiss={onClose}
            backdropOpacity={backdropOpacity}
          />
        );
      }
      return (
        <PhotoSlide
          sha256={item.sha256}
          isActive={active}
          screenW={screenW}
          screenH={screenH}
          previewUrl={client.getThumbUrl(item.id, 'lg')}
          originalUrl={client.getFileUrl(item.id)}
          authHeaders={authHeaders}
          onSingleTap={toggleChrome}
          onZoomChange={setIsZoomed}
          onDismiss={onClose}
          backdropOpacity={backdropOpacity}
        />
      );
    },
    [currentIndex, screenW, screenH, client, authHeaders, toggleChrome, onClose, backdropOpacity],
  );

  const openInfo = useCallback(() => setInfoOpen(true), []);
  const closeInfo = useCallback(() => setInfoOpen(false), []);
  const openAlbumPicker = useCallback(() => setAlbumPickerOpen(true), []);
  const closeAlbumPicker = useCallback(() => setAlbumPickerOpen(false), []);
  const handleToggleFav = useCallback(() => {
    if (currentItem) toggleFavorite(currentItem);
  }, [currentItem, toggleFavorite]);

  if (!visible || items.length === 0) {
    return null;
  }

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose} statusBarTranslucent>
      <GestureHandlerRootView style={styles.modalRoot}>
        <Animated.View style={[styles.backdrop, backdropStyle]}>
          <FlatList
            ref={listRef}
            data={items}
            horizontal
            pagingEnabled
            scrollEnabled={!isZoomed}
            showsHorizontalScrollIndicator={false}
            keyExtractor={viewerKeyExtractor}
            initialScrollIndex={Math.max(0, Math.min(items.length - 1, initialIndex))}
            getItemLayout={getItemLayout}
            windowSize={3}
            initialNumToRender={1}
            maxToRenderPerBatch={2}
            removeClippedSubviews
            onMomentumScrollEnd={handleMomentumScrollEnd}
            renderItem={renderSlide}
          />

          {/* Top Bar */}
          {chromeVisible && currentItem ? (
            <View style={[styles.topBar, { paddingTop: insets.top + 8 }]}>
              <Pressable onPress={onClose} style={styles.iconBtn} hitSlop={10}>
                <MaterialIcons name="arrow-back" size={24} color="#ffffff" />
              </Pressable>

              <View style={styles.topCenter}>
                <Text style={styles.topDate} numberOfLines={1}>
                  {formatFullDateTime(currentItem.taken_at)}
                </Text>
                <Text style={styles.topSub} numberOfLines={1}>
                  {currentIndex + 1} / {items.length}
                </Text>
              </View>

              <View style={styles.topRight}>
                <Pressable onPress={handleToggleFav} style={styles.iconBtn} hitSlop={10}>
                  <MaterialIcons
                    name={currentItem.is_favorite ? 'star' : 'star-border'}
                    size={24}
                    color={currentItem.is_favorite ? '#fbbc04' : '#ffffff'}
                  />
                </Pressable>
                <Pressable onPress={openInfo} style={styles.iconBtn} hitSlop={10}>
                  <MaterialIcons name="info-outline" size={24} color="#ffffff" />
                </Pressable>
              </View>
            </View>
          ) : null}

          {/* Bottom Action Bar */}
          {chromeVisible && currentItem ? (
            <View style={[styles.bottomBar, { paddingBottom: Math.max(insets.bottom, 14) }]}>
              <Pressable onPress={handleShare} style={styles.bottomAction}>
                <MaterialIcons name="share" size={22} color="#ffffff" />
                <Text style={styles.bottomLabel}>Share</Text>
              </Pressable>

              {!currentItem.is_trashed ? (
                <Pressable onPress={openAlbumPicker} style={styles.bottomAction}>
                  <MaterialIcons name="add-photo-alternate" size={22} color="#ffffff" />
                  <Text style={styles.bottomLabel}>Album</Text>
                </Pressable>
              ) : null}

              <Pressable onPress={handleSaveToDevice} style={styles.bottomAction}>
                <MaterialIcons name="download" size={22} color="#ffffff" />
                <Text style={styles.bottomLabel}>Save</Text>
              </Pressable>

              <Pressable onPress={handleTrashOrRestore} style={styles.bottomAction}>
                <MaterialIcons
                  name={currentItem.is_trashed ? 'restore-from-trash' : 'delete-outline'}
                  size={22}
                  color="#ffffff"
                />
                <Text style={styles.bottomLabel}>
                  {currentItem.is_trashed ? 'Restore' : 'Trash'}
                </Text>
              </Pressable>

              {currentItem.is_trashed ? (
                <Pressable onPress={handleDeleteForever} style={styles.bottomAction}>
                  <MaterialIcons name="delete-forever" size={22} color="#f2b8b5" />
                  <Text style={[styles.bottomLabel, { color: '#f2b8b5' }]}>Delete</Text>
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
              <Pressable
                style={[
                  styles.infoSheet,
                  {
                    backgroundColor: colors.surface,
                    paddingBottom: Math.max(insets.bottom, 20),
                  },
                ]}
                onPress={(e) => e.stopPropagation()}
              >
                <View style={styles.infoHandle} />
                <View style={styles.infoHeader}>
                  <Text style={[styles.infoTitle, { color: colors.onSurface }]}>Details</Text>
                  <Pressable onPress={closeInfo} hitSlop={8}>
                    <MaterialIcons name="close" size={22} color={colors.onSurfaceVariant} />
                  </Pressable>
                </View>

                {currentItem ? (
                  <ScrollView
                    showsVerticalScrollIndicator={false}
                    keyboardShouldPersistTaps="handled"
                    keyboardDismissMode="on-drag"
                    style={{ maxHeight: screenH * 0.68 }}
                  >
                    <View style={styles.captionBox}>
                      <TextInput
                        value={captionDraft}
                        onChangeText={(value) => {
                          if (currentItem) {
                            setCaptionDraftState({ itemId: currentItem.id, value });
                          }
                        }}
                        placeholder="Add a description"
                        placeholderTextColor={colors.onSurfaceVariant}
                        style={[
                          styles.captionInput,
                          { color: colors.onSurface, borderColor: colors.outlineVariant },
                        ]}
                        multiline
                      />
                      {captionDraft.trim() !== (currentItem.caption ?? '') ? (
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
                      value={formatFullDateTime(currentItem.taken_at)}
                      colors={colors}
                    />
                    <InfoRow
                      icon="insert-drive-file"
                      label={currentItem.filename}
                      value={`${currentItem.width ?? '?'} × ${currentItem.height ?? '?'}  •  ${formatBytes(currentItem.size_bytes)}  •  ${currentItem.mime_type}`}
                      colors={colors}
                    />
                    {currentItem.camera_make || currentItem.camera_model ? (
                      <InfoRow
                        icon="photo-camera"
                        label={[currentItem.camera_make, currentItem.camera_model]
                          .filter(Boolean)
                          .join(' ')}
                        value={
                          [
                            currentItem.lens,
                            currentItem.aperture,
                            currentItem.shutter_speed,
                            currentItem.focal_length,
                            currentItem.iso ? `ISO ${currentItem.iso}` : null,
                          ]
                            .filter(Boolean)
                            .join('  •  ') || 'Camera EXIF'
                        }
                        colors={colors}
                      />
                    ) : null}
                    {currentItem.gps_lat !== null && currentItem.gps_lon !== null ? (
                      <InfoRow
                        icon="location-on"
                        label="GPS Coordinates"
                        value={`${currentItem.gps_lat.toFixed(5)}, ${currentItem.gps_lon.toFixed(5)}`}
                        colors={colors}
                      />
                    ) : null}
                    <InfoRow
                      icon="fingerprint"
                      label="SHA-256"
                      value={currentItem.sha256}
                      colors={colors}
                    />
                  </ScrollView>
                ) : null}
              </Pressable>
            </Pressable>
          </KeyboardAvoidingView>
        ) : null}

        {currentItem ? (
          <AlbumPickerModal
            visible={albumPickerOpen}
            mediaIds={[currentItem.id]}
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
