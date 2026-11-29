import type { CacheHint, McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";

import type { ExecFn } from "./applescript/runner.js";
import { createPlaybackOperations } from "./tools/playback.js";

// The catalogue is fixed for the process lifetime: env flags are read once at startup.
export const STATIC_CATALOGUE_CACHE_HINT = Object.freeze({
  cacheScope: "private",
  ttlMs: 3_600_000,
} satisfies CacheHint);

const LIVE_CACHE_HINT = Object.freeze({
  cacheScope: "private",
  ttlMs: 0,
} satisfies CacheHint);

const SERVER_GUIDE = `# Apple Music MCP guide

1. Run JavaScript programs through the \`execute\` tool. Call \`help()\` inside a program for detailed topics (\`playlists\`, \`tracks\`, \`playback\`, \`writes\`, \`errors\`).
2. Call \`health()\` first when unsure whether Music is running, automation permission is granted, or writes are enabled.
3. Chain reads, filtering, deduplication, and summaries inside one \`execute\` call, and return only compact results.
4. \`playlists()\` and \`folders()\` are cached within a single run and cleared automatically after any playlist or folder write.
5. All writes require \`APPLE_MUSIC_MCP_ENABLE_WRITES=true\`. Set \`APPLE_MUSIC_MCP_DRY_RUN=true\` to preview writes without changing Music.
6. AppleScript writes apply immediately and are not rolled back on throw. Every write that ran is listed in the result's \`mutations\` array, even when \`ok\` is \`false\`.
7. Bulk \`add\` and \`remove\` accept 1-100 unique persistent track IDs per call; chunk larger arrays in JS and check \`missingTrackIds\`, \`failedTrackIds\`, and \`warnings\`.
8. Deleting a playlist requires \`delete({ confirm: true })\` after the user approves. Calling \`delete()\` without \`confirm: true\` inspects the playlist and reports its name and track count.
`;

export const registerResources = (server: McpServer, execFn?: ExecFn): void => {
  const playback = createPlaybackOperations(execFn);

  server.registerResource(
    "apple-music-guide",
    "music://guide",
    {
      cacheHint: STATIC_CATALOGUE_CACHE_HINT,
      description:
        "Safe usage, code-mode API rules, and write controls for this server.",
      mimeType: "text/markdown",
      title: "Apple Music MCP guide",
    },
    (uri) => ({
      contents: [
        { mimeType: "text/markdown", text: SERVER_GUIDE, uri: uri.href },
      ],
    })
  );

  server.registerResource(
    "now-playing",
    "music://now-playing",
    {
      cacheHint: LIVE_CACHE_HINT,
      description: "The current Apple Music track and playback state.",
      mimeType: "application/json",
      title: "Now playing",
    },
    async (uri) => ({
      contents: [
        {
          mimeType: "application/json",
          text: JSON.stringify(await playback.getNowPlaying()),
          uri: uri.href,
        },
      ],
    })
  );
};

export const registerPrompts = (server: McpServer): void => {
  server.registerPrompt(
    "curate-playlist",
    {
      // Built in two steps so `theme`, the required argument, stays first in prompts/list.
      argsSchema: z
        .object({
          theme: z
            .string()
            .trim()
            .min(1)
            .describe("Mood, genre, artist, era, or other theme."),
        })
        .extend({
          name: z
            .string()
            .trim()
            .min(1)
            .optional()
            .describe("Optional playlist name."),
        }),
      description:
        "Plan and create a bounded playlist from the local Apple Music library.",
      title: "Curate a playlist",
    },
    ({ theme, name }) => ({
      messages: [
        {
          content: {
            text: [
              `Curate an Apple Music playlist around: ${theme}.`,
              name === undefined
                ? "Choose a concise playlist name."
                : `Use the playlist name: ${name}.`,
              "Use execute to call health() and library.find(...) with explicit bounded criteria, and summarize the proposed tracks.",
              "Show the proposed tracks before creating anything unless I already approved creation.",
              "Create the playlist with createPlaylistFromCriteria(...) or createPlaylist(...) + add(...) only after approval, and report any partial failures from the mutations ledger.",
            ].join("\n"),
            type: "text" as const,
          },
          role: "user" as const,
        },
      ],
    })
  );

  server.registerPrompt(
    "library-overview",
    {
      description:
        "Inspect playlists, folders, and playback without changing Apple Music.",
      title: "Summarize my library",
    },
    () => ({
      messages: [
        {
          content: {
            text: "Use one execute call to run health(), player.nowPlaying(), folders(), and playlists(). Summarize my Apple Music library and current playback without running any writes.",
            type: "text" as const,
          },
          role: "user" as const,
        },
      ],
    })
  );
};
