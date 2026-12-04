import React from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import { useBackupProgress, useTheme } from '../context/AppContext';

export const BackupProgressBanner: React.FC = React.memo(() => {
  const { colors } = useTheme();
  const backupProgress = useBackupProgress();

  if (!backupProgress.running) return null;

  return (
    <View style={[styles.statusBanner, { backgroundColor: colors.secondaryContainer }]}>
      <ActivityIndicator size="small" color={colors.onSecondaryContainer} />
      <Text
        style={[styles.statusText, { color: colors.onSecondaryContainer }]}
        numberOfLines={1}
      >
        {backupProgress.message}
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
});
