import { randomUUID } from 'crypto';

import {
  LATEX_BLOCK_CLOSE,
  LATEX_BLOCK_OPEN,
  LATEX_INLINE_CLOSE,
  LATEX_INLINE_OPEN,
  extractLatexMaskedSegments,
  maskLatexMarkdown,
  renderMaskedLatexMarkdown
} from '@book2md/shared';
import katex from 'katex';

import type { MathRepairSegment, RepairBatchUnit } from './books.types';
import { RepairCancelledError, isRepairCancelledError } from './books.helpers';

const MAX_REPAIR_REQUEST_TOKENS = 10_000;
const REPAIR_REQUEST_PROMPT_RESERVE_TOKENS = 1_500;
const MAX_REPAIR_PAYLOAD_TOKENS = MAX_REPAIR_REQUEST_TOKENS - REPAIR_REQUEST_PROMPT_RESERVE_TOKENS;

function shouldRepairMathMarkdown(markdown: string): boolean {
  if (!markdown.trim()) {
    return false;
  }

  return (
    markdown.includes('```') ||
    /\\begin\{|\\end\{|\\[A-Za-z]+|[$^_]/.test(markdown) ||
    /^\s*[$\\]/m.test(markdown)
  );
}

export function normalizeMarkdownForRepair(markdown: string): string {
  const canonicalMasked = canonicalizeMaskedMarkdown(markdown);
  const normalizedRenderable = removeOrphanAlignedDelimiters(
    wrapBlankSeparatedAlignedPairs(
      normalizeMalformedDisplayMath(
        normalizeMathEnvironments(
          collapseSplitAlignedBlocks(
            wrapSeparatedAlignedRows(
              wrapInlineAlignedMathLines(
                wrapBareAlignedRows(
                  stripDisplayFencesAroundProse(
                    stripOrphanMathEnvironmentLinesInsideDisplayBlocks(
                      promoteTaggedInlineMath(
                        wrapBareInlineLatexLines(
                          wrapInlineMathLikeSegmentsInProse(
                            wrapStandaloneRawMathLines(
                              normalizeBrokenInlineMathReferences(renderMaskedLatexMarkdown(canonicalMasked))
                            )
                          )
                        )
                      )
                    )
                  )
                )
              )
            )
          )
        )
      )
    )
  );
  return wrapRemainingBareAlignedPairsInMaskedMarkdown(maskLatexMarkdown(normalizedRenderable));
}

export interface MaskedMathRepairSegment {
  id: string;
  kind: 'inline' | 'block';
  original: string;
  content: string;
  validationIssues: string[];
}

function canonicalizeMaskedMarkdown(markdown: string) {
  const trimmed = markdown.trim();
  const fenced = trimmed.match(/^```(?:markdown|md|latex|tex|math)?\n([\s\S]*?)\n```$/i);
  const unfenced = normalizePseudoMaskedLatex(fenced ? fenced[1].trim() : trimmed);
  return maskLatexMarkdown(unfenced);
}

export function getMaskedMathRepairSegments(markdown: string): MaskedMathRepairSegment[] {
  const canonicalMasked = normalizeMarkdownForRepair(markdown);
  return extractLatexMaskedSegments(canonicalMasked)
    .map((segment, index) => ({
      id: `masked-seg-${index + 1}`,
      kind: segment.kind,
      original: segment.raw,
      content: segment.body,
      validationIssues: validateMaskedMathSegment(segment.kind, segment.body)
    }))
    .filter((segment) => segment.validationIssues.length > 0);
}

export function applyMaskedMathSegmentRepairs(
  markdown: string,
  segments: MaskedMathRepairSegment[],
  repairedSegments: Array<{ id?: string | null; kind?: 'inline' | 'block' | null; latex?: string | null }>
) {
  const repairs = new Map(
    repairedSegments
      .filter((segment): segment is { id: string; kind?: 'inline' | 'block' | null; latex: string } => !!segment?.id && typeof segment.latex === 'string')
      .map((segment) => [
        segment.id,
        createMaskedMathSegment(segment.kind === 'block' ? 'block' : segment.kind === 'inline' ? 'inline' : guessMaskedMathKind(segment.latex), segment.latex)
      ])
  );

  let next = markdown;
  for (const segment of segments) {
    const repaired = repairs.get(segment.id);
    if (!repaired || repaired === segment.original) {
      continue;
    }
    next = replaceFirst(next, segment.original, repaired);
  }
  return next;
}

function validateMaskedMathSegment(kind: 'inline' | 'block', content: string) {
  const issues: string[] = [];

  if (/(?<!\\)\$\$/.test(content) || /(?<!\\)\$(?!\$)/.test(content)) {
    issues.push('마스크 내부에 raw dollar delimiter가 남아 있습니다.');
    return issues;
  }

  try {
    katex.renderToString(content.trim(), {
      throwOnError: true,
      displayMode: kind === 'block'
    });
  } catch (error) {
    issues.push(error instanceof Error ? error.message : String(error));
  }

  return issues;
}

function createMaskedMathSegment(kind: 'inline' | 'block', latex: string) {
  const trimmed = latex.trim();
  if (kind === 'block') {
    return `${LATEX_BLOCK_OPEN}\n${trimmed}\n${LATEX_BLOCK_CLOSE}`;
  }
  return `${LATEX_INLINE_OPEN}${trimmed}${LATEX_INLINE_CLOSE}`;
}

function guessMaskedMathKind(latex: string): 'inline' | 'block' {
  return /\\tag\{|\\begin\{|\\\\|&/.test(latex) || latex.includes('\n') ? 'block' : 'inline';
}

function extractMathRepairSegments(markdown: string): MathRepairSegment[] {
  const lines = markdown.split('\n');
  const segments: MathRepairSegment[] = [];
  let start = -1;

  const flush = (end: number) => {
    if (start < 0) {
      return;
    }
    const original = lines.slice(start, end + 1).join('\n').trim();
    if (original && looksBrokenMathSegment(original)) {
      segments.push({
        id: `seg-${segments.length + 1}`,
        original
      });
    }
    start = -1;
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const trimmed = line.trim();
    const previous = lines[index - 1]?.trim() ?? '';
    const next = lines[index + 1]?.trim() ?? '';
    const mathy =
      /\\begin\{|\\end\{|\\[A-Za-z]+/.test(line) ||
      ((line.includes('$') || line.includes('^') || line.includes('_')) && /[=(){}[\]]/.test(line)) ||
      /^\s*[\\$]/.test(line) ||
      isSuspiciousStandaloneMathLine(trimmed, previous, next);

    if (mathy) {
      if (start < 0) {
        start = index;
      }
      continue;
    }

    if (start >= 0 && !line.trim()) {
      continue;
    }

    flush(index - 1);
  }

  flush(lines.length - 1);
  return segments;
}

function extractFallbackMathRepairSegments(markdown: string): MathRepairSegment[] {
  const blocks = new Set<string>();
  for (const match of markdown.matchAll(/\$\$[\s\S]*?\$\$/g)) {
    const block = match[0].trim();
    if (block) {
      blocks.add(block);
    }
  }
  for (const match of markdown.matchAll(/(?:^|\n)(?:[^\n]*\\begin\{aligned\}[\s\S]*?\\end\{aligned\}[^\n]*)(?=\n|$)/g)) {
    const block = match[0].trim();
    if (block) {
      blocks.add(block);
    }
  }

  return [...blocks].map((original, index) => ({
    id: `fallback-${index + 1}`,
    original
  }));
}

function createRepairBatchUnits(
  entries: Array<{
    pageOrder: number;
    sourcePath: string;
    validationIssues: string[];
    segments: MathRepairSegment[];
  }>
) {
  const units: RepairBatchUnit[] = [];

  for (const entry of entries) {
    let currentSegments: MathRepairSegment[] = [];
    const preparedSegments = expandOversizedRepairSegments(entry.segments);

    const flush = () => {
      if (currentSegments.length === 0) {
        return;
      }
      units.push({
        requestId: randomUUID(),
        pageOrder: entry.pageOrder,
        sourcePath: entry.sourcePath,
        validationIssues: entry.validationIssues,
        segments: currentSegments
      });
      currentSegments = [];
    };

    for (const segment of preparedSegments) {
      const tentative = [...currentSegments, segment];
      const tentativeTokens = estimateRepairPayloadTokens({
        items: [
          {
            requestId: 'estimate',
            pageOrder: entry.pageOrder,
            sourcePath: entry.sourcePath,
            validationIssues: entry.validationIssues,
            segments: tentative
          }
        ]
      });

      if (currentSegments.length > 0 && tentativeTokens > MAX_REPAIR_PAYLOAD_TOKENS) {
        flush();
      }

      currentSegments.push(segment);
    }

    flush();
  }

  return units;
}

function groupRepairUnitsIntoBatches(units: RepairBatchUnit[]) {
  const batches: RepairBatchUnit[][] = [];
  let current: RepairBatchUnit[] = [];

  const flush = () => {
    if (current.length > 0) {
      batches.push(current);
      current = [];
    }
  };

  for (const unit of units) {
    const tentative = [...current, unit];
    const tentativeTokens = estimateRepairPayloadTokens({ items: tentative });
    if (current.length > 0 && tentativeTokens > MAX_REPAIR_PAYLOAD_TOKENS) {
      flush();
    }
    current.push(unit);
  }

  flush();
  return batches;
}

function estimateRepairPayloadTokens(payload: unknown) {
  return estimateTokenCount(JSON.stringify(payload));
}

function estimateTokenCount(text: string) {
  return Math.ceil(text.length / 3.5);
}

function expandOversizedRepairSegments(segments: MathRepairSegment[]) {
  return segments.flatMap((segment) => splitOversizedRepairSegment(segment));
}

function splitOversizedRepairSegment(segment: MathRepairSegment) {
  const segmentTokens = estimateTokenCount(segment.original);
  if (segmentTokens <= Math.floor(MAX_REPAIR_PAYLOAD_TOKENS * 0.6)) {
    return [segment];
  }

  const lines = segment.original.split('\n').filter(Boolean);
  if (lines.length <= 1) {
    return [segment];
  }

  const result: MathRepairSegment[] = [];
  let currentLines: string[] = [];
  let chunkIndex = 1;

  const flush = () => {
    if (currentLines.length === 0) {
      return;
    }
    result.push({
      id: `${segment.id}-part-${chunkIndex}`,
      original: currentLines.join('\n').trim()
    });
    currentLines = [];
    chunkIndex += 1;
  };

  for (const line of lines) {
    const tentative = [...currentLines, line].join('\n').trim();
    if (currentLines.length > 0 && estimateTokenCount(tentative) > Math.floor(MAX_REPAIR_PAYLOAD_TOKENS * 0.45)) {
      flush();
    }
    currentLines.push(line);
  }

  flush();
  return result.length > 0 ? result : [segment];
}

function looksBrokenMathSegment(segment: string): boolean {
  const dollarCount = (segment.match(/\$/g) ?? []).length;
  const beginCount = (segment.match(/\\begin\{/g) ?? []).length;
  const endCount = (segment.match(/\\end\{/g) ?? []).length;
  const hasLatexCommand = /\\[A-Za-z]+/.test(segment);
  const hasDisplayFence = /\$\$[\s\S]*\$\$/.test(segment);
  const hasInlineFence = /\$[^$]+\$/.test(segment);
  const hasMathEnv = /\\begin\{(?:aligned|align|equation|cases|matrix|pmatrix|bmatrix|vmatrix)/.test(segment);
  const hasAlignmentRows = /(^|\n)\s*&.+(?:\\\\|$)/.test(segment);

  if (dollarCount % 2 === 1) {
    return true;
  }
  if (beginCount !== endCount) {
    return true;
  }
  if (hasMathEnv && !hasDisplayFence) {
    return true;
  }
  if (hasAlignmentRows && !hasMathEnv) {
    return true;
  }
  if (hasLatexCommand && !hasDisplayFence && !hasInlineFence) {
    return true;
  }
  if (looksLikeBareMathNeedingDelimiters(segment)) {
    return true;
  }
  if (looksLikeBrokenInlineReferenceBlock(segment)) {
    return true;
  }
  if (containsMalformedDisplayMath(segment)) {
    return true;
  }
  return false;
}

function applyMathSegmentRepairs(
  markdown: string,
  segments: MathRepairSegment[],
  response: { segments?: Array<{ id?: string; repaired?: string | null }> } | null
): string {
  if (!response?.segments?.length) {
    return markdown;
  }

  const replacements = new Map(
    response.segments
      .filter((segment): segment is { id: string; repaired: string } => !!segment?.id && typeof segment.repaired === 'string')
      .map((segment) => [segment.id, normalizeMarkdownForRepair(segment.repaired)])
  );

  let next = markdown;
  for (const segment of segments) {
    const repaired = replacements.get(segment.id);
    if (!repaired || repaired === segment.original) {
      continue;
    }
    next = replaceFirst(next, segment.original, repaired);
  }
  return next;
}

function replaceFirst(source: string, target: string, replacement: string): string {
  const index = source.indexOf(target);
  if (index < 0) {
    return source;
  }
  return `${source.slice(0, index)}${replacement}${source.slice(index + target.length)}`;
}

function wrapBareInlineLatexLines(markdown: string): string {
  return markdown
    .split('\n')
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.includes('$') || isMarkdownStructuralLine(trimmed)) {
        return line;
      }

      if (!looksLikeBareMathNeedingDelimiters(trimmed)) {
        return line;
      }

      const leadingWhitespace = line.match(/^\s*/)?.[0] ?? '';
      return `${leadingWhitespace}$${trimmed}$`;
    })
    .join('\n');
}

function wrapInlineMathLikeSegmentsInProse(markdown: string) {
  return markdown
    .split('\n')
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.includes('$') || trimmed.includes('\\text{') || isMarkdownStructuralLine(trimmed) || !/[가-힣]/.test(line)) {
        return line;
      }

      return line.replace(/([A-Za-z0-9()[\]{}_^=+\-*/.,:;<>|~\\\s]+)/g, (segment) => {
        const leadingWhitespace = segment.match(/^\s*/)?.[0] ?? '';
        const trailingWhitespace = segment.match(/\s*$/)?.[0] ?? '';
        const core = segment.trim();

        if (!shouldWrapInlineMathFragment(core)) {
          return segment;
        }

        return `${leadingWhitespace}$${core}$${trailingWhitespace}`;
      });
    })
    .join('\n');
}

function wrapStandaloneRawMathLines(markdown: string) {
  return markdown
    .split('\n')
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.includes('$') || isMarkdownStructuralLine(trimmed)) {
        return line;
      }

      const withoutTextBlocks = trimmed.replace(/\\text\{[^}\n]*\}/g, '').replace(/[{}]/g, '');
      if (/[가-힣]/.test(withoutTextBlocks)) {
        return line;
      }

      if (/(^|[^\\])&/.test(trimmed)) {
        return line;
      }

      if (!/\\[A-Za-z]+/.test(trimmed)) {
        return line;
      }

      if (!/[=<>:^_(),]|\\(?:to|rightarrow|ni|in|circ|quad|qquad|tag|times|mathbb|operatorname)\b/.test(trimmed)) {
        return line;
      }

      const leadingWhitespace = line.match(/^\s*/)?.[0] ?? '';
      return `${leadingWhitespace}$$\n${trimmed}\n$$`;
    })
    .join('\n');
}

function normalizePseudoMaskedLatex(markdown: string) {
  let next = markdown
    .replace(/@{4}(LATEX_(?:INLINE|BLOCK)_(?:START|END)@@)/g, '@@$1')
    .replace(/(@@LATEX_(?:INLINE|BLOCK)_(?:START|END)@@)@+/g, '$1');

  next = next.replace(/@@([^@\n]+)@@/g, (match, body: string) => {
    const trimmed = body.trim();
    if (
      !trimmed ||
      /^LATEX_(?:INLINE|BLOCK)_(?:START|END)$/.test(trimmed) ||
      /^DISPLAY_\d+$/.test(trimmed) ||
      !looksLikePseudoMaskedMath(trimmed)
    ) {
      return match;
    }

    return `${LATEX_INLINE_OPEN}${trimmed}${LATEX_INLINE_CLOSE}`;
  });

  return next;
}

function looksLikePseudoMaskedMath(text: string) {
  if (text.length > 180 || /[#$`]/.test(text)) {
    return false;
  }

  if (!/^[A-Za-z0-9\\()[\]{}_^=+\-*/.,:;<>|~\s]+$/.test(text)) {
    return false;
  }

  return (
    looksLikeBareMathNeedingDelimiters(text) ||
    shouldWrapInlineMathFragment(text) ||
    /(?:^|[^A-Za-z])[A-Za-z]\s*\^\s*\{?[A-Za-z0-9]/.test(text)
  );
}

function normalizeAlignedRowBreaks(inner: string) {
  return inner.replace(/\\\\\s*(?=(?:[A-Za-z(]|\\(?:[A-Za-z]+|begin|end)|\d))/g, '\\\\\n');
}

function looksLikeAlignedMathBlock(inner: string) {
  const trimmed = normalizeAlignedRowBreaks(inner).trim();
  if (!trimmed || /\\begin\{(?:cases|matrix|pmatrix|bmatrix|vmatrix)\}/.test(trimmed)) {
    return false;
  }

  const lines = trimmed
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length === 0) {
    return false;
  }

  const alignedLines = lines.filter((line) => /(^|[^\\])&/.test(line) && /\\[A-Za-z]+|[=(){}_^]/.test(line));
  return alignedLines.length >= 2 || (alignedLines.length >= 1 && /\\\\/.test(trimmed));
}

function normalizeMalformedDisplayMath(markdown: string): string {
  let next = normalizeDanglingSingleDollarLines(markdown);
  next = next.replace(/\$\$\s*\n*\$\$/g, '\n');
  next = next.replace(/\$\$\s*\\(?:begin|end)\{(?:aligned|align\*?|gather\*?)\}\s*\$\$/g, '\n');
  next = next.replace(/\$\$\s*\n?\$([\s\S]*?)\$\s*\n?\$\$/g, (_, inner: string) => `$$\n${cleanDisplayMathInner(inner)}\n$$`);
  next = next.replace(/\$\$\s*\\begin\{aligned\}([\s\S]*?)\\end\{aligned\}\s*\$\$/g, (_, inner: string) => {
    const cleaned = cleanAlignedRows(inner);
    return `$$\n\\begin{aligned}\n${cleaned}\n\\end{aligned}\n$$`;
  });
  next = next.replace(/\$\$\s*\n([\s\S]*?)\n\$\$/g, (_, inner: string) => {
    if (!/\\begin\{aligned\}/.test(inner) && !looksLikeAlignedMathBlock(inner)) {
      return `$$\n${cleanDisplayMathInner(inner)}\n$$`;
    }
    const cleaned = cleanAlignedRows(inner);
    return `$$\n\\begin{aligned}\n${cleaned}\n\\end{aligned}\n$$`;
  });
  return next;
}

function normalizeMathEnvironments(markdown: string): string {
  let next = markdown;

  next = next.replace(/\\begin\{align\*?\}([\s\S]*?)\\end\{align\*?\}/g, (_, inner: string) => {
    const cleaned = cleanAlignedRows(inner);
    return `$$\n\\begin{aligned}\n${cleaned}\n\\end{aligned}\n$$`;
  });

  next = next.replace(/\\begin\{gather\*?\}([\s\S]*?)\\end\{gather\*?\}/g, (_, inner: string) => {
    const cleaned = cleanDisplayMathInner(inner)
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .join('\n');
    return `$$\n${cleaned}\n$$`;
  });

  return next;
}

function collapseSplitAlignedBlocks(markdown: string): string {
  let next = markdown;

  next = next.replace(
    /\$\$\s*\n([\s\S]*?)\n\$\$\s*\n((?:(?:\s*(?:&|=\s*&).*)(?:\n|$))+)\s*\$\$\s*\n\\end\{aligned\}\s*\$\$/g,
    (_match, prose: string, rows: string) => {
      const proseText = prose.trim();
      const cleanedRows = cleanAlignedRows(rows);
      const prosePrefix = proseText ? `${proseText}\n` : '';
      return `${prosePrefix}$$\n\\begin{aligned}\n${cleanedRows}\n\\end{aligned}\n$$`;
    }
  );

  next = next.replace(
    /(^|\n)((?:(?:\s*(?:&|=\s*&).*)(?:\n|$))+)\s*\$\$\s*\n\\end\{aligned\}\s*\$\$/g,
    (_match, prefix: string, rows: string) => {
      const cleanedRows = cleanAlignedRows(rows);
      return `${prefix}$$\n\\begin{aligned}\n${cleanedRows}\n\\end{aligned}\n$$`;
    }
  );

  return next;
}

function removeOrphanAlignedDelimiters(markdown: string): string {
  const displayBlocks: string[] = [];
  const masked = markdown.replace(/\$\$[\s\S]*?\$\$/g, (block) => {
    displayBlocks.push(block);
    return `@@DISPLAY_${displayBlocks.length - 1}@@`;
  });

  const cleaned = masked
    .split('\n')
    .filter((line) => {
      const trimmed = line.trim();
      return !/^\\(?:begin|end)\{(?:aligned|align\*?|gather\*?)\}$/.test(trimmed);
    })
    .join('\n')
    .replace(/@@DISPLAY_(\d+)@@/g, (_, index: string) => displayBlocks[Number(index)] ?? '');

  return cleaned.replace(/\n{3,}/g, '\n\n').trim();
}

function cleanDisplayMathInner(inner: string): string {
  return inner
    .replace(/\$([^$\n]+)\$/g, '$1')
    .split('\n')
    .map((line) => line.replace(/\\\\\$/g, '\\\\'))
    .map((line) => line.replace(/^(\s*)\$(?!\$)/, '$1'))
    .map((line) => line.replace(/(?<!\$)\$(\s*)$/, '$1'))
    .join('\n')
    .trim();
}

function cleanAlignedRows(inner: string): string {
  return normalizeAlignedRowBreaks(inner)
    .replace(/\$([^$\n]+)\$/g, '$1')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && line !== '$$' && line !== '\\begin{aligned}' && line !== '\\end{aligned}')
    .map((line) => line.replace(/\\\\\$/g, '\\\\'))
    .map((line) => line.replace(/^\$/, ''))
    .map((line) => line.replace(/\$$/, ''))
    .join('\n')
    .trim();
}

function containsMalformedDisplayMath(segment: string): boolean {
  return (
    /\$\$[\s\S]*\$[\s\S]*\$\$/m.test(segment) ||
    /\\begin\{(?:aligned|align\*?|gather\*?)\}[\s\S]*\$\s*$/m.test(segment) ||
    /(^|\n)\s*\$\s*(?=\n\s*\$\$)/m.test(segment) ||
    /(?<=\$\$)\s*\n\s*\$\s*(?=\n|$)/m.test(segment) ||
    /\$\$\s*\n[^\n$\\]*[가-힣A-Za-z][^\n$\\]*\n\$\$/m.test(segment)
  );
}

export function needsMarkdownRepair(markdown: string): boolean {
  const canonicalMasked = canonicalizeMaskedMarkdown(markdown);
  if (canonicalMasked !== markdown.trim()) {
    return true;
  }
  const normalized = normalizeMarkdownForRepair(canonicalMasked);
  if (normalized !== canonicalMasked) {
    return true;
  }
  if (extractMathRepairSegments(renderMaskedLatexMarkdown(normalized)).length > 0) {
    return true;
  }
  return !validateMarkdownMathRenderability(normalized).ok;
}

export function validateMarkdownMathRenderability(markdown: string): { ok: boolean; issues: string[] } {
  const canonicalMasked = canonicalizeMaskedMarkdown(markdown);
  const renderable = renderMaskedLatexMarkdown(canonicalMasked);
  const issues: string[] = [];
  const displays = [...renderable.matchAll(/\$\$([\s\S]*?)\$\$/g)].map((match) => match[1]);
  const withoutDisplays = renderable.replace(/\$\$[\s\S]*?\$\$/g, '\n');
  const inlines = [...withoutDisplays.matchAll(/(?<!\$)\$([^$\n]+)\$(?!\$)/g)].map((match) => match[1]);

  for (const expr of displays) {
    try {
      katex.renderToString(expr.trim(), { throwOnError: true, displayMode: true });
    } catch (error) {
      issues.push(error instanceof Error ? error.message : String(error));
      break;
    }
  }

  if (issues.length === 0) {
    for (const expr of inlines) {
      try {
        katex.renderToString(expr.trim(), { throwOnError: true, displayMode: false });
      } catch (error) {
        issues.push(error instanceof Error ? error.message : String(error));
        break;
      }
    }
  }

  if (
    issues.length === 0 &&
    /(^|\n)\s*(\\begin\{(?:aligned|align\*?|gather\*?)\}|\\end\{(?:aligned|align\*?|gather\*?)\}|[$]?&|[$]?= &)/m.test(
      withoutDisplays
    )
  ) {
    issues.push('display math 밖에 raw LaTeX 정렬식이 남아 있습니다.');
  }

  if (issues.length === 0) {
    const rawAlignedIssue = findRawAlignedMathOutsideDisplay(withoutDisplays);
    if (rawAlignedIssue) {
      issues.push(rawAlignedIssue);
    }
  }

  if (issues.length === 0) {
    const maskTokenIssue = findBrokenLatexMaskTokens(canonicalMasked);
    if (maskTokenIssue) {
      issues.push(maskTokenIssue);
    }
  }

  if (issues.length === 0) {
    const rawLatexIssue = findRawLatexOutsideMath(renderable);
    if (rawLatexIssue) {
      issues.push(rawLatexIssue);
    }
  }

  return {
    ok: issues.length === 0,
    issues
  };
}

function findRawAlignedMathOutsideDisplay(markdown: string) {
  const offendingLine = markdown
    .split('\n')
    .map((line) => line.trim())
    .find((line) => {
      if (!line || isMarkdownStructuralLine(line)) {
        return false;
      }

      if (/^\\(?:begin|end)\{(?:aligned|align\*?|gather\*?)\}$/.test(line)) {
        return true;
      }

      if (!/(^|[^\\])&/.test(line)) {
        return false;
      }

      return /\\\\|\\[A-Za-z]+|[=(){}_^]/.test(line);
    });

  return offendingLine ? 'display math 밖에 raw LaTeX 정렬식이 남아 있습니다.' : null;
}

function findBrokenLatexMaskTokens(markdown: string) {
  const masked = markdown
    .replace(new RegExp(`${escapeRegExp(LATEX_BLOCK_OPEN)}[\\s\\S]*?${escapeRegExp(LATEX_BLOCK_CLOSE)}`, 'g'), ' ')
    .replace(new RegExp(`${escapeRegExp(LATEX_INLINE_OPEN)}[\\s\\S]*?${escapeRegExp(LATEX_INLINE_CLOSE)}`, 'g'), ' ');

  return /@@LATEX_(?:INLINE|BLOCK)_(?:START|END)@@/.test(masked) ? '짝이 맞지 않는 LaTeX 마스크 토큰이 남아 있습니다.' : null;
}

function findRawLatexOutsideMath(markdown: string): string | null {
  const masked = maskExplicitMath(markdown);

  if (/\\(?:begin|end)\{[^}\n]+\}/.test(masked)) {
    return '수식 delimiters 밖에 raw LaTeX environment가 남아 있습니다.';
  }

  if (/\\[\[\]()]/.test(masked)) {
    return '수식 delimiters 밖에 raw LaTeX delimiter가 남아 있습니다.';
  }

  if (/(?<!\\)\$\$/.test(masked)) {
    return '짝이 맞지 않는 $$ display math delimiter가 남아 있습니다.';
  }

  if (/(?<!\\)\$(?!\$)/.test(masked)) {
    return '짝이 맞지 않는 $ inline math delimiter가 남아 있습니다.';
  }

  if (containsRawLatexCommand(masked)) {
    return '수식 delimiters 밖에 raw LaTeX 명령이 남아 있습니다.';
  }

  if (containsRawMathNotation(masked)) {
    return '수식 delimiters 밖에 raw 수식 표기가 남아 있습니다.';
  }

  return null;
}

function maskExplicitMath(markdown: string) {
  let masked = markdown.replace(/```[\s\S]*?```/g, (block) => block.replace(/[^\n]/g, ' '));
  masked = masked.replace(/\$\$[\s\S]*?\$\$/g, (block) => block.replace(/[^\n]/g, ' '));
  masked = masked.replace(/(?<!\$)\$([^$\n]+)\$(?!\$)/g, (block) => ' '.repeat(block.length));
  return masked;
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsRawLatexCommand(markdown: string) {
  return markdown
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .some((line) => !isMarkdownStructuralLine(line) && /(^|[^\w\\])\\[A-Za-z]+(?:\*?)(?=\b|[^A-Za-z])/u.test(line));
}

function containsRawMathNotation(markdown: string) {
  return markdown
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .some((line) => {
      if (isMarkdownStructuralLine(line)) {
        return false;
      }

      if (/[A-Za-z0-9)}\]]\s*[_^]\s*\{?[A-Za-z0-9(\\]/.test(line)) {
        return true;
      }

      return looksLikeStandaloneMathExpression(line);
    });
}

function looksLikeStandaloneMathExpression(text: string) {
  const trimmed = text.trim();
  if (!trimmed || trimmed.includes('$') || isMarkdownStructuralLine(trimmed) || /[가-힣]/.test(trimmed)) {
    return false;
  }

  if (!/^[\\A-Za-z0-9()[\]{}_^=+\-*/.,:;<>|~\s]+$/.test(trimmed)) {
    return false;
  }

  return /[=<>_^]/.test(trimmed) && /[A-Za-z]|\\[A-Za-z]+/.test(trimmed);
}

function looksLikeBareMathNeedingDelimiters(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.includes('$') || isMarkdownStructuralLine(trimmed)) {
    return false;
  }

  const hasLatexCommand = /\\[A-Za-z]+/.test(trimmed);
  const hasLatexRelation =
    /\\(?:neq|Longrightarrow|Rightarrow|rightarrow|to|mapsto|in|ni|subseteq?|supseteq?|leq|geq|approx|sim|cong|iff)\b/.test(
      trimmed
    );
  const hasSubOrSup = /[A-Za-z0-9)}\]]\s*[_^]\s*\{?[A-Za-z0-9(\\]/.test(trimmed);
  const hasMathOperators = /[=<>+\-*/()]/.test(trimmed);
  const hasMathPunctuation = /[:;,|]/.test(trimmed);
  const mostlyMathGlyphs = /^[A-Za-z0-9\\_^{},.=+\-*/()[\]<>|:;!\s]+$/.test(trimmed);

  if (hasLatexRelation && (hasSubOrSup || hasMathOperators) && trimmed.length <= 240) {
    return true;
  }

  if (mostlyMathGlyphs && hasLatexCommand && (hasMathOperators || hasMathPunctuation) && trimmed.length <= 240) {
    return true;
  }

  if (mostlyMathGlyphs && hasSubOrSup && hasMathOperators && trimmed.length <= 180) {
    return true;
  }

  return false;
}

function shouldWrapInlineMathFragment(text: string) {
  if (!text || text.includes('$') || text.length > 180) {
    return false;
  }

  if (!/\\[A-Za-z]+|[A-Za-z0-9)}\]]\s*[_^]\s*\{?[A-Za-z0-9(\\]/.test(text)) {
    return false;
  }

  if (!/[A-Za-z]/.test(text)) {
    return false;
  }

  return /\\[A-Za-z]+|[=<>:^_(){}[\],]/.test(text);
}

function isMarkdownStructuralLine(trimmed: string): boolean {
  return (
    /^#{1,6}\s/.test(trimmed) ||
    /^>\s/.test(trimmed) ||
    /^[-*+]\s/.test(trimmed) ||
    /^\d+\.\s/.test(trimmed) ||
    /^\|/.test(trimmed) ||
    /^```/.test(trimmed)
  );
}

function promoteTaggedInlineMath(markdown: string): string {
  return markdown.replace(/\$([^$\n]*\\tag\{[^}]+\}[^$\n]*)\$/g, (_match, body: string) => `\n$$\n${body.trim()}\n$$\n`);
}

function wrapBareAlignedRows(markdown: string): string {
  const lines = markdown.split('\n');
  const output: string[] = [];
  let index = 0;

  while (index < lines.length) {
    const trimmed = lines[index].trim();
    if (looksLikeAlignedRow(trimmed)) {
      const block: string[] = [trimmed];
      index += 1;
      while (index < lines.length) {
        const next = lines[index].trim();
        if (!next) {
          block.push(next);
          index += 1;
          continue;
        }
        if (!looksLikeAlignedRow(next)) {
          break;
        }
        block.push(next);
        index += 1;
      }

      output.push('$$');
      output.push('\\begin{aligned}');
      output.push(...block.filter(Boolean));
      output.push('\\end{aligned}');
      output.push('$$');
      continue;
    }

    output.push(lines[index]);
    index += 1;
  }

  return output.join('\n');
}

function wrapInlineAlignedMathLines(markdown: string): string {
  return markdown
    .split('\n')
    .map((line) => {
      const trimmed = line.trim();
      if (!looksLikeInlineAlignedMathLine(trimmed)) {
        return line;
      }

      const leadingWhitespace = line.match(/^\s*/)?.[0] ?? '';
      const cleaned = cleanAlignedRows(trimmed);
      return `${leadingWhitespace}$$\n\\begin{aligned}\n${cleaned}\n\\end{aligned}\n$$`;
    })
    .join('\n');
}

function wrapSeparatedAlignedRows(markdown: string): string {
  const lines = markdown.split('\n');
  const output: string[] = [];
  let index = 0;

  while (index < lines.length) {
    const trimmed = lines[index].trim();
    if (!looksLikeSeparatedAlignedRow(trimmed)) {
      output.push(lines[index]);
      index += 1;
      continue;
    }

    const block: string[] = [];
    let alignedCount = 0;
    while (index < lines.length) {
      const current = lines[index].trim();
      if (!current) {
        block.push(current);
        index += 1;
        continue;
      }
      if (!looksLikeSeparatedAlignedRow(current)) {
        break;
      }
      block.push(current);
      alignedCount += 1;
      index += 1;
    }

    if (alignedCount < 2) {
      output.push(...block);
      continue;
    }

    const cleaned = cleanAlignedRows(block.filter(Boolean).join('\n'));
    if (!cleaned) {
      continue;
    }

    output.push('$$');
    output.push('\\begin{aligned}');
    output.push(cleaned);
    output.push('\\end{aligned}');
    output.push('$$');
  }

  return output.join('\n');
}

function wrapBlankSeparatedAlignedPairs(markdown: string): string {
  return markdown.replace(
    /(^|\n)([^\n가-힣]*?(?:^|[^\\])&[^\n]*\\\\)\n\s*\n([^\n가-힣]*?(?:^|[^\\])&[^\n]*)(?=\n|$)/g,
    (_match, prefix: string, first: string, second: string) => {
      const cleaned = cleanAlignedRows(`${first}\n${second}`);
      if (!cleaned) {
        return `${prefix}${first}\n\n${second}`;
      }

      return `${prefix}$$\n\\begin{aligned}\n${cleaned}\n\\end{aligned}\n$$`;
    }
  );
}

function wrapRemainingBareAlignedPairsInMaskedMarkdown(markdown: string) {
  return markdown.replace(
    /(^|\n)([^\n@가-힣]*?(?:^|[^\\])&[^\n]*\\\\)\n\s*\n([^\n@가-힣]*?(?:^|[^\\])&[^\n]*)(?=\n|$)/g,
    (_match, prefix: string, first: string, second: string) => {
      const cleaned = cleanAlignedRows(`${first}\n${second}`);
      if (!cleaned) {
        return `${prefix}${first}\n\n${second}`;
      }
      return `${prefix}${LATEX_BLOCK_OPEN}\n\\begin{aligned}\n${cleaned}\n\\end{aligned}\n${LATEX_BLOCK_CLOSE}`;
    }
  );
}

function normalizeBrokenInlineMathReferences(markdown: string): string {
  const lines = markdown.split('\n');
  const normalized: string[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    const current = lines[index];
    const currentTrimmed = current.trim();
    const nextTrimmed = lines[index + 1]?.trim() ?? '';
    const nextNextTrimmed = lines[index + 2]?.trim() ?? '';

    if (
      currentTrimmed &&
      !isMarkdownStructuralLine(currentTrimmed) &&
      isStandaloneInlineMathToken(nextTrimmed) &&
      startsWithRepeatedToken(nextNextTrimmed, nextTrimmed)
    ) {
      normalized.push(joinInlineTokenReference(current, nextTrimmed, nextNextTrimmed));
      index += 2;
      continue;
    }

    normalized.push(current);
  }

  return normalized.join('\n');
}

function joinInlineTokenReference(prefixLine: string, token: string, nextLine: string) {
  const prefix = prefixLine.replace(/\s+$/, '');
  const rest = nextLine.slice(token.length);
  const gap = prefix && !/\s$/.test(prefix) ? ' ' : '';
  return `${prefix}${gap}$${token}$${rest}`;
}

function looksLikeBrokenInlineReferenceBlock(segment: string) {
  return /(^|\n)\s*([A-Za-z][A-Za-z0-9()]*)\s*\n\s*\2(?:\b|[_^(])/.test(segment);
}

function looksLikeAlignedRow(line: string) {
  if (!line || line.includes('$$') || /^\\begin\{/.test(line) || /^\\end\{/.test(line)) {
    return false;
  }

  if (!/(^|[^\\])&/.test(line)) {
    return false;
  }

  return /\\[A-Za-z]+|[=(){}_^]/.test(line);
}

function looksLikeInlineAlignedMathLine(line: string) {
  if (!line || isMarkdownStructuralLine(line) || /[가-힣]/.test(line) || /\\begin\{cases\}/.test(line)) {
    return false;
  }

  if (!/(^|[^\\])&/.test(line)) {
    return false;
  }

  return /\\\\|\\\(|\\\)|[=(){}_^]/.test(line);
}

function looksLikeSeparatedAlignedRow(line: string) {
  if (/[가-힣]/.test(line) || /\\begin\{cases\}/.test(line)) {
    return false;
  }

  return looksLikeAlignedRow(line) || looksLikeInlineAlignedMathLine(line);
}

function normalizeDanglingSingleDollarLines(markdown: string): string {
  const lines = markdown.split('\n');
  const normalized: string[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    const current = lines[index].trim();
    const previous = normalized[normalized.length - 1]?.trim() ?? '';
    const next = lines[index + 1]?.trim() ?? '';

    if (current === '$' && (next === '$$' || previous === '$$')) {
      continue;
    }

    normalized.push(lines[index]);
  }

  return normalized.join('\n');
}

function stripDisplayFencesAroundProse(markdown: string): string {
  return markdown.replace(/\$\$\s*\n([\s\S]*?)\n\$\$/g, (block, inner: string) => {
    const trimmed = inner.trim();
    if (!trimmed) {
      return '';
    }
    if (looksLikePureProseBlock(trimmed)) {
      return trimmed;
    }
    return block;
  });
}

function stripOrphanMathEnvironmentLinesInsideDisplayBlocks(markdown: string) {
  return markdown.replace(/\$\$\s*\n([\s\S]*?)\n\$\$/g, (block, inner: string) => {
    const lines = inner.split('\n');
    const beginCount = lines.filter((line) => /^\\begin\{(?:aligned|align\*?|gather\*?)\}$/.test(line.trim())).length;
    const endCount = lines.filter((line) => /^\\end\{(?:aligned|align\*?|gather\*?)\}$/.test(line.trim())).length;

    if (beginCount === endCount) {
      return block;
    }

    let remainingExtraBegins = Math.max(beginCount - endCount, 0);
    let remainingExtraEnds = Math.max(endCount - beginCount, 0);
    const cleaned = lines.filter((line) => {
      const trimmed = line.trim();
      if (/^\\begin\{(?:aligned|align\*?|gather\*?)\}$/.test(trimmed) && remainingExtraBegins > 0) {
        remainingExtraBegins -= 1;
        return false;
      }
      if (/^\\end\{(?:aligned|align\*?|gather\*?)\}$/.test(trimmed) && remainingExtraEnds > 0) {
        remainingExtraEnds -= 1;
        return false;
      }
      return true;
    });

    const nextInner = cleaned.join('\n').trim();
    return nextInner ? `$$\n${nextInner}\n$$` : '';
  });
}

function looksLikePureProseBlock(text: string): boolean {
  if (!text) {
    return false;
  }
  if (/\\(?:begin|end)\{/.test(text)) {
    return false;
  }
  if (/^\s*(?:&|=)/m.test(text)) {
    return false;
  }
  if (/\\\\/.test(text)) {
    return false;
  }
  if (/[=<>_^{}|]/.test(text)) {
    return false;
  }
  return /[가-힣A-Za-z]/.test(text);
}

function isSuspiciousStandaloneMathLine(current: string, previous: string, next: string) {
  if (!isStandaloneInlineMathToken(current)) {
    return false;
  }

  return startsWithRepeatedToken(next, current) || looksLikeProseCarrier(previous) || looksLikeProseCarrier(next);
}

function isStandaloneInlineMathToken(text: string) {
  if (!text || text.length > 24 || isMarkdownStructuralLine(text)) {
    return false;
  }

  return /^(?:[A-Za-z]|[A-Za-z]\([^)]+\)|[A-Za-z][A-Za-z]?|Im|Re|[A-Za-z0-9]+_[A-Za-z0-9]+|[(){}\[\],])$/.test(text);
}

function startsWithRepeatedToken(line: string, token: string) {
  return !!line && line.startsWith(token) && line !== token;
}

function looksLikeProseCarrier(line: string) {
  return !!line && !isMarkdownStructuralLine(line) && /[가-힣A-Za-z]/.test(line) && line.length > 2;
}

export function throwIfRepairCancelled(signal?: AbortSignal) {
  if (!signal?.aborted) {
    return;
  }

  const reason = signal.reason;
  if (isRepairCancelledError(reason)) {
    throw reason;
  }

  if (reason instanceof Error) {
    throw new RepairCancelledError(reason.message);
  }

  throw new RepairCancelledError(typeof reason === 'string' ? reason : '복구 작업이 중단되었습니다.');
}
