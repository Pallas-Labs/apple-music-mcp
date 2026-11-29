// The execute tool description (API digest + rules) and the long-form help(topic) texts.
import * as z from "zod/v4";

export type SandboxInput =
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly SandboxInput[]
  | { readonly [key: string]: SandboxInput };

export const DESCRIPTION = `Control Apple Music on macOS by running a JavaScript program. Chain reads, filter and deduplicate tracks in JS, and return only what you need.

Globals:
health(): Promise<{ musicRunning, permissionGranted, serverName, serverVersion, writesEnabled, dryRun }>
folders(o?: { includeEmpty?: boolean }): Promise<Folder[]>  // Folder { id, name, isRoot, parentId? }
folder(idOrName: string): Promise<FolderHandle>  // { id, name, isRoot, parentId?, playlists(), rename(name) }
playlists(o?: { folderId?: string; includeRoot?: boolean }): Promise<Playlist[]>  // { id, name, folderId?, isSmart }
playlist(idOrName: string): Promise<PlaylistHandle>
createPlaylist(o: { name: string; folderId?: string }): Promise<PlaylistHandle>
createPlaylistFromCriteria(o: { name: string; folderId?: string; criteria: TrackCriteria }): Promise<{ playlist, matched, requested, added, addedTrackIds, missingTrackIds, failedTrackIds, scanned, truncated }>
createFolder(o: { name: string; parentId?: string }): Promise<FolderHandle>
library: {
  search(query: string, o?: { limit?: number }): Promise<Track[]>  // Music search, 1-50 (default 50)
  find(criteria: TrackCriteria): Promise<{ tracks, totalMatched, limit, scanned, truncated }>  // >=1 filter required
  updateTrack(trackId: string, patch: { favorited?: boolean; disliked?: boolean; rating?: 0..5 }): Promise<{ trackId, favorited, disliked, rating }>
}
player: {
  nowPlaying(): Promise<{ name, artist, album, duration, position, playerState }>
  control(action: "play" | "pause" | "next" | "previous" | "toggle"): Promise<{ success, action, playerState }>
  play(o: { playlistId?: string; trackId?: string; shuffle?: boolean }): Promise<{ playerState, track }>
  set(o: { volume?: 0..100; shuffle?: boolean; repeat?: "off" | "one" | "all"; position?: number }): Promise<{ playerState, volume, shuffle, repeat, position }>
}
help(topic?: "playlists" | "tracks" | "playback" | "writes" | "errors"): string

PlaylistHandle { id, name, folderId?, isSmart
  tracks(o?: { offset?: number; limit?: number }): Promise<{ tracks, total, offset, limit }>  // limit 1-100, default 50
  allTracks(o?: { max?: number }): Promise<Track[]>  // paginates in 100-track pages, default max 1000
  add(trackIds: string[]): Promise<{ playlistId, requested, added, addedTrackIds, missingTrackIds, failedTrackIds }>
  remove(trackIds: string[]): Promise<{ playlistId, requested, removed, removedTrackIds, missingTrackIds, failedTrackIds }>
  rename(name: string): Promise<Playlist>
  move(folderId: string): Promise<Playlist>
  delete(o?: { confirm?: boolean }): Promise<{ deletedPlaylistId, name }>  // requires confirm: true after user approval
  play(o?: { shuffle?: boolean }): Promise<{ playerState, track }> }

TrackCriteria = { nameQuery?, artist?, album?, genre?, yearMin?, yearMax?, playCountMin?, playCountMax?, limit? (1-100, default 50), sortBy?: "name"|"artist"|"album"|"year"|"playCount" }.

Rules:
- Call health() first when unsure whether Music is running, automation is granted, or writes are enabled.
- All writes require APPLE_MUSIC_MCP_ENABLE_WRITES=true. Set APPLE_MUSIC_MCP_DRY_RUN=true to preview writes.
- AppleScript writes apply immediately and are NOT rolled back on throw. Every write that ran is listed in the result's mutations array, even on error.
- Bulk add/remove accept 1-100 unique persistent track IDs per call; chunk larger arrays in JS and check missingTrackIds and failedTrackIds.
- playlists() and folders() are cached for the run and cleared automatically after any playlist or folder write.
- Return compact summaries (counts, IDs, titles), not raw dumps of hundreds of tracks.

Example:
const [p, found] = await Promise.all([playlist("Chill"), library.find({ artist: "Nujabes", limit: 100 })])
const existing = new Set((await p.allTracks()).map((t) => t.id))
const fresh = found.tracks.filter((t) => !existing.has(t.id))
return { existing: existing.size, freshCount: fresh.length, sample: fresh.slice(0, 5).map((t) => t.name) }`;

const TOPIC_NAMES = [
  "errors",
  "playback",
  "playlists",
  "tracks",
  "writes",
] as const;

type HelpTopic = (typeof TOPIC_NAMES)[number];

const topicStringSchema = z.string();

const TOPICS: Record<HelpTopic, string> = {
  errors: `Errors
- Every failure returns ok: false with error: { code, message, location? } and any mutations that already ran.
- Error codes from Apple Music:
  - permission_denied: grant Automation permission for Music in System Settings > Privacy & Security > Automation.
  - music_not_running: Music is closed or unavailable. Open Music or call health().
  - not_found: persistent ID or playlist/folder name did not match.
  - validation_error: bad input, writes disabled, ambiguous name, unconfirmed delete, or protected playlist.
  - timeout: AppleScript/JXA exceeded its timeout (find() allows up to 120s; playlist listing up to 70s).
  - script_error: unexpected AppleScript error or malformed Music output.
- Runtime errors (ParseError, ExecutionFailure, TimeoutExceeded, Truncated) include source line/column.`,

  playback: `Playback
- player.nowPlaying() returns { name, artist, album, duration, position, playerState } ("playing" | "paused" | "stopped").
- player.control("play" | "pause" | "next" | "previous" | "toggle") changes playback and returns { success, action, playerState }.
- player.play({ playlistId, shuffle? }) or player.play({ trackId, shuffle? }) starts playback. Give exactly one of playlistId or trackId.
- (await playlist("Chill")).play({ shuffle: true }) is shorthand for player.play({ playlistId: p.id, shuffle: true }).
- player.set({ volume?, shuffle?, repeat?, position? }) sets one or more player controls. volume is 0-100 integer; repeat is "off" | "one" | "all"; position seeks in seconds and fails when stopped.`,

  playlists: `Playlists and folders
- playlists({ folderId?, includeRoot? }) lists user playlists with persistent IDs. Results are cached for the run and invalidated after any playlist or folder write.
- playlist(idOrName) resolves by exact persistent ID or case-insensitive exact name. If multiple playlists share a name, it throws validation_error with their IDs.
- folders({ includeEmpty? }) lists folder playlists (includeEmpty defaults to true). folder(idOrName) resolves a folder handle with playlists() and rename(name).
- createPlaylist({ name, folderId? }) and createFolder({ name, parentId? }) return handles you can chain immediately.
- createPlaylistFromCriteria({ name, folderId?, criteria }) runs library.find(criteria), creates the playlist, and adds matched tracks. Check missingTrackIds, failedTrackIds, scanned, and truncated.
- p.rename(name) renames user playlists; f.rename(name) renames folders. Built-in and Apple Music subscription playlists are refused.
- p.move(folderId) moves a user playlist into a folder.
- p.delete({ confirm: true }) deletes a user playlist (tracks stay in the library). Calling p.delete() without confirm: true inspects the playlist and throws with its name and track count so you can ask the user first. Folders, built-in playlists, and subscription playlists cannot be deleted.`,

  tracks: `Tracks and library search
- library.search(query, { limit? }) runs Music's built-in search and returns up to 50 tracks (id, name, artist, album, duration).
- library.find(criteria) requires at least one filter: nameQuery, artist, album, genre, yearMin, yearMax, playCountMin, playCountMax.
  Music applies the most selective filter across the library, reads up to 50,000 candidates in bulk, filters in JS, sorts by sortBy ("name"|"artist"|"album"|"year"|"playCount"), and slices to limit (1-100, default 50).
  If truncated is true, more than 50,000 candidates matched the primary filter and totalMatched is a lower bound.
- p.tracks({ offset?, limit? }) reads one page (limit 1-100, default 50) and returns { tracks, total, offset, limit }.
- p.allTracks({ max? }) paginates 100 tracks at a time up to max (1-10,000, default 1,000).
- p.add(trackIds) and p.remove(trackIds) take 1-100 unique persistent track IDs. Remove deletes every instance of each ID in the playlist, so removed can exceed removedTrackIds.length.
- library.updateTrack(trackId, { favorited?, disliked?, rating? }) updates favorite, dislike, or 0-5 star rating (0 clears). Setting favorited: true clears disliked and vice versa.`,

  writes: `Writes, dry run, and mutation ledger
- Writes are disabled by default. Set APPLE_MUSIC_MCP_ENABLE_WRITES=true to allow any mutation.
- Set APPLE_MUSIC_MCP_DRY_RUN=true to preview mutations without changing Apple Music. Dry-run IDs (DRYRUN0000000001, ...) chain across calls in the same run.
- Mutations are serialized through an internal write lock so Apple Music handles one write at a time.
- AppleScript has no transactions: writes take effect as each line runs and are NOT rolled back if a later line throws.
- The execute result always includes mutations: [{ op, target?, dryRun?, summary }] showing every write that ran. Partial bulk failures also appear in warnings.`,
};

const isTopic = (value: string): value is HelpTopic =>
  Object.hasOwn(TOPICS, value);

export const help = (topic?: SandboxInput): string => {
  if (topic === undefined || topic === "") {
    return `Topics: ${TOPIC_NAMES.join(", ")}. Call help("topic") for details.`;
  }
  const parsed = topicStringSchema.safeParse(topic);
  if (!parsed.success || !isTopic(parsed.data)) {
    return `Unknown help topic ${JSON.stringify(topic)}. Available topics: ${TOPIC_NAMES.join(", ")}.`;
  }
  return TOPICS[parsed.data];
};
