import { extractScoreIdFromCacheUrl } from '../core/offlineLogic';
import { OfflineScoreCacheInfo, OfflineStorageSummary, Score } from '../core/types';

export const PDF_CACHE_NAME = 'piano-pdfs';
export const ALIGN_CACHE_NAME = 'piano-align-packs';
export const LAYOUT_CACHE_NAME = 'piano-layouts';

export function getPdfCachePath(scoreId: number): string {
  return `/api/scores/${scoreId}/pdf`;
}

export function getAlignCachePath(scoreId: number): string {
  return `/api/scores/${scoreId}/align-pack`;
}

export function getLayoutCachePath(scoreId: number): string {
  return `/api/scores/${scoreId}/layout`;
}

export function isCacheStorageSupported(): boolean {
  return typeof caches !== 'undefined' && typeof Response !== 'undefined';
}

export async function deletePathVariantsFromCache(
  cache: Cache,
  canonicalPath: string
): Promise<void> {
  try {
    const keys = await cache.keys();
    await Promise.all(
      keys.map(async (req) => {
        try {
          const parsed = new URL(req.url);
          if (parsed.pathname === canonicalPath) {
            await cache.delete(req);
          }
        } catch {
          if (req.url === canonicalPath) {
            await cache.delete(req);
          }
        }
      })
    );
  } catch {
    // ignore CacheStorage errors
  }
}

export async function putResponseClean(
  cacheName: string,
  canonicalPath: string,
  response: Response
): Promise<void> {
  if (!isCacheStorageSupported()) return;
  try {
    const cache = await caches.open(cacheName);
    await deletePathVariantsFromCache(cache, canonicalPath);
    await cache.put(canonicalPath, response);
  } catch {
    // ignore quota or private-browsing CacheStorage errors
  }
}

export async function putJsonInRuntimeCache(
  cacheName: string,
  canonicalPath: string,
  data: unknown
): Promise<void> {
  if (!isCacheStorageSupported()) return;
  const response = new Response(JSON.stringify(data), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
  await putResponseClean(cacheName, canonicalPath, response);
}

export async function readCachedResponse(
  cacheName: string,
  canonicalPath: string
): Promise<Response | null> {
  if (!isCacheStorageSupported()) return null;
  try {
    const cache = await caches.open(cacheName);
    const exact = await cache.match(canonicalPath);
    if (exact) return exact;
    const ignored = await cache.match(canonicalPath, { ignoreSearch: true });
    return ignored ?? null;
  } catch {
    return null;
  }
}

export async function readCachedPdfBytes(scoreId: number): Promise<ArrayBuffer | null> {
  const res = await readCachedResponse(PDF_CACHE_NAME, getPdfCachePath(scoreId));
  if (!res) return null;
  try {
    return await res.arrayBuffer();
  } catch {
    return null;
  }
}

export async function readCachedJson<T>(
  cacheName: string,
  canonicalPath: string
): Promise<T | null> {
  const res = await readCachedResponse(cacheName, canonicalPath);
  if (!res) return null;
  try {
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export async function getOfflineCacheMap(): Promise<Record<number, OfflineScoreCacheInfo>> {
  const result: Record<number, OfflineScoreCacheInfo> = {};
  if (!isCacheStorageSupported()) return result;

  const ensure = (id: number): OfflineScoreCacheInfo => {
    if (!result[id]) {
      result[id] = { pdfCached: false, alignCached: false, layoutCached: false };
    }
    return result[id];
  };

  try {
    const [pdfCache, alignCache, layoutCache] = await Promise.all([
      caches.open(PDF_CACHE_NAME),
      caches.open(ALIGN_CACHE_NAME),
      caches.open(LAYOUT_CACHE_NAME),
    ]);
    const [pdfKeys, alignKeys, layoutKeys] = await Promise.all([
      pdfCache.keys(),
      alignCache.keys(),
      layoutCache.keys(),
    ]);

    for (const req of pdfKeys) {
      const id = extractScoreIdFromCacheUrl(req.url, 'pdf');
      if (id !== null) ensure(id).pdfCached = true;
    }
    for (const req of alignKeys) {
      const id = extractScoreIdFromCacheUrl(req.url, 'align-pack');
      if (id !== null) ensure(id).alignCached = true;
    }
    for (const req of layoutKeys) {
      const id = extractScoreIdFromCacheUrl(req.url, 'layout');
      if (id !== null) ensure(id).layoutCached = true;
    }
  } catch {
    // ignore CacheStorage errors
  }

  return result;
}

export async function getStorageSummary(): Promise<OfflineStorageSummary | null> {
  if (typeof navigator === 'undefined' || !navigator.storage) return null;
  try {
    const persisted =
      typeof navigator.storage.persisted === 'function'
        ? await navigator.storage.persisted()
        : false;
    const est =
      typeof navigator.storage.estimate === 'function'
        ? await navigator.storage.estimate()
        : undefined;
    return {
      persisted,
      usageBytes: est?.usage,
      quotaBytes: est?.quota,
    };
  } catch {
    return null;
  }
}

export async function requestPersistentStorage(): Promise<OfflineStorageSummary | null> {
  if (typeof navigator === 'undefined' || !navigator.storage) return null;
  try {
    let persisted = false;
    if (typeof navigator.storage.persisted === 'function') {
      persisted = await navigator.storage.persisted();
    }
    if (!persisted && typeof navigator.storage.persist === 'function') {
      persisted = await navigator.storage.persist();
    }
    const est =
      typeof navigator.storage.estimate === 'function'
        ? await navigator.storage.estimate()
        : undefined;
    return {
      persisted,
      usageBytes: est?.usage,
      quotaBytes: est?.quota,
    };
  } catch {
    return null;
  }
}

export async function cacheScoreForOffline(
  score: Score,
  token: string | null
): Promise<OfflineScoreCacheInfo> {
  if (!isCacheStorageSupported()) {
    throw new Error('当前浏览器不支持离线缓存（请使用 HTTPS 访问）');
  }

  const headers: HeadersInit = token ? { Authorization: `Bearer ${token}` } : {};

  // 1. Download and cache PDF (required)
  const pdfPath = getPdfCachePath(score.id);
  const pdfRes = await fetch(pdfPath, { headers, cache: 'no-cache' });
  if (!pdfRes.ok) {
    throw new Error(`下载 PDF 失败 (${pdfRes.status})`);
  }
  await putResponseClean(PDF_CACHE_NAME, pdfPath, pdfRes);

  // 2. Download and cache alignment pack (required when score has alignment track)
  let alignCached = false;
  if (score.has_alignment_track) {
    const alignPath = getAlignCachePath(score.id);
    const alignRes = await fetch(alignPath, { headers, cache: 'no-cache' });
    if (!alignRes.ok) {
      throw new Error(`下载对齐特征包失败 (${alignRes.status})`);
    }
    await putResponseClean(ALIGN_CACHE_NAME, alignPath, alignRes);
    alignCached = true;
  }

  // 3. Download and cache layout (best-effort; client can detect locally if unavailable)
  let layoutCached = false;
  try {
    const layoutPath = getLayoutCachePath(score.id);
    const layoutRes = await fetch(layoutPath, { headers, cache: 'no-cache' });
    if (layoutRes.ok) {
      await putResponseClean(LAYOUT_CACHE_NAME, layoutPath, layoutRes);
      layoutCached = true;
    }
  } catch {
    // non-fatal
  }

  await requestPersistentStorage();

  return {
    pdfCached: true,
    alignCached,
    layoutCached,
  };
}

export async function removeScoreFromOfflineCache(scoreId: number): Promise<void> {
  if (!isCacheStorageSupported()) return;
  try {
    const [pdfCache, alignCache, layoutCache] = await Promise.all([
      caches.open(PDF_CACHE_NAME),
      caches.open(ALIGN_CACHE_NAME),
      caches.open(LAYOUT_CACHE_NAME),
    ]);
    await Promise.all([
      deletePathVariantsFromCache(pdfCache, getPdfCachePath(scoreId)),
      deletePathVariantsFromCache(alignCache, getAlignCachePath(scoreId)),
      deletePathVariantsFromCache(layoutCache, getLayoutCachePath(scoreId)),
    ]);
  } catch {
    // ignore CacheStorage errors
  }
}

export async function invalidateScoreAlignCache(scoreId: number): Promise<void> {
  if (!isCacheStorageSupported()) return;
  try {
    const alignCache = await caches.open(ALIGN_CACHE_NAME);
    await deletePathVariantsFromCache(alignCache, getAlignCachePath(scoreId));
  } catch {
    // ignore CacheStorage errors
  }
}
