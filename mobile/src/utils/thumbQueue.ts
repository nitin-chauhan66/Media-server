export interface CachedAssetMeta {
  uri: string | null;
  isVideo: boolean;
  durationSecs: number | null;
}

export class BoundedLruCache<K, V> {
  private readonly map = new Map<K, V>();
  private readonly maxEntries: number;

  constructor(maxEntries: number) {
    this.maxEntries = maxEntries;
  }

  get(key: K): V | undefined {
    if (!this.map.has(key)) return undefined;
    const val = this.map.get(key) as V;
    // Refresh recency
    this.map.delete(key);
    this.map.set(key, val);
    return val;
  }

  set(key: K, value: V): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxEntries) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey !== undefined) {
        this.map.delete(oldestKey);
      }
    }
    this.map.set(key, value);
  }

  get size(): number {
    return this.map.size;
  }
}

interface QueuedTask<T> {
  key: string;
  signal?: AbortSignal;
  run: () => Promise<T>;
  resolve: (value: T | null) => void;
}

/**
 * Bounded LIFO task scheduler for thumbnail extraction.
 * - Caps concurrent native decoders (default 2) to prevent OOM / codec exhaustion.
 * - Executes newest-requested (currently visible) tiles first when scrolling fast.
 * - Drops queued tasks whose AbortSignal fired before execution started.
 */
export class LifoThumbnailScheduler<T> {
  private readonly maxConcurrency: number;
  private activeCount = 0;
  private readonly stack: QueuedTask<T>[] = [];
  private readonly inFlight = new Map<string, Promise<T | null>>();

  constructor(maxConcurrency = 2) {
    this.maxConcurrency = Math.max(1, maxConcurrency);
  }

  enqueue(
    key: string,
    run: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T | null> {
    if (signal?.aborted) {
      return Promise.resolve(null);
    }

    const existing = this.inFlight.get(key);
    if (existing) {
      return existing;
    }

    const promise = new Promise<T | null>((resolve) => {
      const task: QueuedTask<T> = { key, signal, run, resolve };
      this.stack.push(task);

      if (signal) {
        const onAbort = () => {
          const idx = this.stack.indexOf(task);
          if (idx !== -1) {
            this.stack.splice(idx, 1);
            this.inFlight.delete(key);
            resolve(null);
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this.pump();
    });

    this.inFlight.set(key, promise);
    return promise;
  }

  private pump(): void {
    while (this.activeCount < this.maxConcurrency && this.stack.length > 0) {
      const task = this.stack.pop()!;
      if (task.signal?.aborted) {
        this.inFlight.delete(task.key);
        task.resolve(null);
        continue;
      }

      this.activeCount += 1;
      task
        .run()
        .then((res) => {
          task.resolve(res);
        })
        .catch(() => {
          task.resolve(null);
        })
        .finally(() => {
          this.activeCount -= 1;
          this.inFlight.delete(task.key);
          this.pump();
        });
    }
  }
}
