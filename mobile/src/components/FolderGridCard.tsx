import { MaterialIcons } from '@expo/vector-icons';
import { Image } from 'expo-image';
import React, { useMemo } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { LuminaColors } from '../theme/tokens';

interface FolderGridCardProps {
  title: string;
  subtitle: string;
  cardWidth: number;
  isRightCol: boolean;
  coverUri: string | null;
  coverHeaders?: Record<string, string>;
  coverCacheKey?: string;
  fallbackIcon?: keyof typeof MaterialIcons.glyphMap;
  topRightBadge?: React.ReactNode;
  colors: LuminaColors;
  onPress: () => void;
  onLongPress?: () => void;
}

export const FolderGridCard = React.memo<FolderGridCardProps>(function FolderGridCard({
  title,
  subtitle,
  cardWidth,
  isRightCol,
  coverUri,
  coverHeaders,
  coverCacheKey,
  fallbackIcon = 'folder',
  topRightBadge,
  colors,
  onPress,
  onLongPress,
}) {
  const coverSource = useMemo(() => {
    if (!coverUri) return null;
    return {
      uri: coverUri,
      ...(coverHeaders ? { headers: coverHeaders } : {}),
      ...(coverCacheKey ? { cacheKey: coverCacheKey } : {}),
    };
  }, [coverUri, coverHeaders, coverCacheKey]);

  const cardStyle = useMemo(() => ({ width: cardWidth }), [cardWidth]);
  const coverBoxStyle = useMemo(
    () => [
      styles.coverBox,
      {
        width: cardWidth,
        height: cardWidth,
        backgroundColor: colors.surfaceContainer,
      },
    ],
    [cardWidth, colors.surfaceContainer],
  );

  return (
    <View style={[styles.slot, isRightCol ? styles.slotRight : styles.slotLeft]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${title}, ${subtitle}`}
        onPress={onPress}
        onLongPress={onLongPress}
        style={cardStyle}
      >
        <View style={coverBoxStyle}>
          {coverSource ? (
            <Image
              source={coverSource}
              style={styles.coverImage}
              contentFit="cover"
              cachePolicy="memory-disk"
            />
          ) : (
            <MaterialIcons name={fallbackIcon} size={40} color={colors.outline} />
          )}
          {topRightBadge ? <View style={styles.topRightBadge}>{topRightBadge}</View> : null}
        </View>
        <Text style={[styles.title, { color: colors.onSurface }]} numberOfLines={1}>
          {title}
        </Text>
        <Text style={[styles.subtitle, { color: colors.onSurfaceVariant }]} numberOfLines={1}>
          {subtitle}
        </Text>
      </Pressable>
    </View>
  );
});

const styles = StyleSheet.create({
  slot: {
    marginBottom: 18,
  },
  slotLeft: {
    paddingRight: 6,
  },
  slotRight: {
    paddingLeft: 6,
  },
  coverBox: {
    borderRadius: 16,
    borderCurve: 'continuous',
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
  },
  coverImage: {
    width: '100%',
    height: '100%',
  },
  topRightBadge: {
    position: 'absolute',
    top: 8,
    right: 8,
  },
  title: {
    fontSize: 14,
    fontWeight: '600',
    marginTop: 7,
  },
  subtitle: {
    fontSize: 12,
    marginTop: 2,
  },
});
