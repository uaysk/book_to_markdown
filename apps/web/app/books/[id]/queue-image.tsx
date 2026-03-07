'use client';

import { useEffect, useState } from 'react';
import { apiFetchBlob } from '@/lib/api';
import { getAccessToken } from '@/lib/auth';

export function QueueImage({ path, alt }: { path: string; alt: string }) {
  const [src, setSrc] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const token = getAccessToken();
    if (!token) {
      setError('인증 토큰이 없습니다.');
      return;
    }

    let revokedUrl: string | null = null;
    let cancelled = false;
    setError(null);

    apiFetchBlob(path, token)
      .then((blob) => {
        if (cancelled) return;
        revokedUrl = URL.createObjectURL(blob);
        setSrc(revokedUrl);
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : '이미지 로드 실패');
        }
      });

    return () => {
      cancelled = true;
      if (revokedUrl) URL.revokeObjectURL(revokedUrl);
    };
  }, [path]);

  if (error) {
    return <p className="text-sm text-destructive">{error}</p>;
  }

  if (!src) {
    return <p className="text-sm text-muted-foreground">이미지 불러오는 중...</p>;
  }

  return <img src={src} alt={alt} className="queue-image" />;
}
