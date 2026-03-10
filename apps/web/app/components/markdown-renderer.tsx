'use client';

import { renderMaskedLatexMarkdown } from '@book2md/shared';
import { useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';

type MarkdownRendererProps = {
  markdown: string;
};

export function MarkdownRenderer({ markdown }: MarkdownRendererProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const normalized = useMemo(() => normalizeMathMarkdown(markdown), [markdown]);
  const [mathIssue, setMathIssue] = useState<string | null>(null);

  useEffect(() => {
    const root = containerRef.current;
    if (!root) {
      setMathIssue(null);
      return;
    }

    const katexError = root.querySelector('.katex-error');
    if (katexError) {
      setMathIssue('일부 수식이 완전히 렌더링되지 않았습니다.');
      return;
    }

    const text = extractVisibleTextWithoutMathSource(root);
    if (hasVisibleRawLatex(text)) {
      setMathIssue('일부 LaTeX 토큰이 그대로 남아 있습니다.');
      return;
    }

    setMathIssue(null);
  }, [normalized]);

  return (
    <div className="markdown-renderer" ref={containerRef}>
      {mathIssue ? <p className="math-issue-banner">{mathIssue}</p> : null}
      <ReactMarkdown
        remarkPlugins={[remarkMath]}
        rehypePlugins={[[rehypeKatex, { strict: 'ignore', throwOnError: false }]]}
        components={{
          a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noreferrer" />,
          img: ({ node: _node, alt, src }) => {
            const safeSrc = typeof src === 'string' ? src : '';
            return (
              <span className="md-image-chip" title={safeSrc}>
                {alt || safeSrc || 'image'}
              </span>
            );
          }
        }}
      >
        {normalized}
      </ReactMarkdown>
    </div>
  );
}

function extractVisibleTextWithoutMathSource(root: HTMLElement) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let text = '';

  while (walker.nextNode()) {
    const node = walker.currentNode;
    const parent = node.parentElement;
    if (!parent) {
      continue;
    }

    if (
      parent.closest('.katex-mathml') ||
      parent.closest('annotation') ||
      parent.closest('.sr-only') ||
      parent.getAttribute('aria-hidden') === 'true'
    ) {
      continue;
    }

    text += node.textContent ?? '';
  }

  return text;
}

function hasVisibleRawLatex(text: string) {
  return (
    /\\(?:begin|end)\{/.test(text) ||
    /\\[\[\]()]/.test(text) ||
    /(^|[^\w\\])\\[A-Za-z]+(?:\*?)(?=\b|[^A-Za-z])/u.test(text) ||
    /(?<!\\)\$\$/.test(text) ||
    /(?<!\\)\$(?!\$)/.test(text) ||
    /[A-Za-z0-9)}\]]\s*[_^]\s*\{?[A-Za-z0-9(\\]/.test(text)
  );
}

function normalizeMathMarkdown(markdown: string) {
  let normalized = renderMaskedLatexMarkdown(markdown.replace(/\r\n/g, '\n'));

  normalized = stripMarkdownCodeFence(normalized);
  normalized = promoteTaggedInlineMath(normalized);
  normalized = mapOutsideDisplayMath(normalized, wrapStandaloneRawMathLines);
  normalized = mapOutsideDisplayMath(normalized, wrapInlineMathLikeSegmentsInProse);
  normalized = mapOutsideDisplayMath(normalized, wrapBlankSeparatedAlignedPairs);
  normalized = mapOutsideDisplayMath(normalized, wrapBareAlignedRows);
  normalized = wrapBareLatexEnvironmentBlocks(normalized);
  normalized = mapOutsideDisplayMath(normalized, wrapBareDisplayMath);

  return normalized;
}

function mapOutsideDisplayMath(markdown: string, transform: (segment: string) => string) {
  const blocks: string[] = [];
  const placeholderPrefix = '@@DISPLAY_BLOCK_PRESERVE_';
  const masked = markdown.replace(/\$\$[\s\S]*?\$\$/g, (block) => {
    const index = blocks.push(block) - 1;
    return `${placeholderPrefix}${index}@@`;
  });

  const transformed = transform(masked);
  return transformed.replace(new RegExp(`${placeholderPrefix}(\\d+)@@`, 'g'), (_match, index: string) => blocks[Number(index)] ?? '');
}

function stripMarkdownCodeFence(markdown: string) {
  const trimmed = markdown.trim();
  const match = trimmed.match(/^```([A-Za-z0-9_-]+)?\n([\s\S]*?)\n```$/i);
  if (!match) {
    return markdown;
  }

  const language = (match[1] ?? '').toLowerCase();
  const body = match[2];
  if (!language || ['markdown', 'md', 'latex', 'tex', 'math'].includes(language) || /\\begin\{|[$\\]/.test(body)) {
    return body;
  }

  return markdown;
}

function wrapBareLatexEnvironmentBlocks(markdown: string) {
  const lines = markdown.split('\n');
  const nextLines: string[] = [];
  let index = 0;
  let inDisplayMath = false;

  while (index < lines.length) {
    const trimmed = lines[index].trim();

    if (trimmed === '$$') {
      inDisplayMath = !inDisplayMath;
      nextLines.push(lines[index]);
      index += 1;
      continue;
    }

    const envMatch = trimmed.match(
      /^\\begin\{(aligned|align\*?|equation\*?|gather\*?|multline\*?|cases|matrix|pmatrix|bmatrix|vmatrix|Vmatrix|smallmatrix)\}$/
    );

    if (!inDisplayMath && envMatch) {
      const envName = envMatch[1];
      const blockLines = [trimmed];
      index += 1;
      while (index < lines.length) {
        blockLines.push(lines[index]);
        if (lines[index].trim() === `\\end{${envName}}`) {
          index += 1;
          break;
        }
        index += 1;
      }
      nextLines.push('$$');
      nextLines.push(...blockLines);
      nextLines.push('$$');
      continue;
    }

    nextLines.push(lines[index]);
    index += 1;
  }

  return nextLines.join('\n');
}

function wrapBareDisplayMath(markdown: string) {
  const lines = markdown.split('\n');
  const nextLines: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      nextLines.push(line);
      continue;
    }

    const looksLikeStandaloneMath =
      !trimmed.startsWith('$$') &&
      !trimmed.startsWith('\\[') &&
      !trimmed.startsWith('#') &&
      !trimmed.startsWith('>') &&
      !trimmed.startsWith('- ') &&
      !trimmed.startsWith('* ') &&
      !/^\d+\.\s+/.test(trimmed) &&
      /^[\\A-Za-z0-9()[\]{}_^=+\-*/.,:;<>|~\s]+$/.test(trimmed) &&
      /\\[A-Za-z]+|[_^]|=/.test(trimmed) &&
      !/[가-힣]/.test(trimmed);

    if (looksLikeStandaloneMath) {
      nextLines.push('$$');
      nextLines.push(trimmed);
      nextLines.push('$$');
      continue;
    }

    nextLines.push(line);
  }

  return nextLines.join('\n');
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

function promoteTaggedInlineMath(markdown: string) {
  return markdown.replace(/\$([^$\n]*\\tag\{[^}]+\}[^$\n]*)\$/g, (_match, body: string) => `\n$$\n${body.trim()}\n$$\n`);
}

function wrapBareAlignedRows(markdown: string) {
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

function wrapBlankSeparatedAlignedPairs(markdown: string) {
  return markdown.replace(
    /(^|\n)([^\n가-힣]*?(?:^|[^\\])&[^\n]*\\\\)\n\s*\n([^\n가-힣]*?(?:^|[^\\])&[^\n]*)(?=\n|$)/g,
    (_match, prefix: string, first: string, second: string) => {
      return `${prefix}$$\n\\begin{aligned}\n${first.trim()}\n${second.trim()}\n\\end{aligned}\n$$`;
    }
  );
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

function isMarkdownStructuralLine(trimmed: string) {
  return (
    /^#{1,6}\s/.test(trimmed) ||
    /^>\s/.test(trimmed) ||
    /^[-*+]\s/.test(trimmed) ||
    /^\d+\.\s/.test(trimmed) ||
    /^\|/.test(trimmed) ||
    /^```/.test(trimmed)
  );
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
