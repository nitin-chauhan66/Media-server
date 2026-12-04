import { getVideoThumbnailNative } from '../../modules/lumina-backup/src';
import {
  BoundedLruCache,
  LifoThumbnailScheduler,
  type CachedAssetMeta,
} from './thumbQueue';

const MAX_MEMORY_CACHE = 600;
const thumbMemoryCache = new BoundedLruCache<string, string | null>(MAX_MEMORY_CACHE);
const assetMetaCache = new BoundedLruCache<string, CachedAssetMeta>(MAX_MEMORY_CACHE);
const thumbScheduler = new LifoThumbnailScheduler<string | null>(2);

export function getCachedAssetMetaSync(assetId: string): CachedAssetMeta | undefined {
  return assetMetaCache.get(assetId);
}

export function setCachedAssetMeta(assetId: string, meta: CachedAssetMeta): void {
  assetMetaCache.set(assetId, meta);
}

export function getCachedVideoThumbSync(assetId: string): string | null | undefined {
  return thumbMemoryCache.get(assetId);
}

export async function resolveVideoThumbnail(
  assetId: string,
  videoUri: string | null | undefined,
  maxSizePx = 240,
  signal?: AbortSignal,
): Promise<string | null> {
  if (!videoUri) return null;

  const cached = thumbMemoryCache.get(assetId);
  if (cached !== undefined) {
    return cached;
  }

  return thumbScheduler.enqueue(
    assetId,
    async () => {
      const thumbUri = await getVideoThumbnailNative(videoUri, maxSizePx);
      thumbMemoryCache.set(assetId, thumbUri);
      return thumbUri;
    },
    signal,
  );
}
