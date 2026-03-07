import { mkdirSync } from 'node:fs';
import path from 'node:path';

import { chromium } from 'playwright-core';

const apiBaseUrl = stripTrailingSlash(process.env.SMOKE_API_BASE_URL ?? 'http://127.0.0.1:4000');
const browserWebBaseUrl = stripTrailingSlash(process.env.SMOKE_BROWSER_WEB_BASE_URL ?? 'http://172.30.1.1:3000');
const cdpUrl = process.env.SMOKE_BROWSER_CDP_URL ?? 'http://172.30.1.14:3002';
const email = process.env.SMOKE_EMAIL ?? 'codex-smoke-admin@example.com';
const password = process.env.SMOKE_PASSWORD ?? 'CodexSmoke123!';
const screenshotDir = process.env.SMOKE_SCREENSHOT_DIR?.trim() ?? '';

let browser;
let createdBookId = null;
let accessToken = '';

try {
  const auth = await authenticate();
  accessToken = auth.accessToken;

  let books = await requestJson('/books', {
    headers: authHeaders(accessToken)
  });

  if (!Array.isArray(books)) {
    throw new Error('Unexpected /books response shape');
  }

  let smokeBook = books[0] ?? null;
  if (!smokeBook) {
    smokeBook = await requestJson('/books', {
      method: 'POST',
      headers: jsonHeaders(accessToken),
      body: JSON.stringify({ title: 'Codex Browser Smoke Book' })
    });
    createdBookId = smokeBook.id;
    console.log(`Created temporary smoke book ${createdBookId}`);
  }

  const bookDetail = smokeBook
    ? await requestJson(`/books/${smokeBook.id}`, {
        headers: authHeaders(accessToken)
      })
    : null;
  const chapterOrder =
    bookDetail?.chapters?.find((chapter) => chapter.hasContent || chapter.markdownKey || chapter.markdown)?.chapterOrder ?? null;

  browser = await chromium.connectOverCDP(cdpUrl);
  const context = browser.contexts()[0] ?? await browser.newContext();
  const page = await context.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  let currentRoute = '/login';

  page.on('console', (message) => {
    if (message.type() === 'error') {
      consoleErrors.push({ route: currentRoute, text: message.text() });
    }
  });
  page.on('pageerror', (error) => {
    pageErrors.push({ route: currentRoute, text: error.message });
  });

  await page.goto(`${browserWebBaseUrl}/login`, { waitUntil: 'domcontentloaded' });
  await page.evaluate(
    ({ nextAccessToken, user }) => {
      localStorage.clear();
      localStorage.setItem('book2md_access_token', nextAccessToken);
      localStorage.setItem('book2md_user', user);
    },
    {
      nextAccessToken: auth.accessToken,
      user: JSON.stringify(auth.user)
    }
  );

  const routes = ['/books'];
  if (smokeBook?.id) {
    routes.push(`/books/${smokeBook.id}`);
  }
  if (smokeBook?.id && typeof chapterOrder === 'number') {
    routes.push(`/books/${smokeBook.id}/chapters/${chapterOrder}`);
  }
  if (auth.user?.role === 'ADMIN') {
    routes.push('/admin/settings');
  }

  for (const route of routes) {
    currentRoute = route;
    await page.goto(`${browserWebBaseUrl}${route}`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.body.innerText.trim().length > 0, undefined, { timeout: 10_000 });
    await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => {});
    await page.waitForTimeout(400);

    const finalPath = new URL(page.url()).pathname;
    if (finalPath === '/login') {
      throw new Error(`Authenticated route redirected to /login: ${route}`);
    }

    if (screenshotDir) {
      mkdirSync(screenshotDir, { recursive: true });
      await page.screenshot({
        path: path.join(screenshotDir, `${slugifyRoute(route)}.png`),
        fullPage: true
      });
    }

    console.log(`Verified ${route} -> ${finalPath}`);
  }

  if (consoleErrors.length > 0 || pageErrors.length > 0) {
    throw new Error(
      [
        ...consoleErrors.map((entry) => `[console:${entry.route}] ${entry.text}`),
        ...pageErrors.map((entry) => `[pageerror:${entry.route}] ${entry.text}`)
      ].join('\n')
    );
  }

  console.log(`Authenticated browser smoke passed via ${cdpUrl}`);
} finally {
  if (createdBookId && accessToken) {
    try {
      await requestJson(`/books/${createdBookId}`, {
        method: 'DELETE',
        headers: authHeaders(accessToken)
      });
      console.log(`Deleted temporary smoke book ${createdBookId}`);
    } catch (error) {
      console.warn(`Failed to delete temporary smoke book ${createdBookId}: ${formatError(error)}`);
    }
  }

  await browser?.close().catch(() => {});
}

async function authenticate() {
  const bootstrapStatus = await requestJson('/auth/bootstrap-status');

  if (bootstrapStatus?.bootstrapRequired) {
    console.log(`Bootstrap required, registering first admin ${email}`);
    return requestJson('/auth/register', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ email, password })
    });
  }

  try {
    return await requestJson('/auth/login', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ email, password })
    });
  } catch (loginError) {
    try {
      console.log(`Login failed for ${email}, trying register fallback`);
      return await requestJson('/auth/register', {
        method: 'POST',
        headers: jsonHeaders(),
        body: JSON.stringify({ email, password })
      });
    } catch (registerError) {
    throw new Error(
        `Login failed for ${email}. Set SMOKE_EMAIL/SMOKE_PASSWORD for an existing user when bootstrap is unavailable. Login: ${formatError(loginError)} Register: ${formatError(registerError)}`
    );
    }
  }
}

async function requestJson(pathname, init = {}) {
  const response = await fetch(`${apiBaseUrl}${pathname}`, init);
  const text = await response.text();
  const body = text ? safeJsonParse(text) : null;

  if (!response.ok) {
    throw new Error(`${init.method ?? 'GET'} ${pathname} failed: ${response.status} ${truncate(text || response.statusText, 240)}`);
  }

  return body;
}

function authHeaders(token) {
  return {
    Authorization: `Bearer ${token}`
  };
}

function jsonHeaders(token) {
  return {
    'Content-Type': 'application/json',
    ...(token ? authHeaders(token) : {})
  };
}

function safeJsonParse(input) {
  try {
    return JSON.parse(input);
  } catch {
    return input;
  }
}

function stripTrailingSlash(value) {
  return value.replace(/\/$/, '');
}

function slugifyRoute(route) {
  return route.replace(/^\/+/, '').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'root';
}

function truncate(value, maxLength) {
  return value.length > maxLength ? `${value.slice(0, maxLength)}...` : value;
}

function formatError(error) {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}
