import { BadRequestException } from '@nestjs/common';
import { ChapterType } from '@book2md/database';

import {
  type CandidateMatchEntry,
  type OutlineDraft,
  type PageOcrOutput,
  type PlannedChapterOutlineEntry,
  type StructuredBookDocuments,
  type StructuredChapterDocument,
  type StructuredPageDocument
} from './books.types';
import { makeSlug, normalizeTitle } from './books.helpers';

export function buildStructuredBookDocuments(
  bookId: string,
  pages: PageOcrOutput[],
  outline: PlannedChapterOutlineEntry[],
  tocPageOrders: number[]
): StructuredBookDocuments {
  const excludedPages = new Set(tocPageOrders);
  const tocPages = [...pages].filter((page) => excludedPages.has(page.pageOrder)).sort((a, b) => a.pageOrder - b.pageOrder);
  const sortedPages = [...pages].filter((page) => !excludedPages.has(page.pageOrder)).sort((a, b) => a.pageOrder - b.pageOrder);
  const sortedOutline = [...outline];
  const chapters: StructuredChapterDocument[] = [];
  let currentMajorTitle = '';
  let currentMajorOrder = 0;
  let currentMajorSlug = '';
  let currentSubOrder = 0;
  let frontMatterOrder = 0;
  let consumedUntil = 0;

  for (let index = 0; index < sortedOutline.length; index += 1) {
    const entry = sortedOutline[index];
    const nextRealStart = sortedOutline.slice(index + 1).find((candidate) => candidate.startPage != null)?.startPage ?? null;
    const nextBodyEntry =
      sortedOutline.slice(index + 1).find((candidate) => candidate.chapterType === ChapterType.BODY && candidate.startPage != null) ?? null;
    const chapterPages =
      entry.startPage == null
        ? []
        : sortedPages.filter(
            (page) =>
              page.pageOrder >= Math.max(entry.startPage!, consumedUntil + 1) &&
              (nextRealStart == null || page.pageOrder < nextRealStart)
          );

    if (entry.chapterType === ChapterType.FRONT_MATTER) {
      frontMatterOrder += 1;
      const frontMatterStartPage = entry.startPage;
      const tocFrontMatter = isTocFrontMatterTitle(entry.title) ? tocPages : [];
      const leadingFrontMatterPages =
        frontMatterStartPage == null
          ? []
          : sortedPages.filter(
              (page) =>
                page.pageOrder > consumedUntil &&
                page.pageOrder < frontMatterStartPage &&
                (nextRealStart == null || page.pageOrder < nextRealStart)
            );
      const trimmedFrontMatterPages =
        chapterPages.length > 0 && nextBodyEntry ? trimTrailingMajorIntroPages(chapterPages, nextBodyEntry.majorTitle) : chapterPages;
      const fallbackFrontMatterPages =
        frontMatterStartPage == null
          ? sortedPages.filter(
              (page) =>
                page.pageOrder > consumedUntil &&
                (nextRealStart == null || page.pageOrder < nextRealStart) &&
                !(nextBodyEntry && isLikelyMajorIntroPage(page.markdown, nextBodyEntry.majorTitle))
            )
          : [];
      const slug = makeSlug(entry.title, `front-${frontMatterOrder}`);
      const assignedFrontMatterPages =
        tocFrontMatter.length > 0
          ? tocFrontMatter
          : trimmedFrontMatterPages.length > 0
            ? [...leadingFrontMatterPages, ...trimmedFrontMatterPages]
            : fallbackFrontMatterPages;
      const pageDocs = assignedFrontMatterPages.map<StructuredPageDocument>((page) => ({
        ...page,
        majorOrder: 0,
        majorTitle: 'front-matter',
        majorSlug: 'front-matter',
        subOrder: frontMatterOrder,
        subTitle: entry.title,
        subSlug: slug,
        markdownKey: [`book/${bookId}/front-matter`, `${String(frontMatterOrder).padStart(2, '0')}-${slug}`, `page-${String(page.pageOrder).padStart(4, '0')}.md`].join('/')
      }));

      const hasContent = pageDocs.length > 0;
      const markdown = hasContent
        ? pageDocs.map((page) => page.markdown.trim()).filter(Boolean).join('\n\n').trim()
        : `# ${entry.title}\n\n_목차 또는 앞부분에서 감지되었지만 OCR 본문은 아직 없습니다._`;

      chapters.push({
        chapterOrder: chapters.length + 1,
        chapterType: ChapterType.FRONT_MATTER,
        title: entry.title,
        slug,
        hasContent,
        markdownKey: [`book/${bookId}/front-matter`, `${String(frontMatterOrder).padStart(2, '0')}-${slug}`, 'index.md'].join('/'),
        markdown,
        pages: pageDocs
      });
      if (pageDocs.length > 0) {
        consumedUntil = Math.max(consumedUntil, pageDocs[pageDocs.length - 1].pageOrder);
      }
      continue;
    }

    const majorChanged = entry.majorTitle !== currentMajorTitle;
    if (majorChanged) {
      currentMajorTitle = entry.majorTitle;
      currentMajorOrder += 1;
      currentMajorSlug = makeSlug(currentMajorTitle, `part-${currentMajorOrder}`);
      currentSubOrder = 0;
    }

    currentSubOrder += 1;
    const subSlug = makeSlug(entry.subTitle, `section-${currentSubOrder}`);
    const leadingMajorPages =
      majorChanged && entry.startPage != null
        ? collectLeadingMajorIntroPages(sortedPages, consumedUntil, entry.startPage, entry.majorTitle)
        : [];
    const pageDocs = [...leadingMajorPages, ...chapterPages].map<StructuredPageDocument>((page) => ({
      ...page,
      majorOrder: currentMajorOrder,
      majorTitle: currentMajorTitle,
      majorSlug: currentMajorSlug,
      subOrder: currentSubOrder,
      subTitle: entry.subTitle,
      subSlug,
      markdownKey: [
        `book/${bookId}/chapters`,
        `${String(currentMajorOrder).padStart(2, '0')}-${currentMajorSlug}`,
        `${String(currentSubOrder).padStart(2, '0')}-${subSlug}`,
        `page-${String(page.pageOrder).padStart(4, '0')}.md`
      ].join('/')
    }));

    const hasContent = pageDocs.length > 0;
    const markdown = hasContent
      ? pageDocs.map((page) => page.markdown.trim()).filter(Boolean).join('\n\n').trim()
      : `# ${currentMajorTitle}\n\n## ${entry.subTitle}\n\n_목차에서 감지되었지만 OCR 본문은 아직 없습니다._`;

    chapters.push({
      chapterOrder: chapters.length + 1,
      chapterType: ChapterType.BODY,
      title: `${currentMajorTitle} / ${entry.subTitle}`,
      slug: `${currentMajorSlug}-${subSlug}`,
      hasContent,
      markdownKey: [
        `book/${bookId}/chapters`,
        `${String(currentMajorOrder).padStart(2, '0')}-${currentMajorSlug}`,
        `${String(currentSubOrder).padStart(2, '0')}-${subSlug}`,
        'index.md'
      ].join('/'),
      markdown,
      pages: pageDocs
    });
    if (pageDocs.length > 0) {
      consumedUntil = Math.max(consumedUntil, pageDocs[pageDocs.length - 1].pageOrder);
    }
  }

  const fullMarkdown = chapters
    .map((chapter) => {
      if (chapter.chapterType === ChapterType.FRONT_MATTER) {
        return chapter.markdown.trim();
      }
      const [majorTitle, subTitle] = chapter.title.split(' / ');
      return `# ${majorTitle}\n\n## ${subTitle}\n\n${chapter.markdown}`.trim();
    })
    .join('\n\n');

  return { chapters, fullMarkdown };
}

export function buildCandidateMatches(
  pages: PageOcrOutput[],
  draft: OutlineDraft,
  tocPageOrders: Set<number>
): CandidateMatchEntry[] {
  const matches: CandidateMatchEntry[] = [];
  for (const entry of draft.frontMatter) {
    matches.push({
      chapterType: ChapterType.FRONT_MATTER,
      title: entry.title,
      majorTitle: '',
      subTitle: '',
      tocLocator: null,
      candidates: findPageCandidates(pages, entry.title, undefined, tocPageOrders)
    });
  }

  for (const entry of draft.chapters) {
    matches.push({
      chapterType: ChapterType.BODY,
      title: `${entry.majorTitle} / ${entry.subTitle}`,
      majorTitle: entry.majorTitle,
      subTitle: entry.subTitle,
      tocLocator: entry.tocLocator,
      candidates: findPageCandidates(pages, entry.subTitle, entry.majorTitle, tocPageOrders)
    });
  }

  return matches;
}

export function resolveOutlineStartsLocally(pages: PageOcrOutput[], draft: OutlineDraft): PlannedChapterOutlineEntry[] {
  const tocPageOrders = new Set(draft.tocPageOrders);
  const candidates = buildCandidateMatches(pages, draft, tocPageOrders);
  const resolved: PlannedChapterOutlineEntry[] = [];
  const estimatedOffset = estimateTocToOcrOffset(candidates);
  const maxPageOrder = pages.reduce((max, page) => Math.max(max, page.pageOrder), 0);
  const firstContentPage = pages.find((page) => !tocPageOrders.has(page.pageOrder))?.pageOrder ?? 1;
  let lastAssignedPage = 0;

  for (const entry of candidates) {
    const orderedCandidates = [...entry.candidates]
      .filter((candidate) => !candidate.signals.includes('toc-page'))
      .sort((a, b) => {
        const scoreDiff = scoreLocalCandidate(b.signals) - scoreLocalCandidate(a.signals);
        if (scoreDiff !== 0) {
          return scoreDiff;
        }
        return a.pageOrder - b.pageOrder;
      });

    const selected = orderedCandidates.find((candidate) => candidate.pageOrder > lastAssignedPage) ?? orderedCandidates[0] ?? null;
    const hasLocatorMapping = estimatedOffset != null && entry.tocLocator != null;
    let startPage = hasLocatorMapping ? Number(entry.tocLocator) + estimatedOffset : null;

    if (startPage != null && (startPage < firstContentPage || startPage > maxPageOrder || tocPageOrders.has(startPage))) {
      startPage = null;
    }

    if (startPage == null && selected && entry.tocLocator == null) {
      startPage = selected.pageOrder;
    }

    if (startPage != null && startPage <= lastAssignedPage) {
      startPage = null;
    }

    if (entry.chapterType === ChapterType.FRONT_MATTER) {
      resolved.push({
        chapterType: ChapterType.FRONT_MATTER,
        title: entry.title,
        majorTitle: '',
        subTitle: '',
        tocLocator: null,
        startPage
      });
      if (startPage != null) {
        lastAssignedPage = Math.max(lastAssignedPage, startPage);
      }
      continue;
    }

    resolved.push({
      chapterType: ChapterType.BODY,
      title: entry.title,
      majorTitle: entry.majorTitle,
      subTitle: entry.subTitle,
      tocLocator: entry.tocLocator,
      startPage
    });
    if (startPage != null) {
      lastAssignedPage = Math.max(lastAssignedPage, startPage);
    }
  }

  return normalizeResolvedPlan(resolved, draft);
}

export function normalizeResolvedPlan(plan: PlannedChapterOutlineEntry[], draft: OutlineDraft): PlannedChapterOutlineEntry[] {
  const normalized: PlannedChapterOutlineEntry[] = [];

  for (const entry of draft.frontMatter) {
    const matched = plan.find(
      (candidate) => candidate.chapterType === ChapterType.FRONT_MATTER && candidate.title === entry.title
    );
    normalized.push(
      matched ?? {
        chapterType: ChapterType.FRONT_MATTER,
        title: entry.title,
        majorTitle: '',
        subTitle: '',
        tocLocator: null,
        startPage: null
      }
    );
  }

  for (const entry of draft.chapters) {
    const matched = plan.find(
      (candidate) =>
        candidate.chapterType === ChapterType.BODY &&
        candidate.majorTitle === entry.majorTitle &&
        candidate.subTitle === entry.subTitle
    );
    normalized.push(
      matched ?? {
        chapterType: ChapterType.BODY,
        title: `${entry.majorTitle} / ${entry.subTitle}`,
        majorTitle: entry.majorTitle,
        subTitle: entry.subTitle,
        tocLocator: entry.tocLocator,
        startPage: null
      }
    );
  }

  return normalized;
}

export function extractOutlineFromLocalToc(pages: PageOcrOutput[]): OutlineDraft {
  const tocPages = pages.filter((page) => isLikelyTocPage(page.markdown));
  const tocPageOrders = tocPages.map((page) => page.pageOrder);
  const chapters: Array<{ majorTitle: string; subTitle: string; tocLocator: number | null }> = [];
  const seen = new Set<string>();
  let currentMajorTitle = '';

  for (const page of tocPages) {
    const lines = page.markdown
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((line) => normalizeTitle(line.replace(/^#{1,6}\s+/, '')))
      .filter(Boolean);

    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (/^(차례|contents?)$/i.test(line)) {
        continue;
      }

      const majorMatch = line.match(/^(\d+)\s*장\s+(.+?)$/);
      if (majorMatch) {
        const locator = readTocLocator(lines, index, majorMatch[2]);
        currentMajorTitle = locator.title;
        index = locator.nextIndex;
        continue;
      }

      const subMatch = line.match(/^(\d+)\.(\d+)\s+(.+?)$/);
      if (subMatch && currentMajorTitle) {
        const locator = readTocLocator(lines, index, subMatch[3]);
        const subTitle = locator.title;
        if (!subTitle) {
          continue;
        }
        const key = `${currentMajorTitle}::${subTitle}`;
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        chapters.push({
          majorTitle: currentMajorTitle,
          subTitle,
          tocLocator: locator.page
        });
        index = locator.nextIndex;
      }
    }
  }

  const frontMatter: Array<{ title: string }> = [];
  const firstTocPage = tocPageOrders[0] ?? null;
  if (firstTocPage) {
    for (const page of pages.filter((candidate) => candidate.pageOrder < firstTocPage)) {
      const heading = extractHeadings(page.markdown).find((candidate) => candidate.level <= 2);
      if (!heading) {
        continue;
      }
      const title = normalizeTitle(heading.title);
      if (!title || /^(calculus|미적분학)$/i.test(title) || /차례/i.test(title)) {
        continue;
      }
      if (!frontMatter.some((entry) => entry.title === title)) {
        frontMatter.push({ title });
      }
    }
  }

  if (tocPageOrders.length > 0 && !frontMatter.some((entry) => isTocFrontMatterTitle(entry.title))) {
    frontMatter.push({ title: '차례' });
  }

  return {
    tocPageOrders,
    frontMatter,
    chapters
  };
}

export function validateStructuredBookDraft(structuredBook: StructuredBookDocuments, draft: OutlineDraft) {
  const expectedBodyCount = draft.chapters.length;
  if (expectedBodyCount === 0) {
    return;
  }

  const actualBodyCount = structuredBook.chapters.filter((chapter) => chapter.chapterType === ChapterType.BODY).length;
  const minimumAcceptable = expectedBodyCount >= 8 ? Math.max(4, Math.ceil(expectedBodyCount * 0.4)) : Math.max(1, Math.ceil(expectedBodyCount * 0.5));

  if (actualBodyCount < minimumAcceptable) {
    throw new BadRequestException(
      `구조 정리 결과가 비정상적으로 적습니다. 예상 본문 챕터 ${expectedBodyCount}개 중 ${actualBodyCount}개만 생성되었습니다.`
    );
  }
}

export function validateStructureAgainstExisting(structuredBook: StructuredBookDocuments, existingChapterCount: number) {
  if (existingChapterCount <= 1) {
    return;
  }

  const actualChapterCount = structuredBook.chapters.length;
  const minimumAcceptable = Math.max(2, Math.ceil(existingChapterCount * 0.5));
  if (actualChapterCount < minimumAcceptable) {
    throw new BadRequestException(
      `구조 정리 결과가 기존 구조보다 비정상적으로 적습니다. 기존 ${existingChapterCount}개 대비 ${actualChapterCount}개만 생성되었습니다.`
    );
  }
}

export function extractHeadings(markdown: string): Array<{ level: number; title: string }> {
  return markdown
    .split('\n')
    .map((line) => line.trim())
    .map((line) => {
      const match = line.match(/^(#{1,6})\s+(.+)$/);
      if (!match) {
        return null;
      }
      return {
        level: match[1].length,
        title: normalizeTitle(match[2])
      };
    })
    .filter((heading): heading is { level: number; title: string } => Boolean(heading?.title));
}

export function summarizeMarkdownForStructure(markdown: string, maxLength: number) {
  const compact = markdown
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 12)
    .join(' | ');
  return compact.slice(0, maxLength);
}

function estimateTocToOcrOffset(candidates: CandidateMatchEntry[]) {
  const offsets = candidates
    .filter((entry) => entry.chapterType === ChapterType.BODY && entry.tocLocator != null)
    .map((entry) => {
      const best = [...entry.candidates]
        .filter((candidate) => !candidate.signals.includes('toc-page'))
        .sort((a, b) => {
          const scoreDiff = scoreLocalCandidate(b.signals) - scoreLocalCandidate(a.signals);
          if (scoreDiff !== 0) {
            return scoreDiff;
          }
          return a.pageOrder - b.pageOrder;
        })[0];

      if (
        !best ||
        !best.signals.some(
          (signal) => signal === 'page-top-heading' || signal.startsWith('heading-l1') || signal.startsWith('heading-l2')
        )
      ) {
        return null;
      }

      const offset = best.pageOrder - entry.tocLocator!;
      if (!Number.isFinite(offset) || offset < 0 || offset > 40) {
        return null;
      }

      return offset;
    })
    .filter((offset): offset is number => offset != null)
    .sort((a, b) => a - b);

  if (offsets.length === 0) {
    return null;
  }

  return offsets[Math.floor(offsets.length / 2)];
}

function scoreLocalCandidate(signals: string[]) {
  let score = 0;
  for (const signal of signals) {
    if (signal === 'page-top-heading') {
      score += 6;
      continue;
    }
    if (signal.startsWith('heading-l1')) {
      score += 5;
      continue;
    }
    if (signal.startsWith('heading-l2')) {
      score += 4;
      continue;
    }
    if (signal.startsWith('heading-l')) {
      score += 3;
      continue;
    }
    if (signal === 'text-match:secondary') {
      score += 2;
      continue;
    }
    if (signal === 'text-match:primary') {
      score += 1;
      continue;
    }
  }

  return score;
}

function findPageCandidates(pages: PageOcrOutput[], primaryTitle: string, secondaryTitle?: string, tocPageOrders?: Set<number>) {
  const primary = normalizeTitle(primaryTitle).toLowerCase();
  const secondary = normalizeTitle(secondaryTitle ?? '').toLowerCase();

  return pages
    .map((page) => {
      const headings = extractHeadings(page.markdown);
      const snippet = summarizeMarkdownForStructure(page.markdown, 320);
      const snippetLower = snippet.toLowerCase();
      const headingSignals = headings
        .filter((heading) => heading.title.toLowerCase().includes(primary) || (secondary && heading.title.toLowerCase().includes(secondary)))
        .map((heading) => `heading-l${heading.level}:${heading.title}`);
      const signals: string[] = [];
      if (headingSignals.length > 0) {
        signals.push(...headingSignals);
      }
      if (snippetLower.includes(primary)) {
        signals.push('text-match:primary');
      }
      if (secondary && snippetLower.includes(secondary)) {
        signals.push('text-match:secondary');
      }
      if (tocPageOrders?.has(page.pageOrder)) {
        signals.push('toc-page');
      }
      if (page.markdown.trimStart().toLowerCase().startsWith(`# ${primary}`) || page.markdown.trimStart().toLowerCase().startsWith(`## ${primary}`)) {
        signals.push('page-top-heading');
      }

      return {
        pageOrder: page.pageOrder,
        signals,
        snippet
      };
    })
    .filter((candidate) => candidate.signals.length > 0)
    .slice(0, 6);
}

function collectLeadingMajorIntroPages(
  pages: PageOcrOutput[],
  consumedUntil: number,
  startPage: number,
  majorTitle: string
) {
  const lookback = pages.filter((page) => page.pageOrder > consumedUntil && page.pageOrder < startPage);
  const collected: PageOcrOutput[] = [];
  for (let index = lookback.length - 1; index >= 0; index -= 1) {
    const page = lookback[index];
    if (!isLikelyMajorIntroPage(page.markdown, majorTitle)) {
      break;
    }
    collected.unshift(page);
  }
  return collected;
}

function trimTrailingMajorIntroPages(pages: PageOcrOutput[], nextMajorTitle: string) {
  const trimmed = [...pages];
  while (trimmed.length > 0 && isLikelyMajorIntroPage(trimmed[trimmed.length - 1].markdown, nextMajorTitle)) {
    trimmed.pop();
  }
  return trimmed;
}

function isLikelyMajorIntroPage(markdown: string, majorTitle: string) {
  const normalizedMajor = normalizeTitle(majorTitle).toLowerCase();
  if (!normalizedMajor) {
    return false;
  }
  const trimmed = markdown.trim();
  const head = trimmed.slice(0, 240).toLowerCase();
  if (!head.includes(normalizedMajor)) {
    return false;
  }
  return /^#\s*\d+\s*장(?:\s|$)/m.test(trimmed) || /^#\s*[ivxlcdm]+(?:\s|$)/m.test(trimmed) || /^#\s*부록(?:\s|$)/m.test(trimmed);
}

function isLikelyTocPage(markdown: string) {
  const lines = markdown
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => normalizeTitle(line.replace(/^#{1,6}\s+/, '')))
    .filter(Boolean);

  const majorCount = lines.filter((line) => /^\d+\s*장\s+/.test(line)).length;
  const subCount = lines.filter((line) => /^\d+\.\d+\s+/.test(line)).length;
  const hasTocWord = lines.some((line) => /^(차례|contents?)$/i.test(line));

  return hasTocWord || (majorCount >= 2 && subCount >= 4);
}

function splitTocLocator(input: string) {
  const normalized = normalizeTitle(input);
  const match = normalized.match(/^(.*?)(?:\s+(\d+|[ivxlcdm]+))$/i);
  if (!match) {
    return { title: normalized, page: null as number | null };
  }

  const locator = match[2];
  const page = /^\d+$/.test(locator) ? Number(locator) : null;
  return {
    title: normalizeTitle(match[1]),
    page
  };
}

function readTocLocator(lines: string[], index: number, rawTitle: string) {
  const inline = splitTocLocator(rawTitle);
  if (inline.page != null) {
    return { ...inline, nextIndex: index };
  }

  const nextLine = normalizeTitle(lines[index + 1] ?? '');
  if (/^\d+$/.test(nextLine)) {
    return {
      title: inline.title,
      page: Number(nextLine),
      nextIndex: index + 1
    };
  }

  return { ...inline, nextIndex: index };
}

function isTocFrontMatterTitle(title: string) {
  return /^(차례|contents?)$/i.test(normalizeTitle(title));
}
