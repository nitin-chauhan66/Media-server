import { requireOptionalNativeModule } from 'expo';

interface LuminaBackupNativeModule {
  computeSha256Async(uri: string): Promise<string>;
  computeSha256BatchAsync(uris: string[]): Promise<Record<string, string>>;
  cancelHashingAsync(): Promise<void>;
  getVideoThumbnailAsync(uri: string, maxSizePx: number): Promise<string | null>;
}

const NativeLuminaBackup =
  requireOptionalNativeModule<LuminaBackupNativeModule>('LuminaBackup');

export function isNativeBackupModuleAvailable(): boolean {
  return NativeLuminaBackup !== null;
}

export async function cancelHashingNative(): Promise<void> {
  if (!NativeLuminaBackup) return;
  await NativeLuminaBackup.cancelHashingAsync();
}

export async function getVideoThumbnailNative(
  uri: string,
  maxSizePx = 360,
): Promise<string | null> {
  if (!NativeLuminaBackup) return null;
  try {
    return await NativeLuminaBackup.getVideoThumbnailAsync(uri, maxSizePx);
  } catch {
    return null;
  }
}

export async function computeSha256Native(uri: string): Promise<string | null> {
  if (!NativeLuminaBackup) return null;
  return NativeLuminaBackup.computeSha256Async(uri);
}

export async function computeSha256BatchNative(
  uris: string[],
): Promise<Record<string, string> | null> {
  if (!NativeLuminaBackup || uris.length === 0) return null;
  return NativeLuminaBackup.computeSha256BatchAsync(uris);
}
