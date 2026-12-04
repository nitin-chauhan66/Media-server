import { requireOptionalNativeModule } from 'expo';

interface LuminaBackupNativeModule {
  computeSha256Async(uri: string): Promise<string>;
  computeSha256BatchAsync(uris: string[]): Promise<Record<string, string>>;
  cancelHashingAsync(): Promise<void>;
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
