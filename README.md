# apple-music-mcp

[![npm](https://img.shields.io/npm/v/%40pallas--labs%2Fapple-music-mcp)](https://www.npmjs.com/package/@pallas-labs/apple-music-mcp) [![macOS only](https://img.shields.io/badge/platform-macOS-lightgrey)](https://github.com/Pallas-Labs/apple-music-mcp) [![MIT License](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)

Code-mode MCP server for controlling Apple Music on macOS. Exposes a single `execute` tool that runs confined JavaScript programs in [`psychoscript`](https://github.com/anomalyco/psychoscript) against Apple Music via AppleScript and JXA. Implements MCP 2026-07-28 and remains compatible with initialization-based 2025 clients over stdio and Streamable HTTP. Requires macOS and Node.js 24+ (or Bun 1.4+).

## How it works

Instead of exposing 20 separate MCP tools and streaming large track lists through the model on every step, `apple-music-mcp` exposes one `execute` tool:

```js
const [p, found] = await Promise.all([
  playlist("Chill"),
  library.find({ artist: "Nujabes", limit: 100 }),
]);
const existing = new Set((await p.allTracks()).map((t) => t.id));
const fresh = found.tracks.filter((t) => !existing.has(t.id));
return {
  existing: existing.size,
  freshCount: fresh.length,
  sample: fresh.slice(0, 5).map((t) => t.name),
};
```

Each `execute` call returns `{ ok, value, mutations, logs?, warnings?, ms }` on success, or `{ ok: false, error: { code, message, location? }, mutations, logs?, warnings?, ms }` on failure.

## Program API

Inside `execute`, programs call these host globals and handle methods (call `help(topic)` inside a program for detailed reference on `playlists`, `tracks`, `playback`, `writes`, and `errors`):

| Global / Handle | Purpose | Read/Write |
| --- | --- | --- |
| `health()` | Check Music status, automation permission, server version, and write/dry-run flags | Read |
| `folders({ includeEmpty? })` | List folder playlists with persistent IDs and parent folder IDs (cached per run) | Read |
| `folder(idOrName)` | Resolve a `FolderHandle` (`id`, `name`, `isRoot`, `parentId?`, `playlists()`, `rename(name)`) | Read / Write |
| `playlists({ folderId?, includeRoot? })` | List user playlists with persistent IDs (cached per run) | Read |
| `playlist(idOrName)` | Resolve a `PlaylistHandle` by persistent ID or case-insensitive exact name | Read |
| `createPlaylist({ name, folderId? })` | Create an empty user playlist and return its `PlaylistHandle` | Write |
| `createPlaylistFromCriteria({ name, folderId?, criteria })` | Find tracks by criteria, create a playlist, and add them | Write |
| `createFolder({ name, parentId? })` | Create a folder playlist and return its `FolderHandle` | Write |
| `library.search(query, { limit? })` | Run Music's built-in library search (1-50 matches) | Read |
| `library.find(criteria)` | Filter library tracks by text, year, or play count (at least one filter required) | Read |
| `library.updateTrack(trackId, { favorited?, disliked?, rating? })` | Set a track's favorite, dislike, or 0-5 star rating | Write |
| `player.nowPlaying()` | Get current track metadata, position, and player state | Read |
| `player.control(action)` | Control playback: `play`, `pause`, `next`, `previous`, or `toggle` | Write |
| `player.play({ playlistId? \| trackId?, shuffle? })` | Start playing a playlist or track, optionally toggling shuffle | Write |
| `player.set({ volume?, shuffle?, repeat?, position? })` | Set output volume (0-100), shuffle, repeat (`off`/`one`/`all`), or seek position | Write |
| `help(topic?)` | Return concise topic guides (`playlists`, `tracks`, `playback`, `writes`, `errors`) | Read |

### `PlaylistHandle` methods

- `p.tracks({ offset?, limit? })` — read one page of tracks (`limit` 1-100, default 50)
- `p.allTracks({ max? })` — paginate 100 tracks per page up to `max` (1-10,000, default 1,000)
- `p.add(trackIds)` — add 1-100 unique persistent track IDs and report per-ID outcomes
- `p.remove(trackIds)` — remove every instance of 1-100 unique persistent track IDs and report per-ID outcomes
- `p.rename(name)` — rename a user playlist (built-in and Apple Music subscription playlists are refused)
- `p.move(folderId)` — move a user playlist into a folder
- `p.delete({ confirm: true })` — delete a user playlist (tracks stay in the library); calling `p.delete()` without `confirm: true` inspects the playlist and throws with its name and track count so the user can approve first
- `p.play({ shuffle? })` — play the playlist, optionally setting shuffle

### Caching, writes, and mutation ledger

- **Run-scoped read cache**: `playlists()` and `folders()` are cached within a single `execute` call (including in-flight `Promise.all` lookups) and cleared automatically after any playlist or folder write.
- **Write gates**: All mutations require `APPLE_MUSIC_MCP_ENABLE_WRITES=true`. When disabled, `execute` advertises `readOnlyHint: true` and blocks every write call.
- **Dry run**: Set `APPLE_MUSIC_MCP_DRY_RUN=true` (along with writes enabled) to preview mutations without changing Music. Dry-run IDs (`DRYRUN0000000001`, ...) chain across calls in the same script.
- **Non-atomic mutations**: AppleScript has no transactions or rollback. Writes serialize through an internal mutation lock and apply immediately. Every write that ran is recorded in `result.mutations`, even if a later line in the script throws. Partial bulk failures (`missingTrackIds` or `failedTrackIds`) also appear in `result.warnings`.
- **Track matching**: `library.find()` requires at least one text or numeric filter. Music applies the most selective filter across the library, the server reads up to 50,000 candidates in bulk, applies remaining filters, sorts, and slices to `limit`. When `truncated` is `true`, `totalMatched` is a lower bound.
- **Sandbox limits**: Each `execute` run has a 180-second execution timeout, a 256 KiB output size cap, and forwards MCP request cancellation via `AbortSignal`.

## Resources and prompts

The server exposes two read-only resources:

- `music://guide` — code-mode usage, write controls, and safety rules
- `music://now-playing` — current track and playback state as JSON

It also provides two user-invoked prompts:

- `curate-playlist` — plan a bounded library search and approved playlist creation
- `library-overview` — summarize folders, playlists, and current playback without writes

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `APPLE_MUSIC_MCP_ENABLE_WRITES` | `false` | Enable all write operations inside `execute` |
| `APPLE_MUSIC_MCP_DRY_RUN` | `false` | Return dry-run previews for write operations without modifying Music |
| `APPLE_MUSIC_MCP_HTTP_PORT` | unset | Serve Streamable HTTP at `http://127.0.0.1:<port>/mcp` instead of stdio |

## Setup (Recommended)

### Codex CLI / Codex IDE extension

Add the server with the CLI:

```bash
codex mcp add apple_music -- npx -y @pallas-labs/apple-music-mcp
```

Set safe timeouts in `~/.codex/config.toml` (multi-step `execute` scripts allow up to 180s):

```toml
[mcp_servers.apple_music]
command = "npx"
args = ["-y", "@pallas-labs/apple-music-mcp"]
startup_timeout_sec = 20
tool_timeout_sec = 190

[mcp_servers.apple_music.env]
APPLE_MUSIC_MCP_ENABLE_WRITES = "false"
```

Set `APPLE_MUSIC_MCP_ENABLE_WRITES = "true"` to allow mutations.

### Claude Code

Add the server with Claude CLI:

```bash
claude mcp add --transport stdio apple-music -- npx -y @pallas-labs/apple-music-mcp
```

Project-shared setup (`.mcp.json`):

```json
{
  "mcpServers": {
    "apple-music": {
      "command": "npx",
      "args": ["-y", "@pallas-labs/apple-music-mcp"],
      "env": {
        "APPLE_MUSIC_MCP_ENABLE_WRITES": "false"
      }
    }
  }
}
```

### Cursor

Add to `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "apple-music": {
      "command": "npx",
      "args": ["-y", "@pallas-labs/apple-music-mcp"],
      "env": {
        "APPLE_MUSIC_MCP_ENABLE_WRITES": "false"
      }
    }
  }
}
```

### OpenCode

Add to `opencode.json`:

```json
{
  "mcp": {
    "servers": {
      "apple_music": {
        "type": "local",
        "command": ["npx", "-y", "@pallas-labs/apple-music-mcp"],
        "environment": {
          "APPLE_MUSIC_MCP_ENABLE_WRITES": "false"
        },
        "protocol": "2026-07-28"
      }
    }
  }
}
```

### Executor and other HTTP clients

Clients that connect by URL, such as the Executor 2 desktop app, need HTTP mode:

```bash
APPLE_MUSIC_MCP_HTTP_PORT=4319 npx -y @pallas-labs/apple-music-mcp
```

In Executor, select **Add app**, add a custom MCP server, and enter `http://127.0.0.1:4319/mcp`. The server listens only on `127.0.0.1`, accepts only `localhost` and `127.0.0.1` Host headers, and refuses requests that carry an `Origin` header, so web pages cannot call it.

## Permissions

This server uses AppleScript to control Music. macOS will prompt for automation permission on first use.

If you see `permission_denied` errors:

1. Open **System Settings** > **Privacy & Security** > **Automation**
2. Find your terminal app (Terminal, iTerm2, VS Code, etc.)
3. Enable **Music** under it

## Development

Development requires Bun 1.4+ (and Node.js 24+ to run `dist/index.js`).

```bash
git clone https://github.com/Pallas-Labs/apple-music-mcp.git
cd apple-music-mcp
bun install --frozen-lockfile
bun run format:check
bun run lint
bun run typecheck
bun run test
bun run build
```

### Integration Tests

Requires Music app running on macOS:

```bash
INTEGRATION=true bun test src
```

## Troubleshooting

**"Music app is not running or unavailable"** The server auto-launches Music. If it fails, open Music manually first.

**"Permission denied to control Music"** See the [Permissions](#permissions) section above.

**"AppleScript command timed out"** Large libraries can be slow. Track discovery usually finishes in a few seconds because Music filters the library and the server reads matches in bulk, but it allows up to 120 seconds for very large libraries (and `execute` allows up to 180 seconds overall). Playlist listing allows up to 70 seconds. In Codex, set `tool_timeout_sec = 190` for this server. If you still hit timeouts, run `health()` first to warm up the connection.

**Mutations are non-atomic** AppleScript doesn't support transactions. Bulk operations may partially succeed. Inspect `result.mutations`, `result.warnings`, and the returned added/removed, missing, and failed ID arrays instead of assuming every step completed cleanly.

## License

MIT
