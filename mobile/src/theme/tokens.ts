export interface LuminaColors {
  background: string;
  surface: string;
  surfaceLow: string;
  surfaceContainer: string;
  surfaceHigh: string;
  onSurface: string;
  onSurfaceVariant: string;
  primary: string;
  onPrimary: string;
  primaryContainer: string;
  onPrimaryContainer: string;
  secondaryContainer: string;
  onSecondaryContainer: string;
  outline: string;
  outlineVariant: string;
  error: string;
  errorContainer: string;
  onErrorContainer: string;
  valid: string;
  onValid: string;
  star: string;
  scrim: string;
  placeholder: string;
  isDark: boolean;
}

export const LIGHT_COLORS: LuminaColors = {
  background: '#f8fafd',
  surface: '#ffffff',
  surfaceLow: '#f3f6fc',
  surfaceContainer: '#edf2fa',
  surfaceHigh: '#e1e8f5',
  onSurface: '#1f1f1f',
  onSurfaceVariant: '#444746',
  primary: '#0b57d0',
  onPrimary: '#ffffff',
  primaryContainer: '#d3e3fd',
  onPrimaryContainer: '#041e49',
  secondaryContainer: '#c2e7ff',
  onSecondaryContainer: '#001d35',
  outline: '#747775',
  outlineVariant: '#c4c7c5',
  error: '#b3261e',
  errorContainer: '#f9dedc',
  onErrorContainer: '#410e0b',
  valid: '#188038',
  onValid: '#ffffff',
  star: '#fbbc04',
  scrim: 'rgba(0, 0, 0, 0.55)',
  placeholder: '#e3e8f0',
  isDark: false,
};

export const DARK_COLORS: LuminaColors = {
  background: '#131314',
  surface: '#131314',
  surfaceLow: '#1b1b1d',
  surfaceContainer: '#1e1f22',
  surfaceHigh: '#282a2e',
  onSurface: '#e3e3e3',
  onSurfaceVariant: '#c4c7c5',
  primary: '#a8c7fa',
  onPrimary: '#062e6f',
  primaryContainer: '#0842a0',
  onPrimaryContainer: '#d3e3fd',
  secondaryContainer: '#004a77',
  onSecondaryContainer: '#c2e7ff',
  outline: '#8e918f',
  outlineVariant: '#444746',
  error: '#f2b8b5',
  errorContainer: '#8c1d18',
  onErrorContainer: '#f9dedc',
  valid: '#81c995',
  onValid: '#062e6f',
  star: '#fbbc04',
  scrim: 'rgba(0, 0, 0, 0.72)',
  placeholder: '#252629',
  isDark: true,
};
