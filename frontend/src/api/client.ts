import {
  AlignmentEvent,
  AlignmentPack,
  CURRENT_LAYOUT_VERSION,
  ExternalImportResponse,
  ExternalSearchResponse,
  ExternalSourceType,
  OMRJob,
  PageLayout,
  Score,
  ScoreLayout,
  TurnMode,
  User,
  Visibility,
} from '../core/types';

const TOKEN_KEY = 'piano_auth_token';

export function getStoredToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function setStoredToken(token: string | null): void {
  if (token) {
    localStorage.setItem(TOKEN_KEY, token);
  } else {
    localStorage.removeItem(TOKEN_KEY);
  }
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const token = getStoredToken();
  const headers = new Headers(options.headers || {});
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  if (!(options.body instanceof FormData) && options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(path, { ...options, headers });
  if (!res.ok) {
    let message = `请求失败 (${res.status})`;
    try {
      const data = await res.json();
      if (data?.detail) message = data.detail;
    } catch {
      // ignore non-json error body
    }
    throw new Error(message);
  }
  return res.json() as Promise<T>;
}

export const api = {
  health: () => request<{ status: string; service: string; version: string }>('/api/health'),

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

  me: () => request<User>('/api/auth/me'),

  listScores: (params: { scope?: 'all' | 'mine' | 'public'; q?: string; tag?: string } = {}) => {
    const qs = new URLSearchParams();
    if (params.scope) qs.set('scope', params.scope);
    if (params.q) qs.set('q', params.q);
    if (params.tag) qs.set('tag', params.tag);
    return request<Score[]>(`/api/scores?${qs.toString()}`);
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
    request<Score>(`/api/library/${scoreId}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  retryOmr: (scoreId: number) =>
    request<OMRJob>(`/api/scores/${scoreId}/omr/retry`, { method: 'POST' }),

  fetchPdfBytes: async (scoreId: number): Promise<ArrayBuffer> => {
    const token = getStoredToken();
    const headers: HeadersInit = token ? { Authorization: `Bearer ${token}` } : {};
    const res = await fetch(`/api/scores/${scoreId}/pdf`, { headers });
    if (!res.ok) throw new Error('无法加载乐谱 PDF');
    return res.arrayBuffer();
  },

  getAlignPack: (scoreId: number, cacheKey?: string) => {
    const qs = cacheKey ? `?v=${encodeURIComponent(cacheKey)}` : '';
    return request<AlignmentPack>(`/api/scores/${scoreId}/align-pack${qs}`);
  },

  uploadAlignTrack: (scoreId: number, alignFile: File) => {
    const form = new FormData();
    form.append('align_file', alignFile);
    return request<Score>(`/api/scores/${scoreId}/align`, { method: 'POST', body: form });
  },

  updateAlignAnchors: (scoreId: number, pageStartMeasures: number[]) =>
    request<AlignmentPack>(`/api/scores/${scoreId}/align-anchors`, {
      method: 'PUT',
      body: JSON.stringify({ page_start_measures: pageStartMeasures }),
    }),

  getScoreLayout: (scoreId: number, cacheKey?: string) => {
    const qs = cacheKey ? `?v=${encodeURIComponent(cacheKey)}` : '';
    return request<ScoreLayout>(`/api/scores/${scoreId}/layout${qs}`);
  },

  saveScoreLayout: (scoreId: number, payload: { page_count: number; pages: PageLayout[] }) =>
    request<ScoreLayout>(`/api/scores/${scoreId}/layout`, {
      method: 'PUT',
      body: JSON.stringify({ layout_version: CURRENT_LAYOUT_VERSION, ...payload }),
    }),

  savePracticeSession: (payload: {
    score_id: number;
    duration_seconds: number;
    alignment_events: AlignmentEvent[];
  }) =>
    request('/api/sessions', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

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
};
