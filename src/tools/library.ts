import * as z from "zod/v4";

import { escapeAppleScriptString } from "../applescript/escape.js";
import { parseAppleScriptJson } from "../applescript/parse.js";
import { runAppleScript } from "../applescript/runner.js";
import type { ExecFn } from "../applescript/runner.js";
import { buildScript } from "../applescript/templates.js";
import { persistentIdSchema } from "../config.js";
import { MusicToolError } from "../types.js";

export const updateTrackInputSchema = z
  .object({
    disliked: z.boolean().optional(),
    favorited: z.boolean().optional(),
    rating: z.number().int().min(0).max(5).optional(),
    trackId: persistentIdSchema,
  })
  .refine(
    (input) =>
      input.favorited !== undefined ||
      input.disliked !== undefined ||
      input.rating !== undefined,
    { message: "Give at least one of favorited, disliked, or rating." }
  )
  .refine((input) => !(input.favorited === true && input.disliked === true), {
    message: "A track cannot be both favorited and disliked.",
  });

export type TrackUpdate = z.output<typeof updateTrackInputSchema>;
type TrackFlag = "favorited" | "disliked";
/** Property writes in Music's units: booleans for the flags, 0-100 for rating. */
export type TrackWrites = Partial<Record<TrackFlag, boolean>> & {
  rating?: number;
};

/** Turn a request into Music property writes, clearing the opposite flag of one set to true. */
export const planTrackWrites = ({
  favorited,
  disliked,
  rating,
}: TrackUpdate): TrackWrites => {
  const writes: TrackWrites = {};
  if (favorited !== undefined) {
    writes.favorited = favorited;
  } else if (disliked === true) {
    writes.favorited = false;
  }
  if (disliked !== undefined) {
    writes.disliked = disliked;
  } else if (favorited === true) {
    writes.disliked = false;
  }
  if (rating !== undefined) {
    writes.rating = rating * 20;
  }
  return writes;
};

const updateTrackScriptResultSchema = z.discriminatedUnion("found", [
  z.object({ found: z.literal(false) }),
  z.object({
    disliked: z.boolean(),
    favorited: z.boolean(),
    found: z.literal(true),
    rating: z.number(),
  }),
]);

export const buildUpdateTrackScript = (
  trackId: string,
  writes: TrackWrites
): string => {
  // False flags go first so that, if Music clears one flag when another is set, the true one wins.
  const flagWrites = [false, true]
    .flatMap((value) =>
      (["favorited", "disliked"] as const).filter(
        (flag) => writes[flag] === value
      )
    )
    .map((flag) => `set ${flag} of t to ${writes[flag]}`);
  const ratingWrite =
    writes.rating === undefined ? [] : [`set rating of t to ${writes.rating}`];
  return buildScript(`
try
    tell application id "com.apple.Music"
        with timeout of 30 seconds
            set matches to (every track of library playlist 1 whose persistent ID is "${escapeAppleScriptString(trackId)}")
            if (count of matches) is 0 then return "{\\"found\\":false}"
            set t to item 1 of matches
            ${[...flagWrites, ...ratingWrite].join("\n            ")}
            return "{\\"found\\":true,\\"favorited\\":" & (favorited of t as text) & ",\\"disliked\\":" & (disliked of t as text) & ",\\"rating\\":" & (rating of t) & "}"
        end timeout
    end tell
on error errMsg number errNum
    error errMsg number errNum
end try`);
};

export const createLibraryOperations = (execFn?: ExecFn) => ({
  async updateTrack(trackId: string, writes: TrackWrites) {
    const result = await runAppleScript(
      buildUpdateTrackScript(trackId, writes),
      40_000,
      execFn
    );
    const parsed = parseAppleScriptJson(
      result.stdout,
      updateTrackScriptResultSchema,
      "Music returned an invalid track update payload."
    );
    if (!parsed.found) {
      throw new MusicToolError(
        "not_found",
        `No library track has the ID ${trackId}.`
      );
    }
    return {
      disliked: parsed.disliked,
      favorited: parsed.favorited,
      rating: Math.round(parsed.rating / 20),
      trackId,
    };
  },
});
