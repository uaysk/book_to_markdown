import type { ReactNode } from 'react';

import { Progress } from '@book2md/ui';

export function ProgressRow({
  label,
  value,
  meta,
  trailing
}: {
  label: string;
  value: number;
  meta?: string;
  trailing?: ReactNode;
}) {
  const safeValue = Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0));

  return (
    <div aria-label={label} className="space-y-2 rounded-2xl border border-white/8 bg-white/4 p-4">
      <div className="flex items-center justify-between gap-3 text-sm">
        <span className="font-medium text-foreground">{label}</span>
        <div className="flex items-center gap-2">
          {trailing}
          <span className="text-muted-foreground">{safeValue}%</span>
        </div>
      </div>
      <Progress value={safeValue} className="h-2 bg-white/8" />
      {meta ? <p className="text-xs text-muted-foreground">{meta}</p> : null}
    </div>
  );
}
