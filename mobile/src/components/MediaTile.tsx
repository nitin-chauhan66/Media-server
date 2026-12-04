import { MaterialIcons } from '@expo/vector-icons';
import { Image } from 'expo-image';
import React, { useCallback, useMemo } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { LuminaColors } from '../theme/tokens';
import type { MediaKind, ThumbSize } from '../types/media';
import { formatDuration } from '../utils/format';

interface MediaTileProps {
  id: string;
  sha256?: string;
  kind: MediaKind;
  durationSecs?: number | null;
  hasThumb: boolean;
  isFavorite?: boolean;
  backedUp?: boolean;
  sizePx: number;
  thumbUrl: string | null;
  authHeaders?: Record<string, string>;
  thumbSize?: ThumbSize;
  selected?: boolean;
  selectionMode?: boolean;
  colors: LuminaColors;
  onPressId: (id: string) => void;
  onLongPressId?: (id: string) => void;
}

export const MediaTile = React.memo<MediaTileProps>(function MediaTile({
  id,
  sha256,
  kind,
  durationSecs = null,
  hasThumb,
  isFavorite = false,
  backedUp = false,
  sizePx,
  thumbUrl,
  authHeaders,
  thumbSize = 'sm',
  selected = false,
  selectionMode = false,
  colors,
  onPressId,
  onLongPressId,
}) {
  const handlePress = useCallback(() => onPressId(id), [onPressId, id]);
  const handleLongPress = useCallback(() => {
    onLongPressId?.(id);
  }, [onLongPressId, id]);

  const imageSource = useMemo(() => {
    if (!thumbUrl) return null;
    return {
      uri: thumbUrl,
      ...(authHeaders ? { headers: authHeaders } : {}),
      ...(sha256 ? { cacheKey: `${sha256}-${thumbSize}` } : {}),
    };
  }, [thumbUrl, authHeaders, sha256, thumbSize]);

  const cellStyle = useMemo(
    () => [
      styles.cell,
      {
        width: sizePx,
        height: sizePx,
        backgroundColor: selected ? colors.primaryContainer : colors.placeholder,
        padding: selected ? 6 : 0,
      },
    ],
    [sizePx, selected, colors.primaryContainer, colors.placeholder],
  );

  return (
    <Pressable
      onPress={handlePress}
      onLongPress={handleLongPress}
      delayLongPress={220}
      style={cellStyle}
    >
      <View style={[styles.inner, selected && styles.innerSelected]}>
        {hasThumb && imageSource ? (
          <Image
            source={imageSource}
            style={styles.image}
            contentFit="cover"
            cachePolicy="memory-disk"
            transition={120}
            recyclingKey={`${id}-${thumbSize}`}
          />
        ) : (
          <View style={[styles.fallback, { backgroundColor: colors.surfaceContainer }]}>
            <MaterialIcons
              name={kind === 'video' ? 'videocam' : 'photo'}
              size={26}
              color={colors.onSurfaceVariant}
            />
          </View>
        )}

        {kind === 'video' ? (
          <View style={styles.videoBadge}>
            <MaterialIcons name="play-circle-filled" size={14} color="#ffffff" />
            <Text style={styles.videoDuration}>{formatDuration(durationSecs)}</Text>
          </View>
        ) : null}

        {isFavorite && !selectionMode ? (
          <View style={styles.favBadge}>
            <MaterialIcons name="star" size={13} color="#fbbc04" />
          </View>
        ) : null}

        {backedUp && !selectionMode ? (
          <View style={styles.backedUpBadge}>
            <MaterialIcons name="cloud-done" size={12} color="#ffffff" />
          </View>
        ) : null}

        {selectionMode ? (
          <View
            style={[
              styles.checkCircle,
              selected
                ? { backgroundColor: colors.primary, borderColor: colors.primary }
                : styles.checkCircleUnselected,
            ]}
          >
            {selected ? <MaterialIcons name="check" size={14} color={colors.onPrimary} /> : null}
          </View>
        ) : null}
      </View>
    </Pressable>
  );
});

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
    borderCurve: 'continuous',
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
    borderCurve: 'continuous',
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
    borderCurve: 'continuous',
    padding: 2,
  },
  backedUpBadge: {
    position: 'absolute',
    right: 6,
    bottom: 6,
    width: 20,
    height: 20,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(0,0,0,0.58)',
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
  checkCircleUnselected: {
    backgroundColor: 'rgba(0,0,0,0.28)',
    borderColor: '#ffffff',
  },
});
