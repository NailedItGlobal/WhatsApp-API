// cd supabase/functions && deno test agent-client/tools/slots_test.ts
import assert from "node:assert/strict";
import { pickSlots, readBusy } from "./slots.ts";

const DAY_START = Date.parse("2027-01-09T00:00:00+05:30"); // A Saturday
const at = (time: string) => Date.parse(`2027-01-09T${time}:00+05:30`);
const busy = (...ranges: [string, string][]) =>
  ranges.map(([start, end]) => ({ start: at(start), end: at(end) }));
const pick = (
  input: Partial<Parameters<typeof pickSlots>[0]>,
  taken = busy(),
  now = DAY_START - 86_400_000,
) =>
  pickSlots(
    {
      date: "2027-01-09",
      service: "softgel_art",
      hands: "both",
      removal: "none",
      ...input,
    },
    taken,
    DAY_START,
    now,
  ).slots.map((m) =>
    `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}`
  );

const ics = (...events: string[]) =>
  [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VTIMEZONE",
    "TZID:Asia/Kolkata",
    "BEGIN:STANDARD",
    "TZOFFSETFROM:+0530",
    "TZOFFSETTO:+0530",
    "TZNAME:IST",
    "DTSTART:19700101T000000",
    "END:STANDARD",
    "END:VTIMEZONE",
    ...events.flatMap((e) => ["BEGIN:VEVENT", ...e.split("|"), "END:VEVENT"]),
    "END:VCALENDAR",
  ].join("\r\n");
const hours = (text: string) =>
  readBusy(text, DAY_START).map((b) =>
    [b.start, b.end].map((t) => (t - DAY_START) / 3_600_000)
  );

Deno.test("an open day gets a morning, afternoon and evening slot", () => {
  assert.deepEqual(pick({}), ["10:30", "13:30", "17:00"]);
  assert.deepEqual(pick({ service: "gel_polish" }), [
    "10:30",
    "13:30",
    "19:00",
  ]);
});

Deno.test("a partly booked day gets two slots that do not overlap", () => {
  assert.deepEqual(pick({}, busy(["10:30", "13:00"])), ["13:00", "15:00"]);
  assert.deepEqual(pick({}, busy(["13:00", "15:30"])), ["10:30", "15:30"]);
});

Deno.test("long services do not start late, and all end by closing", () => {
  const morningGone = busy(["10:00", "18:30"]);
  assert.deepEqual(pick({}, morningGone), []);
  assert.deepEqual(pick({ service: "press_on" }, morningGone), [
    "18:30",
    "20:30",
  ]);
  // Two hours or more start by 7 pm.
  assert.deepEqual(
    pick({
      service: "gel_polish",
      removal: "gel_or_extensions",
      preferred_time: "19:30",
    }),
    ["18:30", "19:00"],
  );
});

Deno.test("a named time is offered if free, else the two nearest", () => {
  assert.deepEqual(pick({ preferred_time: "16:15" }), ["16:15"]);
  assert.deepEqual(
    pick({ preferred_time: "16:00" }, busy(["16:00", "17:00"])),
    ["17:00", "17:30"],
  );
});

Deno.test("today needs one hour of notice", () => {
  assert.equal(pick({}, busy(), at("12:10"))[0], "13:30");
});

Deno.test("reads UTC, local, all-day and ignored events", () => {
  assert.deepEqual(
    hours(ics(
      "UID:a|DTSTART:20270109T050000Z|DTEND:20270109T070000Z",
      "UID:b|DTSTART;TZID=Asia/Kolkata:20270109T150000|DTEND;TZID=Asia/Kolkata:20270109T160000",
      "UID:c|DTSTART;VALUE=DATE:20270109|DTEND;VALUE=DATE:20270110",
      "UID:d|DTSTART:20270109T050000Z|DTEND:20270109T060000Z|STATUS:CANCELLED",
      "UID:e|DTSTART;VALUE=DATE:20270109|DTEND;VALUE=DATE:20270110|TRANSP:TRANSPARENT",
      "UID:f|DTSTART:20270110T050000Z|DTEND:20270110T060000Z",
    )),
    [[10.5, 12.5], [15, 16], [0, 24]],
  );
});

Deno.test("reads repeating events, also moved and deleted ones", () => {
  const weekly = (uid: string, extra = "") =>
    `UID:${uid}|DTSTART;TZID=Asia/Kolkata:20261205T110000|DTEND;TZID=Asia/Kolkata:20261205T120000|RRULE:FREQ=WEEKLY${extra}`;
  assert.deepEqual(hours(ics(weekly("a"))), [[11, 12]]);
  assert.deepEqual(
    hours(ics(weekly("a", "|EXDATE;TZID=Asia/Kolkata:20270109T110000"))),
    [],
  );
  assert.deepEqual(
    hours(ics(
      weekly("a"),
      "UID:a|RECURRENCE-ID;TZID=Asia/Kolkata:20270109T110000|DTSTART;TZID=Asia/Kolkata:20270109T170000|DTEND;TZID=Asia/Kolkata:20270109T180000",
    )),
    [[17, 18]],
  );
});

Deno.test("an empty calendar is an error, not a free day", () => {
  assert.throws(() => readBusy(ics(), DAY_START));
});
