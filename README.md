# Trellis

I couldn't find a decent todo list app that provided the features I needed for free, so I built my own one. I use it daily. Check it out at https://trellllis.vercel.app. It also has features for collaboration on boards. All your data is stored online, so you can use it seamlessly between different devices.

## Overview

`Trellis` is a collaborative task-management workspace built for low-overhead state synchronisation and direct interoperability with **syntgrid**. It operates seamlessly in both a zero-dependency local mode (backed by a flat `data.json` store) and a multi-user cloud mode powered by **Supabase Realtime**, `JSONB` document storage, and strict Row-Level Security (RLS).

## Key Features

- **Real-Time Collaborative Sync:** Board mutations are persisted as PostgreSQL `JSONB` documents and broadcast instantaneously to active board members via Supabase Realtime channels.
- **Dual-Mode Storage Engine:** Automatically falls back to local `data.json` file persistence when run offline via `python3 app.py`, allowing instant local use without external database dependencies.
- **Fine-Grained Access Control:** Enforces database-level Row-Level Security (RLS) across boards, member roles, invitations, and custom background storage buckets while exposing only the public anonymous key to the client.
- **Conflict-Safe Saving:** Each save checks the board's revision. If another device saved first, the changes are merged. Unsaved work stays in the browser until it can be sent.
- **Rich Card Primitives:** Supports nested checklists, due dates, descriptions, attached URLs (with preview images in local mode), and custom board backgrounds.
- **Native `syntgrid` Bridge:** Built-in cross-origin session handoff and a token-minified REST API designed specifically to feed board state into LLM context windows with minimal token overhead.

## Architecture & Security Model

1. **Client-Safe Authentication:** Supports Google OAuth and Supabase Auth. The browser only ever receives the public anon key; all read/write permissions for boards, memberships, and invites are enforced directly by PostgreSQL RLS policies.
2. **Cross-Origin Popup Handoff:** When opened from a trusted `syntgrid` origin (`?syntgridOrigin=...`), Trellis validates the active session and dispatches the user's access token to the opener window via a strictly target-scoped `TRELLIS_SUPABASE_SESSION` `postMessage` event.
3. **Token-Minified Serialization:** To reduce LLM latency and prompt token consumption when scheduling tasks in `syntgrid`, Trellis strips empty optional fields and serialises board hierarchies using single-character keys.

## Development

- **Local data:** `python3 app.py` creates your own `data.json`, which git ignores. To start from the sample instead, copy `data.sample.json` to `data.json`.
- **Database changes:** run the files in `supabase/migrations` in name order. `supabase/schema.sql` is the full result, for new projects.
- **App tests:** `cd tests && npm install && npm test`. The browser tests need Google Chrome and use a local stand-in for Supabase.
- **Database tests:** `cd supabase/tests && npm install && npm test`. They use an in-memory Postgres and never connect to Supabase.

## Claude connector

Claude can list boards, read them, and add, edit, move and complete cards. The endpoint is `/api/mcp` ([api/mcp.py](api/mcp.py)). It cannot delete anything.

Set up once in Supabase:

1. Run every file in `supabase/migrations`.
2. Under **Authentication > URL Configuration**, check that the Site URL is the address of the app.
3. Under **Authentication > OAuth Server**, enable the server, set the authorization path to `/connect`, and allow dynamic registration.

Then add a custom connector in Claude with the URL `https://trellllis.vercel.app/api/mcp`. People can disconnect it under **Account** in Trellis.

The approval page only returns people to Claude or to an app on their own computer. The database stops connected apps from creating or deleting boards and from changing who has access.

## `syntgrid` Board API

All endpoints validate the caller's `Authorization` bearer token against Supabase Auth and inherit the user's RLS board membership permissions.

Licesnse: MIT
