import { describe, expect, test } from "bun:test";

import {
  Client,
  InMemoryTransport,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import type { ClientOptions } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import * as z from "zod/v4";

import type { ExecFn } from "./applescript/runner.js";
import type { RuntimeConfig } from "./config.js";
import { createServer } from "./server.js";
import type { CreateServerOptions } from "./server.js";

const READ_ONLY: RuntimeConfig = { dryRun: false, writesEnabled: false };
const WRITES_ENABLED: RuntimeConfig = { dryRun: false, writesEnabled: true };
const DRY_RUN_ENABLED: RuntimeConfig = { dryRun: true, writesEnabled: true };

const fakeNowPlayingExec: ExecFn = async (script) => {
  if (script.includes('if application "Music" is running')) {
    return await Promise.resolve({ stderr: "", stdout: '"running"' });
  }
  if (script.includes('tell application "Music" to launch')) {
    return await Promise.resolve({ stderr: "", stdout: '"ok"' });
  }
  return await Promise.resolve({
    stderr: "",
    stdout: JSON.stringify({
      album: "Modal Soul",
      artist: "Nujabes",
      duration: 240,
      name: "Feather",
      playerState: "playing",
      position: 12,
    }),
  });
};

const withClient = async <T>(
  run: (client: Client) => Promise<T>,
  options: {
    client?: ClientOptions;
    server?: CreateServerOptions;
  } = {}
): Promise<T> => {
  const server = createServer(options.server);
  const client = new Client(
    { name: "apple-music-mcp-test", version: "1.0.0" },
    options.client
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    return await run(client);
  } finally {
    await client.close();
    await server.close();
  }
};

const withHttpClient = async <T>(
  run: (client: Client) => Promise<T>,
  options: {
    client?: ClientOptions;
    server?: CreateServerOptions;
  } = {}
): Promise<T> => {
  const handler = createMcpHandler(() => createServer(options.server));
  const client = new Client(
    { name: "apple-music-mcp-http-test", version: "1.0.0" },
    options.client
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL("http://test.local/mcp"), {
      fetch: async (url, init) => await handler.fetch(new Request(url, init)),
    })
  );
  try {
    return await run(client);
  } finally {
    await client.close();
    await handler.close();
  }
};

describe("MCP server", () => {
  test("exposes only the execute tool with read-only annotations by default", async () => {
    const { tools } = await withClient(
      async (client) => await client.listTools(),
      { server: { config: READ_ONLY } }
    );
    expect(tools.map((tool) => tool.name)).toEqual(["execute"]);
    const [tool] = tools;
    expect(tool?.title).toBe("Run Apple Music Program");
    expect(tool?.description).toContain("Globals:");
    expect(tool?.annotations).toEqual({
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
      readOnlyHint: true,
    });
  });

  test("reflects writesEnabled in execute tool annotations", async () => {
    const { tools } = await withClient(
      async (client) => await client.listTools(),
      { server: { config: WRITES_ENABLED } }
    );
    expect(tools[0]?.annotations).toEqual({
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
      readOnlyHint: false,
    });
  });

  test("executes a JavaScript program and returns structuredContent", async () => {
    const result = await withClient(
      async (client) =>
        await client.callTool({
          arguments: {
            code: "const h = await health(); return { running: h.musicRunning, helpTopics: help() }",
          },
          name: "execute",
        }),
      { server: { config: READ_ONLY, execFn: fakeNowPlayingExec } }
    );
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      mutations: [],
      ok: true,
      value: {
        running: true,
      },
    });
  });

  test("returns isError with JSON payload and mutations when a program fails", async () => {
    const result = await withClient(
      async (client) =>
        await client.callTool({
          arguments: {
            code: 'await createPlaylist({ name: "Dry" }); throw new Error("stop")',
          },
          name: "execute",
        }),
      { server: { config: DRY_RUN_ENABLED, execFn: fakeNowPlayingExec } }
    );
    expect(result.isError).toBe(true);
    const [first] = result.content;
    expect(first?.type).toBe("text");
    if (first?.type === "text") {
      const payload = z
        .object({
          error: z.object({ message: z.string() }),
          mutations: z.array(z.object({ op: z.string() })),
          ok: z.boolean(),
        })
        .parse(JSON.parse(first.text));
      expect(payload.ok).toBe(false);
      expect(payload.error.message).toContain("stop");
      expect(payload.mutations.map((m) => m.op)).toEqual(["createPlaylist"]);
    }
  });

  test("serves resources and prompts with cache hints over 2026-07-28 HTTP", async () => {
    await withHttpClient(
      async (client) => {
        const tools = await client.listTools();
        expect(tools.tools.map((tool) => tool.name)).toEqual(["execute"]);
        expect(tools).toMatchObject({
          cacheScope: "private",
          ttlMs: 3_600_000,
        });

        const resources = await client.listResources();
        expect(resources.resources.map((r) => r.uri)).toEqual([
          "music://guide",
          "music://now-playing",
        ]);

        const guide = await client.readResource({ uri: "music://guide" });
        expect(guide).toMatchObject({
          cacheScope: "private",
          ttlMs: 3_600_000,
        });
        const [guideFirst] = guide.contents;
        if (guideFirst && "text" in guideFirst) {
          expect(guideFirst.text).toContain("execute");
        }

        const nowPlaying = await client.readResource({
          uri: "music://now-playing",
        });
        expect(nowPlaying).toMatchObject({ cacheScope: "private", ttlMs: 0 });
        const [nowFirst] = nowPlaying.contents;
        if (nowFirst && "text" in nowFirst) {
          expect(JSON.parse(nowFirst.text)).toMatchObject({ name: "Feather" });
        }

        const prompts = await client.listPrompts();
        expect(prompts.prompts.map((p) => p.name)).toEqual([
          "curate-playlist",
          "library-overview",
        ]);

        const curated = await client.getPrompt({
          arguments: { name: "Night Drive", theme: "synthwave" },
          name: "curate-playlist",
        });
        const promptText = curated.messages[0]?.content;
        if (promptText?.type === "text") {
          expect(promptText.text).toContain("execute");
          expect(promptText.text).toContain("Night Drive");
        }
      },
      {
        client: { versionNegotiation: { mode: "auto" } },
        server: { config: READ_ONLY, execFn: fakeNowPlayingExec },
      }
    );
  });
});
