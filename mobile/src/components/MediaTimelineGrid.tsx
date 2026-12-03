import { MaterialIcons } from '@expo/vector-icons';
import { FlashList, type FlashListRef } from '@shopify/flash-list';
import * as Haptics from 'expo-haptics';
import React, { useCallback, useMemo, useRef, useState } from 'react';
import {
  Alert,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { runOnJS, useSharedValue } from 'react-native-reanimated';
import { useAppActions, useAppAuth, useLibrary, useTheme } from '../context/AppContext';
import type { LuminaColors } from '../theme/tokens';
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

const rowKeyExtractor = (row: TimelineRow) => row.id;
const rowGetItemType = (row: TimelineRow) => row.type;

interface TimelineDayHeaderProps {
  title: string;
  itemIds: string[];
  selectionMode: boolean;
  groupAllSelected: boolean;
  colors: LuminaColors;
  onToggleGroup: (itemIds: string[]) => void;
}

const TimelineDayHeader = React.memo<TimelineDayHeaderProps>(function TimelineDayHeader({
  title,
  itemIds,
  selectionMode,
  groupAllSelected,
  colors,
  onToggleGroup,
}) {
  const handleToggle = useCallback(() => onToggleGroup(itemIds), [onToggleGroup, itemIds]);

  return (
    <View style={[styles.dayHeader, { backgroundColor: colors.background }]}>
      <Text style={[styles.dayTitle, { color: colors.onSurface }]}>{title}</Text>
      {selectionMode ? (
        <Pressable onPress={handleToggle} style={styles.selectDayBtn} hitSlop={8}>
          <MaterialIcons
            name={groupAllSelected ? 'check-circle' : 'radio-button-unchecked'}
            size={20}
            color={groupAllSelected ? colors.primary : colors.onSurfaceVariant}
          />
        </Pressable>
      ) : null}
    </View>
  );
});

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
  const { colors } = useTheme();
  const { client } = useAppAuth();
  const { gridColumns, setGridColumns } = useLibrary();
  const { batchFavorite, batchTrash, removeItemFromAlbum, emptyTrash } = useAppActions();

  const { width: screenWidth } = useWindowDimensions();
  const listRef = useRef<FlashListRef<TimelineRow>>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [viewerIndex, setViewerIndex] = useState<number | null>(null);
  const [viewerSession, setViewerSession] = useState(0);
  const [albumPickerOpen, setAlbumPickerOpen] = useState(false);

  const scrollFractionSV = useSharedValue(0);
  const scrubbingRef = useRef(false);
  const pinchHandledSV = useSharedValue(false);

  const selectionMode = selectedIds.size > 0;

  const tileSize = Math.floor((screenWidth - GAP * (gridColumns - 1)) / gridColumns);
  const thumbSize: ThumbSize = gridColumns >= 4 ? 'sm' : 'md';
  const authHeaders = useMemo(() => client.getAuthHeaders(), [client]);

  const timeline = useMemo(() => buildTimelineLayout(items), [items]);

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

  const handleTilePressId = useCallback(
    (id: string) => {
      if (selectionMode) {
        toggleSelect(id);
        return;
      }
      const idx = timeline.indexById.get(id);
      if (idx !== undefined) {
        setViewerSession((session) => session + 1);
        setViewerIndex(idx);
      }
    },
    [selectionMode, timeline.indexById, toggleSelect],
  );

  const handleTileLongPressId = useCallback(
    (id: string) => {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
      toggleSelect(id);
    },
    [toggleSelect],
  );

  const clearSelection = useCallback(() => setSelectedIds(new Set()), []);
  const selectedList = useMemo(() => Array.from(selectedIds), [selectedIds]);

  const handleBatchFavorite = useCallback(async () => {
    const anyUnfav = items.some((m) => selectedIds.has(m.id) && !m.is_favorite);
    await batchFavorite(selectedList, anyUnfav);
    clearSelection();
  }, [items, selectedIds, selectedList, batchFavorite, clearSelection]);

  const handleBatchTrash = useCallback(async () => {
    await batchTrash(selectedList, !isTrashView);
    clearSelection();
  }, [selectedList, isTrashView, batchTrash, clearSelection]);

  const handleBatchRemoveFromAlbum = useCallback(async () => {
    if (!albumId) return;
    await Promise.all(selectedList.map((id) => removeItemFromAlbum(albumId, id)));
    onRemovedFromAlbum?.(selectedList);
    clearSelection();
  }, [albumId, selectedList, removeItemFromAlbum, onRemovedFromAlbum, clearSelection]);

  const handleEmptyTrash = useCallback(() => {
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
  }, [items.length, emptyTrash, clearSelection]);

  const handleScrubToRow = useCallback((rowIndex: number) => {
    listRef.current?.scrollToIndex({
      index: rowIndex,
      animated: false,
    });
  }, []);

  const handleScrubStateChange = useCallback((scrubbing: boolean) => {
    scrubbingRef.current = scrubbing;
  }, []);

  const handleScroll = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      if (scrubbingRef.current) return;
      const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
      const maxScroll = Math.max(1, contentSize.height - layoutMeasurement.height);
      scrollFractionSV.set(Math.max(0, Math.min(1, contentOffset.y / maxScroll)));
    },
    [scrollFractionSV],
  );

  const overrideItemLayout = useCallback(
    (layout: { span?: number }, row: TimelineRow) => {
      layout.span = row.type === 'header' ? gridColumns : 1;
    },
    [gridColumns],
  );

  const extraData = useMemo(
    () => ({ selectedIds, selectionMode, gridColumns, tileSize, colors }),
    [selectedIds, selectionMode, gridColumns, tileSize, colors],
  );

  const listEmptyElement = useMemo(
    () => (
      <View style={styles.emptyBox}>
        <MaterialIcons name={emptyIcon} size={52} color={colors.outline} />
        <Text style={[styles.emptyTitle, { color: colors.onSurface }]}>{emptyTitle}</Text>
        <Text style={[styles.emptySub, { color: colors.onSurfaceVariant }]}>{emptySubtitle}</Text>
      </View>
    ),
    [emptyIcon, emptyTitle, emptySubtitle, colors.outline, colors.onSurface, colors.onSurfaceVariant],
  );

  const refreshControlElement = useMemo(
    () =>
      onRefresh ? (
        <RefreshControl
          refreshing={refreshing}
          onRefresh={onRefresh}
          tintColor={colors.primary}
          colors={[colors.primary]}
        />
      ) : undefined,
    [onRefresh, refreshing, colors.primary],
  );

  const handleCloseViewer = useCallback(() => setViewerIndex(null), []);
  const handleCloseAlbumPicker = useCallback(() => setAlbumPickerOpen(false), []);
  const handleOpenAlbumPicker = useCallback(() => setAlbumPickerOpen(true), []);

  const renderItem = useCallback(
    ({ item }: { item: TimelineRow }) => {
      if (item.type === 'header') {
        const groupAllSelected =
          selectionMode && item.itemIds.every((id) => selectedIds.has(id));
        return (
          <TimelineDayHeader
            title={item.title}
            itemIds={item.itemIds}
            selectionMode={selectionMode}
            groupAllSelected={groupAllSelected}
            colors={colors}
            onToggleGroup={toggleSelectGroup}
          />
        );
      }

      const media = item.item;
      return (
        <View style={styles.tileWrap}>
          <MediaTile
            id={media.id}
            sha256={media.sha256}
            kind={media.kind}
            durationSecs={media.duration_secs}
            hasThumb={media.has_thumb}
            isFavorite={media.is_favorite}
            sizePx={tileSize}
            thumbUrl={client.getThumbUrl(media.id, thumbSize)}
            authHeaders={authHeaders}
            thumbSize={thumbSize}
            selected={selectedIds.has(media.id)}
            selectionMode={selectionMode}
            colors={colors}
            onPressId={handleTilePressId}
            onLongPressId={handleTileLongPressId}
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
      handleTilePressId,
      handleTileLongPressId,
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
                <Pressable onPress={handleOpenAlbumPicker} style={styles.selBtn} hitSlop={8}>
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
            keyExtractor={rowKeyExtractor}
            getItemType={rowGetItemType}
            overrideItemLayout={overrideItemLayout}
            drawDistance={800}
            extraData={extraData}
            contentContainerStyle={styles.listContent}
            ListHeaderComponent={listHeader}
            ListEmptyComponent={listEmptyElement}
            refreshControl={refreshControlElement}
            onScroll={handleScroll}
            scrollEventThrottle={16}
            renderItem={renderItem}
          />

          <TimelineScrubber
            anchors={timeline.anchors}
            totalRows={timeline.rows.length}
            scrollFraction={scrollFractionSV}
            onScrubToRow={handleScrubToRow}
            onScrubStateChange={handleScrubStateChange}
          />
        </View>
      </GestureDetector>

      <MediaViewerModal
        key={viewerSession}
        visible={viewerIndex !== null}
        items={items}
        initialIndex={viewerIndex ?? 0}
        onIndexChange={setViewerIndex}
        onClose={handleCloseViewer}
      />

      <AlbumPickerModal
        visible={albumPickerOpen}
        mediaIds={selectedList}
        onClose={handleCloseAlbumPicker}
        onDone={clearSelection}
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
  listContent: {
    paddingBottom: 12,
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
    borderCurve: 'continuous',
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
