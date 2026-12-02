import { MaterialIcons } from '@expo/vector-icons';
import { Image } from 'expo-image';
import React, { useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useApp } from '../context/AppContext';

interface AlbumPickerModalProps {
  visible: boolean;
  mediaIds: string[];
  onClose: () => void;
  onDone?: (albumName: string, added: number) => void;
}

export const AlbumPickerModal: React.FC<AlbumPickerModalProps> = ({
  visible,
  mediaIds,
  onClose,
  onDone,
}) => {
  const { albums, colors, client, createAlbum, addItemsToAlbum } = useApp();
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [busy, setBusy] = useState(false);

  const authHeaders = client.getAuthHeaders();

  const handleSelectAlbum = async (albumId: string, albumName: string) => {
    if (busy) return;
    setBusy(true);
    try {
      const added = await addItemsToAlbum(albumId, mediaIds);
      onDone?.(albumName, added);
      onClose();
    } finally {
      setBusy(false);
    }
  };

  const handleCreateAndAdd = async () => {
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
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <Pressable style={[styles.backdrop, { backgroundColor: colors.scrim }]} onPress={onClose}>
        <Pressable
          style={[styles.sheet, { backgroundColor: colors.surface }]}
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
            <FlatList
              data={albums}
              keyExtractor={(a) => a.id}
              style={{ maxHeight: 340 }}
              ListEmptyComponent={
                <Text style={[styles.empty, { color: colors.onSurfaceVariant }]}>
                  No albums yet. Tap "New album" above.
                </Text>
              }
              renderItem={({ item }) => (
                <Pressable
                  onPress={() => handleSelectAlbum(item.id, item.name)}
                  style={styles.albumRow}
                >
                  <View style={[styles.coverBox, { backgroundColor: colors.surfaceContainer }]}>
                    {item.cover_media_id ? (
                      <Image
                        source={{
                          uri: client.getThumbUrl(item.cover_media_id, 'sm'),
                          headers: authHeaders,
                          cacheKey: `${item.cover_media_id}-sm`,
                        }}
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
                      {item.name}
                    </Text>
                    <Text style={[styles.albumCount, { color: colors.onSurfaceVariant }]}>
                      {item.item_count} item{item.item_count === 1 ? '' : 's'}
                    </Text>
                  </View>
                </Pressable>
              )}
            />
          )}
        </Pressable>
      </Pressable>
    </Modal>
  );
};

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  sheet: {
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    paddingHorizontal: 18,
    paddingTop: 18,
    paddingBottom: 32,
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
    marginBottom: 8,
    gap: 10,
  },
  input: {
    borderWidth: 1,
    borderRadius: 10,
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
