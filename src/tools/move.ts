import * as z from "zod/v4";

import { escapeAppleScriptString } from "../applescript/escape.js";
import { parseAppleScriptJson } from "../applescript/parse.js";
import { runAppleScript } from "../applescript/runner.js";
import type { ExecFn } from "../applescript/runner.js";
import { buildScript } from "../applescript/templates.js";
import { persistentIdSchema } from "../config.js";
import { playlistRowSchema } from "./playlists.js";
import type { Playlist } from "./playlists.js";

export const movePlaylistInputSchema = z.object({
  playlistId: persistentIdSchema,
  targetFolderId: persistentIdSchema,
});

interface MovePlaylistInput {
  playlistId: string;
  targetFolderId: string;
}

const movePlaylist = async (
  input: MovePlaylistInput,
  execFn: ExecFn | undefined
): Promise<Playlist> => {
  const safePlaylistId = escapeAppleScriptString(input.playlistId);
  const safeFolderId = escapeAppleScriptString(input.targetFolderId);
  const body = `
try
    tell application id "com.apple.Music"
        with timeout of 40 seconds
            set targetPlaylist to first user playlist whose persistent ID is "${safePlaylistId}"
            set targetFolder to first folder playlist whose persistent ID is "${safeFolderId}"
            move targetPlaylist to targetFolder

            set smartValue to "false"
            try
                if (special kind of targetPlaylist) is not none then
                    set smartValue to "true"
                end if
            end try
            if smartValue is "false" then
                try
                    if smart of targetPlaylist then
                        set smartValue to "true"
                    end if
                end try
            end if

            set trackCountValue to "0"
            try
                set trackCountValue to (count of tracks of targetPlaylist) as text
            end try

            return my jsonPlaylist((persistent ID of targetPlaylist as text), (name of targetPlaylist as text), (persistent ID of targetFolder as text), smartValue, trackCountValue)
        end timeout
    end tell
on error errMsg number errNum
    error errMsg number errNum
end try

on jsonPlaylist(playlistId, playlistName, parentFolderId, smartValue, trackCountValue)
    return "{\\"id\\":\\"" & my jsonEscape(playlistId) & "\\",\\"name\\":\\"" & my jsonEscape(playlistName) & "\\",\\"folderId\\":\\"" & my jsonEscape(parentFolderId) & "\\",\\"isSmart\\":" & smartValue & ",\\"trackCount\\":" & trackCountValue & "}"
end jsonPlaylist`;

  const result = await runAppleScript(buildScript(body), 50_000, execFn);
  const parsed = parseAppleScriptJson(
    result.stdout,
    playlistRowSchema,
    "Music returned an invalid move playlist payload."
  );
  const playlist: Playlist = {
    id: parsed.id,
    isSmart: parsed.isSmart,
    name: parsed.name,
    trackCount: parsed.trackCount,
  };
  const folderId = parsed.folderId.trim();
  if (folderId.length > 0) {
    playlist.folderId = folderId;
  }
  return playlist;
};

export const createMoveOperations = (execFn?: ExecFn) => ({
  movePlaylist: async (input: MovePlaylistInput) =>
    await movePlaylist(input, execFn),
});
