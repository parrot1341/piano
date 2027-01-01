import {
  AlignmentEvent,
  AlignmentPack,
  BackupOverview,
  BackupTask,
  BackupType,
  BatchAnalyzeResponse,
  BatchCommitItemPayload,
  BatchCommitResponse,
  BatchDirectoryInfo,
  BatchScoreActionResponse,
  BookAnalyzeResponse,
  BookCommitPiecePayload,
  BookCommitResponse,
  BookInboxFile,
  CURRENT_LAYOUT_VERSION,
  ExternalImportResponse,
  ExternalSearchResponse,
  ExternalSourceType,
  MetronomeSetting,
  OMRCancelResponse,
  OMRDiagnosticsResponse,
  OMRJob,
  OmrEngineChoice,
  PageLayout,
  PersonalRestoreResponse,
  PracticeSummary,
  Score,
  ScoreCounts,
  ScoreLayout,
  TransferProgress,
  TurnMode,
  User,
  Visibility,
  VlmRepairResponse,
} from '../core/types';
import {
  ALIGN_CACHE_NAME,
  LAYOUT_CACHE_NAME,
  PDF_CACHE_NAME,
  getAlignCachePath,
  getLayoutCachePath,
  getPdfCachePath,
  invalidateScoreAlignCache,
  putJsonInRuntimeCache,
  putResponseClean,
  readCachedJson,
  readCachedPdfBytes,
} from '../platform/offlineCache';

const TOKEN_KEY = 'piano_auth_token';

export class ApiError extends Error {
  status: number;
  isNetworkError: boolean;

  constructor(message: string, status: number, isNetworkError = false) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.isNetworkError = isNetworkError;
  }
}

export function isNetworkLikeError(err: unknown): boolean {
  return (
    err instanceof ApiError &&
    (err.isNetworkError || err.status === 0 || err.status >= 502)
  );
}

export function getStoredToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setStoredToken(token: string | null): void {
  try {
    if (token) {
      localStorage.setItem(TOKEN_KEY, token);
    } else {
      localStorage.removeItem(TOKEN_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

function hasActiveSwController(): boolean {
  return typeof navigator !== 'undefined' && Boolean(navigator.serviceWorker?.controller);
}

function isBrowserOffline(): boolean {
  return typeof navigator !== 'undefined' && !navigator.onLine;
}

function buildAuthHeaders(extra: HeadersInit = {}): Headers {
  const token = getStoredToken();
  const headers = new Headers(extra);
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  return headers;
}

async function downloadBlobWithAuth(
  url: string,
  fallbackFilename: string,
  onProgress?: (progress: TransferProgress) => void
): Promise<string> {
  let res: Response;
  try {
    res = await fetch(url, {
      headers: buildAuthHeaders(),
      cache: 'no-store',
    });
  } catch {
    throw new ApiError('无法连接到服务器，请确认网络或 NAS 在线', 0, true);
  }
  if (!res.ok) {
    let msg = `下载失败 (${res.status})`;
    try {
      const data = await res.json();
      if (data?.detail) msg = String(data.detail);
    } catch {
      // ignore non-json error body
    }
    throw new ApiError(msg, res.status, false);
  }
  const cd = res.headers.get('Content-Disposition') || '';
  const utf8Match = cd.match(/filename\*=UTF-8''([^;]+)/i);
  const plainMatch = cd.match(/filename="?([^";]+)"?/i);
  let resolvedName = fallbackFilename;
  if (utf8Match?.[1]) {
    try {
      resolvedName = decodeURIComponent(utf8Match[1].trim());
    } catch {
      resolvedName = utf8Match[1].trim();
    }
  } else if (plainMatch?.[1]) {
    resolvedName = plainMatch[1].trim();
  }

  const contentType = res.headers.get('Content-Type') || 'application/octet-stream';
  const totalHeader = Number(res.headers.get('Content-Length') || 0);
  const total = Number.isFinite(totalHeader) && totalHeader > 0 ? totalHeader : 0;

  let blob: Blob;
  if (res.body && onProgress) {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let loaded = 0;
    onProgress({ loaded: 0, total, percent: total > 0 ? 0 : null });
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        loaded += value.byteLength;
        onProgress({
          loaded,
          total,
          percent: total > 0 ? Math.min(100, Math.round((loaded * 100) / total)) : null,
        });
      }
    }
    blob = new Blob(chunks, { type: contentType });
    onProgress({ loaded, total: total || loaded, percent: 100 });
  } else {
    blob = await res.blob();
    onProgress?.({ loaded: blob.size, total: blob.size, percent: 100 });
  }

  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = resolvedName;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  return resolvedName;
}

function uploadFormWithProgress<T>(
  path: string,
  formData: FormData,
  onProgress?: (progress: TransferProgress) => void,
  timeoutMs = 300000
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', path, true);
    xhr.timeout = timeoutMs;
    const token = getStoredToken();
    if (token) {
      xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    }
    xhr.upload.onprogress = (ev) => {
      if (!onProgress) return;
      const total = ev.lengthComputable && ev.total > 0 ? ev.total : 0;
      const percent = total > 0 ? Math.min(100, Math.round((ev.loaded * 100) / total)) : null;
      onProgress({ loaded: ev.loaded, total, percent });
    };
    xhr.onload = () => {
      let data: unknown = null;
      try {
        data = xhr.responseText ? JSON.parse(xhr.responseText) : null;
      } catch {
        data = null;
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress?.({ loaded: 1, total: 1, percent: 100 });
        resolve(data as T);
      } else {
        const detail =
          data && typeof data === 'object' && 'detail' in data
            ? String((data as { detail: unknown }).detail)
            : `上传失败 (${xhr.status})`;
        reject(new ApiError(detail, xhr.status, false));
      }
    };
    xhr.onerror = () => {
      reject(new ApiError('无法连接到服务器，请确认网络或 NAS 在线', 0, true));
    };
    xhr.ontimeout = () => {
      reject(new ApiError('上传请求超时，请检查网络后重试', 0, true));
    };
    xhr.send(formData);
  });
}

async function request<T>(
  path: string,
  options: RequestInit = {},
  extra: { timeoutMs?: number } = {}
): Promise<T> {
  const headers = buildAuthHeaders(options.headers || {});
  if (!(options.body instanceof FormData) && options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  let controller: AbortController | null = null;
  let timerId: number | null = null;
  if (extra.timeoutMs && extra.timeoutMs > 0 && typeof AbortController !== 'undefined') {
    controller = new AbortController();
    timerId = window.setTimeout(() => controller?.abort(), extra.timeoutMs);
  }

  let res: Response;
  try {
    res = await fetch(path, {
      ...options,
      headers,
      ...(controller ? { signal: controller.signal } : {}),
    });
  } catch {
    throw new ApiError('无法连接服务器（当前可能处于离线状态）', 0, true);
  } finally {
    if (timerId !== null) {
      window.clearTimeout(timerId);
    }
  }

  if (!res.ok) {
    let message = `请求失败 (${res.status})`;
    try {
      const data = await res.json();
      if (data?.detail) message = data.detail;
    } catch {
      // ignore non-json error body
    }
    throw new ApiError(message, res.status, false);
  }
  return res.json() as Promise<T>;
}

export const api = {
  health: () =>
    request<{ status: string; service: string; version: string }>(
      '/api/health',
      { cache: 'no-store' },
      { timeoutMs: 8000 }
    ),

  login: (username: string, password: string) =>
    request<{ access_token: string; user: User }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),

  register: (username: string, password: string, display_name: string) =>
    request<{ access_token: string; user: User }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ username, password, display_name }),
    }),

  me: () => request<User>('/api/auth/me', { cache: 'no-store' }, { timeoutMs: 10000 }),

  changePassword: (current_password: string, new_password: string) =>
    request<{ ok: boolean; message: string }>('/api/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({ current_password, new_password }),
    }),

  listScores: (params: { scope?: 'all' | 'mine' | 'public'; q?: string; tag?: string } = {}) => {
    const qs = new URLSearchParams();
    if (params.scope) qs.set('scope', params.scope);
    if (params.q) qs.set('q', params.q);
    if (params.tag) qs.set('tag', params.tag);
    return request<Score[]>(
      `/api/scores?${qs.toString()}`,
      { cache: 'no-store' },
      { timeoutMs: 12000 }
    );
  },

  getScoreCounts: (params: { q?: string; tag?: string } = {}) => {
    const qs = new URLSearchParams();
    if (params.q) qs.set('q', params.q);
    if (params.tag) qs.set('tag', params.tag);
    const suffix = qs.toString();
    return request<ScoreCounts>(
      `/api/scores/counts${suffix ? `?${suffix}` : ''}`,
      { cache: 'no-store' },
      { timeoutMs: 12000 }
    );
  },

  uploadScore: (payload: {
    title: string;
    composer: string;
    tags: string;
    key_signature: string;
    difficulty: string;
    visibility: Visibility;
    add_to_library: boolean;
    pdf_file: File;
    align_file?: File | null;
  }) => {
    const form = new FormData();
    form.append('title', payload.title);
    form.append('composer', payload.composer);
    form.append('tags', payload.tags);
    form.append('key_signature', payload.key_signature);
    form.append('difficulty', payload.difficulty);
    form.append('visibility', payload.visibility);
    form.append('add_to_library', String(payload.add_to_library));
    form.append('pdf_file', payload.pdf_file);
    if (payload.align_file) {
      form.append('align_file', payload.align_file);
    }
    return request<Score>('/api/scores', { method: 'POST', body: form });
  },

  deleteScore: (scoreId: number) =>
    request<{ ok: boolean }>(`/api/scores/${scoreId}`, { method: 'DELETE' }),

  addToLibrary: (scoreId: number) =>
    request<Score>(`/api/library/${scoreId}`, { method: 'POST' }),

  removeFromLibrary: (scoreId: number) =>
    request<{ ok: boolean }>(`/api/library/${scoreId}`, { method: 'DELETE' }),

  updateLibraryPref: (
    scoreId: number,
    patch: { preferred_turn_mode?: TurnMode; last_page?: number; notes?: string }
  ) =>
    request<Score>(
      `/api/library/${scoreId}`,
      {
        method: 'PATCH',
        body: JSON.stringify(patch),
      },
      { timeoutMs: 5000 }
    ),

  retryOmr: (scoreId: number, engine: OmrEngineChoice = 'auto') =>
    request<OMRJob>(
      `/api/scores/${scoreId}/omr/retry?engine=${encodeURIComponent(engine)}`,
      { method: 'POST' }
    ),

  vlmRepairScore: async (scoreId: number): Promise<VlmRepairResponse> => {
    const res = await request<VlmRepairResponse>(
      `/api/scores/${scoreId}/omr/vlm-repair`,
      { method: 'POST' },
      { timeoutMs: 120000 }
    );
    void invalidateScoreAlignCache(scoreId);
    return res;
  },

  fetchPdfBytes: async (scoreId: number): Promise<ArrayBuffer> => {
    const path = getPdfCachePath(scoreId);
    if (isBrowserOffline()) {
      const cached = await readCachedPdfBytes(scoreId);
      if (cached) return cached;
      throw new ApiError(
        '当前处于离线状态，该乐谱尚未缓存到本地，请联网后点击「缓存到本地」再打开',
        0,
        true
      );
    }

    const headers = buildAuthHeaders();
    try {
      const res = await fetch(path, { headers });
      if (res.ok) {
        if (!hasActiveSwController()) {
          void putResponseClean(PDF_CACHE_NAME, path, res.clone());
        }
        return res.arrayBuffer();
      }
      if (res.status >= 500) {
        const cached = await readCachedPdfBytes(scoreId);
        if (cached) return cached;
      }
      throw new ApiError(`无法加载乐谱 PDF (${res.status})`, res.status, false);
    } catch (err) {
      if (err instanceof ApiError && err.status > 0 && err.status < 500) {
        throw err;
      }
      const cached = await readCachedPdfBytes(scoreId);
      if (cached) return cached;
      if (err instanceof ApiError) {
        throw err;
      }
      const detail = err instanceof Error && err.message ? `（${err.message}）` : '';
      throw new ApiError(`无法连接服务器，且该乐谱尚未缓存到本地${detail}`, 0, true);
    }
  },

  getAlignPack: async (scoreId: number, _cacheKey?: string): Promise<AlignmentPack> => {
    const path = getAlignCachePath(scoreId);
    if (isBrowserOffline()) {
      const cached = await readCachedJson<AlignmentPack>(ALIGN_CACHE_NAME, path);
      if (cached) return cached;
      throw new ApiError('离线模式下未找到该乐谱的对齐特征包缓存', 0, true);
    }

    try {
      const pack = await request<AlignmentPack>(path, { cache: 'no-cache' });
      if (!hasActiveSwController()) {
        void putJsonInRuntimeCache(ALIGN_CACHE_NAME, path, pack);
      }
      return pack;
    } catch (err) {
      if (err instanceof ApiError && err.status > 0 && err.status < 500) {
        throw err;
      }
      const cached = await readCachedJson<AlignmentPack>(ALIGN_CACHE_NAME, path);
      if (cached) return cached;
      throw err;
    }
  },

  uploadAlignTrack: async (scoreId: number, alignFile: File): Promise<Score> => {
    const form = new FormData();
    form.append('align_file', alignFile);
    const updated = await request<Score>(`/api/scores/${scoreId}/align`, {
      method: 'POST',
      body: form,
    });
    void invalidateScoreAlignCache(scoreId);
    return updated;
  },

  updateAlignAnchors: async (
    scoreId: number,
    pageStartMeasures: number[]
  ): Promise<AlignmentPack> => {
    const pack = await request<AlignmentPack>(`/api/scores/${scoreId}/align-anchors`, {
      method: 'PUT',
      body: JSON.stringify({ page_start_measures: pageStartMeasures }),
    });
    void putJsonInRuntimeCache(ALIGN_CACHE_NAME, getAlignCachePath(scoreId), pack);
    return pack;
  },

  getScoreLayout: async (scoreId: number, _cacheKey?: string): Promise<ScoreLayout> => {
    const path = getLayoutCachePath(scoreId);
    if (isBrowserOffline()) {
      const cached = await readCachedJson<ScoreLayout>(LAYOUT_CACHE_NAME, path);
      if (cached) return cached;
      throw new ApiError('离线模式下未找到布局缓存', 0, true);
    }

    try {
      const layout = await request<ScoreLayout>(path, { cache: 'no-cache' });
      if (!hasActiveSwController()) {
        void putJsonInRuntimeCache(LAYOUT_CACHE_NAME, path, layout);
      }
      return layout;
    } catch (err) {
      if (err instanceof ApiError && err.status > 0 && err.status < 500) {
        throw err;
      }
      const cached = await readCachedJson<ScoreLayout>(LAYOUT_CACHE_NAME, path);
      if (cached) return cached;
      throw err;
    }
  },

  saveScoreLayout: async (
    scoreId: number,
    payload: { page_count: number; pages: PageLayout[] }
  ): Promise<ScoreLayout> => {
    const layout = await request<ScoreLayout>(`/api/scores/${scoreId}/layout`, {
      method: 'PUT',
      body: JSON.stringify({ layout_version: CURRENT_LAYOUT_VERSION, ...payload }),
    });
    void putJsonInRuntimeCache(LAYOUT_CACHE_NAME, getLayoutCachePath(scoreId), layout);
    return layout;
  },

  savePracticeSession: (payload: {
    score_id: number;
    duration_seconds: number;
    alignment_events: AlignmentEvent[];
    metrics_json?: Record<string, unknown>;
  }) =>
    request(
      '/api/sessions',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
      { timeoutMs: 6000 }
    ),

  getPracticeSummary: (params?: {
    tzOffsetMinutes?: number;
    dailyGoalMinutes?: number;
    userId?: number | null;
  }) => {
    const tzOffsetMinutes =
      params?.tzOffsetMinutes ?? -new Date().getTimezoneOffset();
    const dailyGoalMinutes = params?.dailyGoalMinutes ?? 15;
    const qs = new URLSearchParams({
      tz_offset_minutes: String(tzOffsetMinutes),
      daily_goal_minutes: String(dailyGoalMinutes),
    });
    if (typeof params?.userId === 'number' && params.userId > 0) {
      qs.set('user_id', String(params.userId));
    }
    return request<PracticeSummary>(
      `/api/sessions/summary?${qs.toString()}`,
      { cache: 'no-store' },
      { timeoutMs: 10000 }
    );
  },

  adminListUsers: () => request<User[]>('/api/admin/users'),

  adminUpdateUser: (
    userId: number,
    patch: { role?: 'admin' | 'user'; is_active?: boolean; display_name?: string; reset_password?: string }
  ) =>
    request<User>(`/api/admin/users/${userId}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  adminListOmrJobs: () => request<OMRJob[]>('/api/admin/omr-jobs'),

  adminGetOmrDiagnostics: (tail = 80) =>
    request<OMRDiagnosticsResponse>(
      `/api/admin/omr-diagnostics?tail=${encodeURIComponent(String(tail))}`,
      { cache: 'no-store' },
      { timeoutMs: 10000 }
    ),

  adminSyncOmrModels: (download = false) =>
    request<Record<string, unknown>>(
      `/api/admin/omr-models/sync?download=${download ? 'true' : 'false'}`,
      { method: 'POST' },
      { timeoutMs: download ? 130000 : 15000 }
    ),

  cancelOmr: (scoreId: number) =>
    request<OMRCancelResponse>(
      `/api/scores/${scoreId}/omr/cancel`,
      { method: 'POST' },
      { timeoutMs: 10000 }
    ),

  cancelAllOmr: () =>
    request<OMRCancelResponse>(
      '/api/omr/cancel-all',
      { method: 'POST' },
      { timeoutMs: 12000 }
    ),

  searchExternalScores: (q: string, source: ExternalSourceType = 'mutopia', limit = 15) => {
    const qs = new URLSearchParams({ source, q, limit: String(limit) });
    return request<ExternalSearchResponse>(`/api/external/search?${qs.toString()}`);
  },

  importExternalScore: (payload: {
    source: ExternalSourceType;
    external_id?: string | null;
    pdf_url?: string | null;
    align_url?: string | null;
    title?: string | null;
    composer?: string | null;
    tags?: string | string[] | null;
    key_signature?: string;
    difficulty?: string;
    visibility?: Visibility;
    add_to_library?: boolean;
    force_duplicate?: boolean;
  }) =>
    request<ExternalImportResponse>('/api/external/import', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  listBookInbox: () =>
    request<BookInboxFile[]>('/api/books/inbox', { cache: 'no-store' }, { timeoutMs: 5000 }),

  analyzeInboxBook: (filename: string) =>
    request<BookAnalyzeResponse>('/api/books/analyze-inbox', {
      method: 'POST',
      body: JSON.stringify({ filename }),
    }),

  analyzeUploadedBook: (pdfFile: File) => {
    const form = new FormData();
    form.append('pdf_file', pdfFile);
    return request<BookAnalyzeResponse>('/api/books/analyze-upload', {
      method: 'POST',
      body: form,
    });
  },

  fetchBookSessionPagePdf: async (sessionId: string, pageNum: number): Promise<ArrayBuffer> => {
    const headers = buildAuthHeaders();
    const res = await fetch(
      `/api/books/sessions/${encodeURIComponent(sessionId)}/page/${pageNum}/pdf`,
      { headers }
    );
    if (!res.ok) {
      let msg = `预览第 ${pageNum} 页失败 (${res.status})`;
      try {
        const data = await res.json();
        if (data?.detail) msg = data.detail;
      } catch {
        // ignore
      }
      throw new ApiError(msg, res.status, false);
    }
    return res.arrayBuffer();
  },

  commitBookSplit: (
    sessionId: string,
    payload: {
      pieces: BookCommitPiecePayload[];
      book_tag: string;
      default_composer: string;
      visibility: Visibility;
      add_to_library: boolean;
    }
  ) =>
    request<BookCommitResponse>(`/api/books/sessions/${encodeURIComponent(sessionId)}/commit`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  cancelBookSession: (sessionId: string) =>
    request<{ ok: boolean }>(`/api/books/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
    }),

  getBatchDirectory: () =>
    request<BatchDirectoryInfo>('/api/batch/directory', { cache: 'no-store' }, { timeoutMs: 6000 }),

  analyzeBatchFiles: (files: File[]) => {
    const form = new FormData();
    for (const f of files) {
      form.append('files', f, f.name);
    }
    return request<BatchAnalyzeResponse>('/api/batch/analyze-files', {
      method: 'POST',
      body: form,
    });
  },

  analyzeBatchZip: (zipFile: File) => {
    const form = new FormData();
    form.append('zip_file', zipFile);
    return request<BatchAnalyzeResponse>('/api/batch/analyze-zip', {
      method: 'POST',
      body: form,
    });
  },

  analyzeBatchDirectory: (payload: { subdir?: string; zip_filename?: string | null }) =>
    request<BatchAnalyzeResponse>('/api/batch/analyze-directory', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  fetchBatchItemPagePdf: async (
    sessionId: string,
    itemId: string,
    pageNum: number
  ): Promise<ArrayBuffer> => {
    const headers = buildAuthHeaders();
    const res = await fetch(
      `/api/batch/sessions/${encodeURIComponent(sessionId)}/items/${encodeURIComponent(itemId)}/page/${pageNum}/pdf`,
      { headers }
    );
    if (!res.ok) {
      let msg = `预览第 ${pageNum} 页失败 (${res.status})`;
      try {
        const data = await res.json();
        if (data?.detail) msg = data.detail;
      } catch {
        // ignore
      }
      throw new ApiError(msg, res.status, false);
    }
    return res.arrayBuffer();
  },

  commitBatchImport: (
    sessionId: string,
    payload: {
      items: BatchCommitItemPayload[];
      batch_tag: string;
      default_composer: string;
      visibility: Visibility;
      add_to_library: boolean;
    }
  ) =>
    request<BatchCommitResponse>(`/api/batch/sessions/${encodeURIComponent(sessionId)}/commit`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  cancelBatchSession: (sessionId: string) =>
    request<{ ok: boolean }>(`/api/batch/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
    }),

  batchLibraryAction: (scoreIds: number[], action: 'add' | 'remove') =>
    request<BatchScoreActionResponse>('/api/scores/batch/library', {
      method: 'POST',
      body: JSON.stringify({ score_ids: scoreIds, action }),
    }),

  batchRetryOmr: (scoreIds: number[], engine: OmrEngineChoice = 'auto') =>
    request<BatchScoreActionResponse>('/api/scores/batch/omr-retry', {
      method: 'POST',
      body: JSON.stringify({ score_ids: scoreIds, engine }),
    }),

  scanUnscannedOmr: (options?: {
    engine?: OmrEngineChoice;
    scope?: 'all' | 'mine' | 'public';
    include_failed?: boolean;
  }) =>
    request<BatchScoreActionResponse>('/api/omr/scan-unscanned', {
      method: 'POST',
      body: JSON.stringify({
        engine: options?.engine ?? 'auto',
        scope: options?.scope ?? 'all',
        include_failed: options?.include_failed ?? true,
      }),
    }),

  batchDeleteScores: (scoreIds: number[]) =>
    request<BatchScoreActionResponse>('/api/scores/batch/delete', {
      method: 'POST',
      body: JSON.stringify({ score_ids: scoreIds }),
    }),

  adminGetBackups: () =>
    request<BackupOverview>('/api/admin/backups', { cache: 'no-store' }),

  adminCreateBackup: (backupType: BackupType) =>
    request<BackupTask>('/api/admin/backups', {
      method: 'POST',
      body: JSON.stringify({
        backup_type: backupType,
        tz_offset_minutes: -new Date().getTimezoneOffset(),
      }),
    }),

  adminGetActiveBackupTask: () =>
    request<BackupTask | null>('/api/admin/backups/tasks/active', { cache: 'no-store' }),

  adminGetBackupTask: (taskId: string) =>
    request<BackupTask>(`/api/admin/backups/tasks/${encodeURIComponent(taskId)}`, {
      cache: 'no-store',
    }),

  adminDownloadBackup: (filename: string, onProgress?: (p: TransferProgress) => void) =>
    downloadBlobWithAuth(
      `/api/admin/backups/${encodeURIComponent(filename)}/download`,
      filename,
      onProgress
    ),

  adminDeleteBackup: (filename: string) =>
    request<{ ok: boolean; deleted: string }>(
      `/api/admin/backups/${encodeURIComponent(filename)}`,
      { method: 'DELETE' }
    ),

  adminRestoreBackup: (filename: string) =>
    request<BackupTask>(
      `/api/admin/backups/${encodeURIComponent(filename)}/restore`,
      { method: 'POST' }
    ),

  adminRestoreBackupUpload: (file: File, onProgress?: (p: TransferProgress) => void) => {
    const fd = new FormData();
    fd.append('file', file);
    return uploadFormWithProgress<BackupTask>(
      '/api/admin/backups/restore-upload',
      fd,
      onProgress,
      300000
    );
  },

  downloadPersonalBackup: (
    dailyGoalMinutes = 15,
    onProgress?: (p: TransferProgress) => void
  ) => {
    const qs = new URLSearchParams({
      tz_offset_minutes: String(-new Date().getTimezoneOffset()),
      daily_goal_minutes: String(dailyGoalMinutes),
    });
    return downloadBlobWithAuth(
      `/api/account/backup?${qs.toString()}`,
      'piano-account-backup.json',
      onProgress
    );
  },

  restorePersonalBackup: (file: File, onProgress?: (p: TransferProgress) => void) => {
    const fd = new FormData();
    fd.append('file', file);
    return uploadFormWithProgress<PersonalRestoreResponse>(
      '/api/account/restore',
      fd,
      onProgress,
      60000
    );
  },

  getScoreMetronome: (scoreId: number) =>
    request<MetronomeSetting>(`/api/library/${scoreId}/metronome`, { cache: 'no-store' }),

  saveScoreMetronome: (scoreId: number, setting: MetronomeSetting) =>
    request<MetronomeSetting>(`/api/library/${scoreId}/metronome`, {
      method: 'PUT',
      body: JSON.stringify(setting),
    }),

  updateStreakSettings: (restWeekdays: number[]) =>
    request<{ ok: boolean; rest_weekdays: number[] }>('/api/sessions/streak-settings', {
      method: 'PUT',
      body: JSON.stringify({ rest_weekdays: restWeekdays }),
    }),
};
