# Changelog

All notable changes to this project will be documented in this file.

## Unreleased

- Add `--host` to configure the HTTP bind address (CLI default: `0.0.0.0`).
- Add `services.applesauce-mcp.host`, defaulting to `127.0.0.1`. Set it
  explicitly for remote access; the example VM uses `0.0.0.0` for forwarding.
- Enable write permission in the default Deno permission set so packaged setup
  and indexing can write repository, database, and cache files.
- Update deno2nix to `e81554b` so the packaged wrapper enables vendored
  dependencies and can start with an empty Deno cache.
- Downstream users applying source overrides for these fixes (including Outpost)
  must remove those overrides when updating to this revision.

## 0.5.5 - 2026-11-12

- Speed up method indexing with syntax-only TypeScript parsing.
- Update vector tables incrementally, embedding only changed records and
  removing stale entries. Existing tables migrate on their next update or
  rebuild.
- Add vector indexes for tables with at least 1,000 records.
- Cache documentation and example metadata with file-change detection.
- Cache query embeddings across search tools and deduplicate concurrent
  requests.
- Update compatible dependencies, Nix inputs, and build tooling.

## 0.5.4 - 2026-10-20

- Fix the Docker image downloading npm dependencies on every start (and failing
  without network access) by installing from `deno.lock` at build time.

## 0.5.3 - 2026-10-20

- Update all dependencies (LanceDB 0.40, MCP SDK 1.32, TypeScript 6, Zod 4,
  Cliffy 1.3, LangChain updates).
- Fix MCP SDK type resolution so tool and transport types are checked again.
- Fix example indexing for applesauce v7 examples that import before their JSDoc
  header, and skip examples without a description instead of aborting rebuilds.
- Update the Nix `denoDepsHash` for the new lockfile.

## 0.5.1 - 2026-03-25

- Remove MCP resource exposure so the server now exposes MCP tools only.
- Clean up related tool wording and documentation formatting.
