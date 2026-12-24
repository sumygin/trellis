// Runs the real SQL in an in-memory Postgres. Never connects to Supabase.
// auth and storage are small stand-ins for the parts Supabase provides.
import { test, describe, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const migrations = readdirSync(new URL("../migrations/", import.meta.url)).filter((f) => f.endsWith(".sql")).sort();

const SUPABASE_STUB = `
  create role anon; create role authenticated;
  create schema auth; create schema storage;
  create table auth.users (id uuid primary key, email text);
  create function auth.jwt() returns jsonb language sql stable as
    $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
  create function auth.uid() returns uuid language sql stable as $$ select (auth.jwt() ->> 'sub')::uuid $$;
  create table storage.buckets (id text primary key, name text, public boolean);
  create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text, name text);
  create function storage.foldername(name text) returns text[] language sql immutable as
    $$ select (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1] $$;
  alter table storage.objects enable row level security;
  grant usage on schema public, auth, storage to anon, authenticated;
  grant all on storage.objects to anon, authenticated;
  alter default privileges in schema public grant all on tables to anon, authenticated;
`;

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const users = Object.fromEntries(
  ["owner", "editor", "commenter", "viewer", "invited", "outsider"].map((name, i) => [name, { id: id(i + 1), email: `${name}@example.test` }])
);
const BOARD = id(100); // owned by "owner"
const OTHER = id(200); // owned by "outsider"
const INVITE = id(300);

async function createDatabase(kind) {
  const db = new PGlite();
  await db.exec(SUPABASE_STUB);
  if (kind === "schema.sql") {
    await db.exec(read("../schema.sql"));
  } else {
    await db.exec(read("./schema-before-migrations.sql"));
    if (kind === "migrated") {
      // Twice, to prove that running a migration again is harmless.
      for (const file of [...migrations, ...migrations]) await db.exec(read(`../migrations/${file}`));
    }
  }
  for (const user of Object.values(users)) await db.query("insert into auth.users values ($1, $2)", [user.id, user.email]);
  await db.exec(`
    insert into public.boards (id, name, owner_id) values
      ('${BOARD}', 'Private board', '${users.owner.id}'), ('${OTHER}', 'Outsider board', '${users.outsider.id}');
    insert into public.board_members (board_id, user_id, role) values
      ('${BOARD}', '${users.owner.id}', 'owner'), ('${BOARD}', '${users.editor.id}', 'editor'),
      ('${BOARD}', '${users.commenter.id}', '${kind === "original" ? "commenter" : "viewer"}'), ('${BOARD}', '${users.viewer.id}', 'viewer'),
      ('${OTHER}', '${users.outsider.id}', 'owner');
    insert into public.board_invitations (id, board_id, email, role, invited_by) values
      ('${INVITE}', '${BOARD}', '${users.invited.email}', 'editor', '${users.owner.id}');
    insert into storage.objects (bucket_id, name) values ('card-images', '${BOARD}/secret.png');
  `);
  return db;
}

// Runs one statement as a signed-in user, the way the Supabase API does.
async function as(db, name, sql, params = []) {
  // "owner via app" is the owner's access used by a connected app such as Claude.
  const [who, app] = name.split(" via ");
  const claims = who === "anon" ? {} : { sub: users[who].id, email: users[who].email, ...(app ? { client_id: app } : {}) };
  await db.query("select set_config('request.jwt.claims', $1, false)", [JSON.stringify(claims)]);
  await db.exec(`set role ${name === "anon" ? "anon" : "authenticated"}`);
  await db.exec("savepoint statement");
  try {
    const result = await db.query(sql, params);
    return { rows: result.rows, count: result.affectedRows ?? result.rows.length };
  } catch (error) {
    await db.exec("rollback to savepoint statement");
    throw error;
  } finally {
    await db.exec("reset role");
  }
}

const invite = (db, by, board, email, invitedBy = users[by].id) =>
  as(db, by, "insert into public.board_invitations (board_id, email, role, invited_by) values ($1, $2, 'editor', $3)", [board, email, invitedBy]);
const readBoard = async (db, name) => (await as(db, name, "select * from public.boards where id = $1", [BOARD])).rows.length;
const rename = async (db, name) => (await as(db, name, "update public.boards set name = 'x' where id = $1", [BOARD])).count;
const denied = /row-level security|permission denied/;

test("the original schema really is open to the self-invite attack", async () => {
  const db = await createDatabase("original");
  await db.exec("begin");
  await invite(db, "outsider", BOARD, users.outsider.email);
  const { rows } = await db.query("select id from public.board_invitations where email = $1", [users.outsider.email]);
  await as(db, "outsider", "select public.accept_board_invitation($1)", [rows[0].id]);
  assert.equal(await readBoard(db, "outsider"), 1);
  assert.equal(await rename(db, "outsider"), 1);
  await db.exec("rollback");
  assert.equal(await (async () => { await db.exec("begin"); return readBoard(db, "invited"); })(), 0, "invited users could not read the board");
  await db.close();
});

test("commenters and their invitations become viewers", async () => {
  const db = await createDatabase("original");
  await db.exec(`insert into public.board_invitations (board_id, email, role, invited_by) values ('${BOARD}', 'c@example.test', 'commenter', '${users.owner.id}')`);
  for (const file of migrations) await db.exec(read(`../migrations/${file}`));
  const roles = async (table) => (await db.query(`select role, count(*)::int as n from public.${table} group by role order by role`)).rows;
  assert.deepEqual(await roles("board_members"), [{ role: "editor", n: 1 }, { role: "owner", n: 2 }, { role: "viewer", n: 2 }]);
  assert.deepEqual(await roles("board_invitations"), [{ role: "editor", n: 1 }, { role: "viewer", n: 1 }]);
  await assert.rejects(db.exec("update public.board_members set role = 'commenter'"), /role_check/);
  await db.close();
});

test("schema.sql and the migrations produce the same rules", async () => {
  const snapshot = async (kind) => {
    const db = await createDatabase(kind);
    const policies = await db.query("select schemaname, tablename, policyname, cmd, roles::text, qual, with_check from pg_policies order by 1, 2, 3");
    const grants = await db.query("select table_name, column_name, grantee, privilege_type from information_schema.column_privileges where table_schema = 'public' and grantee in ('anon', 'authenticated') order by 1, 2, 3, 4");
    const functions = await db.query("select proname, prosrc from pg_proc where pronamespace = 'public'::regnamespace order by 1");
    const buckets = await db.query("select * from storage.buckets order by 1");
    await db.close();
    return [policies.rows, grants.rows, functions.rows, buckets.rows];
  };
  assert.deepEqual(await snapshot("schema.sql"), await snapshot("migrated"));
});

for (const kind of ["schema.sql", "migrated"]) {
  describe(`access rules (${kind})`, () => {
    let db;
    before(async () => { db = await createDatabase(kind); });
    beforeEach(() => db.exec("begin"));
    afterEach(() => db.exec("rollback"));

    test("who can read the board", async () => {
      for (const name of ["owner", "editor", "commenter", "viewer", "invited"]) assert.equal(await readBoard(db, name), 1, name);
      for (const name of ["outsider", "anon"]) assert.equal(await readBoard(db, name), 0, name);
    });

    test("who can edit the board", async () => {
      for (const name of ["owner", "editor"]) assert.equal(await rename(db, name), 1, name);
      for (const name of ["commenter", "viewer", "invited", "outsider"]) assert.equal(await rename(db, name), 0, name);
      await assert.rejects(rename(db, "anon"), denied);
    });

    test("only name, background and data can be changed", async () => {
      const saved = await as(db, "editor", `update public.boards set name = 'n', background = 'b', data = '{"lists":[]}' where id = $1`, [BOARD]);
      assert.equal(saved.count, 1);
      for (const name of ["owner", "editor"]) {
        await assert.rejects(as(db, name, "update public.boards set owner_id = $1 where id = $2", [users.editor.id, BOARD]), denied);
        await assert.rejects(as(db, name, "update public.boards set id = $1 where id = $2", [id(999), BOARD]), denied);
      }
    });

    test("every save raises the revision, and a stale save changes nothing", async () => {
      const save = async (name, revision) => (await as(db, name, "update public.boards set data = '{}' where id = $1 and revision = $2 returning revision, updated_at > created_at as touched", [BOARD, revision])).rows;
      assert.equal(Number((await save("owner", 0))[0].revision), 1);
      assert.deepEqual(await save("editor", 0), []);
      assert.equal(Number((await save("editor", 1))[0].revision), 2);
      await assert.rejects(as(db, "owner", "update public.boards set revision = 99 where id = $1", [BOARD]), denied);
    });

    test("who can delete the board", async () => {
      const remove = async (name) => (await as(db, name, "delete from public.boards where id = $1", [BOARD])).count;
      for (const name of ["editor", "commenter", "viewer", "invited", "outsider", "anon"]) assert.equal(await remove(name), 0, name);
      assert.equal(await remove("owner"), 1);
    });

    test("self-invite attack is blocked", async () => {
      await assert.rejects(invite(db, "outsider", BOARD, users.outsider.email), denied);
      await assert.rejects(invite(db, "outsider", BOARD, users.outsider.email, users.owner.id), denied);
    });

    test("an invitation forged before the fix is useless", async () => {
      await db.query("insert into public.board_invitations (id, board_id, email, role, invited_by) values ($1, $2, $3, 'editor', $4)", [id(301), BOARD, users.outsider.email, users.outsider.id]);
      assert.equal(await readBoard(db, "outsider"), 0);
      await assert.rejects(as(db, "outsider", "select public.accept_board_invitation($1)", [id(301)]), /Invitation not found/);
    });

    test("only the owner can invite, and only as themselves", async () => {
      await invite(db, "owner", BOARD, "new@example.test");
      await assert.rejects(invite(db, "owner", BOARD, "new@example.test", users.editor.id), denied);
      for (const name of ["editor", "commenter", "viewer", "invited"]) await assert.rejects(invite(db, name, BOARD, "new@example.test"), denied, name);
    });

    test("invited user can accept once; nobody else can", async () => {
      const accept = (name) => as(db, name, "select public.accept_board_invitation($1)", [INVITE]);
      assert.equal(await rename(db, "invited"), 0);
      for (const name of ["outsider", "viewer"]) await assert.rejects(accept(name), /Invitation not found/);
      await accept("invited");
      assert.equal(await rename(db, "invited"), 1);
      await assert.rejects(accept("invited"), /Invitation not found/);
    });

    test("who can see invitations", async () => {
      const count = async (name) => (await as(db, name, "select * from public.board_invitations")).rows.length;
      for (const name of ["owner", "invited"]) assert.equal(await count(name), 1, name);
      for (const name of ["editor", "commenter", "viewer", "outsider", "anon"]) assert.equal(await count(name), 0, name);
    });

    test("memberships cannot be taken, raised or moved", async () => {
      const join = (name) => as(db, name, "insert into public.board_members values ($1, $2, 'owner')", [BOARD, users[name].id]);
      for (const name of ["outsider", "invited"]) await assert.rejects(join(name), denied, name);
      const promote = async (name) => (await as(db, name, "update public.board_members set role = 'owner' where board_id = $1 and user_id = $2", [BOARD, users[name].id])).count;
      for (const name of ["editor", "commenter", "viewer", "outsider"]) assert.equal(await promote(name), 0, name);
      await assert.rejects(as(db, "outsider", "update public.board_members set board_id = $1 where board_id = $2", [BOARD, OTHER]), denied);
      await assert.rejects(as(db, "owner", "update public.board_members set user_id = $1 where user_id = $2", [users.outsider.id, users.viewer.id]), denied);
      assert.equal((await as(db, "owner", "update public.board_members set role = 'viewer' where board_id = $1 and user_id = $2", [BOARD, users.editor.id])).count, 1);
    });

    test("who can see and remove members", async () => {
      const seen = async (name) => (await as(db, name, "select * from public.board_members where board_id = $1", [BOARD])).rows.length;
      for (const name of ["owner", "editor", "commenter", "viewer"]) assert.equal(await seen(name), 4, name);
      for (const name of ["invited", "outsider", "anon"]) assert.equal(await seen(name), 0, name);
      const remove = async (name) => (await as(db, name, "delete from public.board_members where board_id = $1 and user_id = $2", [BOARD, users.viewer.id])).count;
      for (const name of ["editor", "commenter", "outsider"]) assert.equal(await remove(name), 0, name);
      assert.equal(await remove("owner"), 1);
    });

    test("owners list members and cancel invitations; nobody else can", async () => {
      const members = async (name) => (await as(db, name, "select * from public.list_board_members($1)", [BOARD])).rows;
      assert.deepEqual((await members("owner")).map((row) => row.email).sort(), ["commenter", "editor", "owner", "viewer"].map((name) => users[name].email));
      for (const name of ["editor", "viewer", "invited", "outsider"]) assert.equal((await members(name)).length, 0, name);
      await assert.rejects(members("anon"), denied);
      const cancel = async (name) => (await as(db, name, "delete from public.board_invitations where id = $1", [INVITE])).count;
      for (const name of ["editor", "viewer", "invited", "outsider", "anon"]) assert.equal(await cancel(name), 0, name);
      assert.equal(await cancel("owner"), 1);
      await assert.rejects(as(db, "invited", "select public.accept_board_invitation($1)", [INVITE]), /Invitation not found/);
    });

    test("connected apps edit boards but cannot create or delete them or change access", async () => {
      const app = "owner via claude";
      assert.equal(await readBoard(db, app), 1);
      assert.equal(await rename(db, app), 1);
      const refused = /Connected apps cannot do this/;
      await assert.rejects(as(db, app, "delete from public.boards where id = $1", [BOARD]), refused);
      await assert.rejects(as(db, app, "select public.create_board('x')"), refused);
      await assert.rejects(invite(db, "owner via claude", BOARD, "x@example.test", users.owner.id), refused);
      await assert.rejects(as(db, app, "delete from public.board_invitations where id = $1", [INVITE]), refused);
      await assert.rejects(as(db, app, "delete from public.board_members where board_id = $1 and user_id = $2", [BOARD, users.editor.id]), refused);
      await assert.rejects(as(db, app, "update public.board_members set role = 'viewer' where board_id = $1", [BOARD]), refused);
      await assert.rejects(as(db, "invited via claude", "select public.accept_board_invitation($1)", [INVITE]), refused);
      assert.equal(await rename(db, "viewer via claude"), 0);
      assert.equal(await readBoard(db, "outsider via claude"), 0);
      assert.equal((await as(db, "owner", "delete from public.boards where id = $1", [BOARD])).count, 1, "the owner still can");
    });

    test("an owner cannot remove themselves", async () => {
      assert.equal((await as(db, "owner", "delete from public.board_members where board_id = $1 and user_id = $2", [BOARD, users.owner.id])).count, 0);
    });

    test("creating a board still works", async () => {
      const { rows } = await as(db, "outsider", "select * from public.create_board('Mine')");
      assert.equal(rows[0].owner_id, users.outsider.id);
      await assert.rejects(as(db, "outsider", "insert into public.boards (name, owner_id) values ('x', $1)", [users.owner.id]), denied);
    });

    test("card images: members read, owners and editors upload", async () => {
      const seen = async (name) => (await as(db, name, "select * from storage.objects where bucket_id = 'card-images'")).rows.length;
      for (const name of ["owner", "editor", "commenter", "viewer"]) assert.equal(await seen(name), 1, name);
      for (const name of ["invited", "outsider", "anon"]) assert.equal(await seen(name), 0, name);
      const upload = (name) => as(db, name, "insert into storage.objects (bucket_id, name) values ('card-images', $1)", [`${BOARD}/new.png`]);
      for (const name of ["owner", "editor"]) await upload(name);
      for (const name of ["commenter", "viewer", "invited", "outsider", "anon"]) await assert.rejects(upload(name), denied, name);
    });

    // What /api/boards and /api/board send to Supabase for syntgrid.
    test("syntgrid board queries still work", async () => {
      const boards = await as(db, "editor", "select b.id, b.name, m.role from public.boards b join public.board_members m on m.board_id = b.id where m.user_id = $1 order by b.name", [users.editor.id]);
      assert.deepEqual(boards.rows, [{ id: BOARD, name: "Private board", role: "editor" }]);
      assert.equal((await as(db, "editor", "select name, data from public.boards where name = 'Private board' limit 1")).rows.length, 1);
    });
  });
}
