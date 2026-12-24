# AGENTS.md

Code-mode MCP server for controlling Apple Music on macOS via AppleScript and JXA. Exposes a single `execute` tool running confined JavaScript programs in `psychoscript` 0.21.0. TypeScript on Bun 1.4+ / Node 24+, compiled to `dist/` with `tsc`, linted and formatted with Ultracite (oxlint + `anti-slop` + oxfmt).

## Project map

- `src/index.ts` - CLI entrypoint (`stdio` by default, Streamable HTTP when `APPLE_MUSIC_MCP_HTTP_PORT` is set)
- `src/server.ts` - MCP server registering `execute`, resources, prompts, and 2026-07-28 cache hints
- `src/http.ts` - Loopback-only (`127.0.0.1`) Streamable HTTP server with Host and Origin checks
- `src/program.ts` - `psychoscript` runtime, domain handles, run-scoped read cache, dry run, and mutation ledger
- `src/help.ts` - `execute` tool `DESCRIPTION`, `help(topic)` texts, and `SandboxInput` boundary type
- `src/mcp-features.ts` - `music://guide`, `music://now-playing` resources and `curate-playlist`, `library-overview` prompts
- `src/mutation-lock.ts` - Process-wide promise queue serializing AppleScript writes
- `src/config.ts`, `src/types.ts`, `src/logger.ts` - Env config, shared schemas (`nameSchema`, `persistentIdSchema`), `MusicToolError`, JSON logging
- `src/applescript/` - `osascript` runner (`AppleScript` + JXA), error mapping, string/JS literal escaping, JSON output parsing
- `src/tools/` - Injectable Apple Music operation factories (`create*Operations(execFn)`) and Zod input schemas

<important if="you need to run commands to build, test, lint, format, or typecheck">

| Command | What it does |
| --- | --- |
| `bun run build` | Compile `src/` to `dist/` (`tsc -p tsconfig.build.json`) |
| `bun run test` | Run unit and protocol tests (`bun test src`) |
| `bun run test:integration` | Run all tests including live Apple Music checks (`INTEGRATION=true bun test src`) |
| `bun run typecheck` | Type check without emitting (`tsc --noEmit`) |
| `bun run lint` | Lint with oxlint (`oxlint src .github --deny-warnings`) |
| `bun run lint:fix` | Lint with auto-fixes (`oxlint src .github --deny-warnings --fix`) |
| `bun run format` | Format repo with oxfmt (`oxfmt .`) |
| `bun run format:check` | Verify formatting (`oxfmt --check .`) |
| `bun run check` | Ultracite check (`ultracite check`) |
| `bun run fix` | Ultracite safe fixes and formatting (`ultracite fix`) |
| `bunx ultracite doctor` | Diagnose Ultracite setup |
| `bun run start` | Run compiled server (`node dist/index.js`) |

CI runs `format:check`, `lint`, `typecheck`, `test`, and `build`. Run `bun run fix` after edits; `dist/` is gitignored and built on publish (`prepublishOnly`). </important>

<important if="you are adding or changing globals, handles, or methods in the execute program API">

- Handles are plain objects of closures (`translate: { functions: "drop" }`); `psychoscript` copies plain fields once at the sandbox boundary, so keep mutable state behind methods (see `src/program.ts`).
- Validate every sandbox input with Zod via `validate(...)` and type boundary parameters as `SandboxInput` (from `src/help.ts`).
- Run async host calls through `hostAsync` so `MusicToolError` converts to `psychoscript` `HostFailure(code, message)` with source locations.
- Update `DESCRIPTION` (keep compact) and the matching `help(topic)` section in `src/help.ts`, plus `README.md` and `CHANGELOG.md`.
</important>

<important if="you are adding or changing write operations or mutation safety">

- Gate every write on `config.writesEnabled` (`assertWritesEnabled`) before mutating or previewing.
- Support `config.dryRun` without calling `osascript`; generate dry-run IDs with `nextDryRunId` (`DRYRUN...`, alphanumeric so they pass `persistentIdSchema` when chained).
- Serialize Apple Music writes with `withMutationLock`. Keep slow read scans outside the lock (see `createPlaylistFromCriteriaGlobal` in `src/program.ts`).
- Record every write in `run.mutations` via `recordMutation` and surface partial bulk failures via `warnPartialFailure`.
- Invalidate the run-scoped `playlists()`/`folders()` cache (`invalidateTreeCache`) after any playlist or folder mutation.
- Keep `delete({ confirm: true })` required for playlist deletion; unconfirmed calls must inspect the playlist and fail with its name and track count.
</important>

<important if="you are editing AppleScript or JXA scripts in src/applescript/ or src/tools/">

- Escape interpolated AppleScript strings with `escapeAppleScriptString` and JXA values with `toJavaScriptLiteral`; never interpolate untrusted input as code.
- Validate every script JSON payload with `parseAppleScriptJson` and a Zod schema so malformed Music output raises `script_error`.
- Keep every operation factory (`create*Operations(execFn?: ExecFn)`) injectable so tests never need the Music app.
</important>

<important if="you are writing or running tests">

- Mock `osascript` by passing a fake `ExecFn` to `createRuntime({ execFn })`, `createServer({ execFn })`, or `create*Operations(execFn)` (see `src/program.test.ts`).
- `src/integration.test.ts` skips unless `INTEGRATION=true` and requires macOS Music.app.
- `src/config.test.ts` checks that `SERVER_VERSION` matches `package.json`; clean-rebuild `dist/` before smoke-testing `dist/index.js`.
</important>

<important if="you are adding TypeScript imports or types">

- Import local modules with `.js` extensions (`moduleResolution: "NodeNext"`).
- `tsconfig.json` enables `exactOptionalPropertyTypes` and `noUncheckedIndexedAccess`; omit optional properties rather than assigning `undefined`.
- `oxlint.config.ts` enables `ultracite/oxlint/anti-slop`: avoid `unknown` function parameters and `Record<string, unknown>` (use named domain types like `SandboxInput`, `DiagnosticData`, or `Json`), and parse with Zod instead of type assertions.
</important>

<important if="you are touching HTTP transport or MCP protocol behavior">

- `src/http.ts` must bind only `127.0.0.1`, refuse requests carrying an `Origin` header, and enforce `localhostAllowedHostnames`.
- Keep both MCP 2026-07-28 and 2025 legacy protocol negotiation working (verified by `src/stdio.test.ts` and `src/http.test.ts`).
</important>
