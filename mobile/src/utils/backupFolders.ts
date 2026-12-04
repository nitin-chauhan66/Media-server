export interface BackupFolder {
  id: string;
  title: string;
}

export function isCameraRollFolder(title: string): boolean {
  const normalized = title.trim().toLowerCase();
  return (
    normalized.includes('camera') ||
    normalized.includes('dcim') ||
    normalized === 'recents' ||
    normalized === 'recent'
  );
}

export function getDefaultBackupFolderIds(folders: BackupFolder[]): string[] {
  const cameraRollIds = folders
    .filter((folder) => isCameraRollFolder(folder.title))
    .map((folder) => folder.id);
  return cameraRollIds.length > 0 ? cameraRollIds : folders.map((folder) => folder.id);
}

export function isBackupFolderEnabled(
  folder: BackupFolder,
  includedAlbumIds: string[] | null,
  defaultIncludedIds: string[],
): boolean {
  return (
    isCameraRollFolder(folder.title) ||
    (includedAlbumIds ?? defaultIncludedIds).includes(folder.id)
  );
}
