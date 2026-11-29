// Code-mode runtime: one execute() runs one JavaScript program in psychoscript against
// Apple Music operations, with run-scoped playlist/folder caching and a mutation ledger.
import { HostFailure, Runtime } from "psychoscript";
import type { Diagnostic, Json } from "psychoscript";
import * as z from "zod/v4";

import type { ExecFn } from "./applescript/runner.js";
import { runtimeConfig } from "./config.js";
import type { RuntimeConfig } from "./config.js";
import { help } from "./help.js";
import type { SandboxInput } from "./help.js";
import { withMutationLock } from "./mutation-lock.js";
import {
  createFolderInputSchema,
  createFolderOperations,
  listFoldersInputSchema,
} from "./tools/folders.js";
import type { Folder } from "./tools/folders.js";
import { createHealthOperations } from "./tools/health.js";
import type { MusicHealth } from "./tools/health.js";
import {
  createLibraryOperations,
  planTrackWrites,
  updateTrackInputSchema,
} from "./tools/library.js";
import { createMoveOperations, movePlaylistInputSchema } from "./tools/move.js";
import {
  createPlaybackOperations,
  playInputSchema,
  playbackControlInputSchema,
  setPlayerInputSchema,
} from "./tools/playback.js";
import type {
  NowPlaying,
  PlaybackAction,
  PlaybackControlResult,
  PlayerSettings,
  PlayerStatus,
  PlayResult,
  PlayTarget,
} from "./tools/playback.js";
import {
  assertEditable,
  createPlaylistEditOperations,
  deletePlaylistInputSchema,
  describeTracks,
  renamePlaylistInputSchema,
  toPlaylist,
} from "./tools/playlist-edits.js";
import {
  createPlaylistFromCriteriaInputSchema,
  createPlaylistInputSchema,
  createPlaylistOperations,
  listPlaylistsInputSchema,
} from "./tools/playlists.js";
import type { Playlist } from "./tools/playlists.js";
import {
  createSearchOperations,
  searchLibraryInputSchema,
} from "./tools/search.js";
import {
  createTrackOperations,
  getPlaylistTracksInputSchema,
  trackCriteriaSchema,
  trackIdsSchema,
} from "./tools/tracks.js";
import type {
  AddTracksResult,
  FindTracksResult,
  PlaylistTracksResult,
  RemoveTracksResult,
} from "./tools/tracks.js";
import { MusicToolError } from "./types.js";
import type { DiagnosticData, Track, TrackCriteria } from "./types.js";

export { DESCRIPTION } from "./help.js";

export interface Limits {
  maxOutputBytes: number;
  timeoutMs: number;
}

const DEFAULT_LIMITS: Limits = {
  maxOutputBytes: 256 * 1024,
  timeoutMs: 180_000,
};

export type MutationOp =
  | "addTracks"
  | "createFolder"
  | "createPlaylist"
  | "createPlaylistFromCriteria"
  | "deletePlaylist"
  | "movePlaylist"
  | "play"
  | "playbackControl"
  | "removeTracks"
  | "renamePlaylist"
  | "setPlayer"
  | "updateTrack";

export interface MutationRecord {
  dryRun?: boolean;
  op: MutationOp;
  summary: DiagnosticData;
  target?: string;
}

export interface ExecuteError {
  code: string;
  location?: {
    column: number;
    line: number;
  };
  message: string;
}

export type ExecuteResult =
  | {
      logs?: string[];
      ms: number;
      mutations: MutationRecord[];
      ok: true;
      value: Json;
      warnings?: string[];
    }
  | {
      error: ExecuteError;
      logs?: string[];
      ms: number;
      mutations: MutationRecord[];
      ok: false;
      warnings?: string[];
    };

export interface RuntimeOptions {
  config?: RuntimeConfig;
  execFn?: ExecFn;
  limits?: Partial<Limits>;
}

export interface FolderHandle {
  id: string;
  isRoot: boolean;
  name: string;
  parentId?: string;
  playlists: () => Promise<Playlist[]>;
  rename: (name: SandboxInput) => Promise<Playlist>;
}

export interface PlaylistHandle {
  add: (trackIds: SandboxInput) => Promise<AddTracksResult>;
  allTracks: (o?: SandboxInput) => Promise<Track[]>;
  delete: (
    o?: SandboxInput
  ) => Promise<{ deletedPlaylistId: string; name: string }>;
  folderId?: string;
  id: string;
  isSmart: boolean;
  move: (folderId: SandboxInput) => Promise<Playlist>;
  name: string;
  play: (o?: SandboxInput) => Promise<PlayResult>;
  remove: (trackIds: SandboxInput) => Promise<RemoveTracksResult>;
  rename: (name: SandboxInput) => Promise<Playlist>;
  trackCount?: number;
  tracks: (o?: SandboxInput) => Promise<PlaylistTracksResult>;
}

export interface CriteriaPlaylistResult {
  added: number;
  addedTrackIds: string[];
  failedTrackIds: string[];
  matched: number;
  missingTrackIds: string[];
  playlist: PlaylistHandle;
  requested: number;
  scanned: number;
  truncated: boolean;
}

export interface HealthResult extends MusicHealth {
  dryRun: boolean;
  writesEnabled: boolean;
}

interface MusicOperations {
  edits: ReturnType<typeof createPlaylistEditOperations>;
  folders: ReturnType<typeof createFolderOperations>;
  health: ReturnType<typeof createHealthOperations>;
  library: ReturnType<typeof createLibraryOperations>;
  move: ReturnType<typeof createMoveOperations>;
  playback: ReturnType<typeof createPlaybackOperations>;
  playlists: ReturnType<typeof createPlaylistOperations>;
  search: ReturnType<typeof createSearchOperations>;
  tracks: ReturnType<typeof createTrackOperations>;
}

interface RunState {
  allPlaylistsPromise: Promise<Playlist[]> | undefined;
  dryRunFolders: Map<string, Folder>;
  dryRunPlaylists: Map<string, Playlist>;
  dryRunSeq: number;
  foldersCache: Map<boolean, Promise<Folder[]>>;
  mutations: MutationRecord[];
  warnings: string[];
}

const idOrNameSchema = z.string().trim().min(1);
const allTracksOptionsSchema = z
  .object({
    max: z.number().int().min(1).max(10_000).optional(),
  })
  .optional();
const playlistPlayOptionsSchema = z
  .object({
    shuffle: z.boolean().optional(),
  })
  .optional();
const deleteOptionsSchema = z
  .object({
    confirm: z.boolean().optional(),
  })
  .optional();
const searchOptionsSchema = z
  .object({
    limit: z.number().int().min(1).max(50).optional(),
  })
  .optional();
const playlistTracksOptionsSchema = z
  .object({
    limit: z.number().int().min(1).max(100).optional(),
    offset: z.number().int().min(0).optional(),
  })
  .optional();
const updateTrackPatchSchema = z.object({
  disliked: z.boolean().optional(),
  favorited: z.boolean().optional(),
  rating: z.number().int().min(0).max(5).optional(),
});

const formatZodIssues = (error: z.ZodError): string =>
  error.issues
    .map((issue) => {
      const path = issue.path.join(".");
      return path.length > 0 ? `${path}: ${issue.message}` : issue.message;
    })
    .join("; ");

const validate = <T>(schema: z.ZodType<T>, value: SandboxInput): T => {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new MusicToolError(
      "validation_error",
      formatZodIssues(parsed.error) || "Invalid arguments."
    );
  }
  return parsed.data;
};

const hostAsync = async <T>(fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof HostFailure) {
      throw error;
    }
    if (error instanceof MusicToolError) {
      throw new HostFailure(error.code, error.message);
    }
    if (error instanceof Error) {
      throw new HostFailure("script_error", error.message);
    }
    throw new HostFailure("script_error", String(error));
  }
};

const WRITES_DISABLED_MESSAGE =
  "Writes are disabled. Set APPLE_MUSIC_MCP_ENABLE_WRITES=true to enable mutations.";

const createOperations = (execFn?: ExecFn): MusicOperations => ({
  edits: createPlaylistEditOperations(execFn),
  folders: createFolderOperations(execFn),
  health: createHealthOperations(execFn),
  library: createLibraryOperations(execFn),
  move: createMoveOperations(execFn),
  playback: createPlaybackOperations(execFn),
  playlists: createPlaylistOperations(execFn),
  search: createSearchOperations(execFn),
  tracks: createTrackOperations(execFn),
});

interface RunContext {
  config: RuntimeConfig;
  ops: MusicOperations;
  run: RunState;
}

const nextDryRunId = (run: RunState): string => {
  run.dryRunSeq += 1;
  return `DRYRUN${String(run.dryRunSeq).padStart(10, "0")}`;
};

const assertWritesEnabled = (config: RuntimeConfig): void => {
  if (!config.writesEnabled) {
    throw new MusicToolError("validation_error", WRITES_DISABLED_MESSAGE);
  }
};

const invalidateTreeCache = (run: RunState): void => {
  run.allPlaylistsPromise = undefined;
  run.foldersCache.clear();
};

const recordMutation = (
  run: RunState,
  op: MutationOp,
  summary: DiagnosticData,
  options?: { dryRun?: boolean; target?: string }
): void => {
  const entry: MutationRecord = { op, summary };
  if (options?.target !== undefined) {
    entry.target = options.target;
  }
  if (options?.dryRun === true) {
    entry.dryRun = true;
  }
  run.mutations.push(entry);
};

const warnPartialFailure = (
  run: RunState,
  op: string,
  target: string,
  missingCount: number,
  failedCount: number
): void => {
  const parts: string[] = [];
  if (missingCount > 0) {
    parts.push(`${missingCount} missing`);
  }
  if (failedCount > 0) {
    parts.push(`${failedCount} failed`);
  }
  if (parts.length > 0) {
    run.warnings.push(`${op} on ${target}: ${parts.join(", ")}`);
  }
};

const getAllPlaylists = async ({
  ops,
  run,
}: RunContext): Promise<Playlist[]> => {
  if (run.allPlaylistsPromise === undefined) {
    const pending = ops.playlists.listPlaylists({ includeRoot: true });
    run.allPlaylistsPromise = pending;
    try {
      return await pending;
    } catch (error) {
      if (run.allPlaylistsPromise === pending) {
        run.allPlaylistsPromise = undefined;
      }
      throw error;
    }
  }
  return await run.allPlaylistsPromise;
};

const getFolders = async (
  { ops, run }: RunContext,
  includeEmpty: boolean
): Promise<Folder[]> => {
  const existing = run.foldersCache.get(includeEmpty);
  if (existing !== undefined) {
    return await existing;
  }
  const pending = ops.folders.listFolders(includeEmpty);
  run.foldersCache.set(includeEmpty, pending);
  try {
    return await pending;
  } catch (error) {
    if (run.foldersCache.get(includeEmpty) === pending) {
      run.foldersCache.delete(includeEmpty);
    }
    throw error;
  }
};

const filterPlaylists = (
  all: readonly Playlist[],
  folderId: string | undefined,
  includeRoot: boolean
): Playlist[] =>
  all
    .filter((item) => {
      if (folderId !== undefined) {
        return item.folderId === folderId;
      }
      if (!includeRoot) {
        return item.folderId !== undefined;
      }
      return true;
    })
    .map((item) => ({ ...item }));

const resolveFolder = async (
  ctx: RunContext,
  idOrName: string
): Promise<Folder> => {
  const dryRunMatch = ctx.run.dryRunFolders.get(idOrName);
  if (dryRunMatch !== undefined) {
    return dryRunMatch;
  }
  const list = await getFolders(ctx, true);
  const byId = list.find((item) => item.id === idOrName);
  if (byId !== undefined) {
    return byId;
  }
  const lower = idOrName.toLowerCase();
  const byName = list.filter((item) => item.name.toLowerCase() === lower);
  if (byName.length === 1 && byName[0] !== undefined) {
    return byName[0];
  }
  if (byName.length > 1) {
    const ids = byName.map((item) => item.id).join(", ");
    throw new MusicToolError(
      "validation_error",
      `Multiple folders are named "${idOrName}". Pass a persistent ID instead: ${ids}.`
    );
  }
  throw new MusicToolError("not_found", `No folder matched "${idOrName}".`);
};

const resolvePlaylist = async (
  ctx: RunContext,
  idOrName: string
): Promise<Playlist> => {
  const dryRunMatch = ctx.run.dryRunPlaylists.get(idOrName);
  if (dryRunMatch !== undefined) {
    return dryRunMatch;
  }
  const list = await getAllPlaylists(ctx);
  const byId = list.find((item) => item.id === idOrName);
  if (byId !== undefined) {
    return byId;
  }
  const lower = idOrName.toLowerCase();
  const byName = list.filter((item) => item.name.toLowerCase() === lower);
  if (byName.length === 1 && byName[0] !== undefined) {
    return byName[0];
  }
  if (byName.length > 1) {
    const ids = byName.map((item) => item.id).join(", ");
    throw new MusicToolError(
      "validation_error",
      `Multiple playlists are named "${idOrName}". Pass a persistent ID instead: ${ids}.`
    );
  }
  const folderList = await getFolders(ctx, true);
  const folderMatch = folderList.find((item) => item.id === idOrName);
  if (folderMatch !== undefined) {
    throw new MusicToolError(
      "validation_error",
      `"${folderMatch.name}" is a folder, not a playlist. Use folder() instead.`
    );
  }
  throw new MusicToolError("not_found", `No playlist matched "${idOrName}".`);
};

const renamePlaylistOrFolder = async (
  ctx: RunContext,
  playlistId: string,
  name: SandboxInput
): Promise<Playlist> => {
  assertWritesEnabled(ctx.config);
  const parsed = validate(renamePlaylistInputSchema, { name, playlistId });
  if (ctx.config.dryRun) {
    const existing = ctx.run.dryRunPlaylists.get(parsed.playlistId);
    const updated: Playlist = {
      id: parsed.playlistId,
      isSmart: existing?.isSmart ?? false,
      name: parsed.name,
      trackCount: existing?.trackCount ?? 0,
    };
    if (existing?.folderId !== undefined) {
      updated.folderId = existing.folderId;
    }
    if (existing !== undefined) {
      ctx.run.dryRunPlaylists.set(parsed.playlistId, updated);
    }
    const existingFolder = ctx.run.dryRunFolders.get(parsed.playlistId);
    if (existingFolder !== undefined) {
      ctx.run.dryRunFolders.set(parsed.playlistId, {
        ...existingFolder,
        name: parsed.name,
      });
    }
    recordMutation(
      ctx.run,
      "renamePlaylist",
      { id: updated.id, name: updated.name },
      { dryRun: true, target: updated.id }
    );
    return updated;
  }
  const playlist = await withMutationLock(async () =>
    toPlaylist(await ctx.ops.edits.rename(parsed.playlistId, parsed.name))
  );
  invalidateTreeCache(ctx.run);
  recordMutation(
    ctx.run,
    "renamePlaylist",
    { id: playlist.id, name: playlist.name },
    { target: playlist.id }
  );
  return playlist;
};

const playTarget = async (
  ctx: RunContext,
  input: SandboxInput
): Promise<PlayResult> => {
  assertWritesEnabled(ctx.config);
  const parsed = validate(playInputSchema, input);
  const target: PlayTarget =
    parsed.playlistId === undefined
      ? { id: parsed.trackId ?? "", kind: "track" }
      : { id: parsed.playlistId, kind: "playlist" };
  if (ctx.config.dryRun) {
    const result: PlayResult = { playerState: "playing", track: null };
    recordMutation(
      ctx.run,
      "play",
      { id: target.id, kind: target.kind, playerState: result.playerState },
      { dryRun: true, target: target.id }
    );
    return result;
  }
  const result = await withMutationLock(
    async () => await ctx.ops.playback.play(target, parsed.shuffle)
  );
  recordMutation(
    ctx.run,
    "play",
    { id: target.id, kind: target.kind, playerState: result.playerState },
    { target: target.id }
  );
  return result;
};

const readAllPlaylistTracks = async (
  ctx: RunContext,
  playlistId: string,
  max: number
): Promise<Track[]> => {
  if (ctx.run.dryRunPlaylists.has(playlistId)) {
    return [];
  }
  const collected: Track[] = [];
  const readPage = async (offset: number): Promise<Track[]> => {
    const remaining = max - collected.length;
    if (remaining <= 0) {
      return collected;
    }
    const page = await ctx.ops.tracks.getPlaylistTracks(
      playlistId,
      offset,
      Math.min(100, remaining)
    );
    collected.push(...page.tracks);
    if (
      page.tracks.length === 0 ||
      collected.length >= page.total ||
      collected.length >= max
    ) {
      return collected;
    }
    return await readPage(offset + page.tracks.length);
  };
  return await readPage(0);
};

const makeFolderHandle = (ctx: RunContext, folder: Folder): FolderHandle => {
  const handle: FolderHandle = {
    id: folder.id,
    isRoot: folder.isRoot,
    name: folder.name,
    playlists: async () =>
      await hostAsync(async () => {
        const all = await getAllPlaylists(ctx);
        return filterPlaylists(all, folder.id, true);
      }),
    rename: async (name) =>
      await hostAsync(
        async () => await renamePlaylistOrFolder(ctx, folder.id, name)
      ),
  };
  if (folder.parentId !== undefined) {
    handle.parentId = folder.parentId;
  }
  return handle;
};

const addToPlaylist = async (
  ctx: RunContext,
  playlistId: string,
  trackIds: SandboxInput
): Promise<AddTracksResult> => {
  assertWritesEnabled(ctx.config);
  const ids = validate(trackIdsSchema, trackIds);
  if (ctx.config.dryRun) {
    const result: AddTracksResult = {
      added: ids.length,
      addedTrackIds: ids,
      failedTrackIds: [],
      missingTrackIds: [],
      playlistId,
      requested: ids.length,
    };
    recordMutation(
      ctx.run,
      "addTracks",
      {
        added: result.added,
        failed: 0,
        missing: 0,
        playlistId,
        requested: result.requested,
      },
      { dryRun: true, target: playlistId }
    );
    return result;
  }
  const result = await withMutationLock(
    async () => await ctx.ops.tracks.addTracksToPlaylist(playlistId, ids)
  );
  recordMutation(
    ctx.run,
    "addTracks",
    {
      added: result.added,
      failed: result.failedTrackIds.length,
      missing: result.missingTrackIds.length,
      playlistId,
      requested: result.requested,
    },
    { target: playlistId }
  );
  warnPartialFailure(
    ctx.run,
    "addTracks",
    playlistId,
    result.missingTrackIds.length,
    result.failedTrackIds.length
  );
  return result;
};

const removeFromPlaylist = async (
  ctx: RunContext,
  playlistId: string,
  trackIds: SandboxInput
): Promise<RemoveTracksResult> => {
  assertWritesEnabled(ctx.config);
  const ids = validate(trackIdsSchema, trackIds);
  if (ctx.config.dryRun) {
    const result: RemoveTracksResult = {
      failedTrackIds: [],
      missingTrackIds: [],
      playlistId,
      removed: ids.length,
      removedTrackIds: ids,
      requested: ids.length,
    };
    recordMutation(
      ctx.run,
      "removeTracks",
      {
        failed: 0,
        missing: 0,
        playlistId,
        removed: result.removed,
        requested: result.requested,
      },
      { dryRun: true, target: playlistId }
    );
    return result;
  }
  const result = await withMutationLock(
    async () => await ctx.ops.tracks.removeTracksFromPlaylist(playlistId, ids)
  );
  recordMutation(
    ctx.run,
    "removeTracks",
    {
      failed: result.failedTrackIds.length,
      missing: result.missingTrackIds.length,
      playlistId,
      removed: result.removed,
      requested: result.requested,
    },
    { target: playlistId }
  );
  warnPartialFailure(
    ctx.run,
    "removeTracks",
    playlistId,
    result.missingTrackIds.length,
    result.failedTrackIds.length
  );
  return result;
};

const movePlaylistToFolder = async (
  ctx: RunContext,
  playlist: Playlist,
  targetFolderId: SandboxInput
): Promise<Playlist> => {
  assertWritesEnabled(ctx.config);
  const parsed = validate(movePlaylistInputSchema, {
    playlistId: playlist.id,
    targetFolderId,
  });
  if (ctx.config.dryRun) {
    const moved: Playlist = {
      folderId: parsed.targetFolderId,
      id: parsed.playlistId,
      isSmart: playlist.isSmart,
      name: playlist.name,
      trackCount: playlist.trackCount ?? 0,
    };
    if (ctx.run.dryRunPlaylists.has(parsed.playlistId)) {
      ctx.run.dryRunPlaylists.set(parsed.playlistId, moved);
    }
    recordMutation(
      ctx.run,
      "movePlaylist",
      { folderId: moved.folderId, id: moved.id, name: moved.name },
      { dryRun: true, target: moved.id }
    );
    return moved;
  }
  const moved = await withMutationLock(
    async () =>
      await ctx.ops.move.movePlaylist({
        playlistId: parsed.playlistId,
        targetFolderId: parsed.targetFolderId,
      })
  );
  invalidateTreeCache(ctx.run);
  recordMutation(
    ctx.run,
    "movePlaylist",
    { folderId: moved.folderId, id: moved.id, name: moved.name },
    { target: moved.id }
  );
  return moved;
};

const deleteUserPlaylist = async (
  ctx: RunContext,
  playlist: Playlist,
  options: SandboxInput
): Promise<{ deletedPlaylistId: string; name: string }> => {
  assertWritesEnabled(ctx.config);
  const opts = validate(deleteOptionsSchema, options);
  const parsed = validate(deletePlaylistInputSchema, {
    confirm: opts?.confirm,
    playlistId: playlist.id,
  });
  if (ctx.config.dryRun) {
    ctx.run.dryRunPlaylists.delete(parsed.playlistId);
    const result = {
      deletedPlaylistId: parsed.playlistId,
      name: playlist.name,
    };
    recordMutation(
      ctx.run,
      "deletePlaylist",
      { id: result.deletedPlaylistId, name: result.name },
      { dryRun: true, target: result.deletedPlaylistId }
    );
    return result;
  }
  if (parsed.confirm !== true) {
    const info = await ctx.ops.edits.describe(parsed.playlistId);
    assertEditable(info, "delete");
    const summary = `"${info.name}" (${describeTracks(info.trackCount)})`;
    throw new MusicToolError(
      "validation_error",
      `Ask the user to approve deleting ${summary}, then call delete({ confirm: true }).`
    );
  }
  const deleted = await withMutationLock(
    async () => await ctx.ops.edits.delete(parsed.playlistId)
  );
  invalidateTreeCache(ctx.run);
  recordMutation(
    ctx.run,
    "deletePlaylist",
    { id: deleted.id, name: deleted.name, trackCount: deleted.trackCount },
    { target: deleted.id }
  );
  return { deletedPlaylistId: deleted.id, name: deleted.name };
};

const makePlaylistHandle = (
  ctx: RunContext,
  playlist: Playlist
): PlaylistHandle => {
  const handle: PlaylistHandle = {
    add: async (trackIds) =>
      await hostAsync(
        async () => await addToPlaylist(ctx, playlist.id, trackIds)
      ),
    allTracks: async (options) =>
      await hostAsync(async () => {
        const parsed = validate(allTracksOptionsSchema, options);
        return await readAllPlaylistTracks(
          ctx,
          playlist.id,
          parsed?.max ?? 1000
        );
      }),
    delete: async (options) =>
      await hostAsync(
        async () => await deleteUserPlaylist(ctx, playlist, options)
      ),
    id: playlist.id,
    isSmart: playlist.isSmart,
    move: async (folderId) =>
      await hostAsync(
        async () => await movePlaylistToFolder(ctx, playlist, folderId)
      ),
    name: playlist.name,
    play: async (options) =>
      await hostAsync(async () => {
        const parsed = validate(playlistPlayOptionsSchema, options);
        return await playTarget(ctx, {
          playlistId: playlist.id,
          shuffle: parsed?.shuffle,
        });
      }),
    remove: async (trackIds) =>
      await hostAsync(
        async () => await removeFromPlaylist(ctx, playlist.id, trackIds)
      ),
    rename: async (name) =>
      await hostAsync(
        async () => await renamePlaylistOrFolder(ctx, playlist.id, name)
      ),
    tracks: async (options) =>
      await hostAsync(async () => {
        const opts = validate(playlistTracksOptionsSchema, options);
        const parsed = validate(getPlaylistTracksInputSchema, {
          limit: opts?.limit,
          offset: opts?.offset,
          playlistId: playlist.id,
        });
        if (ctx.run.dryRunPlaylists.has(playlist.id)) {
          return {
            limit: parsed.limit ?? 50,
            offset: parsed.offset ?? 0,
            total: 0,
            tracks: [],
          };
        }
        return await ctx.ops.tracks.getPlaylistTracks(
          parsed.playlistId,
          parsed.offset ?? 0,
          parsed.limit ?? 50
        );
      }),
  };
  if (playlist.folderId !== undefined) {
    handle.folderId = playlist.folderId;
  }
  if (playlist.trackCount !== undefined) {
    handle.trackCount = playlist.trackCount;
  }
  return handle;
};

const createFolderGlobal = async (
  ctx: RunContext,
  input: SandboxInput
): Promise<FolderHandle> => {
  assertWritesEnabled(ctx.config);
  const parsed = validate(createFolderInputSchema, input);
  if (ctx.config.dryRun) {
    const folder: Folder = {
      id: nextDryRunId(ctx.run),
      isRoot: parsed.parentId === undefined,
      name: parsed.name,
    };
    if (parsed.parentId !== undefined) {
      folder.parentId = parsed.parentId;
    }
    ctx.run.dryRunFolders.set(folder.id, folder);
    recordMutation(
      ctx.run,
      "createFolder",
      { id: folder.id, name: folder.name, parentId: folder.parentId },
      { dryRun: true, target: folder.id }
    );
    return makeFolderHandle(ctx, folder);
  }
  const folder = await withMutationLock(
    async () =>
      await ctx.ops.folders.createFolder({
        name: parsed.name,
        parentId: parsed.parentId,
      })
  );
  invalidateTreeCache(ctx.run);
  recordMutation(
    ctx.run,
    "createFolder",
    { id: folder.id, name: folder.name, parentId: folder.parentId },
    { target: folder.id }
  );
  return makeFolderHandle(ctx, folder);
};

const createPlaylistGlobal = async (
  ctx: RunContext,
  input: SandboxInput
): Promise<PlaylistHandle> => {
  assertWritesEnabled(ctx.config);
  const parsed = validate(createPlaylistInputSchema, input);
  if (ctx.config.dryRun) {
    const playlist: Playlist = {
      id: nextDryRunId(ctx.run),
      isSmart: false,
      name: parsed.name,
      trackCount: 0,
    };
    if (parsed.folderId !== undefined) {
      playlist.folderId = parsed.folderId;
    }
    ctx.run.dryRunPlaylists.set(playlist.id, playlist);
    recordMutation(
      ctx.run,
      "createPlaylist",
      { folderId: playlist.folderId, id: playlist.id, name: playlist.name },
      { dryRun: true, target: playlist.id }
    );
    return makePlaylistHandle(ctx, playlist);
  }
  const playlist = await withMutationLock(
    async () =>
      await ctx.ops.playlists.createPlaylist({
        folderId: parsed.folderId,
        name: parsed.name,
      })
  );
  invalidateTreeCache(ctx.run);
  recordMutation(
    ctx.run,
    "createPlaylist",
    { folderId: playlist.folderId, id: playlist.id, name: playlist.name },
    { target: playlist.id }
  );
  return makePlaylistHandle(ctx, playlist);
};

const createPlaylistFromCriteriaGlobal = async (
  ctx: RunContext,
  input: SandboxInput
): Promise<CriteriaPlaylistResult> => {
  assertWritesEnabled(ctx.config);
  const parsed = validate(createPlaylistFromCriteriaInputSchema, input);
  if (ctx.config.dryRun) {
    const playlist: Playlist = {
      id: nextDryRunId(ctx.run),
      isSmart: false,
      name: parsed.name,
      trackCount: 0,
    };
    if (parsed.folderId !== undefined) {
      playlist.folderId = parsed.folderId;
    }
    ctx.run.dryRunPlaylists.set(playlist.id, playlist);
    recordMutation(
      ctx.run,
      "createPlaylistFromCriteria",
      {
        added: 0,
        failed: 0,
        id: playlist.id,
        matched: 0,
        missing: 0,
        name: playlist.name,
        requested: 0,
        truncated: false,
      },
      { dryRun: true, target: playlist.id }
    );
    return {
      added: 0,
      addedTrackIds: [],
      failedTrackIds: [],
      matched: 0,
      missingTrackIds: [],
      playlist: makePlaylistHandle(ctx, playlist),
      requested: 0,
      scanned: 0,
      truncated: false,
    };
  }
  // Search outside the mutation lock so other writes can proceed during long scans.
  const tracks = await ctx.ops.tracks.findTracks(parsed.criteria);
  const { addResult, playlist } = await withMutationLock(async () => {
    const created = await ctx.ops.playlists.createPlaylist({
      folderId: parsed.folderId,
      name: parsed.name,
    });
    const added: AddTracksResult =
      tracks.tracks.length === 0
        ? {
            added: 0,
            addedTrackIds: [],
            failedTrackIds: [],
            missingTrackIds: [],
            playlistId: created.id,
            requested: 0,
          }
        : await ctx.ops.tracks.addTracksToPlaylist(
            created.id,
            tracks.tracks.map((track) => track.id)
          );
    return { addResult: added, playlist: created };
  });
  invalidateTreeCache(ctx.run);
  const updatedPlaylist: Playlist = {
    ...playlist,
    trackCount: addResult.added,
  };
  recordMutation(
    ctx.run,
    "createPlaylistFromCriteria",
    {
      added: addResult.added,
      failed: addResult.failedTrackIds.length,
      id: updatedPlaylist.id,
      matched: tracks.totalMatched,
      missing: addResult.missingTrackIds.length,
      name: updatedPlaylist.name,
      requested: addResult.requested,
      truncated: tracks.truncated,
    },
    { target: updatedPlaylist.id }
  );
  warnPartialFailure(
    ctx.run,
    "createPlaylistFromCriteria",
    updatedPlaylist.id,
    addResult.missingTrackIds.length,
    addResult.failedTrackIds.length
  );
  return {
    added: addResult.added,
    addedTrackIds: addResult.addedTrackIds,
    failedTrackIds: addResult.failedTrackIds,
    matched: tracks.totalMatched,
    missingTrackIds: addResult.missingTrackIds,
    playlist: makePlaylistHandle(ctx, updatedPlaylist),
    requested: addResult.requested,
    scanned: tracks.scanned,
    truncated: tracks.truncated,
  };
};

const updateTrackGlobal = async (
  ctx: RunContext,
  trackId: SandboxInput,
  patch: SandboxInput
) => {
  assertWritesEnabled(ctx.config);
  const patchObj = validate(updateTrackPatchSchema, patch);
  const parsed = validate(updateTrackInputSchema, {
    ...patchObj,
    trackId,
  });
  const writes = planTrackWrites(parsed);
  if (ctx.config.dryRun) {
    const result = {
      disliked: writes.disliked ?? false,
      favorited: writes.favorited ?? false,
      rating: parsed.rating ?? 0,
      trackId: parsed.trackId,
    };
    recordMutation(ctx.run, "updateTrack", result, {
      dryRun: true,
      target: parsed.trackId,
    });
    return result;
  }
  const result = await withMutationLock(
    async () => await ctx.ops.library.updateTrack(parsed.trackId, writes)
  );
  recordMutation(ctx.run, "updateTrack", result, { target: parsed.trackId });
  return result;
};

const controlPlaybackGlobal = async (
  ctx: RunContext,
  action: SandboxInput
): Promise<PlaybackControlResult> => {
  assertWritesEnabled(ctx.config);
  const parsed = validate(playbackControlInputSchema, { action });
  if (ctx.config.dryRun) {
    const playerState: "paused" | "playing" =
      parsed.action === "pause" ? "paused" : "playing";
    const result: PlaybackControlResult = {
      action: parsed.action,
      playerState,
      success: true,
    };
    recordMutation(
      ctx.run,
      "playbackControl",
      { action: parsed.action, playerState },
      { dryRun: true }
    );
    return result;
  }
  const result = await withMutationLock(
    async () => await ctx.ops.playback.controlPlayback(parsed.action)
  );
  recordMutation(ctx.run, "playbackControl", {
    action: result.action,
    playerState: result.playerState,
  });
  return result;
};

const setPlayerGlobal = async (
  ctx: RunContext,
  settings: SandboxInput
): Promise<PlayerStatus> => {
  assertWritesEnabled(ctx.config);
  const parsed: PlayerSettings = validate(setPlayerInputSchema, settings);
  if (ctx.config.dryRun) {
    const status: PlayerStatus = {
      playerState: "stopped",
      position: parsed.position ?? 0,
      repeat: parsed.repeat ?? "off",
      shuffle: parsed.shuffle ?? false,
      volume: parsed.volume ?? 0,
    };
    recordMutation(ctx.run, "setPlayer", status, { dryRun: true });
    return status;
  }
  const status = await withMutationLock(
    async () => await ctx.ops.playback.setPlayer(parsed)
  );
  recordMutation(ctx.run, "setPlayer", status);
  return status;
};

const buildGlobals = (ctx: RunContext) => ({
  createFolder: async (input: SandboxInput): Promise<FolderHandle> =>
    await hostAsync(async () => await createFolderGlobal(ctx, input)),
  createPlaylist: async (input: SandboxInput): Promise<PlaylistHandle> =>
    await hostAsync(async () => await createPlaylistGlobal(ctx, input)),
  createPlaylistFromCriteria: async (
    input: SandboxInput
  ): Promise<CriteriaPlaylistResult> =>
    await hostAsync(
      async () => await createPlaylistFromCriteriaGlobal(ctx, input)
    ),
  folder: async (idOrName: SandboxInput): Promise<FolderHandle> =>
    await hostAsync(async () => {
      const key = validate(idOrNameSchema, idOrName);
      const found = await resolveFolder(ctx, key);
      return makeFolderHandle(ctx, found);
    }),
  folders: async (options?: SandboxInput): Promise<Folder[]> =>
    await hostAsync(async () => {
      const parsed =
        options === undefined ? {} : validate(listFoldersInputSchema, options);
      const list = await getFolders(ctx, parsed.includeEmpty ?? true);
      return list.map((item) => ({ ...item }));
    }),
  health: async (): Promise<HealthResult> =>
    await hostAsync(async () => {
      const status = await ctx.ops.health.getHealth();
      return {
        ...status,
        dryRun: ctx.config.dryRun,
        writesEnabled: ctx.config.writesEnabled,
      };
    }),
  help: (topic?: SandboxInput): string => help(topic),
  library: {
    find: async (criteria: SandboxInput): Promise<FindTracksResult> =>
      await hostAsync(async () => {
        const parsed: TrackCriteria = validate(trackCriteriaSchema, criteria);
        return await ctx.ops.tracks.findTracks(parsed);
      }),
    search: async (
      query: SandboxInput,
      options?: SandboxInput
    ): Promise<Track[]> =>
      await hostAsync(async () => {
        const opts = validate(searchOptionsSchema, options);
        const parsed = validate(searchLibraryInputSchema, {
          limit: opts?.limit,
          query,
        });
        return await ctx.ops.search.searchLibrary(
          parsed.query,
          parsed.limit ?? 50
        );
      }),
    updateTrack: async (trackId: SandboxInput, patch: SandboxInput) =>
      await hostAsync(async () => await updateTrackGlobal(ctx, trackId, patch)),
  },
  player: {
    control: async (action: PlaybackAction): Promise<PlaybackControlResult> =>
      await hostAsync(async () => await controlPlaybackGlobal(ctx, action)),
    nowPlaying: async (): Promise<NowPlaying> =>
      await hostAsync(async () => await ctx.ops.playback.getNowPlaying()),
    play: async (options: SandboxInput): Promise<PlayResult> =>
      await hostAsync(async () => await playTarget(ctx, options)),
    set: async (settings: SandboxInput): Promise<PlayerStatus> =>
      await hostAsync(async () => await setPlayerGlobal(ctx, settings)),
  },
  playlist: async (idOrName: SandboxInput): Promise<PlaylistHandle> =>
    await hostAsync(async () => {
      const key = validate(idOrNameSchema, idOrName);
      const found = await resolvePlaylist(ctx, key);
      return makePlaylistHandle(ctx, found);
    }),
  playlists: async (options?: SandboxInput): Promise<Playlist[]> =>
    await hostAsync(async () => {
      const parsed =
        options === undefined
          ? {}
          : validate(listPlaylistsInputSchema, options);
      const all = await getAllPlaylists(ctx);
      return filterPlaylists(all, parsed.folderId, parsed.includeRoot ?? true);
    }),
});

const formatDiagnosticError = (diagnostic: Diagnostic): ExecuteError => {
  const error: ExecuteError = {
    code: diagnostic.kind,
    message: diagnostic.message,
  };
  if (diagnostic.location !== undefined) {
    error.location = {
      column: diagnostic.location.column,
      line: diagnostic.location.line,
    };
  }
  return error;
};

export interface MusicRuntime {
  execute: (
    code: string,
    options?: { signal?: AbortSignal }
  ) => Promise<ExecuteResult>;
}

export const createRuntime = (options: RuntimeOptions = {}): MusicRuntime => {
  const config = options.config ?? runtimeConfig;
  const ops = createOperations(options.execFn);
  const limits: Limits = {
    maxOutputBytes:
      options.limits?.maxOutputBytes ?? DEFAULT_LIMITS.maxOutputBytes,
    timeoutMs: options.limits?.timeoutMs ?? DEFAULT_LIMITS.timeoutMs,
  };

  const execute = async (
    code: string,
    execOptions?: { signal?: AbortSignal }
  ): Promise<ExecuteResult> => {
    const startedAt = Date.now();
    const run: RunState = {
      allPlaylistsPromise: undefined,
      dryRunFolders: new Map(),
      dryRunPlaylists: new Map(),
      dryRunSeq: 0,
      foldersCache: new Map(),
      mutations: [],
      warnings: [],
    };
    const ctx: RunContext = { config, ops, run };

    let result: Runtime.Result;
    try {
      const runtime = Runtime.make({
        globals: () => buildGlobals(ctx),
        limits: {
          maxOutputBytes: limits.maxOutputBytes,
          timeoutMs: limits.timeoutMs,
        },
        translate: { functions: "drop" },
      });
      result = await runtime.execute(code, { signal: execOptions?.signal });
    } catch (error) {
      const aborted = error instanceof Error && error.name === "AbortError";
      let message = String(error);
      if (aborted) {
        message = "Execution aborted.";
      } else if (error instanceof Error) {
        ({ message } = error);
      }
      const failure: ExecuteResult = {
        error: {
          code: aborted ? "aborted" : "script_error",
          message,
        },
        ms: Date.now() - startedAt,
        mutations: run.mutations,
        ok: false,
      };
      if (run.warnings.length > 0) {
        failure.warnings = run.warnings;
      }
      return failure;
    }

    const runtimeWarnings = result.ok
      ? (result.warnings?.map((warning) => warning.message) ?? [])
      : [];
    const allWarnings = [...runtimeWarnings, ...run.warnings];
    const logs =
      result.logs !== undefined && result.logs.length > 0
        ? [...result.logs]
        : undefined;
    const warnings = allWarnings.length > 0 ? allWarnings : undefined;

    if (!result.ok) {
      const failure: ExecuteResult = {
        error: formatDiagnosticError(result.error),
        ms: Date.now() - startedAt,
        mutations: run.mutations,
        ok: false,
      };
      if (logs !== undefined) {
        failure.logs = logs;
      }
      if (warnings !== undefined) {
        failure.warnings = warnings;
      }
      return failure;
    }

    const success: ExecuteResult = {
      ms: Date.now() - startedAt,
      mutations: run.mutations,
      ok: true,
      value: result.value,
    };
    if (logs !== undefined) {
      success.logs = logs;
    }
    if (warnings !== undefined) {
      success.warnings = warnings;
    }
    return success;
  };

  return { execute };
};
