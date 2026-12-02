import { MaterialIcons } from '@expo/vector-icons';
import { StatusBar } from 'expo-status-bar';
import React, { useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import './src/services/backup';
import { AppProvider, useApp } from './src/context/AppContext';
import { AlbumsScreen } from './src/screens/AlbumsScreen';
import { AuthScreen } from './src/screens/AuthScreen';
import { PhotosScreen } from './src/screens/PhotosScreen';
import { SearchScreen } from './src/screens/SearchScreen';
import { SettingsModal } from './src/screens/SettingsModal';
import type { AppTab } from './src/types/media';

const MainShell: React.FC = () => {
  const { ready, user, colors } = useApp();
  const insets = useSafeAreaInsets();
  const [tab, setTab] = useState<AppTab>('photos');
  const [settingsOpen, setSettingsOpen] = useState(false);

  if (!ready) {
    return (
      <View style={[styles.boot, { backgroundColor: colors.background }]}>
        <StatusBar style={colors.isDark ? 'light' : 'dark'} />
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
        {tab === 'photos' ? <PhotosScreen onOpenSettings={() => setSettingsOpen(true)} /> : null}
        {tab === 'albums' ? <AlbumsScreen /> : null}
        {tab === 'search' ? <SearchScreen /> : null}
      </View>

      {/* Material Design 3 Bottom Navigation Bar */}
      <View
        style={[
          styles.navBar,
          {
            paddingBottom: Math.max(insets.bottom, 8),
            backgroundColor: colors.surfaceLow,
            borderTopColor: colors.outlineVariant,
          },
        ]}
      >
        {(
          [
            { key: 'photos', label: 'Photos', icon: 'photo' },
            { key: 'albums', label: 'Library', icon: 'photo-album' },
            { key: 'search', label: 'Search', icon: 'search' },
          ] as const
        ).map((item) => {
          const active = tab === item.key;
          return (
            <Pressable
              key={item.key}
              onPress={() => setTab(item.key)}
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

      <SettingsModal visible={settingsOpen} onClose={() => setSettingsOpen(false)} />
    </View>
  );
};

export default function App() {
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <AppProvider>
          <MainShell />
        </AppProvider>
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
    alignItems: 'center',
    justifyContent: 'center',
  },
  navLabel: {
    fontSize: 12,
  },
});
