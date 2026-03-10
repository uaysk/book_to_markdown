export type LatexMaskKind = 'inline' | 'block';

export interface LatexMaskedSegment {
  kind: LatexMaskKind;
  body: string;
  raw: string;
  index: number;
}

export const LATEX_INLINE_OPEN = '@@LATEX_INLINE_START@@';
export const LATEX_INLINE_CLOSE = '@@LATEX_INLINE_END@@';
export const LATEX_BLOCK_OPEN = '@@LATEX_BLOCK_START@@';
export const LATEX_BLOCK_CLOSE = '@@LATEX_BLOCK_END@@';

const PLACEHOLDER_PREFIX = '@@LATEX_MASK_PRESERVED_';
const INLINE_MASK_PATTERN = new RegExp(`${escapeRegExp(LATEX_INLINE_OPEN)}([\\s\\S]*?)${escapeRegExp(LATEX_INLINE_CLOSE)}`, 'g');
const BLOCK_MASK_PATTERN = new RegExp(`${escapeRegExp(LATEX_BLOCK_OPEN)}([\\s\\S]*?)${escapeRegExp(LATEX_BLOCK_CLOSE)}`, 'g');
const ANY_MASK_PATTERN = new RegExp(
  `${escapeRegExp(LATEX_BLOCK_OPEN)}[\\s\\S]*?${escapeRegExp(LATEX_BLOCK_CLOSE)}|${escapeRegExp(LATEX_INLINE_OPEN)}[\\s\\S]*?${escapeRegExp(
    LATEX_INLINE_CLOSE
  )}`,
  'g'
);

export function hasLatexMask(markdown: string) {
  return markdown.includes(LATEX_INLINE_OPEN) || markdown.includes(LATEX_BLOCK_OPEN);
}

export function maskLatexMarkdown(markdown: string): string {
  let next = markdown.replace(/\r\n/g, '\n');
  const preserved: string[] = [];

  next = next.replace(ANY_MASK_PATTERN, (segment) => {
    const index = preserved.push(segment) - 1;
    return `${PLACEHOLDER_PREFIX}${index}@@`;
  });

  next = next.replace(/\$\$([\s\S]*?)\$\$/g, (_match, body: string) => toBlockMask(body));
  next = next.replace(/\\\[([\s\S]*?)\\\]/g, (_match, body: string) => toBlockMask(body));
  next = next.replace(/\\\(([\s\S]*?)\\\)/g, (_match, body: string) => toInlineMask(body));
  next = next.replace(/(?<!\$)\$([^$\n]+)\$(?!\$)/g, (_match, body: string) => toInlineMask(body));

  return next.replace(new RegExp(`${escapeRegExp(PLACEHOLDER_PREFIX)}(\\d+)@@`, 'g'), (_match, index: string) => preserved[Number(index)] ?? '');
}

export function renderMaskedLatexMarkdown(markdown: string): string {
  return markdown
    .replace(BLOCK_MASK_PATTERN, (_match, body: string) => `$$\n${body.trim()}\n$$`)
    .replace(INLINE_MASK_PATTERN, (_match, body: string) => `$${body.trim()}$`);
}

export function stripLatexMaskTokens(markdown: string): string {
  return markdown
    .replace(new RegExp(escapeRegExp(LATEX_INLINE_OPEN), 'g'), '')
    .replace(new RegExp(escapeRegExp(LATEX_INLINE_CLOSE), 'g'), '')
    .replace(new RegExp(escapeRegExp(LATEX_BLOCK_OPEN), 'g'), '')
    .replace(new RegExp(escapeRegExp(LATEX_BLOCK_CLOSE), 'g'), '');
}

export function extractLatexMaskedSegments(markdown: string): LatexMaskedSegment[] {
  const segments: LatexMaskedSegment[] = [];
  const combined = new RegExp(
    `(${escapeRegExp(LATEX_BLOCK_OPEN)}([\\s\\S]*?)${escapeRegExp(LATEX_BLOCK_CLOSE)})|(${escapeRegExp(
      LATEX_INLINE_OPEN
    )}([\\s\\S]*?)${escapeRegExp(LATEX_INLINE_CLOSE)})`,
    'g'
  );

  let match: RegExpExecArray | null = combined.exec(markdown);
  while (match) {
    if (match[1]) {
      segments.push({
        kind: 'block',
        body: match[2].trim(),
        raw: match[1],
        index: match.index
      });
    } else if (match[3]) {
      segments.push({
        kind: 'inline',
        body: match[4].trim(),
        raw: match[3],
        index: match.index
      });
    }
    match = combined.exec(markdown);
  }

  return segments;
}

function toInlineMask(body: string) {
  return `${LATEX_INLINE_OPEN}${body.trim()}${LATEX_INLINE_CLOSE}`;
}

function toBlockMask(body: string) {
  return `${LATEX_BLOCK_OPEN}\n${body.trim()}\n${LATEX_BLOCK_CLOSE}`;
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
