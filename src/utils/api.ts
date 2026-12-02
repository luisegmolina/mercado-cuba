export const API_BASE = (import.meta.env.VITE_API_URL || '/api').replace(/\/$/, '');

// Memory-only auth token (never persisted to localStorage/sessionStorage for XSS resilience)
let authToken: string | null = null;

export function setAuthToken(token: string | null): void {
  authToken = token;
}

export function getAuthToken(): string | null {
  return authToken;
}

interface CacheEntry<T> {
  data: T;
  expiresAt: number;
}

const responseCache = new Map<string, CacheEntry<unknown>>();
const inflightRequests = new Map<string, Promise<unknown>>();
const MAX_CACHE_SIZE = 120;

export function clearApiCache(prefix?: string): void {
  if (!prefix) {
    responseCache.clear();
    return;
  }
  for (const key of responseCache.keys()) {
    if (key.startsWith(prefix)) responseCache.delete(key);
  }
}

export class ApiError extends Error {
  status: number;
  data?: Record<string, unknown>;

  constructor(message: string, status: number, data?: Record<string, unknown>) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.data = data;
  }
}

interface FetchOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  cacheTtlMs?: number;
  signal?: AbortSignal;
  skipAuth?: boolean;
}

export async function apiFetch<T>(path: string, opts: FetchOptions = {}): Promise<T> {
  const method = opts.method ?? 'GET';
  const url = path.startsWith('http') ? path : `${API_BASE}${path.startsWith('/') ? path : `/${path}`}`;
  const isGet = method === 'GET';
  const cacheTtl = opts.cacheTtlMs ?? 0;

  if (isGet && cacheTtl > 0) {
    const cached = responseCache.get(url);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.data as T;
    }
    const existing = inflightRequests.get(url);
    if (existing && !opts.signal) {
      return existing as Promise<T>;
    }
  }

  const headers: Record<string, string> = {};
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (!opts.skipAuth && authToken) {
    headers['Authorization'] = `Bearer ${authToken}`;
  }

  const exec = async (): Promise<T> => {
    const res = await fetch(url, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: opts.signal,
    });

    const text = await res.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { error: text };
      }
    }

    if (!res.ok) {
      const errObj = (parsed && typeof parsed === 'object' ? parsed : {}) as Record<string, unknown>;
      const msg =
        typeof errObj.error === 'string'
          ? errObj.error
          : `Error de red (${res.status})`;
      throw new ApiError(msg, res.status, errObj);
    }

    if (isGet && cacheTtl > 0) {
      if (responseCache.size >= MAX_CACHE_SIZE) {
        const firstKey = responseCache.keys().next().value;
        if (firstKey !== undefined) responseCache.delete(firstKey);
      }
      responseCache.set(url, { data: parsed, expiresAt: Date.now() + cacheTtl });
    } else if (!isGet) {
      // Invalidate public GET cache after mutations so UI stays consistent
      clearApiCache();
    }

    return parsed as T;
  };

  if (isGet && cacheTtl > 0 && !opts.signal) {
    const promise = exec().finally(() => {
      inflightRequests.delete(url);
    });
    inflightRequests.set(url, promise);
    return promise;
  }

  return exec();
}
