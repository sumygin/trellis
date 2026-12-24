// A local stand-in for Vercel + Supabase. It runs the project's real SQL in an in-memory
// Postgres and answers the few requests the app makes, as the signed-in database role.
import { createServer } from "node:http";
import { readFileSync, readdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

const root = new URL("../../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const users = Object.fromEntries(
  ["owner", "editor", "viewer", "commenter", "invited", "outsider", "fresh"].map((name, i) => [name, { id: id(i + 1), email: `${name}@example.test` }])
);
export const BOARD = id(100);

const STUB = `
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

const quote = (name) => {
  if (!/^[a-z_]+$/.test(name)) throw new Error(`Unexpected column ${name}`);
  return `"${name}"`;
};
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");

export async function startServer({ migrationsUpTo = Infinity, supabase = true } = {}) {
  const db = new PGlite();
  await db.exec(STUB);
  const migrations = readdirSync(new URL("supabase/migrations/", root)).filter((f) => f.endsWith(".sql")).sort();
  if (migrationsUpTo === Infinity) await db.exec(read("supabase/schema.sql"));
  else {
    await db.exec(read("supabase/tests/schema-before-migrations.sql"));
    for (const file of migrations.slice(0, migrationsUpTo)) await db.exec(read(`supabase/migrations/${file}`));
  }
  for (const user of Object.values(users)) await db.query("insert into auth.users values ($1, $2)", [user.id, user.email]);

  const server = { db, down: false, expireTokens: false, tokenSeconds: 3600, requests: [], files: new Map(), authorizations: new Map(), grants: [] };
  const session = (user, extra = {}) => {
    const now = Math.floor(Date.now() / 1000);
    const claims = { sub: user.id, email: user.email, role: "authenticated", exp: now + server.tokenSeconds, iat: now, ...extra };
    return {
      access_token: `${b64({ alg: "HS256", typ: "JWT" })}.${b64(claims)}.sig`, token_type: "bearer", expires_in: server.tokenSeconds, expires_at: claims.exp,
      refresh_token: `refresh-${user.email}`, user: { id: user.id, email: user.email, aud: "authenticated", app_metadata: {}, user_metadata: {}, created_at: "2026-01-01T00:00:00Z" }
    };
  };

  // The token an app gets after the person approves it.
  server.appToken = (user) => session(user, { client_id: "claude-client" }).access_token;

  let queue = Promise.resolve();
  const asUser = (claims, task) => {
    const run = queue.then(async () => {
      await db.query("select set_config('request.jwt.claims', $1, false)", [JSON.stringify(claims || {})]);
      await db.exec(`set role ${claims ? "authenticated" : "anon"}`);
      try { return await task(); } finally { await db.exec("reset role"); }
    });
    queue = run.catch(() => {});
    return run;
  };

  async function rest(req, url, body) {
    const token = (req.headers.authorization || "").split(" ")[1] || "";
    let claims = null;
    try { claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url")); } catch {}
    if (claims && (server.expireTokens || claims.exp < Date.now() / 1000)) return [401, { code: "PGRST303", message: "JWT expired" }];
    const [, target, fn] = url.pathname.replace("/rest/v1", "").split("/");
    try {
      if (target === "rpc") {
        const names = Object.keys(body || {});
        const args = names.map((name, i) => `${quote(name)} => $${i + 1}`).join(", ");
        const values = names.map((name) => (typeof body[name] === "object" ? JSON.stringify(body[name]) : body[name]));
        const exists = await db.query("select proretset, prorettype::regtype::text as type from pg_proc where proname = $1", [fn]);
        if (!exists.rows.length) return [404, { code: "PGRST202", message: `Could not find the function public.${fn}` }];
        const { rows } = await asUser(claims, () => db.query(`select * from public.${quote(fn)}(${args})`, values));
        return exists.rows[0].proretset ? [200, rows] : exists.rows[0].type === "void" ? [204, null] : [200, rows[0]];
      }
      const params = [];
      const bind = (value) => `$${params.push(value)}`;
      const set = body ? Object.entries(body).map(([key, value]) => [quote(key), bind(typeof value === "object" ? JSON.stringify(value) : value)]) : [];
      const where = [...url.searchParams].filter(([key]) => !["select", "order", "limit", "columns"].includes(key) && !key.includes(".")).map(([key, value]) => {
        if (value === "is.null") return `t.${quote(key)} is null`;
        const [op, ...rest] = value.split(".");
        if (op !== "eq") throw new Error(`Unexpected filter ${value}`);
        return `t.${quote(key)}::text = ${bind(rest.join("."))}`;
      });
      const inner = [...url.searchParams].find(([key]) => key === "board_members.user_id");
      const columns = (url.searchParams.get("select") || "").replace(/\s/g, "").match(/[a-z_]+(!inner)?\([^)]*\)|[a-z_]+/g) || [];
      const list = columns.map((column) => {
        const nested = column.match(/^([a-z_]+)(?:!inner)?\((.*)\)$/);
        if (!nested) return `t.${quote(column)}`;
        const fields = nested[2].split(",").map((field) => `'${field}', x.${quote(field)}`).join(", ");
        return nested[1] === "boards"
          ? `(select jsonb_build_object(${fields}) from public.boards x where x.id = t.board_id) as boards`
          : `(select jsonb_agg(jsonb_build_object(${fields})) from public.board_members x where x.board_id = t.id ${inner ? `and x.user_id::text = ${bind(inner[1].slice(3))}` : ""}) as board_members`;
      }).join(", ");
      const filter = where.length ? `where ${where.join(" and ")}` : "";
      const table = `public.${quote(target)}`;
      const returning = list ? `returning ${list}` : "";
      const sql = {
        GET: `select ${list || "t.*"} from ${table} t ${filter} ${url.searchParams.has("limit") ? `limit ${Number(url.searchParams.get("limit"))}` : ""}`,
        PATCH: `update ${table} t set ${set.map(([key, value]) => `${key} = ${value}`).join(", ")} ${filter} ${returning}`,
        DELETE: `delete from ${table} t ${filter} ${returning}`,
        POST: `insert into ${table} as t (${set.map(([key]) => key).join(", ")}) values (${set.map(([, value]) => value).join(", ")}) ${returning}`
      }[req.method];
      const { rows } = await asUser(claims, () => db.query(sql, params));
      return list || req.method === "GET" ? [200, rows] : [204, null];
    } catch (error) {
      return [error.code === "42501" ? 403 : 400, { code: error.code, message: error.message }];
    }
  }

  const http = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const send = (status, payload, type = "application/json") => {
      res.writeHead(status, { "Content-Type": type, "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "*" });
      res.end(payload === null ? undefined : Buffer.isBuffer(payload) || typeof payload === "string" ? payload : JSON.stringify(payload));
    };
    const json = () => { try { return JSON.parse(raw.toString()); } catch { return null; } };
    if (req.method === "OPTIONS") return send(204, null);
    const isApi = /^\/(rest|auth|storage)\//.test(url.pathname);
    if (isApi) server.requests.push(`${req.method} ${url.pathname}`);
    if (isApi && server.down) return req.socket.destroy();
    if (url.pathname === "/api/config") return send(200, { supabaseUrl: supabase ? `http://localhost:${server.port}` : "", supabaseAnonKey: supabase ? "anon-key" : "" });
    if (url.pathname.startsWith("/rest/v1/")) return send(...(await rest(req, url, json())));
    if (url.pathname === "/auth/v1/token") {
      const body = json() || Object.fromEntries(new URLSearchParams(raw.toString()));
      const email = body.email || String(body.refresh_token).replace("refresh-", "");
      const user = Object.values(users).find((item) => item.email === email);
      if (!user || (server.expireTokens && !body.email)) return send(400, { error: "invalid_grant", error_code: "refresh_token_not_found", msg: "Invalid Refresh Token" });
      server.expireTokens = false;
      return send(200, session(user));
    }
    if (url.pathname === "/auth/v1/user") {
      try {
        const claims = JSON.parse(Buffer.from(req.headers.authorization.split(" ")[1].split(".")[1], "base64url"));
        return send(200, { id: claims.sub, email: claims.email });
      } catch { return send(401, { msg: "invalid" }); }
    }
    if (url.pathname.startsWith("/auth/v1/oauth/authorizations/")) {
      const [id, consent] = url.pathname.split("/").slice(5);
      const request = server.authorizations.get(id);
      if (!request) return send(404, { error_code: "oauth_authorization_not_found", msg: "authorization not found" });
      if (!consent) return send(200, { authorization_id: id, redirect_uri: request.redirect_uri, client: { id: "claude-client", name: request.name }, scope: "email" });
      request.decision = json().action;
      return send(200, { redirect_url: `${request.redirect_uri}?${request.decision === "approve" ? "code=abc" : "error=access_denied"}` });
    }
    if (url.pathname === "/auth/v1/user/oauth/grants") {
      if (req.method === "GET") return send(200, server.grants);
      server.grants = server.grants.filter((grant) => grant.client.id !== url.searchParams.get("client_id"));
      return send(204, null);
    }
    if (url.pathname === "/auth/v1/logout") return send(204, null);
    if (url.pathname.startsWith("/storage/v1/object/")) {
      const claims = (() => { try { return JSON.parse(Buffer.from(req.headers.authorization.split(" ")[1].split(".")[1], "base64url")); } catch { return null; } })();
      const parts = url.pathname.slice("/storage/v1/object/".length).split("/");
      if (parts[0] === "sign") {
        const { rows } = await asUser(claims, () => db.query("select name from storage.objects where bucket_id = $1", [parts[1]]));
        return send(200, json().paths.map((path) => (rows.some((row) => row.name === path) ? { path, signedURL: `/signed/${path}`, error: null } : { path, signedURL: null, error: "not found" })));
      }
      const name = parts.slice(1).join("/");
      try {
        await asUser(claims, () => db.query("insert into storage.objects (bucket_id, name) values ($1, $2)", [parts[0], name]));
      } catch (error) { return send(400, { statusCode: "403", error: "Unauthorized", message: error.message }); }
      return send(200, { Key: name, Id: id(1) });
    }
    if (url.pathname.startsWith("/storage/v1/signed/") || url.pathname === "/favicon.png") return send(200, readFileSync(new URL("favicon.png", root)), "image/png");
    if (url.pathname === "/manifest.json") return send(200, read("manifest.json"));
    if (url.pathname === "/connect") return send(200, read("connect.html"), "text/html; charset=utf-8");
    // Like Vercel, everything else is the page, including /api/data and /api/preview.
    send(200, read("index.html"), "text/html; charset=utf-8");
  });
  await new Promise((resolve) => http.listen(0, resolve));
  server.port = http.address().port;
  server.url = `http://localhost:${server.port}`;
  server.close = async () => { http.closeAllConnections(); http.close(); await db.close(); };

  server.seed = async (lists, { id: boardId = BOARD, owner = users.owner, members = ["editor", "viewer", "commenter"], name = "Shared" } = {}) => {
    await db.query("insert into public.boards (id, name, owner_id, data) values ($1, $2, $3, $4)", [boardId, name, owner.id, JSON.stringify({ lists })]);
    await db.query("insert into public.board_members (board_id, user_id, role) values ($1, $2, 'owner')", [boardId, owner.id]);
    for (const member of members) {
      const allowed = await db.query("select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'board_members_role_check'");
      const role = allowed.rows[0].def.includes(member) ? member : "viewer";
      await db.query("insert into public.board_members (board_id, user_id, role) values ($1, $2, $3)", [boardId, users[member].id, role]);
    }
  };
  server.board = async (boardId = BOARD) => (await queue.then(() => db.query("select * from public.boards where id = $1", [boardId]))).rows[0];
  server.titles = async (boardId = BOARD) => Object.fromEntries((await server.board(boardId)).data.lists.map((list) => [list.name, list.cards.map((card) => card.title)]));
  return server;
}
