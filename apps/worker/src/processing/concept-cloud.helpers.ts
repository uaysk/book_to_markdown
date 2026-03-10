export type ConceptCandidate = {
  name: string;
  summary: string;
  weight: number;
  aliases: string[];
  relations: Array<{
    target: string;
    weight: number;
  }>;
};

export type ConceptCloudNodePayload = {
  id: string;
  label: string;
  aliases: string[];
  summary: string;
  size: number;
  intensity: number;
  color: string;
  x: number;
  y: number;
  z: number;
  occurrences: number;
  chapterCount: number;
  pageCount: number;
  chapters: Array<{
    chapterOrder: number;
    title: string;
  }>;
  relatedPages: Array<{
    pageOrder: number;
    sourcePath: string;
    chapterOrder: number;
    chapterTitle: string;
    snippet: string;
  }>;
};

export type ConceptCloudLinkPayload = {
  source: string;
  target: string;
  weight: number;
  sharedChunks: number;
};

type CandidateOccurrence = {
  candidate: ConceptCandidate;
  chunkId: string;
  pageOrder: number;
  sourcePath: string;
  chapterId: string;
  chapterOrder: number;
  chapterTitle: string;
  snippet: string;
};

type ConceptCluster = {
  id: string;
  labels: Map<string, number>;
  aliases: Set<string>;
  summaries: Map<string, number>;
  occurrences: number;
  weight: number;
  chunkIds: Set<string>;
  pageOrders: Set<number>;
  chapters: Map<string, { chapterOrder: number; title: string }>;
  relatedPages: Map<number, { pageOrder: number; sourcePath: string; chapterOrder: number; chapterTitle: string; snippet: string; weight: number }>;
  relationWeights: Map<string, { weight: number; sharedChunks: Set<string> }>;
};

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

export function parseConceptCandidates(raw: string): ConceptCandidate[] {
  const parsed = parseJsonObject(raw);
  if (!parsed || !Array.isArray(parsed.concepts)) {
    return [];
  }

  const candidates: ConceptCandidate[] = [];
  for (const item of parsed.concepts) {
    if (!isRecord(item)) {
      continue;
    }

    const name = normalizeLabel(item.name);
    if (!name || name.length > 80) {
      continue;
    }

    const aliases = Array.isArray(item.aliases)
      ? item.aliases.map((alias) => normalizeLabel(alias)).filter(Boolean)
      : [];
    const relations = Array.isArray(item.relations)
      ? item.relations
          .map((relation) => {
            if (!isRecord(relation)) {
              return null;
            }
            const target = normalizeLabel(relation.target);
            if (!target || target === name) {
              return null;
            }
            return {
              target,
              weight: clampWeight(relation.weight, 0.35)
            };
          })
          .filter((relation): relation is { target: string; weight: number } => !!relation)
      : [];

    candidates.push({
      name,
      summary: normalizeSummary(item.summary),
      weight: clampWeight(item.weight, 0.65),
      aliases: dedupeStrings([name, ...aliases]).filter((alias) => alias !== name),
      relations
    });
  }

  return dedupeCandidates(candidates).slice(0, 8);
}

export function mergeConceptCandidates(
  occurrences: CandidateOccurrence[],
  embeddingsByLabel: Map<string, number[]>
) {
  const clusters: ConceptCluster[] = [];
  const labelToClusterId = new Map<string, string>();

  for (const occurrence of occurrences) {
    const aliasCandidates = dedupeStrings([occurrence.candidate.name, ...occurrence.candidate.aliases]);
    let cluster = clusters.find((entry) =>
      aliasCandidates.some((label) => {
        const existingId = labelToClusterId.get(normalizeKey(label));
        return existingId ? existingId === entry.id : false;
      })
    );

    if (!cluster) {
      const occurrenceEmbedding = embeddingsByLabel.get(normalizeKey(occurrence.candidate.name));
      cluster =
        clusters.find((entry) =>
          aliasCandidates.some((label) => {
            const labelEmbedding = embeddingsByLabel.get(normalizeKey(label)) ?? occurrenceEmbedding;
            const clusterLabel = pickPreferredLabel(entry.labels);
            const clusterEmbedding = embeddingsByLabel.get(normalizeKey(clusterLabel));
            if (!labelEmbedding || !clusterEmbedding) {
              return false;
            }
            return cosineSimilarity(labelEmbedding, clusterEmbedding) >= 0.9;
          })
        );
    }

    if (!cluster) {
      cluster = createEmptyCluster(`concept-${clusters.length + 1}`);
      clusters.push(cluster);
    }

    addOccurrenceToCluster(cluster, occurrence);
    for (const label of aliasCandidates) {
      labelToClusterId.set(normalizeKey(label), cluster.id);
    }
  }

  for (const occurrence of occurrences) {
    const sourceClusterId = labelToClusterId.get(normalizeKey(occurrence.candidate.name));
    if (!sourceClusterId) {
      continue;
    }
    const sourceCluster = clusters.find((entry) => entry.id === sourceClusterId);
    if (!sourceCluster) {
      continue;
    }

    const localTargets = new Set<string>();
    for (const relation of occurrence.candidate.relations) {
      const targetClusterId = labelToClusterId.get(normalizeKey(relation.target));
      if (!targetClusterId || targetClusterId === sourceClusterId || localTargets.has(targetClusterId)) {
        continue;
      }
      localTargets.add(targetClusterId);
      const relationState = sourceCluster.relationWeights.get(targetClusterId) ?? {
        weight: 0,
        sharedChunks: new Set<string>()
      };
      relationState.weight += relation.weight;
      relationState.sharedChunks.add(occurrence.chunkId);
      sourceCluster.relationWeights.set(targetClusterId, relationState);
    }
  }

  return clusters;
}

export function buildConceptGraph(clusters: ConceptCluster[], totalChunks: number) {
  const sortedClusters = [...clusters]
    .filter((cluster) => cluster.occurrences > 0)
    .sort((a, b) => {
      const weightDelta = b.weight - a.weight;
      if (Math.abs(weightDelta) > 0.001) {
        return weightDelta;
      }
      return pickPreferredLabel(a.labels).localeCompare(pickPreferredLabel(b.labels));
    })
    .slice(0, 36);

  const allowedIds = new Set(sortedClusters.map((cluster) => cluster.id));
  const linksMap = new Map<string, ConceptCloudLinkPayload>();

  for (const cluster of sortedClusters) {
    for (const [targetId, relation] of cluster.relationWeights) {
      if (!allowedIds.has(targetId)) {
        continue;
      }
      const pair = [cluster.id, targetId].sort().join('::');
      const current = linksMap.get(pair) ?? {
        source: [cluster.id, targetId].sort()[0],
        target: [cluster.id, targetId].sort()[1],
        weight: 0,
        sharedChunks: 0
      };
      current.weight += relation.weight;
      current.sharedChunks += relation.sharedChunks.size;
      linksMap.set(pair, current);
    }
  }

  const links = [...linksMap.values()]
    .map((link) => ({
      ...link,
      weight: Number(normalizeRange(link.weight, 0.5, 4.5).toFixed(3))
    }))
    .filter((link) => link.weight >= 0.2)
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 64);

  const degreeById = new Map<string, number>();
  for (const link of links) {
    degreeById.set(link.source, (degreeById.get(link.source) ?? 0) + link.weight);
    degreeById.set(link.target, (degreeById.get(link.target) ?? 0) + link.weight);
  }

  const rawScores = sortedClusters.map((cluster) => {
    const chapterCount = cluster.chapters.size;
    const pageCount = cluster.pageOrders.size;
    const linkScore = degreeById.get(cluster.id) ?? 0;
    const coverage = totalChunks > 0 ? cluster.chunkIds.size / totalChunks : 0;
    return (
      cluster.weight * 1.4 +
      cluster.occurrences * 0.9 +
      chapterCount * 1.1 +
      pageCount * 0.6 +
      linkScore * 0.75 +
      coverage * 4
    );
  });

  const minScore = rawScores.length > 0 ? Math.min(...rawScores) : 0;
  const maxScore = rawScores.length > 0 ? Math.max(...rawScores) : 1;

  const nodes = sortedClusters.map((cluster, index) => {
    const rawScore = rawScores[index] ?? 0;
    const intensity = normalizeRange(rawScore, minScore, maxScore);
    const radius = 145 + intensity * 55;
    const position = positionOnSphere(index, sortedClusters.length, radius);
    return {
      id: cluster.id,
      label: pickPreferredLabel(cluster.labels),
      aliases: [...cluster.aliases].filter((alias) => alias !== pickPreferredLabel(cluster.labels)).slice(0, 6),
      summary: pickPreferredSummary(cluster.summaries),
      size: Number((18 + intensity * 34).toFixed(2)),
      intensity: Number(intensity.toFixed(3)),
      color: pickColor(index, intensity),
      x: Number(position.x.toFixed(2)),
      y: Number(position.y.toFixed(2)),
      z: Number(position.z.toFixed(2)),
      occurrences: cluster.occurrences,
      chapterCount: cluster.chapters.size,
      pageCount: cluster.pageOrders.size,
      chapters: [...cluster.chapters.values()]
        .sort((a, b) => a.chapterOrder - b.chapterOrder)
        .slice(0, 4),
      relatedPages: [...cluster.relatedPages.values()]
        .sort((a, b) => b.weight - a.weight || a.pageOrder - b.pageOrder)
        .slice(0, 8)
        .map(({ weight: _weight, ...page }) => page)
    };
  });

  return {
    nodes,
    links,
    summary: {
      totalNodes: nodes.length,
      totalLinks: links.length,
      totalChunks
    }
  };
}

function createEmptyCluster(id: string): ConceptCluster {
  return {
    id,
    labels: new Map<string, number>(),
    aliases: new Set<string>(),
    summaries: new Map<string, number>(),
    occurrences: 0,
    weight: 0,
    chunkIds: new Set<string>(),
    pageOrders: new Set<number>(),
    chapters: new Map<string, { chapterOrder: number; title: string }>(),
    relatedPages: new Map<number, { pageOrder: number; sourcePath: string; chapterOrder: number; chapterTitle: string; snippet: string; weight: number }>(),
    relationWeights: new Map<string, { weight: number; sharedChunks: Set<string> }>()
  };
}

function addOccurrenceToCluster(cluster: ConceptCluster, occurrence: CandidateOccurrence) {
  const primaryLabel = occurrence.candidate.name;
  cluster.labels.set(primaryLabel, (cluster.labels.get(primaryLabel) ?? 0) + occurrence.candidate.weight);
  cluster.aliases.add(primaryLabel);
  for (const alias of occurrence.candidate.aliases) {
    cluster.aliases.add(alias);
  }
  if (occurrence.candidate.summary) {
    cluster.summaries.set(
      occurrence.candidate.summary,
      (cluster.summaries.get(occurrence.candidate.summary) ?? 0) + occurrence.candidate.weight
    );
  }
  cluster.occurrences += 1;
  cluster.weight += occurrence.candidate.weight;
  cluster.chunkIds.add(occurrence.chunkId);
  cluster.pageOrders.add(occurrence.pageOrder);
  cluster.chapters.set(occurrence.chapterId, {
    chapterOrder: occurrence.chapterOrder,
    title: occurrence.chapterTitle
  });
  const relatedPage = cluster.relatedPages.get(occurrence.pageOrder);
  if (!relatedPage || relatedPage.weight < occurrence.candidate.weight) {
    cluster.relatedPages.set(occurrence.pageOrder, {
      pageOrder: occurrence.pageOrder,
      sourcePath: occurrence.sourcePath,
      chapterOrder: occurrence.chapterOrder,
      chapterTitle: occurrence.chapterTitle,
      snippet: occurrence.snippet,
      weight: occurrence.candidate.weight
    });
  }
}

function dedupeCandidates(candidates: ConceptCandidate[]) {
  const seen = new Map<string, ConceptCandidate>();
  for (const candidate of candidates) {
    const key = normalizeKey(candidate.name);
    const current = seen.get(key);
    if (!current || candidate.weight > current.weight) {
      seen.set(key, candidate);
    }
  }
  return [...seen.values()];
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  const candidates = [trimmed];
  const codeFenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (codeFenceMatch?.[1]) {
    candidates.push(codeFenceMatch[1].trim());
  }
  const objectStart = trimmed.indexOf('{');
  const objectEnd = trimmed.lastIndexOf('}');
  if (objectStart >= 0 && objectEnd > objectStart) {
    candidates.push(trimmed.slice(objectStart, objectEnd + 1));
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (isRecord(parsed)) {
        return parsed;
      }
    } catch {
      continue;
    }
  }

  return null;
}

function normalizeLabel(value: unknown) {
  if (typeof value !== 'string') {
    return '';
  }

  return value
    .replace(/\s+/g, ' ')
    .replace(/^[\-*•\d.\s]+/, '')
    .trim()
    .slice(0, 80);
}

function normalizeSummary(value: unknown) {
  if (typeof value !== 'string') {
    return '';
  }

  return value.replace(/\s+/g, ' ').trim().slice(0, 180);
}

export function buildSnippet(content: string, keyword: string) {
  const normalized = content.replace(/\s+/g, ' ').trim();
  if (!normalized) {
    return '';
  }

  const lowerContent = normalized.toLocaleLowerCase();
  const lowerKeyword = keyword.toLocaleLowerCase();
  const index = lowerContent.indexOf(lowerKeyword);
  if (index < 0) {
    return normalized.slice(0, 180);
  }

  const start = Math.max(0, index - 70);
  const end = Math.min(normalized.length, index + keyword.length + 90);
  const prefix = start > 0 ? '...' : '';
  const suffix = end < normalized.length ? '...' : '';
  return `${prefix}${normalized.slice(start, end)}${suffix}`;
}

function normalizeKey(value: string) {
  return value.trim().toLocaleLowerCase();
}

function clampWeight(value: unknown, fallback: number) {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  return Math.min(1, Math.max(0.1, parsed));
}

function dedupeStrings(values: string[]) {
  return [...new Set(values.filter(Boolean))];
}

function pickPreferredLabel(labels: Map<string, number>) {
  return [...labels.entries()].sort((a, b) => {
    const weightDelta = b[1] - a[1];
    if (Math.abs(weightDelta) > 0.001) {
      return weightDelta;
    }
    return a[0].length - b[0].length;
  })[0]?.[0] ?? '개념';
}

function pickPreferredSummary(summaries: Map<string, number>) {
  return [...summaries.entries()].sort((a, b) => {
    const weightDelta = b[1] - a[1];
    if (Math.abs(weightDelta) > 0.001) {
      return weightDelta;
    }
    return b[0].length - a[0].length;
  })[0]?.[0] ?? '';
}

function normalizeRange(value: number, min: number, max: number) {
  if (!Number.isFinite(value) || !Number.isFinite(min) || !Number.isFinite(max) || max <= min) {
    return 0.5;
  }
  return Math.min(1, Math.max(0, (value - min) / (max - min)));
}

function positionOnSphere(index: number, total: number, radius: number) {
  if (total <= 1) {
    return { x: 0, y: 0, z: radius };
  }

  const y = 1 - (index / (total - 1)) * 2;
  const radial = Math.sqrt(1 - y * y);
  const theta = GOLDEN_ANGLE * index;

  return {
    x: Math.cos(theta) * radial * radius,
    y: y * radius,
    z: Math.sin(theta) * radial * radius
  };
}

function pickColor(index: number, intensity: number) {
  const hue = (index * 37 + Math.round(intensity * 120)) % 360;
  const saturation = 68 + Math.round(intensity * 18);
  const lightness = 58 + Math.round(intensity * 12);
  return `hsl(${hue} ${saturation}% ${lightness}%)`;
}

function cosineSimilarity(a: number[], b: number[]) {
  if (a.length === 0 || b.length === 0 || a.length !== b.length) {
    return -1;
  }

  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < a.length; index += 1) {
    dot += a[index] * b[index];
    normA += a[index] * a[index];
    normB += b[index] * b[index];
  }

  if (normA === 0 || normB === 0) {
    return -1;
  }

  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
