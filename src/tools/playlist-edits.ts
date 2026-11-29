import * as z from "zod/v4";

import { escapeAppleScriptString } from "../applescript/escape.js";
import { parseAppleScriptJson } from "../applescript/parse.js";
import { runAppleScript } from "../applescript/runner.js";
import type { ExecFn } from "../applescript/runner.js";
import { buildScript } from "../applescript/templates.js";
import { nameSchema, persistentIdSchema } from "../config.js";
import { MusicToolError } from "../types.js";
import type { Playlist } from "./playlists.js";

const PLAYLIST_KINDS = ["user", "folder", "subscription", "system"] as const;
type PlaylistKind = (typeof PLAYLIST_KINDS)[number];
type PlaylistEdit = "rename" | "delete";

/** Why each kind of playlist refuses an edit. A kind with no entry allows that edit. */
const EDIT_REFUSALS: Record<
  PlaylistKind,
  Partial<Record<PlaylistEdit, string>>
> = {
  folder: {
    delete:
      "is a folder. Deleting a folder also deletes every playlist inside it, so delete those playlists one at a time instead.",
  },
  subscription: {
    delete:
      "is an Apple Music playlist saved to your library. Remove it from your library in Music.",
    rename:
      "is an Apple Music playlist saved to your library, and only its curator can rename it.",
  },
  system: {
    delete:
      "is a built-in playlist that Music manages, so it cannot be deleted.",
    rename:
      "is a built-in playlist that Music manages, so it cannot be renamed.",
  },
  user: {},
};

const playlistInfoSchema = z.object({
  applied: z.boolean(),
  folderId: z.string(),
  id: z.string(),
  isSmart: z.boolean(),
  kind: z.enum(PLAYLIST_KINDS),
  name: z.string(),
  trackCount: z.number().int(),
});
type PlaylistInfo = z.output<typeof playlistInfoSchema>;

const editableKinds = (edit: PlaylistEdit): PlaylistKind[] =>
  PLAYLIST_KINDS.filter((kind) => EDIT_REFUSALS[kind][edit] === undefined);

export const assertEditable = (
  playlist: PlaylistInfo,
  edit: PlaylistEdit
): void => {
  const refusal = EDIT_REFUSALS[playlist.kind][edit];
  if (refusal !== undefined) {
    throw new MusicToolError(
      "validation_error",
      `"${playlist.name}" ${refusal}`
    );
  }
};

const playlistScriptResultSchema = z.discriminatedUnion("found", [
  z.object({ found: z.literal(false) }),
  playlistInfoSchema.extend({ found: z.literal(true) }),
]);

export const renamePlaylistInputSchema = z.object({
  name: nameSchema,
  playlistId: persistentIdSchema,
});

export const deletePlaylistInputSchema = z.object({
  confirm: z.boolean().optional(),
  playlistId: persistentIdSchema,
});

/**
 * Build a script that finds a playlist by ID, runs `edit` when the playlist's kind allows it, and
 * reports the playlist as JSON. Without an edit it only describes the playlist.
 */
const buildPlaylistScript = (
  playlistId: string,
  edit?: { kind: PlaylistEdit; statements: string }
): string => {
  const safeId = escapeAppleScriptString(playlistId);
  const allowedKinds = edit
    ? `{${editableKinds(edit.kind)
        .map((kind) => `"${kind}"`)
        .join(", ")}}`
    : "{}";
  return buildScript(`
try
    tell application id "com.apple.Music"
        with timeout of 30 seconds
            set matches to (every playlist whose persistent ID is "${safeId}")
            if (count of matches) is 0 then return "{\\"found\\":false}"
            set p to item 1 of matches
            set pClass to class of p
            set pKind to "system"
            if pClass is folder playlist then
                set pKind to "folder"
            else if pClass is subscription playlist then
                set pKind to "subscription"
            else if pClass is user playlist then
                if special kind of p is none then set pKind to "user"
            end if
            set pId to persistent ID of p as text
            set pName to name of p as text
            set pSmart to false
            try
                set pSmart to smart of p
            end try
            set pFolderId to ""
            try
                set pFolderId to persistent ID of (parent of p) as text
            end try
            set pCount to 0
            try
                set pCount to count of tracks of p
            end try
            set applied to false
            if ${allowedKinds} contains pKind then
                ${edit?.statements ?? ""}
                set applied to true
            end if
            return "{\\"found\\":true,\\"id\\":\\"" & my jsonEscape(pId) & "\\",\\"name\\":\\"" & my jsonEscape(pName) & "\\",\\"kind\\":\\"" & pKind & "\\",\\"isSmart\\":" & (pSmart as text) & ",\\"trackCount\\":" & pCount & ",\\"folderId\\":\\"" & my jsonEscape(pFolderId) & "\\",\\"applied\\":" & (applied as text) & "}"
        end timeout
    end tell
on error errMsg number errNum
    error errMsg number errNum
end try`);
};

export const createPlaylistEditOperations = (execFn?: ExecFn) => {
  const runPlaylistScript = async (
    playlistId: string,
    script: string
  ): Promise<PlaylistInfo> => {
    const result = await runAppleScript(script, 40_000, execFn);
    const parsed = parseAppleScriptJson(
      result.stdout,
      playlistScriptResultSchema,
      "Music returned an invalid playlist payload."
    );
    if (!parsed.found) {
      throw new MusicToolError(
        "not_found",
        `No playlist has the ID ${playlistId}.`
      );
    }
    const { found: _found, ...info } = parsed;
    return info;
  };

  const editPlaylist = async (
    playlistId: string,
    edit: PlaylistEdit,
    statements: string
  ): Promise<PlaylistInfo> => {
    const info = await runPlaylistScript(
      playlistId,
      buildPlaylistScript(playlistId, { kind: edit, statements })
    );
    assertEditable(info, edit);
    if (!info.applied) {
      throw new MusicToolError(
        "script_error",
        `Music did not ${edit} "${info.name}".`
      );
    }
    return info;
  };

  return {
    // Music sometimes answers delete with an AppleEvent timeout (-1712) after it has deleted the
    // playlist, so a timeout counts as success once the playlist is gone.
    delete: async (playlistId: string) =>
      await editPlaylist(
        playlistId,
        "delete",
        `try
                    delete p
                on error errMsg number errNum
                    if errNum is not -1712 then error errMsg number errNum
                    repeat 40 times
                        if (count of (every playlist whose persistent ID is pId)) is 0 then exit repeat
                        delay 0.25
                    end repeat
                    if (count of (every playlist whose persistent ID is pId)) is not 0 then error errMsg number errNum
                end try`
      ),
    describe: async (playlistId: string) =>
      await runPlaylistScript(playlistId, buildPlaylistScript(playlistId)),
    rename: async (playlistId: string, name: string) =>
      await editPlaylist(
        playlistId,
        "rename",
        `set name of p to "${escapeAppleScriptString(name)}"
                set pName to name of p as text`
      ),
  };
};

export type PlaylistEditOperations = ReturnType<
  typeof createPlaylistEditOperations
>;

export const describeTracks = (count: number): string =>
  count === 1 ? "1 track" : `${count} tracks`;

export const toPlaylist = (info: PlaylistInfo): Playlist => {
  const playlist: Playlist = {
    id: info.id,
    isSmart: info.isSmart,
    name: info.name,
    trackCount: info.trackCount,
  };
  if (info.folderId.length > 0) {
    playlist.folderId = info.folderId;
  }
  return playlist;
};
