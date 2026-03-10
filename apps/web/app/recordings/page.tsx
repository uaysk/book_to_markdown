'use client';

import { useEffect, useState } from 'react';
import { ChevronLeft, Clock3, Mic, Plus, Trash2 } from 'lucide-react';
import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  cn,
  toast
} from '@book2md/ui';
import { AppShell, SectionHeading } from '@/app/components/app-shell';
import { NavButton } from '@/app/components/nav-button';
import { getAccessToken, getUser } from '@/lib/auth';
import { useRouter } from 'next/navigation';

type User = { email: string; role: 'USER' | 'ADMIN' };

type RecordingSchedule = {
  id: string;
  title: string;
  startAt: string;
  endAt: string;
};

type ScheduleDraft = {
  title: string;
  startTime: string;
  endTime: string;
};

const HOURS = Array.from({ length: 24 }, (_, hour) => hour);

function startOfDay(date: Date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function addDays(date: Date, days: number) {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
}

function scheduleStorageKey(email: string) {
  return `book2md_recording_schedule_v1:${email}`;
}

function formatDateLabel(date: Date) {
  return new Intl.DateTimeFormat('ko-KR', {
    month: 'short',
    day: 'numeric',
    weekday: 'short'
  }).format(date);
}

function formatHourLabel(hour: number) {
  return `${String(hour).padStart(2, '0')}:00`;
}

function formatTimeRange(startAt: string, endAt: string) {
  const start = new Date(startAt);
  const end = new Date(endAt);
  return `${String(start.getHours()).padStart(2, '0')}:${String(start.getMinutes()).padStart(2, '0')} - ${String(end.getHours()).padStart(2, '0')}:${String(end.getMinutes()).padStart(2, '0')}`;
}

function toTimeValue(hour: number, minute: number) {
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function combineDateAndTime(day: Date, time: string) {
  const [hoursRaw, minutesRaw] = time.split(':');
  const hours = Number(hoursRaw);
  const minutes = Number(minutesRaw);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), hours, minutes, 0, 0);
}

function isSameDay(left: Date, right: Date) {
  return (
    left.getFullYear() === right.getFullYear() &&
    left.getMonth() === right.getMonth() &&
    left.getDate() === right.getDate()
  );
}

function overlapsHour(schedule: RecordingSchedule, day: Date, hour: number) {
  const slotStart = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, 0, 0, 0);
  const slotEnd = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour + 1, 0, 0, 0);
  const start = new Date(schedule.startAt);
  const end = new Date(schedule.endAt);
  return isSameDay(start, day) && start < slotEnd && end > slotStart;
}

function compareSchedules(left: RecordingSchedule, right: RecordingSchedule) {
  return new Date(left.startAt).getTime() - new Date(right.startAt).getTime();
}

export default function RecordingsPage() {
  const router = useRouter();
  const [user, setUser] = useState<User | null>(null);
  const [schedules, setSchedules] = useState<RecordingSchedule[]>([]);
  const [weekStart] = useState(() => startOfDay(new Date()));
  const [dialogOpen, setDialogOpen] = useState(false);
  const [selectedDay, setSelectedDay] = useState<Date | null>(null);
  const [selectedHour, setSelectedHour] = useState<number | null>(null);
  const [draft, setDraft] = useState<ScheduleDraft>({
    title: '녹음',
    startTime: '04:00',
    endTime: '05:00'
  });

  useEffect(() => {
    const token = getAccessToken();
    const currentUser = getUser<User>();

    if (!token || !currentUser) {
      router.push('/login');
      return;
    }

    setUser(currentUser);
  }, [router]);

  useEffect(() => {
    if (!user) {
      return;
    }

    const raw = localStorage.getItem(scheduleStorageKey(user.email));
    if (!raw) {
      setSchedules([]);
      return;
    }

    try {
      const parsed = JSON.parse(raw) as RecordingSchedule[];
      setSchedules(Array.isArray(parsed) ? parsed.sort(compareSchedules) : []);
    } catch {
      setSchedules([]);
    }
  }, [user]);

  useEffect(() => {
    if (!user) {
      return;
    }

    localStorage.setItem(scheduleStorageKey(user.email), JSON.stringify(schedules));
  }, [schedules, user]);

  if (!user) return null;

  const weekDays = Array.from({ length: 7 }, (_, index) => addDays(weekStart, index));
  const weeklySchedules = schedules
    .filter((schedule) => {
      const start = new Date(schedule.startAt).getTime();
      const rangeStart = weekStart.getTime();
      const rangeEnd = addDays(weekStart, 7).getTime();
      return start >= rangeStart && start < rangeEnd;
    })
    .sort(compareSchedules);

  function openCreateDialog(day: Date, hour: number) {
    const endHour = Math.min(hour + 1, 23);
    const endMinute = hour === 23 ? 59 : 0;
    setSelectedDay(day);
    setSelectedHour(hour);
    setDraft({
      title: '녹음',
      startTime: toTimeValue(hour, 0),
      endTime: toTimeValue(endHour, endMinute)
    });
    setDialogOpen(true);
  }

  function createSchedule() {
    if (!selectedDay || selectedHour === null) {
      return;
    }

    const start = combineDateAndTime(selectedDay, draft.startTime);
    const end = combineDateAndTime(selectedDay, draft.endTime);

    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
      toast.error('시작 시간과 종료 시간을 확인해 주세요.');
      return;
    }

    if (start >= end) {
      toast.error('종료 시간은 시작 시간보다 뒤여야 합니다.');
      return;
    }

    if (!isSameDay(start, selectedDay) || !isSameDay(end, selectedDay)) {
      toast.error('하루 안에서만 녹음 일정을 만들 수 있습니다.');
      return;
    }

    const nextSchedule: RecordingSchedule = {
      id: crypto.randomUUID(),
      title: draft.title.trim() || '녹음',
      startAt: start.toISOString(),
      endAt: end.toISOString()
    };

    setSchedules((prev) => [...prev, nextSchedule].sort(compareSchedules));
    setDialogOpen(false);
    toast.success('녹음 일정이 추가되었습니다.');
  }

  function removeSchedule(id: string) {
    setSchedules((prev) => prev.filter((schedule) => schedule.id !== id));
    toast.success('녹음 일정을 삭제했습니다.');
  }

  return (
    <AppShell>
      <Card className="border-white/10 bg-white/6 shadow-2xl shadow-black/20 backdrop-blur-xl">
        <CardHeader>
          <SectionHeading
            eyebrow="Recording"
            title="녹음"
            description="일주일 기준으로 24시간 녹음 일정을 배치할 수 있습니다. 시간 칸을 누르면 기본 1시간 일정이 열리고, 분 단위로 수정한 뒤 추가할 수 있습니다."
            actions={
              <NavButton href="/books" variant="secondary">
                <ChevronLeft className="mr-2 size-4" />
                홈으로
              </NavButton>
            }
          />
        </CardHeader>
      </Card>

      <Card className="border-white/10 bg-card/92 shadow-xl shadow-black/20">
        <CardHeader className="space-y-3">
          <CardTitle className="flex items-center gap-2">
            <Clock3 className="size-5" />
            주간 녹음 일정
          </CardTitle>
          <CardDescription>각 칸을 누르면 해당 날짜와 시간으로 새 녹음 일정을 만듭니다.</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="overflow-x-auto pb-2">
            <div className="min-w-[1160px]">
              <div
                className="grid gap-2"
                style={{ gridTemplateColumns: '88px repeat(7, minmax(140px, 1fr))' }}
              >
                <div className="rounded-2xl border border-white/8 bg-white/4 p-3 text-xs uppercase tracking-[0.22em] text-muted-foreground">
                  시간
                </div>
                {weekDays.map((day) => (
                  <div key={day.toISOString()} className="rounded-2xl border border-white/8 bg-white/4 p-3">
                    <p className="text-xs uppercase tracking-[0.18em] text-muted-foreground">Day</p>
                    <p className="mt-1 text-sm font-semibold text-foreground">{formatDateLabel(day)}</p>
                  </div>
                ))}

                {HOURS.map((hour) => (
                  <RecordingRow
                    key={hour}
                    hour={hour}
                    days={weekDays}
                    schedules={schedules}
                    onSelectSlot={openCreateDialog}
                  />
                ))}
              </div>
            </div>
          </div>
        </CardContent>
      </Card>

      <Card className="border-white/10 bg-card/92 shadow-xl shadow-black/20">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Mic className="size-5" />
            이번 주 녹음 일정
          </CardTitle>
          <CardDescription>추가한 일정은 현재 브라우저에 저장됩니다.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {weeklySchedules.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-white/10 bg-white/4 p-5 text-sm text-muted-foreground">
              아직 생성된 녹음 일정이 없습니다. 원하는 시간 칸을 눌러 추가해 보세요.
            </div>
          ) : (
            weeklySchedules.map((schedule) => (
              <div
                key={schedule.id}
                className="flex flex-col gap-3 rounded-2xl border border-white/10 bg-white/5 p-4 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="space-y-1">
                  <p className="text-sm font-semibold text-foreground">{schedule.title}</p>
                  <p className="text-sm text-muted-foreground">
                    {formatDateLabel(new Date(schedule.startAt))} · {formatTimeRange(schedule.startAt, schedule.endAt)}
                  </p>
                </div>
                <Button variant="secondary" onClick={() => removeSchedule(schedule.id)}>
                  <Trash2 className="mr-2 size-4" />
                  삭제
                </Button>
              </div>
            ))
          )}
        </CardContent>
      </Card>

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="border-white/10 bg-card/95 sm:max-w-md">
          <DialogHeader>
            <DialogTitle>녹음 일정 추가</DialogTitle>
            <DialogDescription>
              {selectedDay && selectedHour !== null
                ? `${formatDateLabel(selectedDay)} ${formatHourLabel(selectedHour)} 칸에서 시작한 일정입니다.`
                : '선택한 칸 기준으로 녹음 일정을 만듭니다.'}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="recording-title">일정 이름</Label>
              <Input
                id="recording-title"
                value={draft.title}
                onChange={(event) => setDraft((prev) => ({ ...prev, title: event.target.value }))}
                placeholder="예: 수학 문제 풀이 녹음"
              />
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="recording-start">시작</Label>
                <Input
                  id="recording-start"
                  type="time"
                  step={60}
                  value={draft.startTime}
                  onChange={(event) => setDraft((prev) => ({ ...prev, startTime: event.target.value }))}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="recording-end">종료</Label>
                <Input
                  id="recording-end"
                  type="time"
                  step={60}
                  value={draft.endTime}
                  onChange={(event) => setDraft((prev) => ({ ...prev, endTime: event.target.value }))}
                />
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setDialogOpen(false)}>
              닫기
            </Button>
            <Button onClick={createSchedule}>
              <Plus className="mr-2 size-4" />
              일정 추가
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </AppShell>
  );
}

function RecordingRow({
  hour,
  days,
  schedules,
  onSelectSlot
}: {
  hour: number;
  days: Date[];
  schedules: RecordingSchedule[];
  onSelectSlot: (day: Date, hour: number) => void;
}) {
  return (
    <>
      <div className="rounded-2xl border border-white/8 bg-white/4 p-3 text-sm font-medium text-foreground">
        {formatHourLabel(hour)}
      </div>
      {days.map((day) => {
        const slotSchedules = schedules.filter((schedule) => overlapsHour(schedule, day, hour));
        return (
          <button
            key={`${day.toISOString()}-${hour}`}
            type="button"
            onClick={() => onSelectSlot(day, hour)}
            className={cn(
              'min-h-[84px] rounded-2xl border p-3 text-left transition',
              slotSchedules.length > 0
                ? 'border-emerald-400/30 bg-emerald-500/10 hover:bg-emerald-500/15'
                : 'border-white/8 bg-white/4 hover:border-white/16 hover:bg-white/8'
            )}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs uppercase tracking-[0.18em] text-muted-foreground">slot</span>
              <Plus className="size-3.5 text-muted-foreground" />
            </div>
            <div className="mt-2 space-y-1.5">
              {slotSchedules.slice(0, 2).map((schedule) => (
                <div key={schedule.id} className="rounded-xl bg-black/15 px-2 py-1 text-[11px] leading-4 text-foreground">
                  <p className="truncate font-medium">{schedule.title}</p>
                  <p className="text-muted-foreground">{formatTimeRange(schedule.startAt, schedule.endAt)}</p>
                </div>
              ))}
              {slotSchedules.length > 2 ? (
                <p className="text-[11px] text-muted-foreground">+{slotSchedules.length - 2}개 더 있음</p>
              ) : null}
            </div>
          </button>
        );
      })}
    </>
  );
}
