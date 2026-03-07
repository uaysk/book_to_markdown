const webBaseUrl = process.env.SMOKE_WEB_BASE_URL ?? 'http://127.0.0.1:3000';
const apiBaseUrl = process.env.SMOKE_API_BASE_URL ?? 'http://127.0.0.1:4000';
const accessToken = process.env.SMOKE_ACCESS_TOKEN;

async function main() {
  await expectHtml(`${webBaseUrl}/login`);
  await expectHtml(`${webBaseUrl}/books`);
  await expectHtml(`${webBaseUrl}/admin/settings`);

  const bootstrapStatus = await expectJson(`${apiBaseUrl}/auth/bootstrap-status`);
  if (typeof bootstrapStatus.bootstrapRequired !== 'boolean' || typeof bootstrapStatus.userCount !== 'number') {
    throw new Error('Unexpected /auth/bootstrap-status payload');
  }

  const health = await expectJson(`${apiBaseUrl}/system/health`);
  if (health.status !== 'ok') {
    throw new Error(`Unexpected /system/health status: ${health.status}`);
  }

  if (!accessToken) {
    console.log('Smoke check passed (public routes and health).');
    return;
  }

  const books = await expectJson(`${apiBaseUrl}/books`, {
    headers: {
      Authorization: `Bearer ${accessToken}`
    }
  });

  if (!Array.isArray(books)) {
    throw new Error('Unexpected /books payload');
  }

  if (books.length === 0) {
    console.log('Smoke check passed (authenticated API reachable, no books to probe).');
    return;
  }

  const firstBook = books[0];
  const bookDetail = await expectJson(`${apiBaseUrl}/books/${firstBook.id}`, {
    headers: {
      Authorization: `Bearer ${accessToken}`
    }
  });

  const firstChapter = Array.isArray(bookDetail.chapters) ? bookDetail.chapters[0] : null;
  if (firstChapter?.chapterOrder != null) {
    await expectJson(`${apiBaseUrl}/books/${firstBook.id}/chapters/${firstChapter.chapterOrder}`, {
      headers: {
        Authorization: `Bearer ${accessToken}`
      }
    });
  }

  console.log(`Smoke check passed (book ${firstBook.id} probed).`);
}

async function expectHtml(url) {
  const response = await fetch(url, { redirect: 'follow' });
  if (!response.ok) {
    throw new Error(`Expected HTML 200 for ${url}, got ${response.status}`);
  }

  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.includes('text/html')) {
    throw new Error(`Expected HTML content-type for ${url}, got ${contentType || 'missing'}`);
  }

  return response.text();
}

async function expectJson(url, init) {
  const response = await fetch(url, init);
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`Expected JSON 200 for ${url}, got ${response.status}${body ? `: ${body}` : ''}`);
  }

  return response.json();
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
