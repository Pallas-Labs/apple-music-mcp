import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";

import type { ExecFn } from "./applescript/runner.js";
import { SERVER_NAME, SERVER_VERSION, runtimeConfig } from "./config.js";
import type { RuntimeConfig } from "./config.js";
import { DESCRIPTION } from "./help.js";
import { log } from "./logger.js";
import {
  registerPrompts,
  registerResources,
  STATIC_CATALOGUE_CACHE_HINT,
} from "./mcp-features.js";
import { createRuntime } from "./program.js";
import type { Limits, MusicRuntime, RuntimeOptions } from "./program.js";

const executeInputSchema = z.object({
  code: z
    .string()
    .min(1)
    .describe("JavaScript program to run against Apple Music."),
});

const mutationRecordSchema = z.object({
  dryRun: z.boolean().optional(),
  op: z.string(),
  summary: z.record(z.string(), z.unknown()),
  target: z.string().optional(),
});

const executeOutputSchema = z.object({
  logs: z.array(z.string()).optional(),
  ms: z.number(),
  mutations: z.array(mutationRecordSchema),
  ok: z.literal(true),
  value: z.unknown().optional(),
  warnings: z.array(z.string()).optional(),
});

export interface CreateServerOptions {
  config?: RuntimeConfig;
  execFn?: ExecFn;
  limits?: Partial<Limits>;
  runtime?: MusicRuntime;
}

export const createServer = (options: CreateServerOptions = {}): McpServer => {
  const config = options.config ?? runtimeConfig;
  const runtimeOptions: RuntimeOptions = { config };
  if (options.execFn !== undefined) {
    runtimeOptions.execFn = options.execFn;
  }
  if (options.limits !== undefined) {
    runtimeOptions.limits = options.limits;
  }
  const runtime = options.runtime ?? createRuntime(runtimeOptions);

  const server = new McpServer(
    {
      description:
        "Code-mode read/write access to Apple Music playlists, folders, tracks, and playback on macOS. Run JavaScript programs through execute; AppleScript mutations are non-atomic.",
      name: SERVER_NAME,
      title: "Apple Music MCP",
      version: SERVER_VERSION,
      websiteUrl: "https://github.com/Pallas-Labs/apple-music-mcp",
    },
    {
      cacheHints: {
        "prompts/list": STATIC_CATALOGUE_CACHE_HINT,
        "resources/list": STATIC_CATALOGUE_CACHE_HINT,
        "resources/templates/list": STATIC_CATALOGUE_CACHE_HINT,
        "server/discover": STATIC_CATALOGUE_CACHE_HINT,
        "tools/list": STATIC_CATALOGUE_CACHE_HINT,
      },
      capabilities: {
        prompts: {},
        resources: {},
        tools: {},
      },
      instructions:
        "Use execute to run JavaScript programs against Apple Music. Call health() first when unsure whether Music is running or writes are enabled. Call help(topic) inside execute for detailed rules. Writes require APPLE_MUSIC_MCP_ENABLE_WRITES=true and are non-atomic; inspect the returned mutations array and warnings. See music://guide.",
    }
  );

  server.registerTool(
    "execute",
    {
      annotations: {
        destructiveHint: config.writesEnabled,
        idempotentHint: false,
        openWorldHint: false,
        readOnlyHint: !config.writesEnabled,
      },
      description: DESCRIPTION,
      inputSchema: executeInputSchema,
      outputSchema: executeOutputSchema,
      title: "Run Apple Music Program",
    },
    async ({ code }, ctx) => {
      const result = await runtime.execute(code, { signal: ctx.mcpReq.signal });
      if (!result.ok) {
        log("execute_error", {
          code: result.error.code,
          durationMs: result.ms,
          message: result.error.message,
          mutationCount: result.mutations.length,
        });
        return {
          content: [{ text: JSON.stringify(result), type: "text" as const }],
          isError: true,
        };
      }

      log("execute_success", {
        durationMs: result.ms,
        mutationCount: result.mutations.length,
        warningCount: result.warnings?.length ?? 0,
      });

      return {
        content: [{ text: JSON.stringify(result), type: "text" as const }],
        structuredContent: result,
      };
    }
  );

  registerResources(server, options.execFn);
  registerPrompts(server);

  return server;
};
