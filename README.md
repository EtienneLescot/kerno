# Kerno

**The headless workspace. To get everyone on the same page.**

Kerno holds a team's data (projects, tasks, documents, decisions, conventions) and has no screen of
its own: the AI agents people already use are the interface. Claude, ChatGPT, Gemini, Codex, Cursor
or your own scripts read and write the same data through the
[Model Context Protocol](https://modelcontextprotocol.io) (Streamable HTTP) or a REST API, and
present it on demand as a project board, documentation or working memory. Everything is versioned,
with full history, diffs, locks for long edits, sharing between teams and organizations, and a
tamper-evident audit log. Kerno is not tied to any AI provider. What a headless workspace is:
[kerno.md/en/headless-workspace](https://kerno.md/en/headless-workspace/).

This repository is the complete product: the document engine, the MCP server, the control plane
(accounts, API keys, OAuth 2.1 for MCP connectors, members, shares) and the web console. The
hosted service at **[kerno.md](https://kerno.md)** (operated in France, on Scaleway) runs this code,
plus billing and hosting that are specific to that instance.

> Français : Kerno, l'espace de travail headless. Il garde les données d'une équipe (projets,
> tâches, documents, décisions), et les assistants IA de chacun les lisent, les écrivent et les
> présentent à la demande, en MCP et en REST.
> Ce dépôt contient le produit complet (moteur, serveur MCP, control plane, console). Le service
> hébergé [kerno.md](https://kerno.md) exécute ce code, avec en plus la facturation et l'hébergement
> propres à cette instance. Licence AGPL-3.0.

## Features

- **22 MCP tools** (`memory_list`, `memory_read`, `memory_write`, `memory_append`, `memory_search`,
  `memory_assemble`, `memory_history`, `memory_diff`, `memory_restore`, `memory_review`, `memory_changes`, `memory_timeline`, `memory_import`, `memory_comment`, `memory_claim`/`memory_release`,
  `memory_delete`, `memory_export` and four sharing tools) with a published contract
  (`packages/mcp/src/tools.contract.json`) and server-side skills served to clients.
- **Versioned documents**: optimistic concurrency (`expected_version`), full history, diffs, claims
  for long edits, append-only logs.
- **Fine-grained access**: API keys with path-pattern scopes, grants, teams, service accounts,
  cross-organization shares (read, append, write, with end dates), PostgreSQL row-level security.
- **OAuth 2.1 for MCP connectors** (claude.ai, ChatGPT…): dynamic client registration, client ID
  metadata documents, PKCE, one connector for every space a person belongs to.
- **Audit log** chained with SHA-256, verifiable offline (`pnpm audit:verify`), retention and
  optional archiving to S3 with Object Lock.
- **Export and import** (`kerno-export/1`, JSONL or ZIP): your data leaves whenever you want.
- **Runs serverless**: PostgreSQL only (hot store ported to PL/pgSQL), or PostgreSQL + Valkey;
  works under an unprivileged database account without roles.

## Quick start (Docker)

```bash
docker compose --profile app up -d --build
```

Then open the console at http://localhost:8081 (sign-in links arrive in Mailpit at
http://localhost:8025). Create a space, then an API key, and point your MCP client at
`http://localhost:8080/mcp`. The development secrets in `docker-compose.yml` must be replaced
before any real deployment.

## Development

Requirements: Node.js 22.12+ (24 recommended), pnpm 10, PostgreSQL 16+, optionally Valkey 8.

```bash
pnpm install
docker compose up -d --wait postgres valkey mailpit
export DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/kerno VALKEY_URL=redis://127.0.0.1:6379
pnpm db:migrate && pnpm db:seed

pnpm console:build                                                              # → apps/console/dist
KERNO_PEPPERS='{"1":"dev-pepper-dev-pepper-dev-pepper-00"}' pnpm start:bus      # :8080  /mcp, /v1
BETTER_AUTH_SECRET=dev-only-better-auth-secret-change-me-0000 \
  CONSOLE_DIR=apps/console/dist SMTP_URL=smtp://127.0.0.1:1025 pnpm start:control  # :8081 console, /api/cp
pnpm start:worker                                                               # persister, sweeper, retention
```

Tests use real PostgreSQL (and Valkey when set); each file clones a migrated template database.

```bash
export DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres
pnpm typecheck && pnpm lint && pnpm test
KV_BACKEND=postgres pnpm test          # PostgreSQL-only hot store (serverless)
```

### Main settings

| Service | Variables |
|---|---|
| bus | `PORT`, `DATABASE_URL`, `KV_BACKEND` (`postgres` or `valkey`), `VALKEY_URL`, `KERNO_PEPPERS`, `EXPORT_TOKEN_SECRET`, `PUBLIC_BASE_URL`, `ALLOWED_ORIGINS`, `OAUTH_ISSUER` |
| control | `PORT`, `PUBLIC_URL`, `BETTER_AUTH_SECRET` (32+ chars), `CONSOLE_DIR`, `SMTP_URL`, `MAIL_FROM`, `GITHUB_CLIENT_ID/SECRET`, `GOOGLE_CLIENT_ID/SECRET`, `BUS_PUBLIC_URL`, `EXPORT_TOKEN_SECRET`, `KERNO_ALLOWED_EMAILS` |
| worker | `DATABASE_URL`, `WORKER_MODE` (`once`, `http` or loops), `WORKER_SHARD(S)`, `RETENTION_DATABASE_URL`, `AUDIT_ARCHIVE_S3_*` |
| console build | `CONSOLE_MCP_URL`, `CONSOLE_SITE_URL` (where your terms and privacy pages live) |

## Layout

```
packages/core      grammar, permissions, errors, API keys, UTC time, Prometheus metrics
packages/db        migrations (dbmate format), withOrg (RLS), configuration mirror
packages/bus       document engine (BusService), Lua scripts, hot-store keys
packages/kv        hot store: Valkey or PostgreSQL (PgKv)
packages/mcp       stateless MCP server, tools.contract.json
packages/export    kerno-export/1 export and import, download tokens
packages/acl       authorization engine (scopes, grants, shares)
packages/iam       PgAuthorizer, caches, sync outbox
packages/audit     chained audit log, offline verification
packages/mail      e-mail (SMTP)
apps/bus           data plane: POST /mcp, /v1/*
apps/control       control plane: Better Auth, /api/cp, OAuth 2.1, console hosting
apps/console       web console (framework-free TypeScript, strict CSP)
apps/worker        persister, sweeper, IAM jobs, retention, org purge
integrations/      Claude Code plugin
```

The control plane and the worker load an optional `cloud.ts` extension next to their entry point
when it exists; the hosted service uses it for billing. Nothing in this repository depends on it.

## License

Kerno is free software under the **GNU Affero General Public License v3.0** (`LICENSE`), with the
additional terms in `NOTICE`: keep the "Powered by Kerno" notice in the console, and do not present
a modified version as the official kerno.md service. If you run a modified Kerno as a network
service, the AGPL requires you to offer its source code to your users.

Copyright © 2026 Etienne Lescot. Contributions: see `CONTRIBUTING.md`. Security reports:
`SECURITY.md`.
