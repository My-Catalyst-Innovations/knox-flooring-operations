import { easternBusinessDate, isActiveJob } from "@workspace/domain";

/** One next confirmed installation start per active job, by Eastern calendar day. */
export function upcomingInstallationDays(
  jobs: readonly { id: string; status: string }[],
  bookings: readonly { jobId: string; status: string; startAt: string; endAt: string }[],
  now = new Date(),
) {
  const today = easternBusinessDate(now);
  const days = Array.from({ length: 7 }, (_, offset) => {
    const date = new Date(`${today}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + offset);
    return { date: date.toISOString().slice(0, 10), name: date.toLocaleDateString("en-US", { timeZone: "UTC", weekday: "short" }), value: 0 };
  });
  const active = new Set(jobs.filter(isActiveJob).map(job => job.id));
  const counted = new Set<string>();
  const ordered = [...bookings].sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt));
  for (const booking of ordered) {
    if (booking.status !== "Confirmed" || !active.has(booking.jobId) || counted.has(booking.jobId)) continue;
    if (!(Date.parse(booking.endAt) > Date.parse(booking.startAt)) || Date.parse(booking.endAt) <= now.getTime()) continue;
    const day = days.find(day => day.date === easternBusinessDate(new Date(booking.startAt)));
    if (day) { day.value++; counted.add(booking.jobId); }
  }
  return days;
}
