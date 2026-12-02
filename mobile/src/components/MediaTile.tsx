import { MaterialIcons } from '@expo/vector-icons';
import { Image } from 'expo-image';
import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { LuminaColors } from '../theme/tokens';
import type { MediaItem, ThumbSize } from '../types/media';
import { formatDuration } from '../utils/format';

interface MediaTileProps {
  item: MediaItem;
  sizePx: number;
  thumbUrl: string;
  authHeaders: Record<string, string>;
  thumbSize: ThumbSize;
  selected: boolean;
  selectionMode: boolean;
  colors: LuminaColors;
  onPress: (item: MediaItem) => void;
  onLongPress: (item: MediaItem) => void;
}

export const MediaTile = React.memo<MediaTileProps>(
  ({
    item,
    sizePx,
    thumbUrl,
    authHeaders,
    thumbSize,
    selected,
    selectionMode,
    colors,
    onPress,
    onLongPress,
  }) => {
    const paddingInset = selected ? 6 : 0;

    return (
      <Pressable
        onPress={() => onPress(item)}
        onLongPress={() => onLongPress(item)}
        delayLongPress={220}
        style={[
          styles.cell,
          {
            width: sizePx,
            height: sizePx,
            backgroundColor: selected ? colors.primaryContainer : colors.placeholder,
            padding: paddingInset,
          },
        ]}
      >
        <View style={[styles.inner, selected && styles.innerSelected]}>
          {item.has_thumb ? (
            <Image
              source={{
                uri: thumbUrl,
                headers: authHeaders,
                cacheKey: `${item.sha256}-${thumbSize}`,
              }}
              style={styles.image}
              contentFit="cover"
              cachePolicy="memory-disk"
              transition={120}
              recyclingKey={`${item.id}-${thumbSize}`}
            />
          ) : (
            <View style={[styles.fallback, { backgroundColor: colors.surfaceContainer }]}>
              <MaterialIcons
                name={item.kind === 'video' ? 'videocam' : 'photo'}
                size={26}
                color={colors.onSurfaceVariant}
              />
            </View>
          )}

          {item.kind === 'video' ? (
            <View style={styles.videoBadge}>
              <MaterialIcons name="play-circle-filled" size={14} color="#ffffff" />
              <Text style={styles.videoDuration}>{formatDuration(item.duration_secs)}</Text>
            </View>
          ) : null}

          {item.is_favorite && !selectionMode ? (
            <View style={styles.favBadge}>
              <MaterialIcons name="star" size={13} color="#fbbc04" />
            </View>
          ) : null}

          {selectionMode ? (
            <View
              style={[
                styles.checkCircle,
                selected
                  ? { backgroundColor: colors.primary, borderColor: colors.primary }
                  : { backgroundColor: 'rgba(0,0,0,0.28)', borderColor: '#ffffff' },
              ]}
            >
              {selected ? <MaterialIcons name="check" size={14} color={colors.onPrimary} /> : null}
            </View>
          ) : null}
        </View>
      </Pressable>
    );
  },
  (prev, next) =>
    prev.item.id === next.item.id &&
    prev.item.is_favorite === next.item.is_favorite &&
    prev.item.has_thumb === next.item.has_thumb &&
    prev.sizePx === next.sizePx &&
    prev.thumbSize === next.thumbSize &&
    prev.selected === next.selected &&
    prev.selectionMode === next.selectionMode &&
    prev.colors.isDark === next.colors.isDark,
);

const styles = StyleSheet.create({
  cell: {
    overflow: 'hidden',
  },
  inner: {
    flex: 1,
    overflow: 'hidden',
    position: 'relative',
  },
  innerSelected: {
    borderRadius: 10,
  },
  image: {
    width: '100%',
    height: '100%',
  },
  fallback: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  videoBadge: {
    position: 'absolute',
    top: 5,
    right: 5,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    backgroundColor: 'rgba(0,0,0,0.58)',
    paddingHorizontal: 5,
    paddingVertical: 2,
    borderRadius: 10,
  },
  videoDuration: {
    color: '#ffffff',
    fontSize: 10,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  favBadge: {
    position: 'absolute',
    bottom: 5,
    left: 5,
    backgroundColor: 'rgba(0,0,0,0.45)',
    borderRadius: 10,
    padding: 2,
  },
  checkCircle: {
    position: 'absolute',
    top: 6,
    left: 6,
    width: 22,
    height: 22,
    borderRadius: 11,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
