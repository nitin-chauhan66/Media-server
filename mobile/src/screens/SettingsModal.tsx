import { MaterialIcons } from '@expo/vector-icons';
import { Image } from 'expo-image';
import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  useAppActions,
  useAppAuth,
  useBackupProgress,
  useLibrary,
  useTheme,
  useTransferStatus,
} from '../context/AppContext';
import type { GridDensity, ThemePreference } from '../types/media';
import { formatBytes, formatFullDateTime } from '../utils/format';

interface SettingsModalProps {
  visible: boolean;
  onClose: () => void;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({ visible, onClose }) => {
  const { colors, themePref, setThemePref } = useTheme();
  const { user, serverUrl, client } = useAppAuth();
  const { gridColumns, setGridColumns } = useLibrary();
  const { backupSettings, systemSpecs } = useTransferStatus();
  const backupProgress = useBackupProgress();
  const { updateBackupSettings, triggerBackup, refreshSpecs, refreshLibrary, updateServerUrl, signOut } =
    useAppActions();
  const insets = useSafeAreaInsets();

  const [scanningServer, setScanningServer] = useState(false);
  const [serverOpen, setServerOpen] = useState(false);
  const [serverDraft, setServerDraft] = useState(serverUrl ?? '');
  const [serverBusy, setServerBusy] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const [pwOpen, setPwOpen] = useState(false);
  const [currentPw, setCurrentPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [pwBusy, setPwBusy] = useState(false);

  useEffect(() => {
    if (visible) {
      refreshSpecs();
    }
  }, [visible, refreshSpecs]);

  const handleSaveServerUrl = async () => {
    setServerBusy(true);
    setServerError(null);
    try {
      const result = await updateServerUrl(serverDraft);
      setServerOpen(false);
      if (result === 'needs_auth') {
        onClose();
      } else {
        Alert.alert('Server updated', 'Connected to the new server URL.');
      }
    } catch (err) {
      setServerError(err instanceof Error ? err.message : 'Could not reach server');
    } finally {
      setServerBusy(false);
    }
  };

  const handleClearCache = async () => {
    await Image.clearDiskCache();
    await Image.clearMemoryCache();
    Alert.alert('Cache cleared', 'Local thumbnail disk and memory caches have been cleared.');
  };

  const handleServerScan = async () => {
    setScanningServer(true);
    try {
      await client.triggerScan();
      Alert.alert('Scan started', 'The server is scanning media_dir in the background.');
    } catch (err) {
      Alert.alert('Scan error', err instanceof Error ? err.message : 'Unable to start scan');
    } finally {
      setScanningServer(false);
    }
  };

  const handleChangePassword = async () => {
    if (newPw.length < 6) {
      Alert.alert('Weak password', 'New password must be at least 6 characters.');
      return;
    }
    setPwBusy(true);
    try {
      await client.changePassword(currentPw, newPw);
      setCurrentPw('');
      setNewPw('');
      setPwOpen(false);
      Alert.alert('Password updated', 'Your account password has been changed.');
    } catch (err) {
      Alert.alert('Update failed', err instanceof Error ? err.message : 'Incorrect password');
    } finally {
      setPwBusy(false);
    }
  };

  const handleSignOut = () => {
    Alert.alert('Sign out?', 'Cached metadata will be cleared from this device.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Sign out',
        style: 'destructive',
        onPress: async () => {
          onClose();
          await signOut();
        },
      },
    ]);
  };

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      <View style={[styles.root, { backgroundColor: colors.background }]}>
        <View
          style={[
            styles.header,
            { paddingTop: insets.top + 8, borderBottomColor: colors.outlineVariant },
          ]}
        >
          <Pressable onPress={onClose} style={styles.closeBtn} hitSlop={8}>
            <MaterialIcons name="close" size={24} color={colors.onSurface} />
          </Pressable>
          <Text style={[styles.headerTitle, { color: colors.onSurface }]}>Settings & Backup</Text>
          <View style={{ width: 40 }} />
        </View>

        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
          keyboardVerticalOffset={insets.top + 8}
          style={styles.keyboardArea}
        >
          <ScrollView
            contentContainerStyle={[styles.scroll, { paddingBottom: insets.bottom + 28 }]}
            showsVerticalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="on-drag"
          >
          {/* Account Card */}
          <View style={[styles.card, { backgroundColor: colors.surfaceContainer }]}>
            <View style={styles.accountRow}>
              <View style={[styles.avatar, { backgroundColor: colors.primary }]}>
                <Text style={[styles.avatarText, { color: colors.onPrimary }]}>
                  {(user?.display_name || user?.username || 'L').slice(0, 1).toUpperCase()}
                </Text>
              </View>
              <View style={{ flex: 1 }}>
                <Text style={[styles.accountName, { color: colors.onSurface }]}>
                  {user?.display_name || user?.username}
                </Text>
                <Text style={[styles.accountSub, { color: colors.onSurfaceVariant }]} numberOfLines={1}>
                  @{user?.username} {user?.is_admin ? '• Admin' : ''} • {serverUrl}
                </Text>
              </View>
            </View>

            <View style={[styles.divider, { backgroundColor: colors.outlineVariant }]} />

            {serverOpen ? (
              <View style={{ gap: 10 }}>
                <Text style={[styles.rowTitle, { color: colors.onSurface }]}>Server URL</Text>
                <TextInput
                  value={serverDraft}
                  onChangeText={setServerDraft}
                  placeholder="http://192.168.1.100:8181"
                  placeholderTextColor={colors.outline}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="url"
                  onSubmitEditing={handleSaveServerUrl}
                  style={[
                    styles.input,
                    { color: colors.onSurface, borderColor: colors.outlineVariant, backgroundColor: colors.surface },
                  ]}
                />
                {serverError ? (
                  <Text style={{ color: colors.error, fontSize: 12 }}>{serverError}</Text>
                ) : null}
                <View style={styles.pwActions}>
                  <Pressable
                    onPress={() => {
                      setServerOpen(false);
                      setServerError(null);
                      setServerDraft(serverUrl ?? '');
                    }}
                    style={{ padding: 8 }}
                  >
                    <Text style={{ color: colors.onSurfaceVariant, fontWeight: '600' }}>Cancel</Text>
                  </Pressable>
                  <Pressable
                    onPress={handleSaveServerUrl}
                    disabled={serverBusy}
                    style={[styles.pillBtn, { backgroundColor: colors.primary }]}
                  >
                    <Text style={[styles.pillBtnText, { color: colors.onPrimary }]}>
                      {serverBusy ? 'Connecting...' : 'Save & Connect'}
                    </Text>
                  </Pressable>
                </View>
              </View>
            ) : (
              <Pressable
                onPress={() => {
                  setServerDraft(serverUrl ?? '');
                  setServerError(null);
                  setServerOpen(true);
                }}
                style={styles.inlineBtn}
              >
                <MaterialIcons name="dns" size={18} color={colors.primary} />
                <Text style={[styles.inlineBtnText, { color: colors.primary }]}>
                  Change server URL
                </Text>
              </Pressable>
            )}
          </View>

          {/* Auto-Backup Section */}
          <Text style={[styles.sectionLabel, { color: colors.primary }]}>
            Camera Roll Backup (SHA-256 Deduplicated)
          </Text>
          <View style={[styles.card, { backgroundColor: colors.surfaceContainer }]}>
            <View style={styles.switchRow}>
              <View style={{ flex: 1 }}>
                <Text style={[styles.rowTitle, { color: colors.onSurface }]}>Auto-backup</Text>
                <Text style={[styles.rowSub, { color: colors.onSurfaceVariant }]}>
                  Back up selected device folders, including Camera Roll. Turn this off to stop all
                  backup jobs.
                </Text>
              </View>
              <Switch
                accessibilityLabel="Automatic photo backup"
                accessibilityHint="Automatically back up selected folders. Turn off to stop all backup jobs."
                value={backupSettings.enabled}
                onValueChange={(v) => {
                  void updateBackupSettings({ enabled: v }).catch((err: unknown) =>
                    Alert.alert(
                      'Backup settings',
                      err instanceof Error ? err.message : 'Could not update backup settings',
                    ),
                  );
                }}
                trackColor={{ true: colors.primary, false: colors.outlineVariant }}
              />
            </View>

            <View style={[styles.divider, { backgroundColor: colors.outlineVariant }]} />

            <View style={styles.switchRow}>
              <View style={{ flex: 1 }}>
                <Text style={[styles.rowTitle, { color: colors.onSurface }]}>Wi-Fi only</Text>
                <Text style={[styles.rowSub, { color: colors.onSurfaceVariant }]}>
                  Pause background uploads when on cellular data
                </Text>
              </View>
              <Switch
                accessibilityLabel="Wi-Fi only"
                accessibilityHint="Pause background uploads when using cellular data."
                value={backupSettings.wifiOnly}
                onValueChange={(v) => {
                  void updateBackupSettings({ wifiOnly: v }).catch((err: unknown) =>
                    Alert.alert(
                      'Backup settings',
                      err instanceof Error ? err.message : 'Could not update backup settings',
                    ),
                  );
                }}
                trackColor={{ true: colors.primary, false: colors.outlineVariant }}
              />
            </View>

            <View style={[styles.divider, { backgroundColor: colors.outlineVariant }]} />

            <View style={styles.switchRow}>
              <View style={{ flex: 1 }}>
                <Text style={[styles.rowTitle, { color: colors.onSurface }]}>Include videos</Text>
                <Text style={[styles.rowSub, { color: colors.onSurfaceVariant }]}>
                  Back up camera roll videos alongside photos
                </Text>
              </View>
              <Switch
                accessibilityLabel="Include videos in backup"
                accessibilityHint="Back up camera roll videos alongside photos."
                value={backupSettings.includeVideos}
                onValueChange={(v) => {
                  void updateBackupSettings({ includeVideos: v }).catch((err: unknown) =>
                    Alert.alert(
                      'Backup settings',
                      err instanceof Error ? err.message : 'Could not update backup settings',
                    ),
                  );
                }}
                trackColor={{ true: colors.primary, false: colors.outlineVariant }}
              />
            </View>

            <View style={[styles.divider, { backgroundColor: colors.outlineVariant }]} />

            <View style={styles.backupFooter}>
              <View style={{ flex: 1 }}>
                <Text style={[styles.rowTitle, { color: colors.onSurface }]}>
                  {backupProgress.running
                    ? backupProgress.message
                    : backupProgress.phase === 'paused' || backupProgress.phase === 'error'
                      ? backupProgress.message
                      : 'Backup status'}
                </Text>
                <Text style={[styles.rowSub, { color: colors.onSurfaceVariant }]}>
                  {backupSettings.lastBackupAt
                    ? `Last run: ${formatFullDateTime(backupSettings.lastBackupAt)} (${backupSettings.lastUploadedCount} uploaded, ${backupSettings.lastSkippedCount} skipped)`
                    : 'Not run yet'}
                  {typeof backupProgress.pendingCount === 'number' && backupProgress.pendingCount > 0
                    ? ` • ${backupProgress.pendingCount} pending`
                    : ''}
                  {typeof backupProgress.failedCount === 'number' && backupProgress.failedCount > 0
                    ? ` • ${backupProgress.failedCount} failed`
                    : ''}
                </Text>
              </View>
              <Pressable
                onPress={() => triggerBackup(true)}
                disabled={!backupSettings.enabled || backupProgress.running}
                style={[
                  styles.pillBtn,
                  {
                    backgroundColor: backupSettings.enabled ? colors.primary : colors.surfaceHigh,
                  },
                ]}
              >
                {backupProgress.running ? (
                  <ActivityIndicator size="small" color={colors.onPrimary} />
                ) : (
                  <Text
                    style={[
                      styles.pillBtnText,
                      { color: backupSettings.enabled ? colors.onPrimary : colors.onSurfaceVariant },
                    ]}
                  >
                    Back up now
                  </Text>
                )}
              </Pressable>
            </View>
          </View>

          {/* Display & Performance */}
          <Text style={[styles.sectionLabel, { color: colors.primary }]}>Display & Cache</Text>
          <View style={[styles.card, { backgroundColor: colors.surfaceContainer }]}>
            <Text style={[styles.rowTitle, { color: colors.onSurface, marginBottom: 10 }]}>Theme</Text>
            <View style={styles.segmentedRow}>
              {(['system', 'light', 'dark'] as ThemePreference[]).map((pref) => {
                const active = themePref === pref;
                return (
                  <Pressable
                    key={pref}
                    onPress={() => setThemePref(pref)}
                    style={[
                      styles.segment,
                      {
                        backgroundColor: active ? colors.primaryContainer : colors.surface,
                        borderColor: active ? colors.primary : colors.outlineVariant,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        color: active ? colors.onPrimaryContainer : colors.onSurface,
                        fontWeight: '600',
                        fontSize: 13,
                        textTransform: 'capitalize',
                      }}
                    >
                      {pref}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <Text
              style={[
                styles.rowTitle,
                { color: colors.onSurface, marginTop: 16, marginBottom: 10 },
              ]}
            >
              Grid columns (or pinch on Photos grid)
            </Text>
            <View style={styles.segmentedRow}>
              {([2, 3, 4, 5] as GridDensity[]).map((cols) => {
                const active = gridColumns === cols;
                return (
                  <Pressable
                    key={cols}
                    onPress={() => setGridColumns(cols)}
                    style={[
                      styles.segment,
                      {
                        backgroundColor: active ? colors.primaryContainer : colors.surface,
                        borderColor: active ? colors.primary : colors.outlineVariant,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        color: active ? colors.onPrimaryContainer : colors.onSurface,
                        fontWeight: '600',
                        fontSize: 13,
                      }}
                    >
                      {cols}×
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <View style={[styles.divider, { backgroundColor: colors.outlineVariant, marginTop: 16 }]} />

            <View style={styles.actionRow}>
              <Pressable onPress={() => refreshLibrary(true)} style={styles.inlineBtn}>
                <MaterialIcons name="sync" size={18} color={colors.primary} />
                <Text style={[styles.inlineBtnText, { color: colors.primary }]}>Full resync</Text>
              </Pressable>

              <Pressable onPress={handleClearCache} style={styles.inlineBtn}>
                <MaterialIcons name="cleaning-services" size={18} color={colors.primary} />
                <Text style={[styles.inlineBtnText, { color: colors.primary }]}>
                  Clear thumb cache
                </Text>
              </Pressable>
            </View>
          </View>

          {/* Server Status */}
          {systemSpecs ? (
            <>
              <Text style={[styles.sectionLabel, { color: colors.primary }]}>Server & Library</Text>
              <View style={[styles.card, { backgroundColor: colors.surfaceContainer }]}>
                <Text style={[styles.rowTitle, { color: colors.onSurface }]}>
                  {systemSpecs.device.cpu_brand} ({systemSpecs.device.cpu_cores} cores,{' '}
                  {systemSpecs.device.total_ram_mb} MiB RAM)
                </Text>
                <Text style={[styles.rowSub, { color: colors.onSurfaceVariant, marginTop: 4 }]}>
                  Profile: {systemSpecs.device.tuning.tier} • Disk free:{' '}
                  {systemSpecs.device.disk_available_gb} GB • FFmpeg:{' '}
                  {systemSpecs.device.ffmpeg_available ? 'Yes' : 'No'}
                </Text>
                <Text style={[styles.rowSub, { color: colors.onSurfaceVariant, marginTop: 4 }]}>
                  Library: {systemSpecs.library.total_photos} photos,{' '}
                  {systemSpecs.library.total_videos} videos (
                  {formatBytes(systemSpecs.library.total_size_bytes)})
                </Text>

                {user?.is_admin ? (
                  <Pressable
                    onPress={handleServerScan}
                    disabled={scanningServer}
                    style={[
                      styles.secondaryBtn,
                      { borderColor: colors.outlineVariant, backgroundColor: colors.surface },
                    ]}
                  >
                    {scanningServer ? (
                      <ActivityIndicator size="small" color={colors.primary} />
                    ) : (
                      <>
                        <MaterialIcons name="folder-open" size={18} color={colors.primary} />
                        <Text style={{ color: colors.primary, fontWeight: '600', fontSize: 13 }}>
                          Scan server media_dir
                        </Text>
                      </>
                    )}
                  </Pressable>
                ) : null}
              </View>
            </>
          ) : null}

          {/* Security */}
          <Text style={[styles.sectionLabel, { color: colors.primary }]}>Security</Text>
          <View style={[styles.card, { backgroundColor: colors.surfaceContainer }]}>
            {pwOpen ? (
              <View style={{ gap: 10 }}>
                <TextInput
                  value={currentPw}
                  onChangeText={setCurrentPw}
                  placeholder="Current password"
                  placeholderTextColor={colors.outline}
                  secureTextEntry
                  style={[
                    styles.input,
                    { color: colors.onSurface, borderColor: colors.outlineVariant, backgroundColor: colors.surface },
                  ]}
                />
                <TextInput
                  value={newPw}
                  onChangeText={setNewPw}
                  placeholder="New password (min 6 chars)"
                  placeholderTextColor={colors.outline}
                  secureTextEntry
                  style={[
                    styles.input,
                    { color: colors.onSurface, borderColor: colors.outlineVariant, backgroundColor: colors.surface },
                  ]}
                />
                <View style={styles.pwActions}>
                  <Pressable onPress={() => setPwOpen(false)} style={{ padding: 8 }}>
                    <Text style={{ color: colors.onSurfaceVariant, fontWeight: '600' }}>Cancel</Text>
                  </Pressable>
                  <Pressable
                    onPress={handleChangePassword}
                    disabled={pwBusy}
                    style={[styles.pillBtn, { backgroundColor: colors.primary }]}
                  >
                    <Text style={[styles.pillBtnText, { color: colors.onPrimary }]}>
                      {pwBusy ? 'Updating...' : 'Update Password'}
                    </Text>
                  </Pressable>
                </View>
              </View>
            ) : (
              <Pressable onPress={() => setPwOpen(true)} style={styles.inlineBtn}>
                <MaterialIcons name="lock-outline" size={18} color={colors.primary} />
                <Text style={[styles.inlineBtnText, { color: colors.primary }]}>
                  Change password
                </Text>
              </Pressable>
            )}
          </View>

          <Pressable
            onPress={handleSignOut}
            style={[styles.signOutBtn, { backgroundColor: colors.errorContainer }]}
          >
            <MaterialIcons name="logout" size={18} color={colors.onErrorContainer} />
            <Text style={[styles.signOutText, { color: colors.onErrorContainer }]}>Sign out</Text>
          </Pressable>
          </ScrollView>
        </KeyboardAvoidingView>
      </View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  keyboardArea: {
    flex: 1,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  closeBtn: {
    width: 40,
    height: 40,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerTitle: {
    fontSize: 18,
    fontWeight: '600',
  },
  scroll: {
    paddingHorizontal: 16,
    paddingTop: 16,
  },
  sectionLabel: {
    fontSize: 12,
    fontWeight: '700',
    letterSpacing: 0.4,
    textTransform: 'uppercase',
    marginTop: 18,
    marginBottom: 8,
    marginLeft: 4,
  },
  card: {
    borderRadius: 20,
    borderCurve: 'continuous',
    padding: 16,
  },
  accountRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
  },
  avatar: {
    width: 46,
    height: 46,
    borderRadius: 23,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarText: {
    fontSize: 18,
    fontWeight: '700',
  },
  accountName: {
    fontSize: 16,
    fontWeight: '600',
  },
  accountSub: {
    fontSize: 12,
    marginTop: 2,
  },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 4,
  },
  rowTitle: {
    fontSize: 15,
    fontWeight: '500',
  },
  rowSub: {
    fontSize: 12,
    marginTop: 2,
    lineHeight: 17,
  },
  divider: {
    height: StyleSheet.hairlineWidth,
    marginVertical: 12,
  },
  backupFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  pillBtn: {
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 18,
  },
  pillBtnText: {
    fontSize: 13,
    fontWeight: '600',
  },
  segmentedRow: {
    flexDirection: 'row',
    gap: 8,
  },
  segment: {
    flex: 1,
    paddingVertical: 9,
    borderRadius: 12,
    borderWidth: 1,
    alignItems: 'center',
  },
  actionRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: 12,
  },
  inlineBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 4,
  },
  inlineBtnText: {
    fontSize: 14,
    fontWeight: '600',
  },
  secondaryBtn: {
    marginTop: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 10,
    borderRadius: 14,
    borderWidth: 1,
  },
  input: {
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
  },
  pwActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    alignItems: 'center',
    gap: 10,
  },
  signOutBtn: {
    marginTop: 22,
    height: 48,
    borderRadius: 24,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  signOutText: {
    fontSize: 15,
    fontWeight: '600',
  },
});
