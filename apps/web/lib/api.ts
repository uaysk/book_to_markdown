import { API_BASE_URL } from './config';

export async function apiFetch<T>(path: string, token?: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (!headers.has('Content-Type') && !(init?.body instanceof FormData)) {
    headers.set('Content-Type', 'application/json');
  }
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  const res = await fetch(`${API_BASE_URL}${path}`, {
    ...init,
    headers,
    cache: 'no-store'
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(text || `HTTP ${res.status}`);
  }

  return (await res.json()) as T;
}

export async function apiFetchBlob(path: string, token?: string, init?: RequestInit): Promise<Blob> {
  const headers = new Headers(init?.headers);
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  const res = await fetch(`${API_BASE_URL}${path}`, {
    ...init,
    headers,
    cache: 'no-store'
  });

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
    xhr.onload = () => {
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
