import { Badge } from '@book2md/ui';

const STATUS_CLASS: Record<string, string> = {
  COMPLETED: 'bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/15',
  PARTIAL_SUCCESS: 'bg-amber-500/15 text-amber-200 hover:bg-amber-500/15',
  FAILED: 'bg-rose-500/15 text-rose-200 hover:bg-rose-500/15',
  PROCESSING: 'bg-sky-500/15 text-sky-200 hover:bg-sky-500/15',
  PENDING: 'bg-zinc-500/15 text-zinc-200 hover:bg-zinc-500/15',
  PAUSED: 'bg-orange-500/15 text-orange-200 hover:bg-orange-500/15',
  PAUSE_REQUESTED: 'bg-orange-500/15 text-orange-200 hover:bg-orange-500/15',
  HALT_REQUESTED: 'bg-orange-500/15 text-orange-200 hover:bg-orange-500/15',
  CANCELED: 'bg-zinc-500/15 text-zinc-300 hover:bg-zinc-500/15',
  CANCEL_REQUESTED: 'bg-zinc-500/15 text-zinc-300 hover:bg-zinc-500/15',
  RESTARTING: 'bg-violet-500/15 text-violet-200 hover:bg-violet-500/15',
  DELETING: 'bg-rose-500/15 text-rose-200 hover:bg-rose-500/15',
  RUNNING: 'bg-sky-500/15 text-sky-200 hover:bg-sky-500/15',
  IDLE: 'bg-zinc-500/15 text-zinc-200 hover:bg-zinc-500/15',
  READY: 'bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/15',
  OCR_MISSING: 'bg-amber-500/15 text-amber-200 hover:bg-amber-500/15'
};

export function StatusBadge({ status }: { status: string }) {
  return <Badge className={STATUS_CLASS[status] ?? 'bg-zinc-500/15 text-zinc-100 hover:bg-zinc-500/15'}>{status}</Badge>;
}
