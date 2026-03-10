import { clearSession, getRefreshToken, getUser, updateSessionTokens } from './auth';
import { API_BASE_URL } from './config';

type RefreshedSession = {
  accessToken: string;
  refreshToken: string;
  user: { id: string; email: string; role: 'USER' | 'ADMIN' };
};

let refreshPromise: Promise<RefreshedSession | null> | null = null;

export async function apiFetch<T>(path: string, token?: string, init?: RequestInit): Promise<T> {
  const res = await authorizedFetch(path, token, init);

  if (!res.ok) {
    const text = await res.text();
    throw new Error(text || `HTTP ${res.status}`);
  }

  return (await res.json()) as T;
}

export async function apiFetchBlob(path: string, token?: string, init?: RequestInit): Promise<Blob> {
  const res = await authorizedFetch(path, token, init);

  if (!res.ok) {
    const text = await res.text();
    throw new Error(text || `HTTP ${res.status}`);
  }

  return await res.blob();
}

export function apiUpload<T>(
  path: string,
  token: string,
  body: FormData,
  onProgress?: (progress: { loaded: number; total: number; percent: number }) => void
): Promise<T> {
  return uploadWithRefresh<T>(path, token, body, onProgress, true);
}

async function authorizedFetch(path: string, token?: string, init?: RequestInit) {
  const response = await sendAuthorizedRequest(path, token, init);
  if (response.status !== 401 || !token) {
    if (response.status === 401) {
      handleUnauthorized();
    }
    return response;
  }

  const refreshed = await refreshSession();
  if (!refreshed) {
    handleUnauthorized();
    return response;
  }

  return sendAuthorizedRequest(path, refreshed.accessToken, init);
}

async function sendAuthorizedRequest(path: string, token?: string, init?: RequestInit) {
  const headers = new Headers(init?.headers);
  if (!headers.has('Content-Type') && !(init?.body instanceof FormData)) {
    headers.set('Content-Type', 'application/json');
  }
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  return fetchWithRetry(`${API_BASE_URL}${path}`, {
    ...init,
    headers,
    cache: 'no-store'
  });
}

function uploadWithRefresh<T>(
  path: string,
  token: string,
  body: FormData,
  onProgress: ((progress: { loaded: number; total: number; percent: number }) => void) | undefined,
  allowRefreshRetry: boolean
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${API_BASE_URL}${path}`);
    xhr.responseType = 'json';
    xhr.setRequestHeader('Authorization', `Bearer ${token}`);

    xhr.upload.onprogress = (event) => {
      if (!event.lengthComputable) {
        return;
      }

      const percent = event.total > 0 ? Math.round((event.loaded / event.total) * 100) : 0;
      onProgress?.({
        loaded: event.loaded,
        total: event.total,
        percent
      });
    };

    xhr.onerror = () => reject(new Error('업로드 요청 실패'));
    xhr.onload = async () => {
      if (xhr.status === 401 && allowRefreshRetry) {
        const refreshed = await refreshSession();
        if (refreshed) {
          try {
            resolve(await uploadWithRefresh<T>(path, refreshed.accessToken, body, onProgress, false));
            return;
          } catch (error) {
            reject(error);
            return;
          }
        }
      }

      if (xhr.status === 401) {
        handleUnauthorized();
        reject(new Error('인증이 만료되었습니다. 다시 로그인해 주세요.'));
        return;
      }

      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(xhr.response as T);
        return;
      }

      const message =
        typeof xhr.response === 'string'
          ? xhr.response
          : xhr.response?.message ?? xhr.statusText ?? `HTTP ${xhr.status}`;
      reject(new Error(message));
    };

    xhr.send(body);
  });
}

async function refreshSession(): Promise<RefreshedSession | null> {
  if (typeof window === 'undefined') {
    return null;
  }

  if (refreshPromise) {
    return refreshPromise;
  }

  const refreshToken = getRefreshToken();
  const user = getUser<RefreshedSession['user']>();
  if (!refreshToken || !user) {
    return null;
  }

  refreshPromise = fetch(`${API_BASE_URL}/auth/refresh`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ refreshToken }),
    cache: 'no-store'
  })
    .then(async (res) => {
      if (!res.ok) {
        return null;
      }

      const session = (await res.json()) as RefreshedSession;
      updateSessionTokens(session.accessToken, session.refreshToken);
      return session;
    })
    .catch(() => null)
    .finally(() => {
      refreshPromise = null;
    });

  return refreshPromise;
}

function handleUnauthorized() {
  if (typeof window === 'undefined') {
    return;
  }

  clearSession();
  if (window.location.pathname !== '/login') {
    window.location.assign('/login');
  }
}

async function fetchWithRetry(input: string, init: RequestInit, attempt = 1): Promise<Response> {
  try {
    const response = await fetch(input, init);
    if (shouldRetryStatus(response.status, init.method) && attempt < 4) {
      await delay(retryDelayMs(attempt));
      return fetchWithRetry(input, init, attempt + 1);
    }
    return response;
  } catch (error) {
    if (attempt >= 4 || !shouldRetryError(error, init.method)) {
      throw error;
    }
    await delay(retryDelayMs(attempt));
    return fetchWithRetry(input, init, attempt + 1);
  }
}

function shouldRetryStatus(status: number, method?: string) {
  if (!isRetryableMethod(method)) {
    return false;
  }
  return status === 502 || status === 503 || status === 504;
}

function shouldRetryError(error: unknown, method?: string) {
  if (!isRetryableMethod(method)) {
    return false;
  }
  if (!(error instanceof Error)) {
    return false;
  }
  return /Failed to fetch/i.test(error.message) || /network/i.test(error.message);
}

function isRetryableMethod(method?: string) {
  const normalized = (method ?? 'GET').toUpperCase();
  return normalized === 'GET' || normalized === 'HEAD';
}

function retryDelayMs(attempt: number) {
  return attempt === 1 ? 150 : attempt === 2 ? 400 : 800;
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
