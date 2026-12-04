import { MaterialIcons } from '@expo/vector-icons';
import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useBackupProgress, useTheme, useTransferStatus } from '../context/AppContext';

interface ProfileAvatarButtonProps {
  initials: string;
  onPress: () => void;
}

const AVATAR_SIZE = 34;
const RING_SIZE = 40;
const RING_STROKE = 2.5;

export const ProfileAvatarButton: React.FC<ProfileAvatarButtonProps> = React.memo(
  ({ initials, onPress }) => {
    const { colors } = useTheme();
    const { backupSettings } = useTransferStatus();
    const backupProgress = useBackupProgress();

    const isRunning = backupSettings.enabled && backupProgress.running;
    const isPausedOrError =
      backupSettings.enabled &&
      !backupProgress.running &&
      (backupProgress.phase === 'paused' || backupProgress.phase === 'error');
    const isSynced =
      backupSettings.enabled &&
      !isRunning &&
      !isPausedOrError &&
      (backupProgress.pendingCount ?? 0) === 0;

    const fraction =
      isRunning && backupProgress.total > 0
        ? Math.max(0.08, Math.min(1, backupProgress.processed / backupProgress.total))
        : isRunning
          ? 0.25
          : 0;

    const degrees = fraction * 360;
    const rightDeg = Math.min(180, degrees);
    const leftDeg = Math.max(0, degrees - 180);

    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Account and settings"
        onPress={onPress}
        style={styles.wrapper}
        hitSlop={6}
      >
        {isRunning ? (
          <>
            <View style={[styles.ringTrack, { borderColor: colors.outlineVariant }]} />
            <View style={styles.halfRightClip}>
              <View
                style={[
                  styles.halfCircle,
                  styles.halfCircleRight,
                  {
                    borderColor: colors.primary,
                    transform: [{ rotate: `${45 + rightDeg}deg` }],
                  },
                ]}
              />
            </View>
            {degrees > 180 ? (
              <View style={styles.halfLeftClip}>
                <View
                  style={[
                    styles.halfCircle,
                    styles.halfCircleLeft,
                    {
                      borderColor: colors.primary,
                      transform: [{ rotate: `${-135 + leftDeg}deg` }],
                    },
                  ]}
                />
              </View>
            ) : null}
          </>
        ) : null}

        <View style={[styles.avatar, { backgroundColor: colors.primary }]}>
          <Text style={[styles.avatarText, { color: colors.onPrimary }]}>{initials}</Text>
        </View>

        {backupSettings.enabled ? (
          <View
            style={[
              styles.statusBadge,
              {
                backgroundColor: isRunning
                  ? colors.star
                  : isPausedOrError
                    ? colors.error
                    : isSynced
                      ? colors.valid
                      : colors.outline,
                borderColor: colors.background,
              },
            ]}
          >
            <MaterialIcons
              name={
                isRunning
                  ? 'cloud-upload'
                  : isPausedOrError
                    ? 'cloud-off'
                    : isSynced
                      ? 'check'
                      : 'schedule'
              }
              size={8}
              color="#ffffff"
            />
          </View>
        ) : null}
      </Pressable>
    );
  },
);

ProfileAvatarButton.displayName = 'ProfileAvatarButton';

const styles = StyleSheet.create({
  wrapper: {
    width: RING_SIZE,
    height: RING_SIZE,
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
  },
  ringTrack: {
    position: 'absolute',
    width: RING_SIZE,
    height: RING_SIZE,
    borderRadius: RING_SIZE / 2,
    borderWidth: RING_STROKE,
  },
  halfRightClip: {
    position: 'absolute',
    top: 0,
    right: 0,
    width: RING_SIZE / 2,
    height: RING_SIZE,
    overflow: 'hidden',
  },
  halfLeftClip: {
    position: 'absolute',
    top: 0,
    left: 0,
    width: RING_SIZE / 2,
    height: RING_SIZE,
    overflow: 'hidden',
  },
  halfCircle: {
    width: RING_SIZE,
    height: RING_SIZE,
    borderRadius: RING_SIZE / 2,
    borderWidth: RING_STROKE,
    borderTopColor: 'transparent',
    borderRightColor: 'transparent',
  },
  halfCircleRight: {
    position: 'absolute',
    right: 0,
  },
  halfCircleLeft: {
    position: 'absolute',
    left: 0,
  },
  avatar: {
    width: AVATAR_SIZE,
    height: AVATAR_SIZE,
    borderRadius: AVATAR_SIZE / 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarText: {
    fontSize: 13,
    fontWeight: '700',
  },
  statusBadge: {
    position: 'absolute',
    right: 1,
    bottom: 1,
    width: 14,
    height: 14,
    borderRadius: 7,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
