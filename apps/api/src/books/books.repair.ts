import { randomUUID } from 'crypto';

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
  const trimmed = markdown.trim();
  const fenced = trimmed.match(/^```(?:markdown|md|latex|tex|math)?\n([\s\S]*?)\n```$/i);
  const unfenced = fenced ? fenced[1].trim() : trimmed;
  return removeOrphanAlignedDelimiters(
    normalizeMalformedDisplayMath(
      normalizeMathEnvironments(
        collapseSplitAlignedBlocks(
          wrapBareAlignedRows(
            stripDisplayFencesAroundProse(
              promoteTaggedInlineMath(
                wrapBareInlineLatexLines(
                  normalizeBrokenInlineMathReferences(unfenced)
                )
              )
            )
          )
        )
      )
    )
  );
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
    if (!/\\begin\{aligned\}|(^|\n)\s*\$?&|(^|\n)\s*\$?=/.test(inner)) {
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
  return inner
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

function needsMarkdownRepair(markdown: string): boolean {
  const normalized = normalizeMarkdownForRepair(markdown);
  if (normalized !== markdown) {
    return true;
  }
  if (extractMathRepairSegments(normalized).length > 0) {
    return true;
  }
  return !validateMarkdownMathRenderability(normalized).ok;
}

export function validateMarkdownMathRenderability(markdown: string): { ok: boolean; issues: string[] } {
  const issues: string[] = [];
  const displays = [...markdown.matchAll(/\$\$([\s\S]*?)\$\$/g)].map((match) => match[1]);
  const withoutDisplays = markdown.replace(/\$\$[\s\S]*?\$\$/g, '\n');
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

  return {
    ok: issues.length === 0,
    issues
  };
}

function looksLikeBareMathNeedingDelimiters(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.includes('$') || isMarkdownStructuralLine(trimmed)) {
    return false;
  }

  const hasLatexRelation =
    /\\(?:neq|Longrightarrow|Rightarrow|rightarrow|to|mapsto|in|ni|subseteq?|supseteq?|leq|geq|approx|sim|cong|iff)\b/.test(
      trimmed
    );
  const hasSubOrSup = /[A-Za-z0-9)}\]]\s*[_^]\s*\{?[A-Za-z0-9(\\]/.test(trimmed);
  const hasMathOperators = /[=<>+\-*/()]/.test(trimmed);
  const mostlyMathGlyphs = /^[A-Za-z0-9\\_^{},.=+\-*/()[\]<>|:;!\s]+$/.test(trimmed);

  if (hasLatexRelation && (hasSubOrSup || hasMathOperators) && trimmed.length <= 240) {
    return true;
  }

  if (mostlyMathGlyphs && hasSubOrSup && hasMathOperators && /\\[A-Za-z]+/.test(trimmed) && trimmed.length <= 180) {
    return true;
  }

  return false;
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

  if (!/^(?:&|=\s*&)/.test(line)) {
    return false;
  }

  return /\\[A-Za-z]+|[=(){}_^]/.test(line);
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
  if (/\\(?:frac|sqrt|sum|int|lim|sin|cos|tan|sinh|cosh|tanh|varepsilon|delta|alpha|beta|gamma|theta|to|rightarrow|Longrightarrow|operatorname|text)\b/.test(text)) {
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
