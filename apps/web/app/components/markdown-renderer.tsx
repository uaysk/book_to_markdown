'use client';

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

    const text = root.textContent ?? '';
    if (/\\begin\{|\\end\{|\\[A-Za-z]+/.test(text)) {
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

function normalizeMathMarkdown(markdown: string) {
  let normalized = markdown.replace(/\r\n/g, '\n');

  normalized = stripMarkdownCodeFence(normalized);
  normalized = promoteTaggedInlineMath(normalized);
  normalized = wrapBareAlignedRows(normalized);
  normalized = wrapBareLatexEnvironmentBlocks(normalized);
  normalized = wrapBareDisplayMath(normalized);

  return normalized;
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

function looksLikeAlignedRow(line: string) {
  if (!line || line.includes('$$') || /^\\begin\{/.test(line) || /^\\end\{/.test(line)) {
    return false;
  }

  if (!/^(?:&|=\s*&)/.test(line)) {
    return false;
  }

  return /\\[A-Za-z]+|[=(){}_^]/.test(line);
}
