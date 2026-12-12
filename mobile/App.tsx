import { MaterialIcons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { StatusBar } from 'expo-status-bar';
import React, { useCallback, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import './src/services/backup';
import { LuminaLogo } from './src/components/LuminaLogo';
import { AppProvider, useAppAuth, useTheme } from './src/context/AppContext';
import { AlbumsScreen } from './src/screens/AlbumsScreen';
import { AuthScreen } from './src/screens/AuthScreen';
import { DeviceGalleryScreen } from './src/screens/DeviceGalleryScreen';
import { PhotosScreen } from './src/screens/PhotosScreen';
import { SearchScreen } from './src/screens/SearchScreen';
import { SettingsModal } from './src/screens/SettingsModal';
import type { AppTab } from './src/types/media';

const TABS = [
  { key: 'photos', label: 'Photos', icon: 'photo' },
  { key: 'device', label: 'On device', icon: 'folder' },
  { key: 'albums', label: 'Library', icon: 'photo-album' },
  { key: 'search', label: 'Search', icon: 'search' },
] as const;

const MainShell: React.FC = () => {
  const { colors } = useTheme();
  const { ready, user } = useAppAuth();
  const insets = useSafeAreaInsets();
  const [tab, setTab] = useState<AppTab>('photos');
  const tabRef = useRef<AppTab>('photos');
  const [visitedTabs, setVisitedTabs] = useState<{
    photos: boolean;
    device: boolean;
    albums: boolean;
    search: boolean;
  }>({
    photos: true,
    device: false,
    albums: false,
    search: false,
  });
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSession, setSettingsSession] = useState(0);

  const handleSelectTab = useCallback((next: AppTab) => {
    if (next !== tabRef.current) {
      tabRef.current = next;
      Haptics.selectionAsync().catch(() => {});
      setTab(next);
      setVisitedTabs((prev) => (prev[next] ? prev : { ...prev, [next]: true }));
    }
  }, []);

  const openSettings = useCallback(() => {
    setSettingsSession((session) => session + 1);
    setSettingsOpen(true);
  }, []);
  const closeSettings = useCallback(() => setSettingsOpen(false), []);

  if (!ready) {
    return (
      <View style={[styles.boot, { backgroundColor: colors.background, gap: 16 }]}>
        <StatusBar style={colors.isDark ? 'light' : 'dark'} />
        <LuminaLogo size={64} />
        <ActivityIndicator size="large" color={colors.primary} />
      </View>
    );
  }

  if (!user) {
    return (
      <>
        <StatusBar style={colors.isDark ? 'light' : 'dark'} />
        <AuthScreen />
      </>
    );
  }

  return (
    <View style={[styles.root, { backgroundColor: colors.background }]}>
      <StatusBar style={colors.isDark ? 'light' : 'dark'} />

      <View style={styles.content}>
        {visitedTabs.photos ? (
          <View
            style={[styles.tabPane, tab !== 'photos' && styles.hiddenPane]}
            pointerEvents={tab === 'photos' ? 'auto' : 'none'}
          >
            <PhotosScreen onOpenSettings={openSettings} isActive={tab === 'photos'} />
          </View>
        ) : null}
        {visitedTabs.albums ? (
          <View
            style={[styles.tabPane, tab !== 'albums' && styles.hiddenPane]}
            pointerEvents={tab === 'albums' ? 'auto' : 'none'}
          >
            <AlbumsScreen />
          </View>
        ) : null}
        {visitedTabs.device ? (
          <View
            style={[styles.tabPane, tab !== 'device' && styles.hiddenPane]}
            pointerEvents={tab === 'device' ? 'auto' : 'none'}
          >
            <DeviceGalleryScreen onOpenSettings={openSettings} isActive={tab === 'device'} />
          </View>
        ) : null}
        {visitedTabs.search ? (
          <View
            style={[styles.tabPane, tab !== 'search' && styles.hiddenPane]}
            pointerEvents={tab === 'search' ? 'auto' : 'none'}
          >
            <SearchScreen />
          </View>
        ) : null}
      </View>

      {/* Material Design 3 Bottom Navigation Bar */}
      <View
        accessibilityRole="tablist"
        style={[
          styles.navBar,
          {
            paddingBottom: Math.max(insets.bottom, 8),
            backgroundColor: colors.surfaceLow,
            borderTopColor: colors.outlineVariant,
          },
        ]}
      >
        {TABS.map((item) => {
          const active = tab === item.key;
          return (
            <Pressable
              key={item.key}
              onPress={() => handleSelectTab(item.key)}
              accessibilityRole="tab"
              accessibilityLabel={item.label}
              accessibilityState={{ selected: active }}
              style={styles.navItem}
            >
              <View
                style={[
                  styles.navPill,
                  active && { backgroundColor: colors.secondaryContainer },
                ]}
              >
                <MaterialIcons
                  name={item.icon}
                  size={22}
                  color={active ? colors.onSecondaryContainer : colors.onSurfaceVariant}
                />
              </View>
              <Text
                style={[
                  styles.navLabel,
                  {
                    color: active ? colors.onSurface : colors.onSurfaceVariant,
                    fontWeight: active ? '600' : '500',
                  },
                ]}
              >
                {item.label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      <SettingsModal
        key={settingsSession}
        visible={settingsOpen}
        onClose={closeSettings}
      />
    </View>
  );
};

interface ErrorBoundaryState {
  error: Error | null;
}

class AppErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  render() {
    if (this.state.error) {
      return (
        <View style={styles.errorContainer}>
          <Text style={styles.errorTitle}>Something went wrong</Text>
          <Text style={styles.errorMessage}>{this.state.error.message}</Text>
          <Pressable
            onPress={() => this.setState({ error: null })}
            style={styles.errorRetry}
          >
            <Text style={styles.errorRetryText}>Retry</Text>
          </Pressable>
        </View>
      );
    }
    return this.props.children;
  }
}

export default function App() {
  return (
    <GestureHandlerRootView style={styles.root}>
      <SafeAreaProvider>
        <AppErrorBoundary>
          <AppProvider>
            <MainShell />
          </AppProvider>
        </AppErrorBoundary>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({
  boot: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  root: {
    flex: 1,
  },
  content: {
    flex: 1,
  },
  tabPane: {
    flex: 1,
  },
  hiddenPane: {
    display: 'none',
  },
  navBar: {
    flexDirection: 'row',
    paddingTop: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  navItem: {
    flex: 1,
    alignItems: 'center',
    gap: 4,
  },
  navPill: {
    width: 60,
    height: 30,
    borderRadius: 15,
    borderCurve: 'continuous',
    alignItems: 'center',
    justifyContent: 'center',
  },
  navLabel: {
    fontSize: 12,
  },
  errorContainer: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
    backgroundColor: '#121212',
  },
  errorTitle: {
    fontSize: 18,
    fontWeight: '600',
    color: '#FFFFFF',
    marginBottom: 8,
  },
  errorMessage: {
    fontSize: 13,
    color: '#CCCCCC',
    textAlign: 'center',
    marginBottom: 16,
  },
  errorRetry: {
    paddingHorizontal: 20,
    paddingVertical: 10,
    borderRadius: 20,
    backgroundColor: '#4F7CFF',
  },
  errorRetryText: {
    color: '#FFFFFF',
    fontWeight: '600',
  },
});
