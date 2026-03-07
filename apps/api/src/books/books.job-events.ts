import type { Prisma } from '@book2md/database';

import { formatErrorMessage } from './books.helpers';
import type { JobEventRow } from './books.types';

type RawJobEventRow = {
  createdAt: Date;
  type: string;
  payloadText: string | null;
};

export function sanitizeJsonRecord(record: Record<string, unknown>): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    output[key] = sanitizeJsonValue(value);
  }
  return output;
}

export function parseJobEventRowsSafe(
  rows: RawJobEventRow[],
  options: { jobId: string; warn: (message: string) => void }
): JobEventRow[] {
  const events: JobEventRow[] = [];

  for (const row of rows) {
    if (!row.payloadText) {
      events.push({ createdAt: row.createdAt, payload: null, type: row.type });
      continue;
    }

    try {
      events.push({
        createdAt: row.createdAt,
        payload: JSON.parse(row.payloadText) as Prisma.JsonValue,
        type: row.type
      });
    } catch (error) {
      options.warn(`Skipping malformed job event payload for ${options.jobId}/${row.type}: ${formatErrorMessage(error)}`);
    }
  }

  return events;
}

function sanitizeJsonValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return sanitizeJsonString(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonValue(item));
  }
  if (value && typeof value === 'object') {
    const next: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      next[key] = sanitizeJsonValue(nested);
    }
    return next;
  }
  return value;
}

function sanitizeJsonString(input: string): string {
  const strippedControls = input.replace(/\u0000/g, '').replace(/[\u0001-\u0008\u000B\u000C\u000E-\u001F]/g, '');
  let output = '';

  for (let index = 0; index < strippedControls.length; index += 1) {
    const code = strippedControls.charCodeAt(index);
    const char = strippedControls[index];

    if (code >= 0xd800 && code <= 0xdbff) {
      const nextCode = strippedControls.charCodeAt(index + 1);
      if (nextCode >= 0xdc00 && nextCode <= 0xdfff) {
        output += char + strippedControls[index + 1];
        index += 1;
      }
      continue;
    }

    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }

    output += char;
  }

  return output;
}
