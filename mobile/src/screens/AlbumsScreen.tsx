import { MaterialIcons } from '@expo/vector-icons';
import { Image } from 'expo-image';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Dimensions,
  FlatList,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { MediaTimelineGrid } from '../components/MediaTimelineGrid';
import { useApp } from '../context/AppContext';
import type { Album, MediaItem } from '../types/media';

type CollectionView =
  | { kind: 'favorites' }
  | { kind: 'videos' }
  | { kind: 'trash' }
  | { kind: 'album'; album: Album };

export const AlbumsScreen: React.FC = () => {
  const {
    colors,
    client,
    albums,
    favoriteMedia,
    videoMedia,
    trashedMedia,
    refreshLibrary,
    syncing,
    createAlbum,
    renameAlbum,
    deleteAlbum,
  } = useApp();
  const insets = useSafeAreaInsets();

  const [activeView, setActiveView] = useState<CollectionView | null>(null);
  const [albumItems, setAlbumItems] = useState<MediaItem[]>([]);
  const [albumLoading, setAlbumLoading] = useState(false);

  const [createOpen, setCreateOpen] = useState(false);
  const [albumNameDraft, setAlbumNameDraft] = useState('');
  const [renameTarget, setRenameTarget] = useState<Album | null>(null);
  const [renameDraft, setRenameDraft] = useState('');

  const authHeaders = useMemo(() => client.getAuthHeaders(), [client]);
  const cardWidth = Math.floor((Dimensions.get('window').width - 16 * 2 - 12) / 2);

  const loadAlbumItems = useCallback(
    async (albumId: string) => {
      setAlbumLoading(true);
      try {
        const res = await client.listMedia({ albumId, limit: 500 });
        setAlbumItems(res.items);
      } finally {
        setAlbumLoading(false);
      }
    },
    [client],
  );

  useEffect(() => {
    if (activeView?.kind === 'album') {
      loadAlbumItems(activeView.album.id);
    }
  }, [activeView, loadAlbumItems]);

  const handleCreateAlbum = async () => {
    const trimmed = albumNameDraft.trim();
    if (!trimmed) return;
    await createAlbum(trimmed);
    setAlbumNameDraft('');
    setCreateOpen(false);
  };

  const handleRenameAlbum = async () => {
    if (!renameTarget) return;
    const trimmed = renameDraft.trim();
    if (!trimmed) return;
    const updated = await renameAlbum(renameTarget.id, trimmed);
    if (activeView?.kind === 'album' && activeView.album.id === updated.id) {
      setActiveView({ kind: 'album', album: updated });
    }
    setRenameTarget(null);
    setRenameDraft('');
  };

  const handleDeleteAlbum = (album: Album) => {
    Alert.alert(
      'Delete album?',
      `Delete "${album.name}"? Photos inside remain in your library.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: async () => {
            await deleteAlbum(album.id);
            if (activeView?.kind === 'album' && activeView.album.id === album.id) {
              setActiveView(null);
            }
          },
        },
      ],
    );
  };

  // Sub-view for Favorites, Videos, Trash, or Album detail
  if (activeView) {
    let title = '';
    let viewItems: MediaItem[] = [];
    let isTrashView = false;
    let emptyIcon: keyof typeof MaterialIcons.glyphMap = 'photo-library';
    let emptyTitle = '';
    let emptySubtitle = '';

    if (activeView.kind === 'favorites') {
      title = 'Favorites';
      viewItems = favoriteMedia;
      emptyIcon = 'star-border';
      emptyTitle = 'No favorites yet';
      emptySubtitle = 'Tap the star icon on any photo or video to keep it here.';
    } else if (activeView.kind === 'videos') {
      title = 'Videos';
      viewItems = videoMedia;
      emptyIcon = 'videocam';
      emptyTitle = 'No videos yet';
      emptySubtitle = 'Uploaded or backed-up videos will appear here.';
    } else if (activeView.kind === 'trash') {
      title = 'Trash';
      viewItems = trashedMedia;
      isTrashView = true;
      emptyIcon = 'delete-outline';
      emptyTitle = 'Trash is empty';
      emptySubtitle = 'Items moved to Trash can be restored or permanently deleted.';
    } else {
      title = activeView.album.name;
      viewItems = albumItems;
      emptyIcon = 'photo-album';
      emptyTitle = 'Album is empty';
      emptySubtitle = 'Long-press photos in the Photos tab to add them to this album.';
    }

    return (
      <View style={[styles.root, { backgroundColor: colors.background }]}>
        <View
          style={[
            styles.subHeader,
            {
              paddingTop: insets.top + 8,
              borderBottomColor: colors.outlineVariant,
            },
          ]}
        >
          <Pressable onPress={() => setActiveView(null)} style={styles.backBtn} hitSlop={8}>
            <MaterialIcons name="arrow-back" size={24} color={colors.onSurface} />
          </Pressable>
          <Text style={[styles.subTitle, { color: colors.onSurface }]} numberOfLines={1}>
            {title}
          </Text>
          {activeView.kind === 'album' ? (
            <View style={styles.subActions}>
              <Pressable
                onPress={() => {
                  setRenameTarget(activeView.album);
                  setRenameDraft(activeView.album.name);
                }}
                style={styles.subActionBtn}
                hitSlop={8}
              >
                <MaterialIcons name="edit" size={20} color={colors.onSurfaceVariant} />
              </Pressable>
              <Pressable
                onPress={() => handleDeleteAlbum(activeView.album)}
                style={styles.subActionBtn}
                hitSlop={8}
              >
                <MaterialIcons name="delete-outline" size={21} color={colors.error} />
              </Pressable>
            </View>
          ) : (
            <View style={{ width: 40 }} />
          )}
        </View>

        {activeView.kind === 'album' && albumLoading && albumItems.length === 0 ? (
          <View style={styles.center}>
            <ActivityIndicator size="large" color={colors.primary} />
          </View>
        ) : (
          <MediaTimelineGrid
            items={viewItems}
            emptyIcon={emptyIcon}
            emptyTitle={emptyTitle}
            emptySubtitle={emptySubtitle}
            isTrashView={isTrashView}
            albumId={activeView.kind === 'album' ? activeView.album.id : undefined}
            onRemovedFromAlbum={(removedIds) => {
              const removedSet = new Set(removedIds);
              setAlbumItems((prev) => prev.filter((m) => !removedSet.has(m.id)));
            }}
            onRefresh={() =>
              activeView.kind === 'album'
                ? loadAlbumItems(activeView.album.id)
                : refreshLibrary(false)
            }
            refreshing={activeView.kind === 'album' ? albumLoading : syncing}
          />
        )}

        <RenameAlbumModal
          visible={renameTarget !== null}
          value={renameDraft}
          onChangeText={setRenameDraft}
          onCancel={() => setRenameTarget(null)}
          onSubmit={handleRenameAlbum}
          colors={colors}
        />
      </View>
    );
  }

  return (
    <View style={[styles.root, { backgroundColor: colors.background }]}>
      <View
        style={[
          styles.topBar,
          {
            paddingTop: insets.top + 10,
            borderBottomColor: colors.outlineVariant,
          },
        ]}
      >
        <Text style={[styles.screenTitle, { color: colors.onSurface }]}>Library</Text>
        <Pressable
          onPress={() => setCreateOpen(true)}
          style={[styles.newAlbumPill, { backgroundColor: colors.primaryContainer }]}
        >
          <MaterialIcons name="add" size={18} color={colors.onPrimaryContainer} />
          <Text style={[styles.newAlbumLabel, { color: colors.onPrimaryContainer }]}>
            New album
          </Text>
        </Pressable>
      </View>

      <FlatList
        data={albums}
        keyExtractor={(a) => a.id}
        numColumns={2}
        contentContainerStyle={styles.gridContent}
        columnWrapperStyle={styles.gridRow}
        onRefresh={() => refreshLibrary(false)}
        refreshing={syncing}
        ListHeaderComponent={
          <View style={styles.utilities}>
            <View style={styles.utilGrid}>
              <UtilityCard
                icon="star"
                iconColor="#fbbc04"
                label="Favorites"
                count={favoriteMedia.length}
                colors={colors}
                onPress={() => setActiveView({ kind: 'favorites' })}
              />
              <UtilityCard
                icon="videocam"
                iconColor={colors.primary}
                label="Videos"
                count={videoMedia.length}
                colors={colors}
                onPress={() => setActiveView({ kind: 'videos' })}
              />
              <UtilityCard
                icon="delete-outline"
                iconColor={colors.error}
                label="Trash"
                count={trashedMedia.length}
                colors={colors}
                onPress={() => setActiveView({ kind: 'trash' })}
              />
            </View>
            <Text style={[styles.sectionTitle, { color: colors.onSurface }]}>Albums</Text>
          </View>
        }
        ListEmptyComponent={
          <View style={styles.emptyBox}>
            <MaterialIcons name="photo-album" size={48} color={colors.outline} />
            <Text style={[styles.emptyTitle, { color: colors.onSurface }]}>No albums yet</Text>
            <Text style={[styles.emptySub, { color: colors.onSurfaceVariant }]}>
              Create an album to group trips, events, and highlights.
            </Text>
          </View>
        }
        renderItem={({ item }) => (
          <Pressable
            onPress={() => setActiveView({ kind: 'album', album: item })}
            onLongPress={() => handleDeleteAlbum(item)}
            style={[styles.albumCard, { width: cardWidth }]}
          >
            <View
              style={[
                styles.albumCover,
                {
                  width: cardWidth,
                  height: cardWidth,
                  backgroundColor: colors.surfaceContainer,
                },
              ]}
            >
              {item.cover_media_id ? (
                <Image
                  source={{
                    uri: client.getThumbUrl(item.cover_media_id, 'md'),
                    headers: authHeaders,
                    cacheKey: `${item.cover_media_id}-md`,
                  }}
                  style={styles.coverImage}
                  contentFit="cover"
                  cachePolicy="memory-disk"
                />
              ) : (
                <MaterialIcons name="photo-album" size={40} color={colors.outline} />
              )}
            </View>
            <Text style={[styles.albumName, { color: colors.onSurface }]} numberOfLines={1}>
              {item.name}
            </Text>
            <Text style={[styles.albumMeta, { color: colors.onSurfaceVariant }]}>
              {item.item_count} item{item.item_count === 1 ? '' : 's'}
            </Text>
          </Pressable>
        )}
      />

      <Modal visible={createOpen} transparent animationType="fade" onRequestClose={() => setCreateOpen(false)}>
        <Pressable
          style={[styles.modalBackdrop, { backgroundColor: colors.scrim }]}
          onPress={() => setCreateOpen(false)}
        >
          <Pressable
            style={[styles.dialog, { backgroundColor: colors.surface }]}
            onPress={(e) => e.stopPropagation()}
          >
            <Text style={[styles.dialogTitle, { color: colors.onSurface }]}>Create album</Text>
            <TextInput
              value={albumNameDraft}
              onChangeText={setAlbumNameDraft}
              placeholder="Album title"
              placeholderTextColor={colors.outline}
              style={[
                styles.dialogInput,
                { color: colors.onSurface, borderColor: colors.outlineVariant },
              ]}
              autoFocus
              onSubmitEditing={handleCreateAlbum}
            />
            <View style={styles.dialogActions}>
              <Pressable onPress={() => setCreateOpen(false)} style={styles.dialogBtn}>
                <Text style={{ color: colors.onSurfaceVariant, fontWeight: '600' }}>Cancel</Text>
              </Pressable>
              <Pressable
                onPress={handleCreateAlbum}
                style={[styles.dialogPrimary, { backgroundColor: colors.primary }]}
              >
                <Text style={{ color: colors.onPrimary, fontWeight: '600' }}>Create</Text>
              </Pressable>
            </View>
          </Pressable>
        </Pressable>
      </Modal>
    </View>
  );
};

const UtilityCard: React.FC<{
  icon: keyof typeof MaterialIcons.glyphMap;
  iconColor: string;
  label: string;
  count: number;
  colors: ReturnType<typeof useApp>['colors'];
  onPress: () => void;
}> = ({ icon, iconColor, label, count, colors, onPress }) => (
  <Pressable
    onPress={onPress}
    style={[styles.utilCard, { backgroundColor: colors.surfaceContainer }]}
  >
    <MaterialIcons name={icon} size={22} color={iconColor} />
    <Text style={[styles.utilLabel, { color: colors.onSurface }]}>{label}</Text>
    <Text style={[styles.utilCount, { color: colors.onSurfaceVariant }]}>{count}</Text>
  </Pressable>
);

const RenameAlbumModal: React.FC<{
  visible: boolean;
  value: string;
  onChangeText: (v: string) => void;
  onCancel: () => void;
  onSubmit: () => void;
  colors: ReturnType<typeof useApp>['colors'];
}> = ({ visible, value, onChangeText, onCancel, onSubmit, colors }) => (
  <Modal visible={visible} transparent animationType="fade" onRequestClose={onCancel}>
    <Pressable style={[styles.modalBackdrop, { backgroundColor: colors.scrim }]} onPress={onCancel}>
      <Pressable
        style={[styles.dialog, { backgroundColor: colors.surface }]}
        onPress={(e) => e.stopPropagation()}
      >
        <Text style={[styles.dialogTitle, { color: colors.onSurface }]}>Rename album</Text>
        <TextInput
          value={value}
          onChangeText={onChangeText}
          placeholder="Album title"
          placeholderTextColor={colors.outline}
          style={[styles.dialogInput, { color: colors.onSurface, borderColor: colors.outlineVariant }]}
          autoFocus
          onSubmitEditing={onSubmit}
        />
        <View style={styles.dialogActions}>
          <Pressable onPress={onCancel} style={styles.dialogBtn}>
            <Text style={{ color: colors.onSurfaceVariant, fontWeight: '600' }}>Cancel</Text>
          </Pressable>
          <Pressable
            onPress={onSubmit}
            style={[styles.dialogPrimary, { backgroundColor: colors.primary }]}
          >
            <Text style={{ color: colors.onPrimary, fontWeight: '600' }}>Save</Text>
          </Pressable>
        </View>
      </Pressable>
    </Pressable>
  </Modal>
);

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  screenTitle: {
    fontSize: 22,
    fontWeight: '600',
  },
  newAlbumPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 20,
  },
  newAlbumLabel: {
    fontSize: 13,
    fontWeight: '600',
  },
  subHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingBottom: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  backBtn: {
    width: 40,
    height: 40,
    alignItems: 'center',
    justifyContent: 'center',
  },
  subTitle: {
    flex: 1,
    fontSize: 19,
    fontWeight: '600',
    marginLeft: 4,
  },
  subActions: {
    flexDirection: 'row',
    gap: 6,
  },
  subActionBtn: {
    padding: 8,
  },
  gridContent: {
    paddingHorizontal: 16,
    paddingBottom: 28,
  },
  gridRow: {
    justifyContent: 'space-between',
    marginBottom: 18,
  },
  utilities: {
    paddingTop: 14,
  },
  utilGrid: {
    flexDirection: 'row',
    gap: 10,
  },
  utilCard: {
    flex: 1,
    borderRadius: 16,
    padding: 12,
    gap: 4,
  },
  utilLabel: {
    fontSize: 13,
    fontWeight: '600',
    marginTop: 4,
  },
  utilCount: {
    fontSize: 12,
  },
  sectionTitle: {
    fontSize: 16,
    fontWeight: '600',
    marginTop: 22,
    marginBottom: 12,
  },
  albumCard: {},
  albumCover: {
    borderRadius: 16,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
  coverImage: {
    width: '100%',
    height: '100%',
  },
  albumName: {
    fontSize: 14,
    fontWeight: '600',
    marginTop: 8,
  },
  albumMeta: {
    fontSize: 12,
    marginTop: 2,
  },
  emptyBox: {
    alignItems: 'center',
    paddingTop: 56,
    paddingHorizontal: 24,
    gap: 8,
  },
  emptyTitle: {
    fontSize: 17,
    fontWeight: '600',
  },
  emptySub: {
    fontSize: 13,
    textAlign: 'center',
  },
  modalBackdrop: {
    flex: 1,
    justifyContent: 'center',
    paddingHorizontal: 24,
  },
  dialog: {
    borderRadius: 24,
    padding: 22,
  },
  dialogTitle: {
    fontSize: 18,
    fontWeight: '600',
    marginBottom: 14,
  },
  dialogInput: {
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 11,
    fontSize: 15,
  },
  dialogActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 10,
    marginTop: 18,
  },
  dialogBtn: {
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  dialogPrimary: {
    paddingHorizontal: 18,
    paddingVertical: 10,
    borderRadius: 20,
  },
});
