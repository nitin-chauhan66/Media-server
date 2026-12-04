import { MaterialIcons } from '@expo/vector-icons';
import React from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import { useBackupProgress, useTheme, useTransferStatus } from '../context/AppContext';

export const BackupProgressBanner: React.FC = React.memo(() => {
  const { colors } = useTheme();
  const { backupSettings } = useTransferStatus();
  const backupProgress = useBackupProgress();

  if (!backupSettings.enabled) return null;

  if (backupProgress.running) {
    const countLabel =
      backupProgress.total > 0
        ? `${Math.min(backupProgress.processed, backupProgress.total)}/${backupProgress.total}`
        : null;

    return (
      <View style={[styles.statusBanner, { backgroundColor: colors.secondaryContainer }]}>
        <ActivityIndicator size="small" color={colors.onSecondaryContainer} />
        <Text
          style={[styles.statusText, { color: colors.onSecondaryContainer }]}
          numberOfLines={1}
        >
          {backupProgress.message}
        </Text>
        {countLabel ? (
          <Text style={[styles.countText, { color: colors.onSecondaryContainer }]}>
            {countLabel}
          </Text>
        ) : null}
      </View>
    );
  }

  if (backupProgress.phase === 'paused' || backupProgress.phase === 'error') {
    const pending = backupProgress.pendingCount ?? 0;
    return (
      <View style={[styles.statusBanner, { backgroundColor: colors.surfaceContainer }]}>
        <MaterialIcons name="cloud-off" size={16} color={colors.onSurfaceVariant} />
        <Text
          style={[styles.statusText, { color: colors.onSurfaceVariant }]}
          numberOfLines={1}
        >
          {backupProgress.message}
          {pending > 0 ? ` • ${pending} left` : ''}
        </Text>
      </View>
    );
  }

  const pending = backupProgress.pendingCount ?? 0;
  const failed = backupProgress.failedCount ?? 0;
  const syncedText =
    pending > 0
      ? `${pending} item${pending === 1 ? '' : 's'} waiting to back up`
      : failed > 0
        ? `Backup complete • ${failed} failed`
        : 'Backup complete • Everything synced';

  return (
    <View style={[styles.statusBanner, { backgroundColor: colors.surfaceContainer }]}>
      <MaterialIcons
        name={pending > 0 ? 'cloud-queue' : 'cloud-done'}
        size={16}
        color={pending > 0 ? colors.primary : colors.valid}
      />
      <Text
        style={[styles.statusText, { color: colors.onSurfaceVariant }]}
        numberOfLines={1}
      >
        {syncedText}
      </Text>
    </View>
  );
});

BackupProgressBanner.displayName = 'BackupProgressBanner';

const styles = StyleSheet.create({
  statusBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginHorizontal: 14,
    marginBottom: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 12,
  },
  statusText: {
    fontSize: 12,
    fontWeight: '600',
    flex: 1,
  },
  countText: {
    fontSize: 11,
    fontWeight: '700',
  },
});
