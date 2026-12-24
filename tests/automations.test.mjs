import { test } from "node:test";
import assert from "node:assert/strict";
import { section } from "./extract.mjs";

const { formatLocalDue } = section("dates", ["formatLocalDue"]);
const { applyAutomations } = section("automations", ["applyAutomations"], { formatLocalDue, state: null });
const board = (...cards) => ({ lists: [{ id: "d", name: "DUE TODAY", cards: [] }, { id: "t", name: "To Do", cards }, { id: "x", name: "Done", cards: [] }] });
const card = (id, due, extra = {}) => ({ id, title: id, due, completed: false, ...extra });
const shape = (b) => b.lists.map((list) => list.cards.map((c) => c.id));

test("everything due today moves at the start of the day, overdue first", () => {
  const b = board(card("evening", "2026-12-24T19:00"), card("late", "2026-12-20T09:00"), card("allday", "2026-12-24T00:00"), card("tomorrow", "2026-12-25T00:00"), card("none", null));
  assert.ok(applyAutomations(b, new Date(2026, 11, 24, 0, 1)));
  assert.deepEqual(shape(b), [["late", "allday", "evening"], ["tomorrow", "none"], []]);
  assert.equal(applyAutomations(b, new Date(2026, 11, 24, 0, 2)), false, "second run changes nothing");
});
test("a card taken out of DUE TODAY by hand stays out until its date changes", () => {
  const b = board(card("a", "2026-12-24T19:00"));
  applyAutomations(b, new Date(2026, 11, 24, 8));
  b.lists[1].cards.push(b.lists[0].cards.pop());
  assert.equal(applyAutomations(b, new Date(2026, 11, 24, 9)), false);
  b.lists[1].cards[0].due = "2026-12-24T20:00";
  assert.ok(applyAutomations(b, new Date(2026, 11, 24, 9)));
});
test("weekly copy: one per week, same id everywhere, wall-clock time across clock changes", () => {
  const make = () => board(card("w", "2027-03-22T09:00", { recurrence: { weekday: 1, time: "09:00", seriesId: "s", listId: "t", spawned: false } }));
  const [one, two] = [make(), make()];
  const now = new Date(2027, 2, 22, 9, 1);
  applyAutomations(one, now); applyAutomations(two, now); applyAutomations(one, now);
  assert.deepEqual(one, two);
  assert.equal(one.lists[1].cards.length, 1);
  assert.equal(one.lists[1].cards[0].due, "2027-03-29T09:00");
});
test("monthly copy: short months use their last day, then the real day returns", () => {
  const b = board(card("m", "2027-01-31T09:00", { recurrence: { every: "month", day: 31, weekday: 0, time: "09:00", seriesId: "s", listId: "t", spawned: false } }));
  const dates = [];
  for (const now of [new Date(2027, 0, 31, 9, 1), new Date(2027, 1, 28, 9, 1), new Date(2027, 2, 31, 9, 1), new Date(2027, 11, 31, 9, 1)]) {
    applyAutomations(b, now);
    assert.equal(applyAutomations(b, now), false, "one copy only");
    dates.push(b.lists[1].cards.at(-1).due);
  }
  // The last step also shows that months missed while away are skipped, across a new year.
  assert.deepEqual(dates, ["2027-02-28T09:00", "2027-03-31T09:00", "2027-04-30T09:00", "2028-01-31T09:00"]);
});
