import { test } from "node:test";
import assert from "node:assert/strict";
import { section } from "./extract.mjs";

process.env.TZ = "Europe/London";
const { parseNaturalLanguageDate, getDuePillInfo, describeDue } = section("dates", ["parseNaturalLanguageDate", "getDuePillInfo", "describeDue"]);
const NOW = new Date(2026, 11, 24, 12, 0); // Thursday 24 December 2026, noon
const parse = (title, now = NOW) => { const { cleanTitle, dueISO } = parseNaturalLanguageDate(title, now); return [cleanTitle, dueISO]; };
const is = (title, clean, due, now) => assert.deepEqual(parse(title, now), [clean, due], title);

test("words that are not dates", () => {
  for (const title of ["I may need milk", "buy sun cream", "sat nav", "march with band", "read 1/2 of chapter", "march 10 miles", "may 2 people come", "the sun", "sit in the sun", "she sat", "open 24/7",
    "part 1/2", "add 1/2 cup sugar", "2 pages", "today's news", "april fools prank", "version 1.2/3", "https://x.com/2026/10/12", "31/2", "31 feb", "ratio 25:99", "I may", "room 101"]) {
    is(title, title, null);
  }
});
test("tomorrow and its short forms", () => {
  for (const word of ["tomorrow", "tmr", "tmrw", "Tomorrow"]) is(`gym ${word}`, "gym", "2026-12-25T00:00");
  is("gym today", "gym", "2026-12-24T00:00");
});
test("a time alone is its next occurrence", () => {
  is("gym 7pm", "gym", "2026-12-24T19:00");
  is("gym 7am", "gym", "2026-12-25T07:00");
  is("gym at 12:00", "gym", "2026-12-25T12:00");
  is("gym 12am", "gym", "2026-12-25T00:00");
  is("lunch 12pm", "lunch", "2026-12-24T12:00", new Date(2026, 11, 24, 9));
  is("gym 7am", "gym", "2027-01-01T07:00", new Date(2026, 11, 31, 23, 0));
});
test("weekdays", () => {
  is("standup fri 9:00", "standup", "2026-12-25T09:00");
  is("call mum on friday", "call mum", "2026-12-25T00:00");
  is("friday call", "call", "2026-12-25T00:00");
  is("thursday", "thursday", "2026-12-31T00:00");
  is("gym sat", "gym", "2026-12-26T00:00");
  is("sat 5pm gym", "gym", "2026-12-26T17:00");
  is("gym on sun", "gym", "2026-12-27T00:00");
});
test("next friday is Friday of next week, from any day", () => {
  is("call next friday", "call", "2027-01-01T00:00");
  is("call next friday", "call", "2027-01-01T00:00", new Date(2026, 11, 27, 9)); // Sunday
  is("call next friday", "call", "2027-01-08T00:00", new Date(2026, 11, 28, 9)); // Monday
  is("call next sunday", "call", "2027-01-03T00:00");
  is("plan next week", "plan", "2026-12-28T00:00");
  is("rent next month", "rent", "2027-01-01T00:00");
});
test("numbered dates", () => {
  is("catchup db lec 26/10 16:10", "catchup db lec", "2027-10-26T16:10");
  is("exam 26/12", "exam", "2026-12-26T00:00");
  is("exam 1/2/2028", "exam", "2028-02-01T00:00");
  is("due 1/2 essay", "essay", "2027-02-01T00:00");
  is("essay 1/2", "essay", "2027-02-01T00:00");
  is("exam 29/2", "exam", "2028-02-29T00:00");
  is("trip 25 Oct", "trip", "2027-10-25T00:00");
  is("trip Oct 25th 3pm", "trip", "2027-10-25T15:00");
  is("trip 5 may 2027", "trip", "2027-05-05T00:00");
  is("may 5 dentist", "dentist", "2027-05-05T00:00");
  is("holiday in march", "holiday", "2027-03-01T00:00");
  is("flights november", "flights", "2027-11-01T00:00");
});
test("clock changes and month ends keep the wall-clock time", () => {
  is("run tmr 9am", "run", "2027-03-28T09:00", new Date(2027, 2, 27, 20)); // Clocks go forward
  is("run tmr 9am", "run", "2026-10-25T09:00", new Date(2026, 9, 24, 20)); // Clocks go back
  is("run tmr", "run", "2027-02-01T00:00", new Date(2027, 0, 31, 20));
  is("run tmr", "run", "2028-02-29T00:00", new Date(2028, 1, 28, 20));
});
test("due labels", () => {
  const label = (due, extra = {}, now = NOW) => getDuePillInfo({ due, ...extra }, now).text;
  assert.equal(label("2026-12-20T09:00"), "Overdue, 20 Dec 09:00");
  assert.equal(label("2026-12-20T09:00", { completed: true }), "✓ 20 Dec 09:00");
  assert.equal(label("2026-12-24T09:00"), "Today 09:00");
  assert.equal(label("2026-12-31T00:00"), "31 Dec");
  for (const [now, due] of [[new Date(2027, 2, 27, 20), "2027-03-28T09:00"], [new Date(2027, 2, 28, 20), "2027-03-29T09:00"], [new Date(2026, 9, 25, 20), "2026-10-26T09:00"]]) assert.equal(label(due, {}, now), "Tomorrow 09:00");
  assert.equal(describeDue("2026-12-04T09:00"), "Fri 4 Dec 2026, 09:00");
  assert.equal(describeDue("2026-12-04T00:00"), "Fri 4 Dec 2026");
});
