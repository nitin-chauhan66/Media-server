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
  Dimensions,
  FlatList,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { Gesture, GestureDetector, GestureHandlerRootView } from 'react-native-gesture-handler';
import Animated, {
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useApp } from '../context/AppContext';
import type { MediaItem } from '../types/media';
import { formatBytes, formatFullDateTime } from '../utils/format';
import { AlbumPickerModal } from './AlbumPickerModal';

interface MediaViewerModalProps {
  visible: boolean;
  items: MediaItem[];
  initialIndex: number;
  onClose: () => void;
}

const { width: SCREEN_W, height: SCREEN_H } = Dimensions.get('window');

interface PhotoSlideProps {
  item: MediaItem;
  isActive: boolean;
  previewUrl: string;
  originalUrl: string;
  authHeaders: Record<string, string>;
  onSingleTap: () => void;
  onZoomChange: (zoomed: boolean) => void;
  onDismiss: () => void;
  backdropOpacity: { value: number };
}

const PhotoSlide: React.FC<PhotoSlideProps> = React.memo(
  ({
    item,
    isActive,
    previewUrl,
    originalUrl,
    authHeaders,
    onSingleTap,
    onZoomChange,
    onDismiss,
    backdropOpacity,
  }) => {
    const scale = useSharedValue(1);
    const savedScale = useSharedValue(1);
    const translateX = useSharedValue(0);
    const translateY = useSharedValue(0);
    const savedX = useSharedValue(0);
    const savedY = useSharedValue(0);
    const dismissY = useSharedValue(0);

    // Reset zoom when item leaves focus
    useEffect(() => {
      if (!isActive) {
        scale.value = 1;
        savedScale.value = 1;
        translateX.value = 0;
        translateY.value = 0;
        savedX.value = 0;
        savedY.value = 0;
        dismissY.value = 0;
      }
    }, [isActive, scale, savedScale, translateX, translateY, savedX, savedY, dismissY]);

    const notifyZoom = useCallback(
      (z: boolean) => {
        onZoomChange(z);
      },
      [onZoomChange],
    );

    const pinch = Gesture.Pinch()
      .onUpdate((e) => {
        const next = Math.max(1, Math.min(5, savedScale.value * e.scale));
        scale.value = next;
      })
      .onEnd(() => {
        if (scale.value <= 1.05) {
          scale.value = withSpring(1);
          savedScale.value = 1;
          translateX.value = withSpring(0);
          translateY.value = withSpring(0);
          savedX.value = 0;
          savedY.value = 0;
          runOnJS(notifyZoom)(false);
        } else {
          savedScale.value = scale.value;
          runOnJS(notifyZoom)(true);
        }
      });

    const pan = Gesture.Pan()
      .activeOffsetY([-12, 12])
      .failOffsetX([-18, 18])
      .onUpdate((e) => {
        if (savedScale.value > 1.05) {
          const maxX = ((savedScale.value - 1) * SCREEN_W) / 2;
          const maxY = ((savedScale.value - 1) * SCREEN_H) / 2;
          translateX.value = Math.max(-maxX, Math.min(maxX, savedX.value + e.translationX));
          translateY.value = Math.max(-maxY, Math.min(maxY, savedY.value + e.translationY));
        } else if (e.translationY > 0) {
          dismissY.value = e.translationY;
          backdropOpacity.value = Math.max(0.25, 1 - e.translationY / 380);
        }
      })
      .onEnd((e) => {
        if (savedScale.value > 1.05) {
          savedX.value = translateX.value;
          savedY.value = translateY.value;
        } else {
          if (dismissY.value > 120 || e.velocityY > 900) {
            backdropOpacity.value = withTiming(0, { duration: 150 });
            dismissY.value = withTiming(SCREEN_H, { duration: 160 }, (done) => {
              if (done) {
                runOnJS(onDismiss)();
              }
            });
          } else {
            dismissY.value = withSpring(0);
            backdropOpacity.value = withTiming(1, { duration: 150 });
          }
        }
      });

    const doubleTap = Gesture.Tap()
      .numberOfTaps(2)
      .onEnd((e) => {
        if (savedScale.value > 1.05) {
          scale.value = withSpring(1);
          savedScale.value = 1;
          translateX.value = withSpring(0);
          translateY.value = withSpring(0);
          savedX.value = 0;
          savedY.value = 0;
          runOnJS(notifyZoom)(false);
        } else {
          const target = 2.5;
          const dx = (SCREEN_W / 2 - e.x) * (target - 1);
          const dy = (SCREEN_H / 2 - e.y) * (target - 1);
          const maxX = ((target - 1) * SCREEN_W) / 2;
          const maxY = ((target - 1) * SCREEN_H) / 2;
          scale.value = withSpring(target);
          savedScale.value = target;
          translateX.value = withSpring(Math.max(-maxX, Math.min(maxX, dx)));
          translateY.value = withSpring(Math.max(-maxY, Math.min(maxY, dy)));
          savedX.value = Math.max(-maxX, Math.min(maxX, dx));
          savedY.value = Math.max(-maxY, Math.min(maxY, dy));
          runOnJS(notifyZoom)(true);
        }
      });

    const singleTap = Gesture.Tap()
      .numberOfTaps(1)
      .requireExternalGestureToFail(doubleTap)
      .onEnd(() => {
        runOnJS(onSingleTap)();
      });

    const composed = Gesture.Simultaneous(pinch, pan, Gesture.Exclusive(doubleTap, singleTap));

    const animStyle = useAnimatedStyle(() => ({
      transform: [
        { translateX: translateX.value },
        { translateY: translateY.value + dismissY.value },
        { scale: scale.value },
      ],
    }));

    return (
      <View style={styles.slide}>
        <GestureDetector gesture={composed}>
          <Animated.View style={[styles.slideInner, animStyle]}>
            <Image
              source={{
                uri: isActive ? originalUrl : previewUrl,
                headers: authHeaders,
                cacheKey: isActive ? `${item.sha256}-orig` : `${item.sha256}-lg`,
              }}
              placeholder={{
                uri: previewUrl,
                headers: authHeaders,
                cacheKey: `${item.sha256}-lg`,
              }}
              placeholderContentFit="contain"
              style={styles.fullImage}
              contentFit="contain"
              cachePolicy="memory-disk"
              transition={150}
            />
          </Animated.View>
        </GestureDetector>
      </View>
    );
  },
);

interface VideoSlideProps {
  item: MediaItem;
  isActive: boolean;
  videoUrl: string;
  posterUrl: string;
  authHeaders: Record<string, string>;
  onSingleTap: () => void;
}

const VideoSlide: React.FC<VideoSlideProps> = ({
  item,
  isActive,
  videoUrl,
  posterUrl,
  authHeaders,
  onSingleTap,
}) => {
  const player = useVideoPlayer(
    isActive ? { uri: videoUrl, headers: authHeaders } : null,
    (p) => {
      p.loop = false;
      if (isActive) {
        p.play();
      }
    },
  );

  useEffect(() => {
    if (!isActive) {
      try {
        player.pause();
      } catch {
        // Ignore if released
      }
    }
  }, [isActive, player]);

  if (!isActive) {
    return (
      <Pressable onPress={onSingleTap} style={styles.slide}>
        <Image
          source={{
            uri: posterUrl,
            headers: authHeaders,
            cacheKey: `${item.sha256}-lg`,
          }}
          style={styles.fullImage}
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
    <View style={styles.slide}>
      <VideoView
        player={player}
        style={styles.videoView}
        contentFit="contain"
        nativeControls
        fullscreenOptions={{ enable: true }}
      />
    </View>
  );
};

export const MediaViewerModal: React.FC<MediaViewerModalProps> = ({
  visible,
  items,
  initialIndex,
  onClose,
}) => {
  const {
    client,
    colors,
    toggleFavorite,
    batchTrash,
    deleteMediaPermanently,
    updateCaption,
  } = useApp();
  const insets = useSafeAreaInsets();
  const listRef = useRef<FlatList<MediaItem>>(null);

  const [currentIndex, setCurrentIndex] = useState(initialIndex);
  const [chromeVisible, setChromeVisible] = useState(true);
  const [isZoomed, setIsZoomed] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const [albumPickerOpen, setAlbumPickerOpen] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [captionDraft, setCaptionDraft] = useState('');

  const backdropOpacity = useSharedValue(1);
  const backdropStyle = useAnimatedStyle(() => ({
    opacity: backdropOpacity.value,
  }));

  useEffect(() => {
    if (visible) {
      const clamped = Math.max(0, Math.min(items.length - 1, initialIndex));
      setCurrentIndex(clamped);
      setIsZoomed(false);
      setInfoOpen(false);
      setChromeVisible(true);
      backdropOpacity.value = 1;
    }
  }, [visible, initialIndex, items.length, backdropOpacity]);

  const currentItem = items[currentIndex] ?? null;

  useEffect(() => {
    if (currentItem) {
      setCaptionDraft(currentItem.caption ?? '');
    }
  }, [currentItem]);

  const authHeaders = useMemo(() => client.getAuthHeaders(), [client]);

  const handleDownloadToTemp = useCallback(
    async (item: MediaItem) => {
      const url = client.getFileUrl(item.id);
      const safeName = item.filename.replace(/[^a-zA-Z0-9._-]/g, '_');
      const target = new File(Paths.cache, `share_${item.id}_${safeName}`);
      return File.downloadFileAsync(url, target, {
        headers: authHeaders,
        idempotent: true,
      });
    },
    [client, authHeaders],
  );

  const handleShare = async () => {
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
  };

  const handleSaveToDevice = async () => {
    if (!currentItem || busyAction) return;
    setBusyAction('Saving...');
    try {
      const perm = await MediaLibrary.requestPermissionsAsync();
      if (!perm.granted) {
        Alert.alert('Permission needed', 'Allow photo library access to save files to your device.');
        return;
      }
      const downloaded = await handleDownloadToTemp(currentItem);
      await MediaLibrary.Asset.create(downloaded.uri);
      Alert.alert('Saved', `${currentItem.filename} saved to your device library.`);
    } catch (err) {
      Alert.alert('Save failed', err instanceof Error ? err.message : 'Unable to save file');
    } finally {
      setBusyAction(null);
    }
  };

  const handleTrashOrRestore = async () => {
    if (!currentItem) return;
    const nextTrashed = !currentItem.is_trashed;
    await batchTrash([currentItem.id], nextTrashed);
    if (items.length <= 1) {
      onClose();
    }
  };

  const handleDeleteForever = () => {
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
  };

  const handleSaveCaption = async () => {
    if (!currentItem) return;
    setBusyAction('Saving caption...');
    try {
      await updateCaption(currentItem.id, captionDraft);
    } finally {
      setBusyAction(null);
    }
  };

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
            keyExtractor={(item) => item.id}
            initialScrollIndex={Math.max(0, Math.min(items.length - 1, initialIndex))}
            getItemLayout={(_, index) => ({
              length: SCREEN_W,
              offset: SCREEN_W * index,
              index,
            })}
            windowSize={3}
            initialNumToRender={1}
            maxToRenderPerBatch={2}
            removeClippedSubviews
            onMomentumScrollEnd={(e) => {
              const idx = Math.round(e.nativeEvent.contentOffset.x / SCREEN_W);
              if (idx >= 0 && idx < items.length) {
                setCurrentIndex(idx);
                setIsZoomed(false);
              }
            }}
            renderItem={({ item, index }) => {
              const active = index === currentIndex;
              if (item.kind === 'video') {
                return (
                  <VideoSlide
                    item={item}
                    isActive={active}
                    videoUrl={client.getFileUrl(item.id)}
                    posterUrl={client.getThumbUrl(item.id, 'lg')}
                    authHeaders={authHeaders}
                    onSingleTap={() => setChromeVisible((v) => !v)}
                  />
                );
              }
              return (
                <PhotoSlide
                  item={item}
                  isActive={active}
                  previewUrl={client.getThumbUrl(item.id, 'lg')}
                  originalUrl={client.getFileUrl(item.id)}
                  authHeaders={authHeaders}
                  onSingleTap={() => setChromeVisible((v) => !v)}
                  onZoomChange={setIsZoomed}
                  onDismiss={onClose}
                  backdropOpacity={backdropOpacity}
                />
              );
            }}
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
                <Pressable onPress={() => toggleFavorite(currentItem)} style={styles.iconBtn} hitSlop={10}>
                  <MaterialIcons
                    name={currentItem.is_favorite ? 'star' : 'star-border'}
                    size={24}
                    color={currentItem.is_favorite ? '#fbbc04' : '#ffffff'}
                  />
                </Pressable>
                <Pressable onPress={() => setInfoOpen(true)} style={styles.iconBtn} hitSlop={10}>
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
                <Pressable onPress={() => setAlbumPickerOpen(true)} style={styles.bottomAction}>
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

        {/* EXIF & Metadata Info Sheet */}
        <Modal visible={infoOpen} transparent animationType="slide" onRequestClose={() => setInfoOpen(false)}>
          <Pressable
            style={[styles.infoBackdrop, { backgroundColor: colors.scrim }]}
            onPress={() => setInfoOpen(false)}
          >
            <Pressable
              style={[styles.infoSheet, { backgroundColor: colors.surface }]}
              onPress={(e) => e.stopPropagation()}
            >
              <View style={styles.infoHandle} />
              <View style={styles.infoHeader}>
                <Text style={[styles.infoTitle, { color: colors.onSurface }]}>Details</Text>
                <Pressable onPress={() => setInfoOpen(false)}>
                  <MaterialIcons name="close" size={22} color={colors.onSurfaceVariant} />
                </Pressable>
              </View>

              {currentItem ? (
                <ScrollView showsVerticalScrollIndicator={false} style={{ maxHeight: SCREEN_H * 0.68 }}>
                  <View style={styles.captionBox}>
                    <TextInput
                      value={captionDraft}
                      onChangeText={setCaptionDraft}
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
                      value={[
                        currentItem.lens,
                        currentItem.aperture,
                        currentItem.shutter_speed,
                        currentItem.focal_length,
                        currentItem.iso ? `ISO ${currentItem.iso}` : null,
                      ]
                        .filter(Boolean)
                        .join('  •  ') || 'Camera EXIF'}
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
        </Modal>

        {currentItem ? (
          <AlbumPickerModal
            visible={albumPickerOpen}
            mediaIds={[currentItem.id]}
            onClose={() => setAlbumPickerOpen(false)}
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
  colors: ReturnType<typeof useApp>['colors'];
}> = ({ icon, label, value, colors }) => (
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

const styles = StyleSheet.create({
  modalRoot: {
    flex: 1,
  },
  backdrop: {
    flex: 1,
    backgroundColor: '#000000',
  },
  slide: {
    width: SCREEN_W,
    height: SCREEN_H,
    justifyContent: 'center',
    alignItems: 'center',
  },
  slideInner: {
    width: SCREEN_W,
    height: SCREEN_H,
    justifyContent: 'center',
    alignItems: 'center',
  },
  fullImage: {
    width: SCREEN_W,
    height: SCREEN_H,
  },
  videoView: {
    width: SCREEN_W,
    height: SCREEN_H * 0.78,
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
  },
  busyText: {
    color: '#ffffff',
    fontSize: 13,
    fontWeight: '500',
  },
  infoBackdrop: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  infoSheet: {
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    paddingHorizontal: 20,
    paddingTop: 10,
    paddingBottom: 32,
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
