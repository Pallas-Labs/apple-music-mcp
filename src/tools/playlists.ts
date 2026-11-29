import * as z from "zod/v4";

import { escapeAppleScriptString } from "../applescript/escape.js";
import { parseAppleScriptJson } from "../applescript/parse.js";
import { runAppleScript } from "../applescript/runner.js";
import type { ExecFn } from "../applescript/runner.js";
import { buildScript } from "../applescript/templates.js";
import { nameSchema, persistentIdSchema } from "../config.js";
import { readParentIds, readPlaylistEntries } from "./playlist-tree.js";
import { trackCriteriaSchema } from "./tracks.js";

export const playlistSchema = z.object({
  folderId: z.string().optional(),
  id: z.string(),
  isSmart: z.boolean(),
  name: z.string(),
  trackCount: z.number().optional(),
});
export type Playlist = z.output<typeof playlistSchema>;
/** A playlist as the scripts print it: folderId is "" at the top level, trackCount -1 when not counted. */
export const playlistRowSchema = playlistSchema.extend({
  folderId: z.string(),
  trackCount: z.number(),
});
export const listPlaylistsInputSchema = z.object({
  folderId: persistentIdSchema.optional(),
  includeRoot: z.boolean().optional(),
});
export const createPlaylistInputSchema = z.object({
  folderId: persistentIdSchema.optional(),
  name: nameSchema,
});
export const createPlaylistFromCriteriaInputSchema = z.object({
  criteria: trackCriteriaSchema,
  folderId: persistentIdSchema.optional(),
  name: nameSchema,
});

interface ListPlaylistsInput {
  folderId?: string | undefined;
  includeRoot?: boolean | undefined;
}

interface CreatePlaylistInput {
  name: string;
  folderId?: string | undefined;
}

const listPlaylists = async (
  input: ListPlaylistsInput,
  execFn: ExecFn | undefined
): Promise<Playlist[]> => {
  const entries = await readPlaylistEntries(execFn);
  const playlists = entries.filter((entry) => entry.kind === "user");
  const parentIds = await readParentIds(
    playlists.map((playlist) => playlist.id),
    execFn
  );
  const includeRoot = input.includeRoot ?? true;
  return playlists.flatMap(({ id, name, isSmart }) => {
    const folderId = parentIds.get(id) ?? "";
    if (input.folderId !== undefined && folderId !== input.folderId) {
      return [];
    }
    if (input.folderId === undefined && !includeRoot && folderId === "") {
      return [];
    }
    const playlist: Playlist = { id, isSmart, name };
    if (folderId !== "") {
      playlist.folderId = folderId;
    }
    return [playlist];
  });
};

const createPlaylist = async (
  input: CreatePlaylistInput,
  execFn: ExecFn | undefined
): Promise<Playlist> => {
  const safeName = escapeAppleScriptString(input.name);
  const safeFolderId = escapeAppleScriptString(input.folderId ?? "");
  const body = `
try
    tell application id "com.apple.Music"
        with timeout of 30 seconds
            set newPlaylist to make new user playlist with properties {name: "${safeName}"}

            if "${safeFolderId}" is not "" then
                set targetFolder to first folder playlist whose persistent ID is "${safeFolderId}"
                move newPlaylist to targetFolder
            end if

            set parentFolderId to ""
            try
                set parentFolderId to persistent ID of (parent of newPlaylist) as text
            on error
                set parentFolderId to ""
            end try

            return my jsonPlaylist((persistent ID of newPlaylist as text), (name of newPlaylist as text), parentFolderId)
        end timeout
    end tell
on error errMsg number errNum
    error errMsg number errNum
end try

on jsonPlaylist(playlistId, playlistName, parentFolderId)
    return "{\\"id\\":\\"" & my jsonEscape(playlistId) & "\\",\\"name\\":\\"" & my jsonEscape(playlistName) & "\\",\\"folderId\\":\\"" & my jsonEscape(parentFolderId) & "\\",\\"isSmart\\":false,\\"trackCount\\":0}"
end jsonPlaylist`;

  const result = await runAppleScript(buildScript(body), 40_000, execFn);
  const parsed = parseAppleScriptJson(
    result.stdout,
    playlistRowSchema,
    "Music returned an invalid create playlist payload."
  );

  const output: Playlist = {
    id: parsed.id,
    isSmart: false,
    name: parsed.name,
    trackCount: 0,
  };
  const folderId = parsed.folderId.trim();
  if (folderId.length > 0) {
    output.folderId = folderId;
  }
  return output;
};

export const createPlaylistOperations = (execFn?: ExecFn) => ({
  createPlaylist: async (input: CreatePlaylistInput) =>
    await createPlaylist(input, execFn),
  listPlaylists: async (input: ListPlaylistsInput) =>
    await listPlaylists(input, execFn),
});
