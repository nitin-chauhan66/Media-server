import { MaterialIcons } from '@expo/vector-icons';
import { FlashList } from '@shopify/flash-list';
import { Image } from 'expo-image';
import React, { useCallback, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Modal,
  Pressable,
  Platform,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useAppActions, useAppAuth, useLibrary, useTheme } from '../context/AppContext';
import type { LuminaColors } from '../theme/tokens';
import type { Album } from '../types/media';

interface AlbumPickerModalProps {
  visible: boolean;
  mediaIds: string[];
  inline?: boolean;
  onClose: () => void;
  onDone?: (albumName: string, added: number) => void;
}

const albumKeyExtractor = (a: Album) => a.id;

interface AlbumPickerRowProps {
  id: string;
  name: string;
  itemCount: number;
  coverMediaId: string | null;
  coverUrl: string | null;
  authHeaders: Record<string, string>;
  colors: LuminaColors;
  onSelect: (albumId: string, albumName: string) => void;
}

const AlbumPickerRow = React.memo<AlbumPickerRowProps>(function AlbumPickerRow({
  id,
  name,
  itemCount,
  coverMediaId,
  coverUrl,
  authHeaders,
  colors,
  onSelect,
}) {
  const handlePress = useCallback(() => onSelect(id, name), [onSelect, id, name]);
  const imageSource = useMemo(
    () =>
      coverUrl && coverMediaId
        ? {
            uri: coverUrl,
            headers: authHeaders,
            cacheKey: `${coverMediaId}-sm`,
          }
        : null,
    [coverUrl, coverMediaId, authHeaders],
  );

  return (
    <Pressable onPress={handlePress} style={styles.albumRow}>
      <View style={[styles.coverBox, { backgroundColor: colors.surfaceContainer }]}>
        {imageSource ? (
          <Image
            source={imageSource}
            style={styles.coverImg}
            contentFit="cover"
            cachePolicy="memory-disk"
          />
        ) : (
          <MaterialIcons name="photo-album" size={22} color={colors.onSurfaceVariant} />
        )}
      </View>
      <View style={{ flex: 1 }}>
        <Text style={[styles.albumName, { color: colors.onSurface }]} numberOfLines={1}>
          {name}
        </Text>
        <Text style={[styles.albumCount, { color: colors.onSurfaceVariant }]}>
          {itemCount} item{itemCount === 1 ? '' : 's'}
        </Text>
      </View>
    </Pressable>
  );
});

export const AlbumPickerModal: React.FC<AlbumPickerModalProps> = ({
  visible,
  mediaIds,
  inline = false,
  onClose,
  onDone,
}) => {
  const { colors } = useTheme();
  const { client } = useAppAuth();
  const { albums } = useLibrary();
  const { createAlbum, addItemsToAlbum } = useAppActions();
  const insets = useSafeAreaInsets();

  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [busy, setBusy] = useState(false);

  const authHeaders = useMemo(() => client.getAuthHeaders(), [client]);

  const handleSelectAlbum = useCallback(
    async (albumId: string, albumName: string) => {
      if (busy) return;
      setBusy(true);
      try {
        const added = await addItemsToAlbum(albumId, mediaIds);
        onDone?.(albumName, added);
        onClose();
      } catch (err) {
        Alert.alert('Could not add to album', err instanceof Error ? err.message : 'Request failed');
      } finally {
        setBusy(false);
      }
    },
    [busy, addItemsToAlbum, mediaIds, onDone, onClose],
  );

  const handleCreateAndAdd = useCallback(async () => {
    const trimmed = newName.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      const created = await createAlbum(trimmed);
      const added = await addItemsToAlbum(created.id, mediaIds);
      setNewName('');
      setCreating(false);
      onDone?.(created.name, added);
      onClose();
    } catch (err) {
      Alert.alert('Could not create album', err instanceof Error ? err.message : 'Request failed');
    } finally {
      setBusy(false);
    }
  }, [newName, busy, createAlbum, addItemsToAlbum, mediaIds, onDone, onClose]);

  const renderAlbumItem = useCallback(
    ({ item }: { item: Album }) => (
      <AlbumPickerRow
        id={item.id}
        name={item.name}
        itemCount={item.item_count}
        coverMediaId={item.cover_media_id}
        coverUrl={item.cover_media_id ? client.getThumbUrl(item.cover_media_id, 'sm') : null}
        authHeaders={authHeaders}
        colors={colors}
        onSelect={handleSelectAlbum}
      />
    ),
    [client, authHeaders, colors, handleSelectAlbum],
  );

  const emptyList = useMemo(
    () => (
      <Text style={[styles.empty, { color: colors.onSurfaceVariant }]}>
        No albums yet. Tap &quot;New album&quot; above.
      </Text>
    ),
    [colors.onSurfaceVariant],
  );

  if (inline && !visible) {
    return null;
  }

  const sheetContent = (
    <Pressable style={[styles.backdrop, { backgroundColor: colors.scrim }]} onPress={onClose}>
      <Pressable
        style={[
          styles.sheet,
          {
            backgroundColor: colors.surface,
            paddingBottom: Math.max(insets.bottom, 20),
          },
        ]}
        onPress={(e) => e.stopPropagation()}
      >
        <View style={styles.header}>
          <Text style={[styles.title, { color: colors.onSurface }]}>
            Add {mediaIds.length} item{mediaIds.length === 1 ? '' : 's'} to album
          </Text>
          <Pressable onPress={onClose} hitSlop={10}>
            <MaterialIcons name="close" size={22} color={colors.onSurfaceVariant} />
          </Pressable>
        </View>

        {creating ? (
          <View style={[styles.createBox, { backgroundColor: colors.surfaceContainer }]}>
            <TextInput
              value={newName}
              onChangeText={setNewName}
              placeholder="Album title"
              placeholderTextColor={colors.onSurfaceVariant}
              style={[styles.input, { color: colors.onSurface, borderColor: colors.outlineVariant }]}
              autoFocus
              onSubmitEditing={handleCreateAndAdd}
            />
            <View style={styles.createActions}>
              <Pressable onPress={() => setCreating(false)} style={styles.textBtn}>
                <Text style={{ color: colors.onSurfaceVariant, fontWeight: '600' }}>Cancel</Text>
              </Pressable>
              <Pressable
                onPress={handleCreateAndAdd}
                style={[styles.primaryBtn, { backgroundColor: colors.primary }]}
              >
                <Text style={{ color: colors.onPrimary, fontWeight: '600' }}>Create & Add</Text>
              </Pressable>
            </View>
          </View>
        ) : (
          <Pressable
            onPress={() => setCreating(true)}
            style={[styles.newRow, { borderBottomColor: colors.outlineVariant }]}
          >
            <View style={[styles.newIcon, { backgroundColor: colors.primaryContainer }]}>
              <MaterialIcons name="add" size={22} color={colors.onPrimaryContainer} />
            </View>
            <Text style={[styles.newText, { color: colors.primary }]}>New album</Text>
          </Pressable>
        )}

        {busy ? (
          <View style={styles.loader}>
            <ActivityIndicator color={colors.primary} />
          </View>
        ) : (
          <View style={styles.listContainer}>
            <FlashList
              data={albums}
              keyExtractor={albumKeyExtractor}
              extraData={colors}
              ListEmptyComponent={emptyList}
              renderItem={renderAlbumItem}
            />
          </View>
        )}
      </Pressable>
    </Pressable>
  );

  if (inline) {
    return (
      <View style={styles.inlineOverlay}>
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
          style={styles.keyboardAvoider}
        >
          {sheetContent}
        </KeyboardAvoidingView>
      </View>
    );
  }

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        style={styles.keyboardAvoider}
      >
        {sheetContent}
      </KeyboardAvoidingView>
    </Modal>
  );
};

const styles = StyleSheet.create({
  inlineOverlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 30,
  },
  keyboardAvoider: {
    flex: 1,
  },
  backdrop: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  sheet: {
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    borderCurve: 'continuous',
    paddingHorizontal: 18,
    paddingTop: 18,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 12,
  },
  title: {
    fontSize: 17,
    fontWeight: '600',
  },
  newRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  newIcon: {
    width: 44,
    height: 44,
    borderRadius: 12,
    borderCurve: 'continuous',
    alignItems: 'center',
    justifyContent: 'center',
  },
  newText: {
    fontSize: 15,
    fontWeight: '600',
  },
  createBox: {
    padding: 12,
    borderRadius: 16,
    borderCurve: 'continuous',
    marginBottom: 8,
    gap: 10,
  },
  input: {
    borderWidth: 1,
    borderRadius: 10,
    borderCurve: 'continuous',
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 15,
  },
  createActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 10,
  },
  textBtn: {
    paddingHorizontal: 14,
    paddingVertical: 9,
  },
  primaryBtn: {
    paddingHorizontal: 16,
    paddingVertical: 9,
    borderRadius: 20,
    borderCurve: 'continuous',
  },
  listContainer: {
    height: 320,
  },
  albumRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    paddingVertical: 10,
  },
  coverBox: {
    width: 48,
    height: 48,
    borderRadius: 10,
    borderCurve: 'continuous',
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
  coverImg: {
    width: '100%',
    height: '100%',
  },
  albumName: {
    fontSize: 15,
    fontWeight: '500',
  },
  albumCount: {
    fontSize: 12,
    marginTop: 2,
  },
  empty: {
    textAlign: 'center',
    paddingVertical: 28,
    fontSize: 14,
  },
  loader: {
    paddingVertical: 40,
    alignItems: 'center',
  },
});
