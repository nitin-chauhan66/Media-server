import { MaterialIcons } from '@expo/vector-icons';
import React, { useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { LuminaClient, normalizeServerUrl } from '../api/client';
import { LuminaLogo } from '../components/LuminaLogo';
import { useAppActions, useAppAuth, useTheme } from '../context/AppContext';

export const AuthScreen: React.FC = () => {
  const { colors } = useTheme();
  const { serverUrl: initialUrl } = useAppAuth();
  const { connectAndSignIn } = useAppActions();
  const insets = useSafeAreaInsets();

  const [serverInput, setServerInput] = useState(initialUrl ?? '');
  const [step, setStep] = useState<'server' | 'login' | 'setup' | 'register'>('server');
  const [allowRegistration, setAllowRegistration] = useState(false);
  const [inviteToken, setInviteToken] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleCheckServer = async () => {
    const norm = normalizeServerUrl(serverInput);
    if (!norm) {
      setError('Enter your Lumina server address (e.g. http://192.168.1.50:8181)');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const probe = new LuminaClient(norm);
      await probe.health();
      const status = await probe.authStatus();
      setServerInput(norm);
      setAllowRegistration(!!status.allow_registration);
      setStep(status.needs_setup ? 'setup' : 'login');
    } catch (err) {
      setError(
        err instanceof Error
          ? `Could not reach server: ${err.message}`
          : 'Could not reach server',
      );
    } finally {
      setBusy(false);
    }
  };

  const handleSubmitAuth = async () => {
    const cleanUser = username.trim();
    if (cleanUser.length < 3) {
      setError('Username must be at least 3 characters.');
      return;
    }
    if (password.length < 6) {
      setError('Password must be at least 6 characters.');
      return;
    }
    if (step === 'register' && !allowRegistration && !inviteToken.trim()) {
      setError('Invite code is required.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const norm = normalizeServerUrl(serverInput);
      const client = new LuminaClient(norm);
      const res =
        step === 'setup'
          ? await client.setup(cleanUser, password, displayName.trim() || undefined)
          : step === 'register'
            ? await client.register(
                inviteToken.trim() || undefined,
                cleanUser,
                password,
                displayName.trim() || undefined,
              )
            : await client.login(cleanUser, password);

      await connectAndSignIn({
        serverUrl: norm,
        token: res.token,
        user: res.user,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Authentication failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      style={[styles.root, { backgroundColor: colors.background }]}
    >
      <ScrollView
        contentContainerStyle={[
          styles.scroll,
          { paddingTop: insets.top + 36, paddingBottom: insets.bottom + 24 },
        ]}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
      >
        <View style={styles.brand}>
          <LuminaLogo size={48} />
          <Text style={[styles.brandTitle, { color: colors.onSurface }]}>Lumina Photos</Text>
          <Text style={[styles.brandSub, { color: colors.onSurfaceVariant }]}>
            Fast, self-hosted photo & video library
          </Text>
        </View>

        <View
          style={[
            styles.card,
            { backgroundColor: colors.surface, borderColor: colors.outlineVariant },
          ]}
        >
          {step === 'server' ? (
            <>
              <Text style={[styles.cardTitle, { color: colors.onSurface }]}>
                Connect to your server
              </Text>
              <Text style={[styles.cardDesc, { color: colors.onSurfaceVariant }]}>
                Enter the URL of your Lumina Media server on your LAN, VPN, or domain.
              </Text>

              <Text style={[styles.label, { color: colors.onSurfaceVariant }]}>Server URL</Text>
              <TextInput
                value={serverInput}
                onChangeText={setServerInput}
                placeholder="http://192.168.1.100:8181"
                placeholderTextColor={colors.outline}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                style={[
                  styles.input,
                  {
                    color: colors.onSurface,
                    backgroundColor: colors.surfaceLow,
                    borderColor: colors.outlineVariant,
                  },
                ]}
                onSubmitEditing={handleCheckServer}
              />

              {error ? (
                <View style={[styles.errBox, { backgroundColor: colors.errorContainer }]}>
                  <MaterialIcons name="error-outline" size={18} color={colors.onErrorContainer} />
                  <Text selectable style={[styles.errText, { color: colors.onErrorContainer }]}>{error}</Text>
                </View>
              ) : null}

              <Pressable
                onPress={handleCheckServer}
                disabled={busy}
                style={[styles.primaryBtn, { backgroundColor: colors.primary }]}
              >
                {busy ? (
                  <ActivityIndicator color={colors.onPrimary} />
                ) : (
                  <Text style={[styles.primaryBtnText, { color: colors.onPrimary }]}>Continue</Text>
                )}
              </Pressable>
            </>
          ) : (
            <>
              <View style={styles.serverChipRow}>
                <Pressable
                  onPress={() => {
                    setError(null);
                    setStep('server');
                  }}
                  style={[styles.serverChip, { backgroundColor: colors.surfaceContainer }]}
                >
                  <MaterialIcons name="dns" size={15} color={colors.primary} />
                  <Text
                    selectable
                    style={[styles.serverChipText, { color: colors.onSurface }]}
                    numberOfLines={1}
                  >
                    {serverInput}
                  </Text>
                  <MaterialIcons name="edit" size={14} color={colors.onSurfaceVariant} />
                </Pressable>
              </View>

              <Text style={[styles.cardTitle, { color: colors.onSurface }]}>
                {step === 'setup'
                  ? 'Create administrator account'
                  : step === 'register'
                    ? (allowRegistration ? 'Create account' : 'Create invited account')
                    : 'Sign in'}
              </Text>
              <Text style={[styles.cardDesc, { color: colors.onSurfaceVariant }]}>
                {step === 'setup'
                  ? 'First-run setup: create your primary account on this server.'
                  : step === 'register'
                    ? (allowRegistration
                        ? 'Choose a username and password to create your account.'
                        : 'Enter your invite code and choose your credentials.')
                    : 'Sign in with your Lumina Photos account.'}
              </Text>

              {step === 'register' && !allowRegistration ? (
                <>
                  <Text style={[styles.label, { color: colors.onSurfaceVariant }]}>Invite code</Text>
                  <TextInput
                    value={inviteToken}
                    onChangeText={setInviteToken}
                    placeholder="Paste invite token"
                    placeholderTextColor={colors.outline}
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={[
                      styles.input,
                      {
                        color: colors.onSurface,
                        backgroundColor: colors.surfaceLow,
                        borderColor: colors.outlineVariant,
                      },
                    ]}
                  />
                </>
              ) : null}

              <Text style={[styles.label, { color: colors.onSurfaceVariant }]}>Username</Text>
              <TextInput
                value={username}
                onChangeText={setUsername}
                placeholder="Username"
                placeholderTextColor={colors.outline}
                autoCapitalize="none"
                autoCorrect={false}
                style={[
                  styles.input,
                  {
                    color: colors.onSurface,
                    backgroundColor: colors.surfaceLow,
                    borderColor: colors.outlineVariant,
                  },
                ]}
              />

              {step === 'setup' || step === 'register' ? (
                <>
                  <Text style={[styles.label, { color: colors.onSurfaceVariant }]}>
                    Display name (optional)
                  </Text>
                  <TextInput
                    value={displayName}
                    onChangeText={setDisplayName}
                    placeholder="e.g. Alex"
                    placeholderTextColor={colors.outline}
                    style={[
                      styles.input,
                      {
                        color: colors.onSurface,
                        backgroundColor: colors.surfaceLow,
                        borderColor: colors.outlineVariant,
                      },
                    ]}
                  />
                </>
              ) : null}

              <Text style={[styles.label, { color: colors.onSurfaceVariant }]}>Password</Text>
              <View style={styles.passwordWrap}>
                <TextInput
                  value={password}
                  onChangeText={setPassword}
                  placeholder="Password"
                  placeholderTextColor={colors.outline}
                  secureTextEntry={!showPassword}
                  autoCapitalize="none"
                  style={[
                    styles.input,
                    styles.passwordInput,
                    {
                      color: colors.onSurface,
                      backgroundColor: colors.surfaceLow,
                      borderColor: colors.outlineVariant,
                    },
                  ]}
                  onSubmitEditing={handleSubmitAuth}
                />
                <Pressable
                  onPress={() => setShowPassword((v) => !v)}
                  style={styles.eyeBtn}
                  hitSlop={8}
                >
                  <MaterialIcons
                    name={showPassword ? 'visibility-off' : 'visibility'}
                    size={20}
                    color={colors.onSurfaceVariant}
                  />
                </Pressable>
              </View>

              {error ? (
                <View style={[styles.errBox, { backgroundColor: colors.errorContainer }]}>
                  <MaterialIcons name="error-outline" size={18} color={colors.onErrorContainer} />
                  <Text selectable style={[styles.errText, { color: colors.onErrorContainer }]}>{error}</Text>
                </View>
              ) : null}

              <Pressable
                onPress={handleSubmitAuth}
                disabled={busy}
                style={[styles.primaryBtn, { backgroundColor: colors.primary }]}
              >
                {busy ? (
                  <ActivityIndicator color={colors.onPrimary} />
                ) : (
                  <Text style={[styles.primaryBtnText, { color: colors.onPrimary }]}>
                    {step === 'setup' || step === 'register' ? 'Create Account' : 'Sign In'}
                  </Text>
                )}
              </Pressable>

              {step !== 'setup' ? (
                <Pressable
                  onPress={() => {
                    setError(null);
                    setStep(step === 'register' ? 'login' : 'register');
                  }}
                  style={{ alignItems: 'center', paddingTop: 12 }}
                >
                  <Text style={{ color: colors.primary, fontWeight: '600', fontSize: 13 }}>
                    {step === 'register'
                      ? 'Already have an account? Sign in'
                      : (allowRegistration
                          ? 'Create an account'
                          : 'Have an invite code? Create account')}
                  </Text>
                </Pressable>
              ) : null}
            </>
          )}
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
};

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  scroll: {
    flexGrow: 1,
    justifyContent: 'center',
    paddingHorizontal: 20,
  },
  brand: {
    alignItems: 'center',
    marginBottom: 28,
    gap: 8,
  },
  brandTitle: {
    fontSize: 26,
    fontWeight: '700',
    letterSpacing: -0.3,
    marginTop: 4,
  },
  brandSub: {
    fontSize: 14,
  },
  card: {
    borderRadius: 24,
    borderCurve: 'continuous',
    padding: 22,
    borderWidth: 1,
  },
  serverChipRow: {
    marginBottom: 14,
  },
  serverChip: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 16,
    maxWidth: '100%',
  },
  serverChipText: {
    fontSize: 12,
    fontWeight: '500',
    flexShrink: 1,
  },
  cardTitle: {
    fontSize: 20,
    fontWeight: '600',
  },
  cardDesc: {
    fontSize: 13,
    marginTop: 4,
    marginBottom: 18,
    lineHeight: 19,
  },
  label: {
    fontSize: 12,
    fontWeight: '600',
    marginBottom: 6,
    marginTop: 8,
  },
  input: {
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: 15,
  },
  passwordWrap: {
    position: 'relative',
    justifyContent: 'center',
  },
  passwordInput: {
    paddingRight: 44,
  },
  eyeBtn: {
    position: 'absolute',
    right: 12,
    padding: 4,
  },
  errBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    padding: 12,
    borderRadius: 12,
    marginTop: 14,
  },
  errText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 18,
  },
  primaryBtn: {
    marginTop: 20,
    height: 48,
    borderRadius: 24,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryBtnText: {
    fontSize: 15,
    fontWeight: '600',
  },
});
