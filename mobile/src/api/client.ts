import type {
  Album,
  AlbumShareInfo,
  AuthStatusResponse,
  AuthTokenResponse,
  InviteInfo,
  MediaItem,
  MediaSyncResponse,
  PagedMediaResponse,
  ShareLinkInfo,
  SystemSpecs,
  ThumbSize,
  TimelineBucket,
  UserInfo,
} from '../types/media';
import { normalizeServerUrl } from '../utils/url';

export { normalizeServerUrl };

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export function parseUploadResponse(status: number, body: string): MediaItem {
  let parsed: { uploaded?: MediaItem[]; errors?: string[]; error?: string } | null = null;
  try {
    parsed = JSON.parse(body) as {
      uploaded?: MediaItem[];
      errors?: string[];
      error?: string;
    };
  } catch {
    parsed = null;
  }

  if (status < 200 || status >= 300) {
    const msg =
      parsed?.error ||
      (parsed?.errors && parsed.errors[0]) ||
      `Upload failed (${status})`;
    throw new ApiError(msg, status);
  }

  if (!parsed?.uploaded || parsed.uploaded.length === 0) {
    throw new ApiError(parsed?.errors?.[0] || 'Upload returned no items', status);
  }

  return parsed.uploaded[0];
}

export class LuminaClient {
  private baseUrl: string;
  private token: string | null;

  constructor(baseUrl: string, token: string | null = null) {
    this.baseUrl = normalizeServerUrl(baseUrl);
    this.token = token;
  }

  setBaseUrl(url: string): void {
    this.baseUrl = normalizeServerUrl(url);
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  setToken(token: string | null): void {
    this.token = token;
  }

  getToken(): string | null {
    return this.token;
  }

  getAuthHeaders(): Record<string, string> {
    return this.token ? { Authorization: `Bearer ${this.token}` } : {};
  }

  getThumbUrl(id: string, size: ThumbSize = 'md'): string {
    return `${this.baseUrl}/api/media/${encodeURIComponent(id)}/thumb?size=${size}`;
  }

  getFileUrl(id: string): string {
    return `${this.baseUrl}/api/media/${encodeURIComponent(id)}/file`;
  }

  private async request<T>(
    path: string,
    init: RequestInit = {},
    timeoutMs = 15_000,
  ): Promise<T> {
    if (!this.baseUrl) {
      throw new ApiError('Server URL is not configured', 0);
    }
    const headers: Record<string, string> = {
      ...this.getAuthHeaders(),
      ...(init.headers as Record<string, string> | undefined),
    };
    if (init.body && typeof init.body === 'string' && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }

    const controller = new AbortController();
    const callerSignal = init.signal;
    const onCallerAbort = () => controller.abort();
    if (callerSignal) {
      if (callerSignal.aborted) controller.abort();
      else callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${path}`, {
        ...init,
        headers,
        signal: controller.signal,
      });
    } catch (err) {
      if (controller.signal.aborted && !callerSignal?.aborted) {
        throw new ApiError('Request timed out — check server URL and network connection', 0);
      }
      throw err;
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onCallerAbort);
    }

    const text = await res.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }

    if (!res.ok) {
      const errMsg =
        parsed && typeof parsed === 'object' && 'error' in parsed && typeof (parsed as { error: unknown }).error === 'string'
          ? (parsed as { error: string }).error
          : `Request failed (${res.status})`;
      throw new ApiError(errMsg, res.status);
    }

    return parsed as T;
  }

  async health(): Promise<{ status: string; service: string }> {
    return this.request('/api/health');
  }

  async authStatus(): Promise<AuthStatusResponse> {
    return this.request('/api/auth/status');
  }

  async setup(username: string, password: string, displayName?: string): Promise<AuthTokenResponse> {
    return this.request('/api/auth/setup', {
      method: 'POST',
      body: JSON.stringify({
        username,
        password,
        display_name: displayName || undefined,
      }),
    });
  }

  async register(
    token: string | undefined,
    username: string,
    password: string,
    displayName?: string,
  ): Promise<AuthTokenResponse> {
    return this.request('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        token: token?.trim() || undefined,
        username,
        password,
        display_name: displayName || undefined,
      }),
    });
  }

  async updateAuthSettings(allowRegistration: boolean): Promise<{ allow_registration: boolean }> {
    return this.request('/api/auth/settings', {
      method: 'PATCH',
      body: JSON.stringify({ allow_registration: allowRegistration }),
    });
  }

  async login(username: string, password: string): Promise<AuthTokenResponse> {
    return this.request('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    });
  }

  async logout(): Promise<void> {
    try {
      await this.request('/api/auth/logout', { method: 'POST' });
    } catch {
      // Ignore network errors on logout
    }
  }

  async me(): Promise<UserInfo> {
    return this.request('/api/auth/me');
  }

  async changePassword(currentPassword: string, newPassword: string): Promise<void> {
    await this.request('/api/auth/password', {
      method: 'POST',
      body: JSON.stringify({
        current_password: currentPassword,
        new_password: newPassword,
      }),
    });
  }

  async listUsers(): Promise<UserInfo[]> {
    return this.request('/api/auth/users');
  }

  async createUser(params: {
    username: string;
    password: string;
    displayName?: string;
    isAdmin?: boolean;
    quotaBytes?: number | null;
  }): Promise<UserInfo> {
    return this.request('/api/auth/users', {
      method: 'POST',
      body: JSON.stringify({
        username: params.username,
        password: params.password,
        display_name: params.displayName || undefined,
        is_admin: params.isAdmin ?? false,
        quota_bytes: params.quotaBytes ?? undefined,
      }),
    });
  }

  async updateUser(
    userId: string,
    params: {
      displayName?: string;
      isAdmin?: boolean;
      password?: string;
      quotaBytes?: number | null;
    },
  ): Promise<UserInfo> {
    return this.request(`/api/auth/users/${encodeURIComponent(userId)}`, {
      method: 'PATCH',
      body: JSON.stringify({
        display_name: params.displayName,
        is_admin: params.isAdmin,
        password: params.password,
        quota_bytes: params.quotaBytes,
      }),
    });
  }

  async deleteUser(userId: string): Promise<{ deleted: boolean }> {
    return this.request(`/api/auth/users/${encodeURIComponent(userId)}`, {
      method: 'DELETE',
    });
  }

  async listInvites(): Promise<InviteInfo[]> {
    return this.request('/api/auth/invites');
  }

  async createInvite(params: {
    expiresHours?: number;
    isAdmin?: boolean;
    quotaBytes?: number | null;
  } = {}): Promise<{ invite: InviteInfo; token: string }> {
    return this.request('/api/auth/invites', {
      method: 'POST',
      body: JSON.stringify({
        expires_hours: params.expiresHours,
        is_admin: params.isAdmin,
        quota_bytes: params.quotaBytes,
      }),
    });
  }

  async deleteInvite(inviteId: string): Promise<{ deleted: boolean }> {
    return this.request(`/api/auth/invites/${encodeURIComponent(inviteId)}`, {
      method: 'DELETE',
    });
  }

  async listAlbumShares(albumId: string): Promise<AlbumShareInfo[]> {
    return this.request(`/api/albums/${encodeURIComponent(albumId)}/shares`);
  }

  async addAlbumShare(albumId: string, username: string): Promise<AlbumShareInfo> {
    return this.request(`/api/albums/${encodeURIComponent(albumId)}/shares`, {
      method: 'POST',
      body: JSON.stringify({ username }),
    });
  }

  async removeAlbumShare(albumId: string, userId: string): Promise<{ removed: boolean }> {
    return this.request(
      `/api/albums/${encodeURIComponent(albumId)}/shares/${encodeURIComponent(userId)}`,
      { method: 'DELETE' },
    );
  }

  async listShareLinks(albumId: string): Promise<ShareLinkInfo[]> {
    return this.request(`/api/albums/${encodeURIComponent(albumId)}/share-links`);
  }

  async createShareLink(albumId: string, expiresHours?: number): Promise<ShareLinkInfo> {
    return this.request(`/api/albums/${encodeURIComponent(albumId)}/share-links`, {
      method: 'POST',
      body: JSON.stringify({ expires_hours: expiresHours }),
    });
  }

  async deleteShareLink(albumId: string, linkId: string): Promise<{ deleted: boolean }> {
    return this.request(
      `/api/albums/${encodeURIComponent(albumId)}/share-links/${encodeURIComponent(linkId)}`,
      { method: 'DELETE' },
    );
  }

  async listMedia(params: {
    limit?: number;
    offset?: number;
    kind?: 'photo' | 'video';
    q?: string;
    favorite?: boolean;
    trashed?: boolean;
    albumId?: string;
  } = {}): Promise<PagedMediaResponse> {
    const qs = new URLSearchParams();
    if (params.limit !== undefined) qs.set('limit', String(params.limit));
    if (params.offset !== undefined) qs.set('offset', String(params.offset));
    if (params.kind) qs.set('kind', params.kind);
    if (params.q) qs.set('q', params.q);
    if (params.favorite !== undefined) qs.set('favorite', String(params.favorite));
    if (params.trashed !== undefined) qs.set('trashed', String(params.trashed));
    if (params.albumId) qs.set('album_id', params.albumId);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return this.request(`/api/media${suffix}`);
  }

  async syncMedia(params: {
    updatedAfter?: string | null;
    limit?: number;
    offset?: number;
    trashed?: boolean;
  } = {}): Promise<MediaSyncResponse> {
    const qs = new URLSearchParams();
    if (params.updatedAfter) qs.set('updated_after', params.updatedAfter);
    if (params.limit !== undefined) qs.set('limit', String(params.limit));
    if (params.offset !== undefined) qs.set('offset', String(params.offset));
    if (params.trashed !== undefined) qs.set('trashed', String(params.trashed));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return this.request(`/api/media/sync${suffix}`);
  }

  async getTimelineBuckets(params: {
    trashed?: boolean;
    favorite?: boolean;
    kind?: 'photo' | 'video';
  } = {}): Promise<TimelineBucket[]> {
    const qs = new URLSearchParams();
    if (params.trashed !== undefined) qs.set('trashed', String(params.trashed));
    if (params.favorite !== undefined) qs.set('favorite', String(params.favorite));
    if (params.kind) qs.set('kind', params.kind);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const res = await this.request<{ buckets: TimelineBucket[] }>(`/api/media/buckets${suffix}`);
    return res.buckets;
  }

  async checkHashes(hashes: string[]): Promise<string[]> {
    if (hashes.length === 0) return [];
    const res = await this.request<{ existing: string[] }>('/api/media/check-hashes', {
      method: 'POST',
      body: JSON.stringify({ hashes }),
    });
    return res.existing;
  }

  async uploadFile(
    localUri: string,
    mimeType: string | undefined,
    onProgress?: (fraction: number) => void,
    signal?: AbortSignal,
  ): Promise<MediaItem> {
    if (!this.baseUrl) {
      throw new ApiError('Server URL is not configured', 0);
    }
    const { File, UploadType } = await import('expo-file-system');
    const file = new File(localUri);
    const task = file.createUploadTask(`${this.baseUrl}/api/media/upload`, {
      httpMethod: 'POST',
      uploadType: UploadType.MULTIPART,
      fieldName: 'file',
      mimeType,
      headers: this.getAuthHeaders(),
      signal,
      onProgress: ({ bytesSent, totalBytes }) => {
        if (onProgress && totalBytes > 0) {
          onProgress(Math.min(1, bytesSent / totalBytes));
        }
      },
    });

    const result = await task.uploadAsync();
    return parseUploadResponse(result.status, result.body);
  }

  async updateMedia(
    id: string,
    patch: { is_favorite?: boolean; is_trashed?: boolean; caption?: string },
  ): Promise<MediaItem> {
    return this.request(`/api/media/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  }

  async batchUpdateMedia(
    mediaIds: string[],
    patch: { is_favorite?: boolean; is_trashed?: boolean },
  ): Promise<{ updated: number }> {
    return this.request('/api/media/batch', {
      method: 'POST',
      body: JSON.stringify({ media_ids: mediaIds, ...patch }),
    });
  }

  async deleteMedia(id: string): Promise<{ deleted: boolean }> {
    return this.request(`/api/media/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  async emptyTrash(): Promise<{ deleted_count: number }> {
    return this.request('/api/media/trash/empty', { method: 'POST' });
  }

  async listAlbums(): Promise<Album[]> {
    return this.request('/api/albums');
  }

  async createAlbum(name: string, description?: string): Promise<Album> {
    return this.request('/api/albums', {
      method: 'POST',
      body: JSON.stringify({ name, description: description || undefined }),
    });
  }

  async updateAlbum(
    id: string,
    patch: { name?: string; description?: string; cover_media_id?: string },
  ): Promise<Album> {
    return this.request(`/api/albums/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  }

  async deleteAlbum(id: string): Promise<{ deleted: boolean }> {
    return this.request(`/api/albums/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  async addAlbumItems(albumId: string, mediaIds: string[]): Promise<{ added: number }> {
    return this.request(`/api/albums/${encodeURIComponent(albumId)}/items`, {
      method: 'POST',
      body: JSON.stringify({ media_ids: mediaIds }),
    });
  }

  async removeAlbumItem(albumId: string, mediaId: string): Promise<{ removed: boolean }> {
    return this.request(
      `/api/albums/${encodeURIComponent(albumId)}/items/${encodeURIComponent(mediaId)}`,
      { method: 'DELETE' },
    );
  }

  async getSystemSpecs(): Promise<SystemSpecs> {
    return this.request('/api/system/specs');
  }

  async triggerScan(): Promise<{ scanning: boolean }> {
    return this.request('/api/media/scan', { method: 'POST' });
  }
}
