import ICAL from "ical.js";
import { z } from "zod";
import type { ToolDefinition } from "./base.ts";

/**
 * Suggests 2 or 3 free appointment times for Nailed It Global.
 *
 * Reads the calendar that Salonist syncs its bookings to, through its secret
 * iCal address (BOOKING_CALENDAR_ICS_URL). It never writes: the team books.
 *
 * ponytail: one salon, one table, rules in code. Every event counts as busy,
 * also those of the second table. Filter here once we know how they look.
 */

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const INDIA = 330 * MINUTE; // UTC+5:30, no daylight saving

// Minutes after midnight, India time.
const FIRST_START = 10 * 60 + 30;
const CLOSING = 22 * 60;
const LATEST_LONG = 19 * 60; // Two hours or more
const STEP = 30;
const NOTICE = 60; // Leaves time to pay the booking fee today
const MIN_GAP = 120; // Between two suggested times

// Longest usual duration in minutes, and the latest start.
const LATE = 20 * 60 + 30;
const EARLY = 18 * 60;
const SERVICES = {
  gel_polish: { one: 45, both: 90, latest: LATE },
  nail_art: { one: 90, both: 150, latest: EARLY },
  softgel: { one: 60, both: 120, latest: EARLY },
  softgel_art: { one: 90, both: 150, latest: EARLY },
  polygel_or_hardgel: { one: 90, both: 150, latest: EARLY },
  polygel_or_hardgel_art: { one: 90, both: 180, latest: EARLY },
  removal_only: { one: 30, both: 45, latest: LATE },
  hard_removal_only: { one: 45, both: 60, latest: LATE },
  press_on: { one: 15, both: 30, latest: LATE },
  dry_manicure: { one: 15, both: 30, latest: LATE },
};
const REMOVAL = {
  none: { one: 0, both: 0 },
  gel_or_extensions: { one: 30, both: 45 },
  sns_or_hardgel: { one: 45, both: 60 },
};

type Busy = { start: number; end: number };

const SlotsInputSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe(
    "Day in India, as YYYY-MM-DD.",
  ),
  service: z.enum(
    Object.keys(SERVICES) as [
      keyof typeof SERVICES,
      ...(keyof typeof SERVICES)[],
    ],
  ).describe(
    "nail_art: any art on two or more fingers, French or special gels on natural nails. softgel_art: the same on softgel or temporary extensions. softgel: also temporary extensions without art. removal_only and hard_removal_only (SNS, hardgel): nothing else is done.",
  ),
  hands: z.enum(["one", "both"]),
  removal: z.enum(
    Object.keys(REMOVAL) as [
      keyof typeof REMOVAL,
      ...(keyof typeof REMOVAL)[],
    ],
  ).describe(
    "Old product to remove before the service. none for the removal_only services.",
  ),
  preferred_time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).nullish()
    .describe("Only if the customer named a time: 24-hour HH:MM, India time."),
});

const SlotsOutputSchema = z.object({
  day: z.string(),
  slots: z.array(z.string()),
  note: z.string(),
});

export function readBusy(ics: string, dayStart: number): Busy[] {
  const calendar = new ICAL.Component(ICAL.parse(ics));
  for (const zone of calendar.getAllSubcomponents("vtimezone")) {
    ICAL.TimezoneService.register(zone);
  }

  // All-day events have no time zone: they mean the day in India.
  const toMs = (time: ICAL.Time) =>
    time.isDate
      ? Date.UTC(time.year, time.month - 1, time.day) - INDIA
      : +time.toJSDate();

  const components = calendar.getAllSubcomponents("vevent");
  // A salon without a single booking means that the sync is broken.
  if (!components.length) throw new Error("The booking calendar is empty.");

  const dayEnd = dayStart + DAY;
  const busy: Busy[] = [];
  const add = (event: ICAL.Event, start: ICAL.Time, end: ICAL.Time) => {
    const free = event.component.getFirstPropertyValue("transp") ===
        "TRANSPARENT" ||
      event.component.getFirstPropertyValue("status") === "CANCELLED";
    const slot = { start: toMs(start), end: toMs(end) };
    if (!free && slot.start < dayEnd && slot.end > dayStart) busy.push(slot);
  };

  // Changed occurrences of a repeating event are listed as their own events.
  const events = components.map((c) => new ICAL.Event(c));
  const changed = new Set(
    events.filter((e) => e.isRecurrenceException())
      .map((e) => `${e.uid} ${toMs(e.recurrenceId)}`),
  );

  for (const event of events) {
    if (!event.isRecurring()) {
      add(event, event.startDate, event.endDate);
      continue;
    }
    const iterator = event.iterator();
    for (
      let start = iterator.next();
      start && toMs(start) < dayEnd;
      start = iterator.next()
    ) {
      if (changed.has(`${event.uid} ${toMs(start)}`)) continue;
      const end = start.clone();
      end.addDuration(event.duration);
      add(event, start, end);
    }
  }

  return busy;
}

export function pickSlots(
  input: z.infer<typeof SlotsInputSchema>,
  busy: Busy[],
  dayStart: number,
  now: number,
): { slots: number[]; exact: boolean } {
  const service = SERVICES[input.service];
  const duration = service[input.hands] + REMOVAL[input.removal][input.hands];
  const latest = Math.min(
    service.latest,
    duration >= 120 ? LATEST_LONG : CLOSING,
    CLOSING - duration,
  );

  const isFree = (minutes: number) => {
    const start = dayStart + minutes * MINUTE;
    const end = start + duration * MINUTE;
    return minutes >= FIRST_START && minutes <= latest &&
      start >= now + NOTICE * MINUTE &&
      !busy.some((b) => b.start < end && b.end > start);
  };

  const free: number[] = [];
  for (let m = FIRST_START; m <= latest; m += STEP) {
    if (isFree(m)) free.push(m);
  }
  // Nearest first; the earlier one when two are equally near.
  const nearest = (target: number, from: number[]) =>
    from.toSorted((a, b) =>
      Math.abs(a - target) - Math.abs(b - target) || a - b
    );

  if (input.preferred_time) {
    const [h, m] = input.preferred_time.split(":").map(Number);
    const wanted = h * 60 + m;
    if (isFree(wanted)) return { slots: [wanted], exact: true };
    return {
      slots: nearest(wanted, free).slice(0, 2).toSorted((a, b) => a - b),
      exact: false,
    };
  }

  // Morning, early afternoon, evening. Simple services take the late one.
  const targets = [
    FIRST_START,
    13 * 60 + 30,
    service.latest === LATE ? 19 * 60 : 17 * 60,
  ];
  const slots: number[] = [];
  for (const target of targets) {
    const next = nearest(
      target,
      free.filter((m) => slots.every((s) => Math.abs(s - m) >= MIN_GAP)),
    )[0];
    if (next !== undefined) slots.push(next);
  }
  // A full choice on an open day, two on a day that already has bookings.
  return {
    slots: slots.slice(0, busy.length ? 2 : 3).toSorted((a, b) => a - b),
    exact: false,
  };
}

const formatTime = (minutes: number) => {
  const h = Math.floor(minutes / 60);
  return `${h % 12 || 12}:${String(minutes % 60).padStart(2, "0")} ${
    h < 12 ? "am" : "pm"
  }`;
};

async function fetchCalendar(): Promise<string> {
  const url = Deno.env.get("BOOKING_CALENDAR_ICS_URL");
  if (!url) throw new Error("The booking calendar is not connected.");
  // The address is a secret, and tool errors are saved in the chat.
  const ics = await fetch(url, {
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  }).then((r) => r.ok ? r.text() : "").catch(() => "");
  if (!ics.startsWith("BEGIN:VCALENDAR")) {
    throw new Error("The booking calendar could not be read.");
  }
  return ics;
}

export async function slotsToolImplementation(
  input: z.infer<typeof SlotsInputSchema>,
): Promise<z.infer<typeof SlotsOutputSchema>> {
  const midnight = Date.parse(`${input.date}T00:00:00Z`);
  if (
    Number.isNaN(midnight) ||
    new Date(midnight).toISOString().slice(0, 10) !== input.date
  ) {
    throw new Error("This date does not exist. Ask the customer for the day.");
  }
  const dayStart = midnight - INDIA;
  const now = Date.now();
  const day = new Date(midnight).toLocaleDateString("en-GB", {
    weekday: "long",
    day: "numeric",
    month: "long",
    timeZone: "UTC",
  });
  if (dayStart + DAY <= now) {
    return { day, slots: [], note: "This day is over. Ask for another day." };
  }

  const busy = readBusy(await fetchCalendar(), dayStart);
  const { slots, exact } = pickSlots(input, busy, dayStart, now);

  return {
    day,
    slots: slots.map(formatTime),
    note: exact
      ? "The time the customer asked for looks free. The team still confirms it."
      : slots.length
      ? "Offer exactly these times and ask which one suits. Do not say that other times are full. The team still confirms the slot."
      : "Nothing suitable found. Do not say the day is full: the team may still fit the customer in. Hand over to the team.",
  };
}

export const SlotsTool: ToolDefinition<
  typeof SlotsInputSchema,
  typeof SlotsOutputSchema
> = {
  provider: "local",
  type: "function",
  name: "find_slots",
  description:
    "Checks the salon's booking calendar for one day and returns the times to offer. Use it only when you know the exact service, one hand or both, and the day. Never offer a time that did not come from this tool.",
  inputSchema: z.toJSONSchema(SlotsInputSchema),
  outputSchema: z.toJSONSchema(SlotsOutputSchema),
  implementation: slotsToolImplementation,
};
