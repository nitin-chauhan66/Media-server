import { MaterialIcons } from '@expo/vector-icons';
import React, { useDeferredValue, useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { MediaTimelineGrid } from '../components/MediaTimelineGrid';
import { useLibrary, useTheme } from '../context/AppContext';
import type { MediaItem } from '../types/media';
import { formatMonthBubble } from '../utils/format';

type FilterChip = 'all' | 'photo' | 'video' | 'favorites';

const FILTER_CHIPS = [
  { key: 'all', label: 'All', icon: 'collections' },
  { key: 'photo', label: 'Photos', icon: 'photo' },
  { key: 'video', label: 'Videos', icon: 'videocam' },
  { key: 'favorites', label: 'Favorites', icon: 'star' },
] as const;

function matchesQuery(item: MediaItem, q: string): boolean {
  if (item.filename.toLowerCase().includes(q)) return true;
  if (item.caption && item.caption.toLowerCase().includes(q)) return true;
  if (item.camera_make && item.camera_make.toLowerCase().includes(q)) return true;
  if (item.camera_model && item.camera_model.toLowerCase().includes(q)) return true;
  if (item.lens && item.lens.toLowerCase().includes(q)) return true;
  if (item.taken_at.toLowerCase().includes(q)) return true;
  if (
    item.camera_make &&
    item.camera_model &&
    `${item.camera_make} ${item.camera_model}`.toLowerCase().includes(q)
  ) {
    return true;
  }
  return false;
}

export const SearchScreen: React.FC = () => {
  const { colors } = useTheme();
  const { activeMedia, buckets } = useLibrary();
  const insets = useSafeAreaInsets();

  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<FilterChip>('all');
  const deferredQuery = useDeferredValue(query);

  const cameraModels = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of activeMedia) {
      const label = [item.camera_make, item.camera_model].filter(Boolean).join(' ').trim();
      if (label) {
        counts.set(label, (counts.get(label) ?? 0) + 1);
      }
    }
    return Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([name, count]) => ({ name, count }));
  }, [activeMedia]);

  const recentMonths = useMemo(() => {
    const seen = new Map<string, number>();
    for (const b of buckets) {
      const ym = b.date.slice(0, 7);
      if (ym.length === 7) {
        seen.set(ym, (seen.get(ym) ?? 0) + b.count);
      }
    }
    return Array.from(seen.entries())
      .slice(0, 8)
      .map(([ym, count]) => ({
        ym,
        label: formatMonthBubble(ym),
        count,
      }));
  }, [buckets]);

  const filteredItems = useMemo(() => {
    const q = deferredQuery.trim().toLowerCase();
    return activeMedia.filter((item) => {
      if (filter === 'photo' && item.kind !== 'photo') return false;
      if (filter === 'video' && item.kind !== 'video') return false;
      if (filter === 'favorites' && !item.is_favorite) return false;
      if (!q) return true;
      return matchesQuery(item, q);
    });
  }, [activeMedia, filter, deferredQuery]);

  const showSuggestions = deferredQuery.trim() === '' && filter === 'all';

  return (
    <View style={[styles.root, { backgroundColor: colors.background }]}>
      <View
        style={[
          styles.searchHeader,
          { paddingTop: insets.top + 10, borderBottomColor: colors.outlineVariant },
        ]}
      >
        <View style={[styles.searchBar, { backgroundColor: colors.surfaceContainer }]}>
          <MaterialIcons name="search" size={20} color={colors.onSurfaceVariant} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder="Search filename, camera, caption, or date (2026-12)"
            placeholderTextColor={colors.onSurfaceVariant}
            style={[styles.searchInput, { color: colors.onSurface }]}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
          />
          {query ? (
            <Pressable
              onPress={() => setQuery('')}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel="Clear search"
            >
              <MaterialIcons name="close" size={18} color={colors.onSurfaceVariant} />
            </Pressable>
          ) : null}
        </View>

        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={styles.chipsRow}
        >
          {FILTER_CHIPS.map((chip) => {
            const active = filter === chip.key;
            return (
              <Pressable
                key={chip.key}
                onPress={() => setFilter(chip.key)}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                style={[
                  styles.chip,
                  {
                    backgroundColor: active ? colors.primaryContainer : colors.surfaceContainer,
                    borderColor: active ? colors.primary : colors.outlineVariant,
                  },
                ]}
              >
                <MaterialIcons
                  name={chip.icon}
                  size={15}
                  color={active ? colors.onPrimaryContainer : colors.onSurfaceVariant}
                />
                <Text
                  style={[
                    styles.chipText,
                    { color: active ? colors.onPrimaryContainer : colors.onSurface },
                  ]}
                >
                  {chip.label}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      </View>

      {showSuggestions ? (
        <ScrollView
          contentContainerStyle={styles.suggestionsScroll}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
        >
          {recentMonths.length > 0 ? (
            <View style={styles.section}>
              <Text style={[styles.sectionTitle, { color: colors.onSurface }]}>Dates</Text>
              <View style={styles.wrapChips}>
                {recentMonths.map((m) => (
                  <Pressable
                    key={m.ym}
                    onPress={() => setQuery(m.ym)}
                    style={[styles.metaChip, { backgroundColor: colors.surfaceContainer }]}
                  >
                    <MaterialIcons name="calendar-today" size={15} color={colors.primary} />
                    <Text style={[styles.metaText, { color: colors.onSurface }]}>{m.label}</Text>
                    <Text style={[styles.metaCount, { color: colors.onSurfaceVariant }]}>
                      {m.count}
                    </Text>
                  </Pressable>
                ))}
              </View>
            </View>
          ) : null}

          {cameraModels.length > 0 ? (
            <View style={styles.section}>
              <Text style={[styles.sectionTitle, { color: colors.onSurface }]}>Cameras</Text>
              <View style={styles.wrapChips}>
                {cameraModels.map((cam) => (
                  <Pressable
                    key={cam.name}
                    onPress={() => setQuery(cam.name)}
                    style={[styles.metaChip, { backgroundColor: colors.surfaceContainer }]}
                  >
                    <MaterialIcons name="photo-camera" size={15} color={colors.primary} />
                    <Text style={[styles.metaText, { color: colors.onSurface }]}>{cam.name}</Text>
                    <Text style={[styles.metaCount, { color: colors.onSurfaceVariant }]}>
                      {cam.count}
                    </Text>
                  </Pressable>
                ))}
              </View>
            </View>
          ) : null}

          {recentMonths.length === 0 && cameraModels.length === 0 ? (
            <View style={styles.emptySuggest}>
              <MaterialIcons name="manage-search" size={48} color={colors.outline} />
              <Text style={[styles.emptyTitle, { color: colors.onSurface }]}>
                Fast metadata search
              </Text>
              <Text style={[styles.emptySub, { color: colors.onSurfaceVariant }]}>
                Search by filename, date (YYYY-MM), camera model, or caption.
              </Text>
            </View>
          ) : null}
        </ScrollView>
      ) : (
        <MediaTimelineGrid
          items={filteredItems}
          emptyIcon="search-off"
          emptyTitle="No matching media"
          emptySubtitle="Try another filename, camera name, caption, or clear filters."
        />
      )}
    </View>
  );
};

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  searchHeader: {
    paddingHorizontal: 16,
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 10,
  },
  searchBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderRadius: 24,
    borderCurve: 'continuous',
    paddingHorizontal: 14,
    height: 46,
  },
  searchInput: {
    flex: 1,
    fontSize: 15,
    paddingVertical: 0,
  },
  chipsRow: {
    gap: 8,
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 18,
    borderCurve: 'continuous',
    borderWidth: 1,
  },
  chipText: {
    fontSize: 13,
    fontWeight: '500',
  },
  suggestionsScroll: {
    padding: 16,
    gap: 22,
  },
  section: {
    gap: 10,
  },
  sectionTitle: {
    fontSize: 15,
    fontWeight: '600',
  },
  wrapChips: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  metaChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderRadius: 16,
    borderCurve: 'continuous',
  },
  metaText: {
    fontSize: 13,
    fontWeight: '500',
  },
  metaCount: {
    fontSize: 12,
  },
  emptySuggest: {
    alignItems: 'center',
    paddingTop: 72,
    gap: 8,
  },
  emptyTitle: {
    fontSize: 17,
    fontWeight: '600',
  },
  emptySub: {
    fontSize: 13,
    textAlign: 'center',
    paddingHorizontal: 24,
  },
});
