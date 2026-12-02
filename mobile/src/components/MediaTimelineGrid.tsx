import { MaterialIcons } from '@expo/vector-icons';
import { FlashList, type FlashListRef } from '@shopify/flash-list';
import * as Haptics from 'expo-haptics';
import React, { useCallback, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Dimensions,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { runOnJS } from 'react-native-reanimated';
import { useApp } from '../context/AppContext';
import type { GridDensity, MediaItem, ThumbSize } from '../types/media';
import { buildTimelineLayout, type TimelineRow } from '../utils/timeline';
import { AlbumPickerModal } from './AlbumPickerModal';
import { MediaTile } from './MediaTile';
import { MediaViewerModal } from './MediaViewerModal';
import { TimelineScrubber } from './TimelineScrubber';

interface MediaTimelineGridProps {
  items: MediaItem[];
  emptyIcon?: keyof typeof MaterialIcons.glyphMap;
  emptyTitle: string;
  emptySubtitle: string;
  listHeader?: React.ReactElement | null;
  onRefresh?: () => Promise<void> | void;
  refreshing?: boolean;
  isTrashView?: boolean;
  albumId?: string;
  onRemovedFromAlbum?: (mediaIds: string[]) => void;
}

const GAP = 2;
const DENSITIES: GridDensity[] = [2, 3, 4, 5];

export const MediaTimelineGrid: React.FC<MediaTimelineGridProps> = ({
  items,
  emptyIcon = 'photo-library',
  emptyTitle,
  emptySubtitle,
  listHeader,
  onRefresh,
  refreshing = false,
  isTrashView = false,
  albumId,
  onRemovedFromAlbum,
}) => {
  const {
    client,
    colors,
    gridColumns,
    setGridColumns,
    batchFavorite,
    batchTrash,
    removeItemFromAlbum,
    emptyTrash,
  } = useApp();

  const listRef = useRef<FlashListRef<TimelineRow>>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [viewerIndex, setViewerIndex] = useState<number | null>(null);
  const [albumPickerOpen, setAlbumPickerOpen] = useState(false);
  const [scrollFraction, setScrollFraction] = useState(0);
  const [scrubbing, setScrubbing] = useState(false);
  const pinchHandledRef = useRef(false);

  const selectionMode = selectedIds.size > 0;
  const screenWidth = Dimensions.get('window').width;
  const tileSize = Math.floor((screenWidth - GAP * (gridColumns - 1)) / gridColumns);
  const thumbSize: ThumbSize = gridColumns >= 4 ? 'sm' : 'md';
  const authHeaders = useMemo(() => client.getAuthHeaders(), [client]);

  const timeline = useMemo(() => buildTimelineLayout(items), [items]);

  const stepDensity = useCallback(
    (direction: 'in' | 'out') => {
      if (pinchHandledRef.current) return;
      pinchHandledRef.current = true;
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

  const resetPinchGuard = useCallback(() => {
    pinchHandledRef.current = false;
  }, []);

  const pinchGesture = useMemo(
    () =>
      Gesture.Pinch()
        .onStart(() => {
          runOnJS(resetPinchGuard)();
        })
        .onUpdate((e) => {
          if (e.scale < 0.78) {
            runOnJS(stepDensity)('in');
          } else if (e.scale > 1.28) {
            runOnJS(stepDensity)('out');
          }
        }),
    [stepDensity, resetPinchGuard],
  );

  const toggleSelect = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const toggleSelectGroup = useCallback((itemIds: string[]) => {
    Haptics.selectionAsync().catch(() => {});
    setSelectedIds((prev) => {
      const next = new Set(prev);
      const allSelected = itemIds.every((id) => next.has(id));
      for (const id of itemIds) {
        if (allSelected) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  }, []);

  const handleTilePress = useCallback(
    (item: MediaItem) => {
      if (selectionMode) {
        toggleSelect(item.id);
        return;
      }
      const idx = timeline.indexById.get(item.id);
      if (idx !== undefined) {
        setViewerIndex(idx);
      }
    },
    [selectionMode, toggleSelect, timeline.indexById],
  );

  const handleTileLongPress = useCallback(
    (item: MediaItem) => {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
      toggleSelect(item.id);
    },
    [toggleSelect],
  );

  const clearSelection = useCallback(() => setSelectedIds(new Set()), []);

  const selectedList = useMemo(() => Array.from(selectedIds), [selectedIds]);

  const handleBatchFavorite = async () => {
    const anyUnfav = items.some((m) => selectedIds.has(m.id) && !m.is_favorite);
    await batchFavorite(selectedList, anyUnfav);
    clearSelection();
  };

  const handleBatchTrash = async () => {
    await batchTrash(selectedList, !isTrashView);
    clearSelection();
  };

  const handleBatchRemoveFromAlbum = async () => {
    if (!albumId) return;
    for (const id of selectedList) {
      await removeItemFromAlbum(albumId, id);
    }
    onRemovedFromAlbum?.(selectedList);
    clearSelection();
  };

  const handleEmptyTrash = () => {
    Alert.alert(
      'Empty Trash?',
      `Permanently delete all ${items.length} trashed item${items.length === 1 ? '' : 's'}? This cannot be undone.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Empty Trash',
          style: 'destructive',
          onPress: async () => {
            await emptyTrash();
            clearSelection();
          },
        },
      ],
    );
  };

  const handleScrubToRow = useCallback((rowIndex: number) => {
    listRef.current?.scrollToIndex({
      index: rowIndex,
      animated: false,
    });
  }, []);

  const renderItem = useCallback(
    ({ item }: { item: TimelineRow }) => {
      if (item.type === 'header') {
        const groupAllSelected =
          selectionMode && item.itemIds.every((id) => selectedIds.has(id));
        return (
          <View style={[styles.dayHeader, { backgroundColor: colors.background }]}>
            <Text style={[styles.dayTitle, { color: colors.onSurface }]}>{item.title}</Text>
            {selectionMode ? (
              <Pressable
                onPress={() => toggleSelectGroup(item.itemIds)}
                style={styles.selectDayBtn}
                hitSlop={8}
              >
                <MaterialIcons
                  name={groupAllSelected ? 'check-circle' : 'radio-button-unchecked'}
                  size={20}
                  color={groupAllSelected ? colors.primary : colors.onSurfaceVariant}
                />
              </Pressable>
            ) : null}
          </View>
        );
      }

      const media = item.item;
      return (
        <View style={styles.tileWrap}>
          <MediaTile
            item={media}
            sizePx={tileSize}
            thumbUrl={client.getThumbUrl(media.id, thumbSize)}
            authHeaders={authHeaders}
            thumbSize={thumbSize}
            selected={selectedIds.has(media.id)}
            selectionMode={selectionMode}
            colors={colors}
            onPress={handleTilePress}
            onLongPress={handleTileLongPress}
          />
        </View>
      );
    },
    [
      selectionMode,
      selectedIds,
      colors,
      tileSize,
      client,
      thumbSize,
      authHeaders,
      handleTilePress,
      handleTileLongPress,
      toggleSelectGroup,
    ],
  );

  return (
    <View style={[styles.root, { backgroundColor: colors.background }]}>
      {selectionMode ? (
        <View
          style={[
            styles.selectionBar,
            { backgroundColor: colors.surfaceContainer, borderBottomColor: colors.outlineVariant },
          ]}
        >
          <View style={styles.selectionLeft}>
            <Pressable onPress={clearSelection} hitSlop={10}>
              <MaterialIcons name="close" size={22} color={colors.onSurface} />
            </Pressable>
            <Text style={[styles.selectionCount, { color: colors.onSurface }]}>
              {selectedIds.size} selected
            </Text>
          </View>
          <View style={styles.selectionActions}>
            {!isTrashView ? (
              <>
                <Pressable onPress={handleBatchFavorite} style={styles.selBtn} hitSlop={8}>
                  <MaterialIcons name="star-outline" size={22} color={colors.onSurface} />
                </Pressable>
                <Pressable
                  onPress={() => setAlbumPickerOpen(true)}
                  style={styles.selBtn}
                  hitSlop={8}
                >
                  <MaterialIcons name="add-photo-alternate" size={22} color={colors.onSurface} />
                </Pressable>
              </>
            ) : null}
            {albumId ? (
              <Pressable onPress={handleBatchRemoveFromAlbum} style={styles.selBtn} hitSlop={8}>
                <MaterialIcons name="remove-circle-outline" size={22} color={colors.error} />
              </Pressable>
            ) : null}
            <Pressable onPress={handleBatchTrash} style={styles.selBtn} hitSlop={8}>
              <MaterialIcons
                name={isTrashView ? 'restore-from-trash' : 'delete-outline'}
                size={22}
                color={isTrashView ? colors.primary : colors.error}
              />
            </Pressable>
          </View>
        </View>
      ) : null}

      {isTrashView && items.length > 0 && !selectionMode ? (
        <View
          style={[
            styles.trashBanner,
            { backgroundColor: colors.surfaceContainer, borderBottomColor: colors.outlineVariant },
          ]}
        >
          <Text style={[styles.trashText, { color: colors.onSurfaceVariant }]}>
            {items.length} trashed item{items.length === 1 ? '' : 's'}
          </Text>
          <Pressable
            onPress={handleEmptyTrash}
            style={[styles.emptyTrashBtn, { backgroundColor: colors.errorContainer }]}
          >
            <Text style={{ color: colors.onErrorContainer, fontWeight: '600', fontSize: 13 }}>
              Empty Trash
            </Text>
          </Pressable>
        </View>
      ) : null}

      <GestureDetector gesture={pinchGesture}>
        <View style={styles.listWrap}>
          <FlashList
            ref={listRef}
            data={timeline.rows}
            key={`cols-${gridColumns}`}
            numColumns={gridColumns}
            keyExtractor={(row) => row.id}
            getItemType={(row) => row.type}
            overrideItemLayout={(layout, row) => {
              if (row.type === 'header') {
                layout.span = gridColumns;
              } else {
                layout.span = 1;
              }
            }}
            drawDistance={800}
            extraData={{ selectedIds, selectionMode, gridColumns, colors }}
            ListHeaderComponent={listHeader}
            ListEmptyComponent={
              <View style={styles.emptyBox}>
                <MaterialIcons name={emptyIcon} size={52} color={colors.outline} />
                <Text style={[styles.emptyTitle, { color: colors.onSurface }]}>{emptyTitle}</Text>
                <Text style={[styles.emptySub, { color: colors.onSurfaceVariant }]}>
                  {emptySubtitle}
                </Text>
              </View>
            }
            refreshControl={
              onRefresh ? (
                <RefreshControl
                  refreshing={refreshing}
                  onRefresh={onRefresh}
                  tintColor={colors.primary}
                  colors={[colors.primary]}
                />
              ) : undefined
            }
            onScroll={(e) => {
              if (scrubbing) return;
              const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
              const maxScroll = Math.max(1, contentSize.height - layoutMeasurement.height);
              setScrollFraction(Math.max(0, Math.min(1, contentOffset.y / maxScroll)));
            }}
            scrollEventThrottle={32}
            renderItem={renderItem}
          />

          <TimelineScrubber
            anchors={timeline.anchors}
            totalRows={timeline.rows.length}
            scrollFraction={scrollFraction}
            onScrubToRow={handleScrubToRow}
            onScrubStateChange={setScrubbing}
          />
        </View>
      </GestureDetector>

      <MediaViewerModal
        visible={viewerIndex !== null}
        items={items}
        initialIndex={viewerIndex ?? 0}
        onClose={() => setViewerIndex(null)}
      />

      <AlbumPickerModal
        visible={albumPickerOpen}
        mediaIds={selectedList}
        onClose={() => setAlbumPickerOpen(false)}
        onDone={() => clearSelection()}
      />
    </View>
  );
};

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  listWrap: {
    flex: 1,
  },
  dayHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingTop: 18,
    paddingBottom: 8,
  },
  dayTitle: {
    fontSize: 15,
    fontWeight: '600',
    letterSpacing: 0.1,
  },
  selectDayBtn: {
    padding: 2,
  },
  tileWrap: {
    marginRight: GAP,
    marginBottom: GAP,
  },
  selectionBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  selectionLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
  },
  selectionCount: {
    fontSize: 17,
    fontWeight: '600',
  },
  selectionActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 16,
  },
  selBtn: {
    padding: 4,
  },
  trashBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  trashText: {
    fontSize: 13,
    fontWeight: '500',
  },
  emptyTrashBtn: {
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 18,
  },
  emptyBox: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 32,
    paddingTop: 96,
    gap: 8,
  },
  emptyTitle: {
    fontSize: 18,
    fontWeight: '600',
    marginTop: 8,
    textAlign: 'center',
  },
  emptySub: {
    fontSize: 14,
    textAlign: 'center',
    lineHeight: 20,
  },
});
