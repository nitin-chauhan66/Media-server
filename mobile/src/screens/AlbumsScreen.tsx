import { MaterialIcons } from '@expo/vector-icons';
import { FlashList } from '@shopify/flash-list';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  useWindowDimensions,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { FolderGridCard } from '../components/FolderGridCard';
import { MediaTimelineGrid } from '../components/MediaTimelineGrid';
import {
  useAppActions,
  useAppAuth,
  useLibrary,
  useTheme,
  useTransferStatus,
} from '../context/AppContext';
import type { LuminaColors } from '../theme/tokens';
import type { Album, AlbumShareInfo, MediaItem, ShareLinkInfo } from '../types/media';

type CollectionView =
  | { kind: 'favorites' }
  | { kind: 'videos' }
  | { kind: 'trash' }
  | { kind: 'album'; album: Album };

const albumKeyExtractor = (a: Album) => a.id;

interface AlbumCardProps {
  album: Album;
  cardWidth: number;
  isRightCol: boolean;
  coverUrl: string | null;
  authHeaders: Record<string, string>;
  colors: LuminaColors;
  onPress: (album: Album) => void;
  onLongPress: (album: Album) => void;
}

const AlbumCard = React.memo<AlbumCardProps>(function AlbumCard({
  album,
  cardWidth,
  isRightCol,
  coverUrl,
  authHeaders,
  colors,
  onPress,
  onLongPress,
}) {
  const handlePress = useCallback(() => onPress(album), [onPress, album]);
  const handleLongPress = useCallback(() => onLongPress(album), [onLongPress, album]);

  return (
    <FolderGridCard
      title={album.name}
      subtitle={
        album.is_shared
          ? `${album.item_count} item${album.item_count === 1 ? '' : 's'} • Shared by @${album.owner_username || 'user'}`
          : `${album.item_count} item${album.item_count === 1 ? '' : 's'}`
      }
      cardWidth={cardWidth}
      isRightCol={isRightCol}
      coverUri={coverUrl}
      coverHeaders={authHeaders}
      coverCacheKey={album.cover_media_id ? `${album.cover_media_id}-md` : undefined}
      fallbackIcon="photo-album"
      colors={colors}
      onPress={handlePress}
      onLongPress={handleLongPress}
    />
  );
});

const UtilityCard = React.memo<{
  icon: keyof typeof MaterialIcons.glyphMap;
  iconColor: string;
  label: string;
  count: number;
  colors: LuminaColors;
  onPress: () => void;
}>(function UtilityCard({ icon, iconColor, label, count, colors, onPress }) {
  return (
    <Pressable
      onPress={onPress}
      style={[styles.utilCard, { backgroundColor: colors.surfaceContainer }]}
    >
      <MaterialIcons name={icon} size={22} color={iconColor} />
      <Text style={[styles.utilLabel, { color: colors.onSurface }]}>{label}</Text>
      <Text style={[styles.utilCount, { color: colors.onSurfaceVariant }]}>{count}</Text>
    </Pressable>
  );
});

const RenameAlbumModal = React.memo<{
  visible: boolean;
  value: string;
  onChangeText: (v: string) => void;
  onCancel: () => void;
  onSubmit: () => void;
  colors: LuminaColors;
}>(function RenameAlbumModal({ visible, value, onChangeText, onCancel, onSubmit, colors }) {
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onCancel}>
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        style={styles.keyboardAvoider}
      >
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
      </KeyboardAvoidingView>
    </Modal>
  );
});

export const AlbumsScreen: React.FC = () => {
  const { colors } = useTheme();
  const { client, serverUrl } = useAppAuth();
  const { albums, favoriteMedia, videoMedia, trashedMedia } = useLibrary();
  const { syncing } = useTransferStatus();
  const { refreshLibrary, createAlbum, renameAlbum, deleteAlbum } = useAppActions();
  const insets = useSafeAreaInsets();
  const { width: screenWidth } = useWindowDimensions();

  const [activeView, setActiveView] = useState<CollectionView | null>(null);
  const [albumItems, setAlbumItems] = useState<MediaItem[]>([]);
  const [albumItemsAlbumId, setAlbumItemsAlbumId] = useState<string | null>(null);
  const [albumLoading, setAlbumLoading] = useState(false);
  const [albumError, setAlbumError] = useState<string | null>(null);
  const albumRequestIdRef = useRef(0);

  const [createOpen, setCreateOpen] = useState(false);
  const [albumNameDraft, setAlbumNameDraft] = useState('');
  const [renameTarget, setRenameTarget] = useState<Album | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [shareTarget, setShareTarget] = useState<Album | null>(null);
  const [albumShares, setAlbumShares] = useState<AlbumShareInfo[]>([]);
  const [shareLinks, setShareLinks] = useState<ShareLinkInfo[]>([]);
  const [shareUsername, setShareUsername] = useState('');
  const [shareBusy, setShareBusy] = useState(false);
  const [shareError, setShareError] = useState<string | null>(null);

  const openShareModal = useCallback(
    async (album: Album) => {
      setShareTarget(album);
      setShareUsername('');
      setShareError(null);
      try {
        const [shares, links] = await Promise.all([
          client.listAlbumShares(album.id),
          client.listShareLinks(album.id),
        ]);
        setAlbumShares(shares);
        setShareLinks(links);
      } catch (err) {
        setAlbumShares([]);
        setShareLinks([]);
        setShareError(err instanceof Error ? err.message : 'Unable to load sharing settings');
      }
    },
    [client],
  );

  const handleAddShare = useCallback(async () => {
    if (!shareTarget || !shareUsername.trim() || shareBusy) return;
    setShareBusy(true);
    setShareError(null);
    try {
      await client.addAlbumShare(shareTarget.id, shareUsername.trim());
      setShareUsername('');
      const shares = await client.listAlbumShares(shareTarget.id);
      setAlbumShares(shares);
    } catch (err) {
      setShareError(err instanceof Error ? err.message : 'Unable to share');
    } finally {
      setShareBusy(false);
    }
  }, [client, shareTarget, shareUsername, shareBusy]);

  const handleRemoveShare = useCallback(
    async (userId: string) => {
      if (!shareTarget || shareBusy) return;
      setShareBusy(true);
      setShareError(null);
      try {
        await client.removeAlbumShare(shareTarget.id, userId);
        setAlbumShares((prev) => prev.filter((s) => s.user_id !== userId));
      } catch (err) {
        setShareError(err instanceof Error ? err.message : 'Unable to remove share');
      } finally {
        setShareBusy(false);
      }
    },
    [client, shareTarget, shareBusy],
  );

  const handleCreateShareLink = useCallback(async () => {
    if (!shareTarget || shareBusy) return;
    setShareBusy(true);
    setShareError(null);
    try {
      const link = await client.createShareLink(shareTarget.id);
      setShareLinks((prev) => [link, ...prev]);
      const url = serverUrl ? `${serverUrl}/?share=${link.token}` : link.token;
      Alert.alert('Public Share Link', url);
    } catch (err) {
      setShareError(err instanceof Error ? err.message : 'Unable to create link');
    } finally {
      setShareBusy(false);
    }
  }, [client, shareTarget, serverUrl, shareBusy]);

  const handleDeleteShareLink = useCallback(
    async (linkId: string) => {
      if (!shareTarget) return;
      await client.deleteShareLink(shareTarget.id, linkId);
      setShareLinks((prev) => prev.filter((l) => l.id !== linkId));
    },
    [client, shareTarget],
  );

  const authHeaders = useMemo(() => client.getAuthHeaders(), [client]);
  const cardWidth = Math.floor((screenWidth - 32 - 12) / 2);

  const loadAlbumItems = useCallback(
    async (albumId: string) => {
      const requestId = ++albumRequestIdRef.current;
      setAlbumLoading(true);
      setAlbumError(null);
      try {
        const res = await client.listMedia({ albumId, limit: 500 });
        if (requestId !== albumRequestIdRef.current) return;
        setAlbumItems(res.items);
        setAlbumItemsAlbumId(albumId);
      } catch (err) {
        if (requestId === albumRequestIdRef.current) {
          setAlbumError(err instanceof Error ? err.message : 'Could not load this album');
        }
      } finally {
        if (requestId === albumRequestIdRef.current) setAlbumLoading(false);
      }
    },
    [client],
  );

  useEffect(() => {
    if (activeView?.kind !== 'album') return;
    const albumId = activeView.album.id;
    void Promise.resolve().then(() => loadAlbumItems(albumId));
    return () => {
      albumRequestIdRef.current += 1;
    };
  }, [activeView, loadAlbumItems]);

  const handleCreateAlbum = useCallback(async () => {
    const trimmed = albumNameDraft.trim();
    if (!trimmed) return;
    await createAlbum(trimmed);
    setAlbumNameDraft('');
    setCreateOpen(false);
  }, [albumNameDraft, createAlbum]);

  const handleRenameAlbum = useCallback(async () => {
    if (!renameTarget) return;
    const trimmed = renameDraft.trim();
    if (!trimmed) return;
    const updated = await renameAlbum(renameTarget.id, trimmed);
    if (activeView?.kind === 'album' && activeView.album.id === updated.id) {
      setActiveView({ kind: 'album', album: updated });
    }
    setRenameTarget(null);
    setRenameDraft('');
  }, [renameTarget, renameDraft, renameAlbum, activeView]);

  const handleDeleteAlbum = useCallback(
    (album: Album) => {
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
    },
    [deleteAlbum, activeView],
  );

  const handleOpenAlbum = useCallback((album: Album) => {
    setAlbumLoading(true);
    setAlbumError(null);
    setActiveView({ kind: 'album', album });
  }, []);

  const handleOpenFavorites = useCallback(() => setActiveView({ kind: 'favorites' }), []);
  const handleOpenVideos = useCallback(() => setActiveView({ kind: 'videos' }), []);
  const handleOpenTrash = useCallback(() => setActiveView({ kind: 'trash' }), []);
  const handleRefreshAll = useCallback(() => refreshLibrary(false), [refreshLibrary]);

  const listHeader = useMemo(
    () => (
      <View style={styles.utilities}>
        <View style={styles.utilGrid}>
          <UtilityCard
            icon="star"
            iconColor="#fbbc04"
            label="Favorites"
            count={favoriteMedia.length}
            colors={colors}
            onPress={handleOpenFavorites}
          />
          <UtilityCard
            icon="videocam"
            iconColor={colors.primary}
            label="Videos"
            count={videoMedia.length}
            colors={colors}
            onPress={handleOpenVideos}
          />
          <UtilityCard
            icon="delete-outline"
            iconColor={colors.error}
            label="Trash"
            count={trashedMedia.length}
            colors={colors}
            onPress={handleOpenTrash}
          />
        </View>
        <Text style={[styles.sectionTitle, { color: colors.onSurface }]}>Albums</Text>
      </View>
    ),
    [
      favoriteMedia.length,
      videoMedia.length,
      trashedMedia.length,
      colors,
      handleOpenFavorites,
      handleOpenVideos,
      handleOpenTrash,
    ],
  );

  const listEmpty = useMemo(
    () => (
      <View style={styles.emptyBox}>
        <MaterialIcons name="photo-album" size={48} color={colors.outline} />
        <Text style={[styles.emptyTitle, { color: colors.onSurface }]}>No albums yet</Text>
        <Text style={[styles.emptySub, { color: colors.onSurfaceVariant }]}>
          Create an album to group trips, events, and highlights.
        </Text>
      </View>
    ),
    [colors.outline, colors.onSurface, colors.onSurfaceVariant],
  );

  const renderAlbumItem = useCallback(
    ({ item, index }: { item: Album; index: number }) => (
      <AlbumCard
        album={item}
        cardWidth={cardWidth}
        isRightCol={index % 2 === 1}
        coverUrl={item.cover_media_id ? client.getThumbUrl(item.cover_media_id, 'md') : null}
        authHeaders={authHeaders}
        colors={colors}
        onPress={handleOpenAlbum}
        onLongPress={handleDeleteAlbum}
      />
    ),
    [cardWidth, client, authHeaders, colors, handleOpenAlbum, handleDeleteAlbum],
  );

  const albumExtraData = useMemo(
    () => ({ cardWidth, colors }),
    [cardWidth, colors],
  );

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
      viewItems =
        albumItemsAlbumId === activeView.album.id ? albumItems : [];
      emptyIcon = 'photo-album';
      emptyTitle = 'Album is empty';
      emptySubtitle = 'Long-press photos in the Photos tab to add them to this album.';
    }
    const albumHasLoaded =
      activeView.kind === 'album' && albumItemsAlbumId === activeView.album.id;

    const viewKey =
      activeView.kind === 'album' ? `album:${activeView.album.id}` : activeView.kind;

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
            activeView.album.is_shared ? (
              <Text style={{ color: colors.onSurfaceVariant, fontSize: 12, paddingRight: 8 }}>
                Shared
              </Text>
            ) : (
              <View style={styles.subActions}>
                <Pressable
                  onPress={() => openShareModal(activeView.album)}
                  style={styles.subActionBtn}
                  hitSlop={8}
                >
                  <MaterialIcons name="share" size={20} color={colors.primary} />
                </Pressable>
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
            )
          ) : (
            <View style={{ width: 40 }} />
          )}
        </View>

        {activeView.kind === 'album' && !albumHasLoaded && albumLoading ? (
          <View style={styles.center}>
            <ActivityIndicator size="large" color={colors.primary} />
          </View>
        ) : activeView.kind === 'album' && !albumHasLoaded && albumError ? (
          <View style={styles.center}>
            <MaterialIcons name="cloud-off" size={40} color={colors.error} />
            <Text style={[styles.emptySub, { color: colors.onSurfaceVariant }]}>
              Could not load this album. Check your connection and try again.
            </Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => loadAlbumItems(activeView.album.id)}
              style={[styles.dialogPrimary, { backgroundColor: colors.primary }]}
            >
              <Text style={{ color: colors.onPrimary, fontWeight: '600' }}>Retry</Text>
            </Pressable>
          </View>
        ) : (
          <>
            {activeView.kind === 'album' && albumHasLoaded && albumError ? (
              <View style={[styles.albumError, { backgroundColor: colors.errorContainer }]}>
                <Text style={[styles.albumErrorText, { color: colors.onErrorContainer }]}>
                  Could not refresh this album. Showing previously loaded items.
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Retry loading album"
                  onPress={() => loadAlbumItems(activeView.album.id)}
                >
                  <Text style={[styles.albumRetry, { color: colors.onErrorContainer }]}>Retry</Text>
                </Pressable>
              </View>
            ) : null}
            <MediaTimelineGrid
              key={viewKey}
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
          </>
        )}

        <RenameAlbumModal
          visible={renameTarget !== null}
          value={renameDraft}
          onChangeText={setRenameDraft}
          onCancel={() => setRenameTarget(null)}
          onSubmit={handleRenameAlbum}
          colors={colors}
        />

        <Modal
          visible={shareTarget !== null}
          transparent
          animationType="fade"
          onRequestClose={() => setShareTarget(null)}
        >
          <KeyboardAvoidingView
            behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
            style={styles.keyboardAvoider}
          >
            <Pressable
              style={[styles.modalBackdrop, { backgroundColor: colors.scrim }]}
              onPress={() => setShareTarget(null)}
            >
              <Pressable
                style={[styles.dialog, { backgroundColor: colors.surface }]}
                onPress={(e) => e.stopPropagation()}
              >
                <Text style={[styles.dialogTitle, { color: colors.onSurface }]}>
                  Share &ldquo;{shareTarget?.name}&rdquo;
                </Text>
                {shareError ? (
                  <Text selectable style={{ color: colors.error, fontSize: 12, marginBottom: 8 }}>
                    {shareError}
                  </Text>
                ) : null}
                <View style={{ flexDirection: 'row', gap: 8, marginBottom: 12 }}>
                  <TextInput
                    value={shareUsername}
                    onChangeText={setShareUsername}
                    placeholder="Username"
                    placeholderTextColor={colors.outline}
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={[
                      styles.dialogInput,
                      { flex: 1, marginBottom: 0, color: colors.onSurface, borderColor: colors.outlineVariant },
                    ]}
                  />
                  <Pressable
                    onPress={handleAddShare}
                    disabled={shareBusy}
                    style={[styles.dialogPrimary, { backgroundColor: colors.primary }]}
                  >
                    <Text style={{ color: colors.onPrimary, fontWeight: '600' }}>
                      {shareBusy ? '...' : 'Add'}
                    </Text>
                  </Pressable>
                </View>

                {albumShares.map((s) => (
                  <View
                    key={s.user_id}
                    style={{ flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 4 }}
                  >
                    <Text style={{ color: colors.onSurface }}>@{s.username}</Text>
                    <Pressable onPress={() => handleRemoveShare(s.user_id)}>
                      <Text style={{ color: colors.error, fontWeight: '600', fontSize: 12 }}>Remove</Text>
                    </Pressable>
                  </View>
                ))}

                <View style={{ marginTop: 12, gap: 6 }}>
                  <Pressable
                    onPress={handleCreateShareLink}
                    disabled={shareBusy}
                    style={[styles.dialogPrimary, { backgroundColor: colors.surfaceContainer, alignItems: 'center' }]}
                  >
                    <Text style={{ color: colors.primary, fontWeight: '600' }}>
                      {shareBusy ? 'Creating...' : 'Create public link'}
                    </Text>
                  </Pressable>
                  {shareLinks.map((l) => (
                    <View
                      key={l.id}
                      style={{ flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 4 }}
                    >
                      <Text selectable style={{ color: colors.onSurfaceVariant, fontSize: 12 }} numberOfLines={1}>
                        Link {l.token.slice(0, 12)}...
                      </Text>
                      <Pressable onPress={() => handleDeleteShareLink(l.id)}>
                        <Text style={{ color: colors.error, fontWeight: '600', fontSize: 12 }}>Revoke</Text>
                      </Pressable>
                    </View>
                  ))}
                </View>

                <View style={styles.dialogActions}>
                  <Pressable onPress={() => setShareTarget(null)} style={styles.dialogBtn}>
                    <Text style={{ color: colors.onSurfaceVariant, fontWeight: '600' }}>Close</Text>
                  </Pressable>
                </View>
              </Pressable>
            </Pressable>
          </KeyboardAvoidingView>
        </Modal>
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

      <FlashList
        data={albums}
        keyExtractor={albumKeyExtractor}
        numColumns={2}
        extraData={albumExtraData}
        contentContainerStyle={styles.gridContent}
        onRefresh={handleRefreshAll}
        refreshing={syncing}
        ListHeaderComponent={listHeader}
        ListEmptyComponent={listEmpty}
        renderItem={renderAlbumItem}
      />

      <Modal visible={createOpen} transparent animationType="fade" onRequestClose={() => setCreateOpen(false)}>
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
          style={styles.keyboardAvoider}
        >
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
        </KeyboardAvoidingView>
      </Modal>
    </View>
  );
};

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
    gap: 12,
  },
  albumError: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  albumErrorText: {
    flex: 1,
    fontSize: 13,
  },
  albumRetry: {
    fontSize: 13,
    fontWeight: '600',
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
    borderCurve: 'continuous',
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
  albumSlot: {
    marginBottom: 18,
  },
  albumSlotLeft: {
    paddingRight: 6,
  },
  albumSlotRight: {
    paddingLeft: 6,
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
    borderCurve: 'continuous',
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
  albumCover: {
    borderRadius: 16,
    borderCurve: 'continuous',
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
  keyboardAvoider: {
    flex: 1,
  },
  dialog: {
    borderRadius: 24,
    borderCurve: 'continuous',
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
    borderCurve: 'continuous',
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
    borderCurve: 'continuous',
  },
});
