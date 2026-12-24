import { test } from "node:test";
import assert from "node:assert/strict";
import { section } from "./extract.mjs";

const { mergeBoard, boardContent, isSame, clone } = section("sync-core", ["mergeBoard", "boardContent", "isSame", "clone"]);
const card = (id, extra = {}) => ({ id, title: id, description: "", due: null, completed: false, checklist: [], links: [], coverImage: null, ...extra });
const board = (lists, extra = {}) => boardContent({ name: "B", background: "", lists: Object.entries(lists).map(([id, cards]) => ({ id, name: id, cards: cards.map((c) => (typeof c === "string" ? card(c) : c)) })), ...extra });
const shape = (b) => Object.fromEntries(b.lists.map((l) => [l.id, l.cards.map((c) => c.id)]));
const base = board({ todo: ["a", "b", "c"], done: [] });
const edit = (b, id, change) => { const copy = clone(b); Object.assign(copy.lists.flatMap((l) => l.cards).find((c) => c.id === id), change); return copy; };
const find = (b, id) => b.lists.flatMap((l) => l.cards).find((c) => c.id === id);
const merge = (l, r, from = base) => mergeBoard(from, l, r).board;

test("key order does not count as a change", () => assert.ok(isSame({ a: 1, b: [{ x: 1, y: 2 }] }, { b: [{ y: 2, x: 1 }], a: 1 })));
test("stale tab keeps newer cards", () => {
  assert.deepEqual(shape(merge(board({ todo: ["a", "b", "c", "mine"], done: [] }), board({ todo: ["a", "b", "c", "x", "y"], done: [] }))), { todo: ["a", "b", "c", "mine", "x", "y"], done: [] });
});
test("edits to different fields of one card both survive", () => {
  const merged = merge(edit(base, "a", { title: "new" }), edit(base, "a", { due: "2026-12-25T09:00" }));
  assert.equal(find(merged, "a").title, "new");
  assert.equal(find(merged, "a").due, "2026-12-25T09:00");
});
test("delete wins over an untouched card, wherever it moved", () => {
  assert.deepEqual(shape(merge(board({ todo: ["b", "c"], done: [] }), board({ todo: ["b", "c"], done: ["a"] }))), { todo: ["b", "c"], done: [] });
});
test("an edit beats a delete, in both directions", () => {
  const without = board({ todo: ["b", "c"], done: [] });
  assert.ok(find(merge(without, edit(base, "a", { title: "edited" })), "a"));
  assert.ok(find(merge(edit(base, "a", { title: "edited" }), without), "a"));
});
test("automation bookkeeping does not bring back a deleted card", () => {
  const moved = board({ todo: ["b", "c"], done: [], today: [card("a", { _previousListId: "todo", _movedForDue: "x" })] });
  assert.equal(find(merge(moved, board({ todo: ["b", "c"], done: [] })), "a"), undefined);
});
test("move and edit combine; two moves pick one place", () => {
  const moved = board({ todo: ["b", "c"], done: ["a"] });
  const merged = merge(moved, edit(base, "a", { title: "t" }));
  assert.deepEqual(shape(merged), { todo: ["b", "c"], done: ["a"] });
  assert.equal(find(merged, "a").title, "t");
  const three = board({ todo: ["a"], x: [], y: [] });
  assert.deepEqual(shape(merge(board({ todo: [], x: ["a"], y: [] }), board({ todo: [], x: [], y: ["a"] }), three)), { todo: [], x: ["a"], y: [] });
});
test("completed elsewhere beats an automatic move here", () => {
  const merged = merge(board({ todo: ["b", "c"], done: [], today: ["a"] }), board({ todo: ["b", "c"], done: [card("a", { completed: true })] }));
  assert.deepEqual(shape(merged).done, ["a"]);
});
test("reordering here keeps cards added there", () => {
  assert.deepEqual(shape(merge(board({ todo: ["c", "a", "b"], done: [] }), board({ todo: ["a", "x", "b", "c"], done: [] }))).todo, ["c", "a", "x", "b"]);
});
test("deleted list: untouched cards go, new and edited ones stay", () => {
  const gone = board({ done: [] });
  assert.deepEqual(shape(merge(gone, base)), { done: [] });
  assert.deepEqual(shape(merge(gone, board({ todo: ["a", "b", "c", "new"], done: [] }))), { todo: ["new"], done: [] });
  assert.deepEqual(shape(merge(gone, board({ todo: ["b", "c"], done: ["a"] }))), { done: ["a"] });
  assert.deepEqual(shape(merge(board({ todo: ["a", "b", "c", "new"], done: [] }), gone)), { todo: ["new"], done: [] });
});
test("list order, names and background merge", () => {
  const renamed = clone(base); renamed.lists[0].name = "Renamed";
  const other = clone(base); other.lists.reverse(); other.background = "bg";
  const merged = merge(renamed, other);
  assert.deepEqual(merged.lists.map((l) => l.name), ["done", "Renamed"]);
  assert.equal(merged.background, "bg");
});
test("old checklist items without ids merge item by item", () => {
  const from = board({ todo: [card("a", { checklist: [{ text: "1", done: false }, { text: "2", done: false }, { text: "3", done: false }] })] });
  const l = clone(from); l.lists[0].cards[0].checklist[0].done = true; l.lists[0].cards[0].checklist.push({ id: "n1", text: "4", done: false });
  const r = clone(from); r.lists[0].cards[0].checklist.splice(1, 1); r.lists[0].cards[0].checklist[1].done = true;
  assert.deepEqual(find(merge(l, r, from), "a").checklist.map((i) => [i.text, i.done]), [["1", true], ["3", true], ["4", false]]);
});
test("links added on both sides survive, removals apply", () => {
  const from = board({ todo: [card("a", { links: ["1", "2"] })] });
  assert.deepEqual(find(merge(edit(from, "a", { links: ["1", "2", "3"] }), edit(from, "a", { links: ["2", "4"] }), from), "a").links.sort(), ["2", "3", "4"]);
});
test("two rewrites of the same text are both kept", () => {
  const merged = merge(edit(base, "a", { description: "mine", title: "T1" }), edit(base, "a", { description: "theirs", title: "T2" }));
  for (const text of ["mine", "theirs", "T2"]) assert.match(find(merged, "a").description, new RegExp(text));
  assert.equal(find(merged, "a").title, "T1");
});
test("replaying a change that was already saved adds nothing", () => {
  const l = edit(board({ todo: ["a", "b", "c", "new"], done: [] }), "a", { description: "text", completed: true });
  assert.ok(isSame(merge(l, l), l));
});
test("stopping a weekly repeat beats another device creating the next copy", () => {
  const rec = { weekday: 1, time: "09:00", seriesId: "s", listId: "todo", spawned: false };
  const from = board({ todo: [card("a", { due: "2026-12-21T09:00", recurrence: rec })] });
  const spawned = edit(from, "a", { recurrence: { ...rec, spawned: true } });
  const stopped = clone(from); delete stopped.lists[0].cards[0].recurrence;
  assert.equal(find(merge(spawned, stopped, from), "a").recurrence, undefined);
  assert.equal(find(merge(stopped, spawned, from), "a").recurrence, undefined);
  assert.equal(find(merge(spawned, from, from), "a").recurrence.spawned, true);
});
test("random concurrent edits: no added card is lost, none is duplicated", () => {
  let seed = 7; const rnd = (n) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  for (let round = 0; round < 500; round++) {
    const from = board({ l1: ["a", "b", "c"], l2: ["d", "e"], l3: [] });
    const added = [];
    const mutate = (who) => {
      const copy = clone(from);
      for (let i = 0; i < 5; i++) {
        if (!copy.lists.length) break;
        const list = copy.lists[rnd(copy.lists.length)];
        const op = rnd(6);
        if (op === 0) { const id = `${who}${round}-${i}`; list.cards.splice(rnd(list.cards.length + 1), 0, card(id)); added.push(id); }
        else if (op === 1 && list.cards.length) { const [c] = list.cards.splice(rnd(list.cards.length), 1); const at = added.indexOf(c.id); if (at !== -1) added.splice(at, 1); }
        else if (op === 2 && list.cards.length) { const [c] = list.cards.splice(rnd(list.cards.length), 1); copy.lists[rnd(copy.lists.length)].cards.push(c); }
        else if (op === 3 && list.cards.length) list.cards[rnd(list.cards.length)].title = `${who}-title`;
        else if (op === 4) copy.lists.push(copy.lists.shift());
        else if (op === 5 && rnd(4) === 0) { list.cards.forEach((c) => { const at = added.indexOf(c.id); if (at !== -1) added.splice(at, 1); }); copy.lists.splice(copy.lists.indexOf(list), 1); }
      }
      return copy;
    };
    const merged = merge(mutate("L"), mutate("R"), from);
    const all = merged.lists.flatMap((l) => l.cards.map((c) => c.id));
    assert.equal(new Set(all).size, all.length);
    for (const id of added) assert.ok(all.includes(id), `lost ${id} in round ${round}`);
  }
});
