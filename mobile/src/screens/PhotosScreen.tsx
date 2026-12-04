import { MaterialIcons } from '@expo/vector-icons';
import React, { useCallback, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { LuminaLogo } from '../components/LuminaLogo';
import { MediaTimelineGrid } from '../components/MediaTimelineGrid';
import { DeviceGalleryScreen } from './DeviceGalleryScreen';
import {
  useAppActions,
  useAppAuth,
  useLibrary,
  useTheme,
  useTransferStatus,
} from '../context/AppContext';
import type { GridDensity } from '../types/media';

interface PhotosScreenProps {
  onOpenSettings: () => void;
  isActive: boolean;
}

const DENSITIES: GridDensity[] = [2, 3, 4, 5];

export const PhotosScreen: React.FC<PhotosScreenProps> = ({ onOpenSettings, isActive }) => {
  const [showServerLibrary, setShowServerLibrary] = useState(false);
  const { colors } = useTheme();
  const { user } = useAppAuth();
  const { activeMedia, gridColumns, setGridColumns } = useLibrary();
  const { syncing, syncError, uploadStatus, backupSettings, backupProgress } = useTransferStatus();
  const { refreshLibrary, pickAndUploadMedia } = useAppActions();
  const insets = useSafeAreaInsets();

  const cycleDensity = useCallback(() => {
    const idx = DENSITIES.indexOf(gridColumns);
    const next = DENSITIES[(idx + 1) % DENSITIES.length];
    setGridColumns(next);
  }, [gridColumns, setGridColumns]);

  const handleUpload = useCallback(async () => {
    try {
      const res = await pickAndUploadMedia();
      if (res.failed > 0) {
        Alert.alert(
          'Upload complete',
          `Uploaded ${res.uploaded} file(s), ${res.failed} failed.`,
        );
      }
    } catch (err) {
      Alert.alert('Upload error', err instanceof Error ? err.message : 'Unable to upload');
    }
  }, [pickAndUploadMedia]);

  const handleRefresh = useCallback(() => refreshLibrary(false), [refreshLibrary]);

  const initials = (user?.display_name || user?.username || 'L')
    .slice(0, 1)
    .toUpperCase();

  if (!showServerLibrary) {
    return (
      <DeviceGalleryScreen
        onOpenSettings={onOpenSettings}
        isActive={isActive}
        cameraRollOnly
        onOpenServerPhotos={() => setShowServerLibrary(true)}
      />
    );
  }

  return (
    <View style={[styles.root, { backgroundColor: colors.background }]}>
      {/* Google Photos-style Top App Bar */}
      <View
        style={[
          styles.topBar,
          {
            paddingTop: insets.top + 8,
            backgroundColor: colors.background,
            borderBottomColor: colors.outlineVariant,
          },
        ]}
      >
        <View style={styles.brandRow}>
          <LuminaLogo size={26} />
          <Text style={[styles.brandText, { color: colors.onSurface }]}>Lumina</Text>
        </View>

        <View style={styles.actionsRow}>
          {syncing ? (
            <ActivityIndicator size="small" color={colors.primary} style={{ marginRight: 4 }} />
          ) : null}

          <Pressable
            accessibilityRole="button"
            accessibilityLabel="View camera roll photos"
            onPress={() => setShowServerLibrary(false)}
            style={[styles.iconBtn, { backgroundColor: colors.surfaceContainer }]}
            hitSlop={6}
          >
            <MaterialIcons name="photo-library" size={20} color={colors.primary} />
          </Pressable>

          <Pressable
            onPress={cycleDensity}
            style={[styles.pillBtn, { backgroundColor: colors.surfaceContainer }]}
            hitSlop={6}
          >
            <MaterialIcons name="grid-view" size={16} color={colors.onSurfaceVariant} />
            <Text style={[styles.pillText, { color: colors.onSurfaceVariant }]}>
              {gridColumns}×
            </Text>
          </Pressable>

          <Pressable
            onPress={handleUpload}
            disabled={uploadStatus.active}
            style={[styles.iconBtn, { backgroundColor: colors.surfaceContainer }]}
            hitSlop={6}
          >
            <MaterialIcons name="add-photo-alternate" size={20} color={colors.primary} />
          </Pressable>

          <Pressable
            onPress={onOpenSettings}
            style={[styles.avatar, { backgroundColor: colors.primary }]}
            hitSlop={6}
          >
            <Text style={[styles.avatarText, { color: colors.onPrimary }]}>{initials}</Text>
            {backupSettings.enabled ? (
              <View
                style={[
                  styles.backupDot,
                  {
                    backgroundColor: backupProgress.running ? colors.star : colors.valid,
                    borderColor: colors.background,
                  },
                ]}
              />
            ) : null}
          </Pressable>
        </View>
      </View>

      {/* Active Upload or Backup Progress Strip */}
      {uploadStatus.active ? (
        <View style={[styles.statusBanner, { backgroundColor: colors.primaryContainer }]}>
          <ActivityIndicator size="small" color={colors.onPrimaryContainer} />
          <Text style={[styles.statusText, { color: colors.onPrimaryContainer }]} numberOfLines={1}>
            Uploading {uploadStatus.completed + 1}/{uploadStatus.total}: {uploadStatus.currentName}{' '}
            ({Math.round(uploadStatus.currentFraction * 100)}%)
          </Text>
        </View>
      ) : backupProgress.running ? (
        <View style={[styles.statusBanner, { backgroundColor: colors.secondaryContainer }]}>
          <ActivityIndicator size="small" color={colors.onSecondaryContainer} />
          <Text
            style={[styles.statusText, { color: colors.onSecondaryContainer }]}
            numberOfLines={1}
          >
            {backupProgress.message}
          </Text>
        </View>
      ) : syncError ? (
        <Pressable
          onPress={() => refreshLibrary(false)}
          style={[styles.statusBanner, { backgroundColor: colors.errorContainer }]}
        >
          <MaterialIcons name="cloud-off" size={16} color={colors.onErrorContainer} />
          <Text style={[styles.statusText, { color: colors.onErrorContainer }]} numberOfLines={1}>
            Offline / Sync error: {syncError} (tap to retry)
          </Text>
        </Pressable>
      ) : null}

      <MediaTimelineGrid
        items={activeMedia}
        emptyIcon="photo-library"
        emptyTitle="Your library is empty"
        emptySubtitle="Tap the upload icon above or turn on Auto-Backup in Settings to sync your camera roll."
        onRefresh={handleRefresh}
        refreshing={syncing && activeMedia.length > 0}
      />
    </View>
  );
};

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingBottom: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  brandRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  brandText: {
    fontSize: 21,
    fontWeight: '600',
    letterSpacing: -0.2,
  },
  actionsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  pillBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 16,
    borderCurve: 'continuous',
  },
  pillText: {
    fontSize: 12,
    fontWeight: '600',
  },
  iconBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatar: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
  },
  avatarText: {
    fontSize: 14,
    fontWeight: '700',
  },
  backupDot: {
    position: 'absolute',
    right: -1,
    bottom: -1,
    width: 11,
    height: 11,
    borderRadius: 6,
    borderWidth: 2,
  },
  statusBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  statusText: {
    flex: 1,
    fontSize: 12,
    fontWeight: '500',
  },
});
