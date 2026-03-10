'use client';

import { useEffect, useMemo, useState } from 'react';
import { Badge } from '@book2md/ui';
import { useSafeNavigate } from '@/app/components/nav-button';
import type { ConceptCloud } from './book-detail.types';

type ConceptCloud3DProps = {
  bookId: string;
  cloud: ConceptCloud;
};

export function ConceptCloud3D({ bookId, cloud }: ConceptCloud3DProps) {
  const nodes = cloud.graph.nodes;
  const links = cloud.graph.links;
  const [selectedId, setSelectedId] = useState<string | null>(nodes[0]?.id ?? null);
  const navigate = useSafeNavigate({ hardFallback: false });

  useEffect(() => {
    setSelectedId(nodes[0]?.id ?? null);
  }, [nodes]);

  const selectedNode = useMemo(
    () => nodes.find((node) => node.id === selectedId) ?? nodes[0] ?? null,
    [nodes, selectedId]
  );

  const relatedLinks = useMemo(() => {
    if (!selectedNode) {
      return [];
    }

    return links
      .filter((link) => link.source === selectedNode.id || link.target === selectedNode.id)
      .map((link) => ({
        ...link,
        targetNode: nodes.find((node) => node.id === (link.source === selectedNode.id ? link.target : link.source)) ?? null
      }))
      .filter((link) => !!link.targetNode)
      .sort((a, b) => b.weight - a.weight)
      .slice(0, 6);
  }, [links, nodes, selectedNode]);

  if (nodes.length === 0) {
    return (
      <div className="rounded-[2rem] border border-dashed border-white/10 bg-black/10 px-6 py-14 text-center text-sm text-muted-foreground">
        아직 시각화할 개념 노드가 없습니다.
      </div>
    );
  }

  return (
    <div className="grid gap-5 xl:grid-cols-[minmax(0,1.5fr)_minmax(280px,0.9fr)]">
      <div className="relative overflow-hidden rounded-[2rem] border border-white/10 bg-[radial-gradient(circle_at_top,_rgba(251,191,36,0.18),_transparent_30%),radial-gradient(circle_at_bottom,_rgba(59,130,246,0.18),_transparent_35%),linear-gradient(135deg,rgba(15,23,42,0.96),rgba(23,37,84,0.92))] p-5">
        <div className="pointer-events-none absolute inset-0 opacity-60">
          <div className="absolute left-1/2 top-1/2 h-[72%] w-[72%] -translate-x-1/2 -translate-y-1/2 rounded-full border border-white/10" />
          <div className="absolute left-1/2 top-1/2 h-[52%] w-[52%] -translate-x-1/2 -translate-y-1/2 rounded-full border border-white/8" />
        </div>
        <div className="relative h-[420px] overflow-hidden rounded-[1.6rem] [perspective:1200px]">
          <div className="concept-cloud-orb absolute inset-0 [transform-style:preserve-3d]">
            {nodes.map((node) => (
              <button
                key={node.id}
                type="button"
                onClick={() => setSelectedId(node.id)}
                className={`absolute left-1/2 top-1/2 max-w-[16rem] whitespace-nowrap rounded-full px-2 py-1 font-semibold tracking-tight transition duration-200 ${
                  node.id === selectedNode?.id ? 'ring-1 ring-white/40' : ''
                }`}
                style={{
                  transform: `translate3d(${node.x}px, ${node.y}px, ${node.z}px) translate(-50%, -50%)`,
                  color: node.color,
                  fontSize: `${node.size}px`,
                  opacity: 0.58 + node.intensity * 0.42,
                  textShadow: '0 0 18px rgba(15, 23, 42, 0.8), 0 0 28px rgba(15, 23, 42, 0.42)'
                }}
                aria-pressed={node.id === selectedNode?.id}
              >
                {node.label}
              </button>
            ))}
          </div>
        </div>
        <div className="mt-4 flex flex-wrap gap-2 text-xs text-slate-200/90">
          <Badge variant="secondary">{cloud.graph.summary.totalNodes}개 개념</Badge>
          <Badge variant="secondary">{cloud.graph.summary.totalLinks}개 연결</Badge>
          <Badge variant="secondary">{cloud.graph.summary.totalChunks}개 청크 분석</Badge>
          {cloud.generatedAt ? <Badge variant="secondary">{new Date(cloud.generatedAt).toLocaleString()}</Badge> : null}
        </div>
      </div>

      <div className="rounded-[2rem] border border-white/10 bg-white/5 p-5">
        {selectedNode ? (
          <div className="space-y-4">
            <div className="space-y-2">
              <p className="text-xs font-medium uppercase tracking-[0.22em] text-muted-foreground">Selected Concept</p>
              <p className="text-2xl font-semibold tracking-tight text-foreground">{selectedNode.label}</p>
              {selectedNode.summary ? <p className="text-sm leading-6 text-muted-foreground">{selectedNode.summary}</p> : null}
            </div>
            <div className="flex flex-wrap gap-2">
              <Badge variant="secondary">등장 {selectedNode.occurrences}회</Badge>
              <Badge variant="secondary">페이지 {selectedNode.pageCount}</Badge>
              <Badge variant="secondary">챕터 {selectedNode.chapterCount}</Badge>
            </div>
            {selectedNode.aliases.length > 0 ? (
              <div className="space-y-2">
                <p className="text-xs font-medium uppercase tracking-[0.22em] text-muted-foreground">Aliases</p>
                <div className="flex flex-wrap gap-2">
                  {selectedNode.aliases.map((alias) => (
                    <Badge key={`${selectedNode.id}-${alias}`} variant="secondary">
                      {alias}
                    </Badge>
                  ))}
                </div>
              </div>
            ) : null}
            <div className="space-y-2">
              <p className="text-xs font-medium uppercase tracking-[0.22em] text-muted-foreground">Chapter Coverage</p>
              <div className="space-y-2">
                {selectedNode.chapters.map((chapter) => (
                  <div key={`${selectedNode.id}-${chapter.chapterOrder}`} className="rounded-2xl border border-white/8 bg-black/10 px-3 py-2 text-sm text-foreground">
                    {chapter.chapterOrder}. {chapter.title}
                  </div>
                ))}
              </div>
            </div>
            {selectedNode.relatedPages.length > 0 ? (
              <div className="space-y-2">
                <p className="text-xs font-medium uppercase tracking-[0.22em] text-muted-foreground">Related Pages</p>
                <div className="space-y-2">
                  {selectedNode.relatedPages.map((page) => (
                    <button
                      key={`${selectedNode.id}-page-${page.pageOrder}`}
                      type="button"
                      onClick={() => navigate(`/books/${bookId}/chapters/${page.chapterOrder}?page=${page.pageOrder}`)}
                      className="flex w-full flex-col gap-1 rounded-2xl border border-white/8 bg-black/10 px-3 py-3 text-left transition hover:border-white/20 hover:bg-white/8"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-sm font-medium text-foreground">
                          p.{page.pageOrder} · {page.chapterTitle}
                        </span>
                        <span className="text-xs text-muted-foreground">{page.sourcePath}</span>
                      </div>
                      {page.snippet ? <p className="text-sm leading-6 text-muted-foreground">{page.snippet}</p> : null}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
            {relatedLinks.length > 0 ? (
              <div className="space-y-2">
                <p className="text-xs font-medium uppercase tracking-[0.22em] text-muted-foreground">Strong Links</p>
                <div className="space-y-2">
                  {relatedLinks.map((link) => (
                    <button
                      key={`${link.source}-${link.target}`}
                      type="button"
                      onClick={() => link.targetNode && setSelectedId(link.targetNode.id)}
                      className="flex w-full items-center justify-between rounded-2xl border border-white/8 bg-black/10 px-3 py-2 text-left transition hover:border-white/20 hover:bg-white/8"
                    >
                      <span className="min-w-0 truncate text-sm font-medium text-foreground">{link.targetNode?.label}</span>
                      <span className="ml-3 shrink-0 text-xs text-muted-foreground">연결 {link.weight.toFixed(2)}</span>
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      <style jsx>{`
        .concept-cloud-orb {
          animation: concept-cloud-spin 28s linear infinite;
        }

        .concept-cloud-orb:hover {
          animation-play-state: paused;
        }

        @keyframes concept-cloud-spin {
          0% {
            transform: rotateX(-16deg) rotateY(0deg);
          }
          100% {
            transform: rotateX(-16deg) rotateY(360deg);
          }
        }
      `}</style>
    </div>
  );
}
