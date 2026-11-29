import { describe, expect, test } from "bun:test";

import * as z from "zod/v4";

import type { ExecFn, ScriptLanguage } from "./applescript/runner.js";
import type { RuntimeConfig } from "./config.js";
import { createRuntime } from "./program.js";
import type { ExecuteResult } from "./program.js";

const READ_ONLY: RuntimeConfig = { dryRun: false, writesEnabled: false };
const WRITES_ON: RuntimeConfig = { dryRun: false, writesEnabled: true };
const DRY_RUN: RuntimeConfig = { dryRun: true, writesEnabled: true };

const stringArraySchema = z.array(z.string());
const stringRecordSchema = z.record(z.string(), z.string());

interface FakePlaylist {
  folderId: string;
  id: string;
  isSmart: boolean;
  kind: "folder" | "user";
  name: string;
  tracks: {
    album: string;
    artist: string;
    duration: number;
    id: string;
    name: string;
  }[];
}

interface FakeMusicState {
  calls: { language: ScriptLanguage; script: string }[];
  entriesReadCount: number;
  execFn: ExecFn;
  playlists: FakePlaylist[];
}

const matchGroup = (pattern: RegExp, script: string): string | undefined =>
  pattern.exec(script)?.groups?.value;

const parseJsonStringArray = (raw: string | undefined): string[] =>
  raw !== undefined && raw.length > 0
    ? stringArraySchema.parse(JSON.parse(raw))
    : [];

const seedPlaylists = (): FakePlaylist[] => [
  {
    folderId: "",
    id: "FOLD0001AAAA",
    isSmart: false,
    kind: "folder",
    name: "Moods",
    tracks: [],
  },
  {
    folderId: "",
    id: "FOLD0002BBBB",
    isSmart: false,
    kind: "folder",
    name: "Empty Folder",
    tracks: [],
  },
  {
    folderId: "FOLD0001AAAA",
    id: "PLST0001AAAA",
    isSmart: false,
    kind: "user",
    name: "Chill",
    tracks: [
      {
        album: "Modal Soul",
        artist: "Nujabes",
        duration: 240,
        id: "TRK00001AAAA",
        name: "Feather",
      },
      {
        album: "Modal Soul",
        artist: "Nujabes",
        duration: 260,
        id: "TRK00002BBBB",
        name: "Luv(sic)",
      },
    ],
  },
  {
    folderId: "",
    id: "PLST0002BBBB",
    isSmart: false,
    kind: "user",
    name: "Focus",
    tracks: [],
  },
  {
    folderId: "",
    id: "PLST0003CCCC",
    isSmart: false,
    kind: "user",
    name: "Dup",
    tracks: [],
  },
  {
    folderId: "FOLD0001AAAA",
    id: "PLST0004DDDD",
    isSmart: false,
    kind: "user",
    name: "Dup",
    tracks: [],
  },
];

const handleTreeOrCreate = (
  script: string,
  state: FakeMusicState,
  nextId: () => number
): string | undefined => {
  if (script.includes('return "not_running"')) {
    return '"running"';
  }
  if (script.includes('return "ok"')) {
    return '"ok"';
  }
  if (script.includes("music.playlists.properties()")) {
    state.entriesReadCount += 1;
    return JSON.stringify(
      state.playlists.map(({ id, isSmart, kind, name }) => ({
        id,
        isSmart,
        kind,
        name,
      }))
    );
  }
  if (script.includes("parent.persistentID()")) {
    const ids = parseJsonStringArray(
      matchGroup(/JSON\.stringify\((?<value>\[[^\]]*\])\.map/u, script)
    );
    const parents = ids.map(
      (id) => state.playlists.find((item) => item.id === id)?.folderId ?? ""
    );
    return JSON.stringify(parents);
  }
  if (script.includes("make new folder playlist")) {
    const folder: FakePlaylist = {
      folderId: matchGroup(/if "(?<value>[^"]*)" is not ""/u, script) ?? "",
      id: `FOLD00${nextId()}NEW`,
      isSmart: false,
      kind: "folder",
      name: matchGroup(/\{name: "(?<value>[^"]+)"\}/u, script) ?? "New Folder",
      tracks: [],
    };
    state.playlists.push(folder);
    return JSON.stringify({
      id: folder.id,
      name: folder.name,
      parentId: folder.folderId,
    });
  }
  if (script.includes("make new user playlist")) {
    const playlist: FakePlaylist = {
      folderId: matchGroup(/if "(?<value>[^"]*)" is not ""/u, script) ?? "",
      id: `PLST00${nextId()}NEW`,
      isSmart: false,
      kind: "user",
      name:
        matchGroup(/\{name: "(?<value>[^"]+)"\}/u, script) ?? "New Playlist",
      tracks: [],
    };
    state.playlists.push(playlist);
    return JSON.stringify({
      folderId: playlist.folderId,
      id: playlist.id,
      isSmart: false,
      name: playlist.name,
      trackCount: 0,
    });
  }
  return undefined;
};

const handleMovePlaylist = (
  script: string,
  playlists: FakePlaylist[]
): string | undefined => {
  if (!script.includes("move targetPlaylist to targetFolder")) {
    return undefined;
  }
  const playlistId = matchGroup(
    /first user playlist whose persistent ID is "(?<value>[^"]+)"/u,
    script
  );
  const folderId = matchGroup(
    /first folder playlist whose persistent ID is "(?<value>[^"]+)"/u,
    script
  );
  const target = playlists.find((item) => item.id === playlistId);
  if (target !== undefined && folderId !== undefined) {
    target.folderId = folderId;
  }
  return JSON.stringify({
    folderId: folderId ?? "",
    id: target?.id ?? playlistId ?? "",
    isSmart: false,
    name: target?.name ?? "Moved",
    trackCount: target?.tracks.length ?? 0,
  });
};

const handlePlaylistEdit = (
  script: string,
  playlists: FakePlaylist[]
): string | undefined => {
  const moved = handleMovePlaylist(script, playlists);
  if (moved !== undefined) {
    return moved;
  }
  if (!script.includes("set pKind to")) {
    return undefined;
  }
  const id = matchGroup(
    /every playlist whose persistent ID is "(?<value>[^"]+)"/u,
    script
  );
  const target = playlists.find((item) => item.id === id);
  if (target === undefined) {
    return JSON.stringify({ found: false });
  }
  const isRename = script.includes("set name of p to");
  const isDelete = script.includes("delete p");
  if (isRename) {
    const nextName = matchGroup(/set name of p to "(?<value>[^"]+)"/u, script);
    if (nextName !== undefined && nextName.length > 0) {
      target.name = nextName;
    }
  }
  if (isDelete && target.kind === "user") {
    const index = playlists.indexOf(target);
    if (index !== -1) {
      playlists.splice(index, 1);
    }
  }
  return JSON.stringify({
    applied: isRename || (isDelete && target.kind === "user"),
    folderId: target.folderId,
    found: true,
    id: target.id,
    isSmart: target.isSmart,
    kind: target.kind,
    name: target.name,
    trackCount: target.tracks.length,
  });
};

const handleTrackScripts = (
  script: string,
  playlists: FakePlaylist[]
): string | undefined => {
  if (script.includes("const offset =") && script.includes("const limit =")) {
    const playlistId = matchGroup(
      /const playlistId = "(?<value>[^"]+)"/u,
      script
    );
    const start = Number(
      matchGroup(/const offset = (?<value>\d+)/u, script) ?? 0
    );
    const limit = Number(
      matchGroup(/const limit = (?<value>\d+)/u, script) ?? 50
    );
    const tracks =
      playlists.find((item) => item.id === playlistId)?.tracks ?? [];
    return JSON.stringify({
      limit,
      offset: start,
      total: tracks.length,
      tracks: tracks.slice(start, start + limit),
    });
  }
  if (script.includes("addedTrackIds")) {
    const playlistId =
      matchGroup(/const playlistId = "(?<value>[^"]+)"/u, script) ?? "";
    const requestedIds = parseJsonStringArray(
      matchGroup(/const requestedIds = (?<value>\[[^\]]*\])/u, script)
    );
    const addedTrackIds = requestedIds.filter(
      (id) => !id.startsWith("MISS") && !id.startsWith("FAIL")
    );
    const missingTrackIds = requestedIds.filter((id) => id.startsWith("MISS"));
    const failedTrackIds = requestedIds.filter((id) => id.startsWith("FAIL"));
    return JSON.stringify({
      added: addedTrackIds.length,
      addedTrackIds,
      failedTrackIds,
      missingTrackIds,
      playlistId,
      requested: requestedIds.length,
    });
  }
  if (script.includes("removedTrackIds")) {
    const playlistId =
      matchGroup(/const playlistId = "(?<value>[^"]+)"/u, script) ?? "";
    const requestedIds = parseJsonStringArray(
      matchGroup(/const requestedIds = (?<value>\[[^\]]*\])/u, script)
    );
    const removedTrackIds = requestedIds.filter((id) => !id.startsWith("MISS"));
    const missingTrackIds = requestedIds.filter((id) => id.startsWith("MISS"));
    return JSON.stringify({
      failedTrackIds: [],
      missingTrackIds,
      playlistId,
      removed: removedTrackIds.length,
      removedTrackIds,
      requested: requestedIds.length,
    });
  }
  if (script.includes("search library playlist 1 for")) {
    return JSON.stringify([
      {
        album: "Modal Soul",
        artist: "Nujabes",
        duration: 240,
        id: "TRK00001AAAA",
        name: "Feather",
      },
    ]);
  }
  if (script.includes("columns")) {
    return JSON.stringify({
      columns: {
        albums: ["Modal Soul", "Departure"],
        artists: ["Nujabes", "Nujabes"],
        durations: [240, 210],
        genres: ["Hip-Hop", "Hip-Hop"],
        ids: ["TRK00001AAAA", "TRK00003CCCC"],
        names: ["Feather", "Battlecry"],
        playCounts: [12, 5],
        years: [2005, 2004],
      },
      scanned: 2,
      truncated: false,
    });
  }
  if (script.includes("every track of library playlist 1 whose")) {
    return JSON.stringify({
      disliked: false,
      favorited: true,
      found: true,
      rating: 80,
    });
  }
  return undefined;
};

const handlePlaybackScripts = (script: string): string | undefined => {
  if (script.includes("song repeat")) {
    return JSON.stringify({
      ok: true,
      playerState: "playing",
      position: 10,
      repeat: "all",
      shuffle: true,
      volume: 65,
    });
  }
  if (script.includes('\\"action\\":\\"')) {
    const action =
      matchGroup(/\\"action\\":\\"(?<value>[^\\"]+)\\"/u, script) ?? "play";
    return JSON.stringify({
      action,
      playerState: action === "pause" ? "paused" : "playing",
      success: true,
    });
  }
  if (script.includes("player position")) {
    return JSON.stringify({
      album: "Modal Soul",
      artist: "Nujabes",
      duration: 240,
      name: "Feather",
      playerState: "playing",
      position: 42,
    });
  }
  if (script.includes("play target")) {
    return JSON.stringify({
      found: true,
      playerState: "playing",
      track: {
        album: "Modal Soul",
        artist: "Nujabes",
        id: "TRK00001AAAA",
        name: "Feather",
      },
    });
  }
  return undefined;
};

const makeFakeMusic = (): FakeMusicState => {
  const playlists = seedPlaylists();
  const calls: { language: ScriptLanguage; script: string }[] = [];
  let createdSeq = 10;
  const nextId = (): number => {
    createdSeq += 1;
    return createdSeq;
  };

  const state: FakeMusicState = {
    calls,
    entriesReadCount: 0,
    execFn: async (script, _timeoutMs, language) => {
      calls.push({ language, script });
      const stdout =
        handleTreeOrCreate(script, state, nextId) ??
        handlePlaylistEdit(script, playlists) ??
        handleTrackScripts(script, playlists) ??
        handlePlaybackScripts(script);
      if (stdout !== undefined) {
        return await Promise.resolve({ stderr: "", stdout });
      }
      return await Promise.reject(
        new Error(`Unexpected script in test: ${script.slice(0, 120)}`)
      );
    },
    playlists,
  };

  return state;
};

const expectOk = (
  result: ExecuteResult
): Extract<ExecuteResult, { ok: true }> => {
  if (!result.ok) {
    throw new Error(
      `Expected ok: true, got ${result.error.code}: ${result.error.message}`
    );
  }
  return result;
};

describe("code-mode runtime", () => {
  test("help() lists topics and returns topic guides", async () => {
    const runtime = createRuntime({ config: READ_ONLY });
    const res = expectOk(
      await runtime.execute(`
        return {
          index: help(),
          playlists: help("playlists"),
          writes: help("writes"),
          unknown: help("nope"),
        }
      `)
    );
    const val = stringRecordSchema.parse(res.value);
    expect(val.index).toContain("playlists");
    expect(val.index).toContain("writes");
    expect(val.playlists).toContain("playlist(idOrName)");
    expect(val.writes).toContain("APPLE_MUSIC_MCP_ENABLE_WRITES=true");
    expect(val.unknown).toContain("Unknown help topic");
  });

  test("health() reports Music status and runtime flags", async () => {
    const fake = makeFakeMusic();
    const runtime = createRuntime({ config: READ_ONLY, execFn: fake.execFn });
    const res = expectOk(await runtime.execute("return await health()"));
    expect(res.value).toMatchObject({
      dryRun: false,
      musicRunning: true,
      permissionGranted: true,
      serverName: "apple-music-mcp",
      writesEnabled: false,
    });
    expect(res.mutations).toEqual([]);
  });

  test("caches playlists and folders within one run and invalidates after writes", async () => {
    const fake = makeFakeMusic();
    const runtime = createRuntime({ config: WRITES_ON, execFn: fake.execFn });

    const res = expectOk(
      await runtime.execute(`
        const [all, inFolder, noRoot, chill, focus] = await Promise.all([
          playlists(),
          playlists({ folderId: "FOLD0001AAAA" }),
          playlists({ includeRoot: false }),
          playlist("chill"),
          playlist("PLST0002BBBB"),
        ])
        const beforeReads = all.length
        const created = await createPlaylist({ name: "After Cache", folderId: "FOLD0001AAAA" })
        const refreshed = await playlists()
        return {
          beforeReads,
          inFolderNames: inFolder.map((p) => p.name),
          noRootCount: noRoot.length,
          chillId: chill.id,
          focusName: focus.name,
          createdId: created.id,
          afterCount: refreshed.length,
        }
      `)
    );

    // Exactly 2 playlist-entry scans: 1 shared across all 5 parallel reads, 1 after createPlaylist.
    expect(fake.entriesReadCount).toBe(2);
    expect(res.value).toMatchObject({
      afterCount: 5,
      beforeReads: 4,
      chillId: "PLST0001AAAA",
      focusName: "Focus",
      inFolderNames: ["Chill", "Dup"],
      noRootCount: 2,
    });
    expect(res.mutations).toHaveLength(1);
    const [firstMutation] = res.mutations;
    expect(firstMutation?.op).toBe("createPlaylist");
  });

  test("playlist() rejects ambiguous names, folder IDs, and unknown names with clear codes", async () => {
    const fake = makeFakeMusic();
    const runtime = createRuntime({ config: READ_ONLY, execFn: fake.execFn });

    const dup = await runtime.execute('return await playlist("Dup")');
    expect(dup.ok).toBe(false);
    if (!dup.ok) {
      expect(dup.error.code).toBe("validation_error");
      expect(dup.error.message).toContain("PLST0003CCCC");
      expect(dup.error.message).toContain("PLST0004DDDD");
    }

    const folderAsPlaylist = await runtime.execute(
      'return await playlist("FOLD0001AAAA")'
    );
    expect(folderAsPlaylist.ok).toBe(false);
    if (!folderAsPlaylist.ok) {
      expect(folderAsPlaylist.error.code).toBe("validation_error");
      expect(folderAsPlaylist.error.message).toContain("Use folder()");
    }

    const missing = await runtime.execute('return await playlist("NoSuch")');
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe("not_found");
    }
  });

  test("blocks writes when writesEnabled is false", async () => {
    const fake = makeFakeMusic();
    const runtime = createRuntime({ config: READ_ONLY, execFn: fake.execFn });

    const res = await runtime.execute(
      'return await createPlaylist({ name: "Blocked" })'
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe("validation_error");
      expect(res.error.message).toContain("APPLE_MUSIC_MCP_ENABLE_WRITES=true");
      expect(res.mutations).toEqual([]);
    }
    expect(fake.calls).toHaveLength(0);
  });

  test("dry run chains handles without calling AppleScript and logs every mutation", async () => {
    const fake = makeFakeMusic();
    const runtime = createRuntime({ config: DRY_RUN, execFn: fake.execFn });

    const res = expectOk(
      await runtime.execute(`
        const f = await createFolder({ name: "Dry Folder" })
        const p = await createPlaylist({ name: "Dry Mix", folderId: f.id })
        const fetched = await playlist(p.id)
        const addRes = await fetched.add(["TRK00001AAAA", "TRK00002BBBB"])
        const renamed = await fetched.rename("Dry Mix v2")
        const playRes = await fetched.play({ shuffle: true })
        const delRes = await fetched.delete({ confirm: true })
        return {
          folderId: f.id,
          playlistId: p.id,
          added: addRes.added,
          renamedName: renamed.name,
          playerState: playRes.playerState,
          deletedId: delRes.deletedPlaylistId,
        }
      `)
    );

    expect(fake.calls).toHaveLength(0);
    expect(res.value).toEqual({
      added: 2,
      deletedId: "DRYRUN0000000002",
      folderId: "DRYRUN0000000001",
      playerState: "playing",
      playlistId: "DRYRUN0000000002",
      renamedName: "Dry Mix v2",
    });
    expect(res.mutations.map((m) => m.op)).toEqual([
      "createFolder",
      "createPlaylist",
      "addTracks",
      "renamePlaylist",
      "play",
      "deletePlaylist",
    ]);
    expect(res.mutations.every((m) => m.dryRun === true)).toBe(true);
  });

  test("records completed mutations even when a later step throws, and warns on partial failures", async () => {
    const fake = makeFakeMusic();
    const runtime = createRuntime({ config: WRITES_ON, execFn: fake.execFn });

    const res = await runtime.execute(`
      console.log("starting batch")
      const p = await createPlaylist({ name: "Partial" })
      await p.add(["TRK00001AAAA", "MISS00000001", "FAIL00000001"])
      throw new Error("boom after write")
    `);

    expect(res.ok).toBe(false);
    expect(res.logs).toEqual(["starting batch"]);
    expect(res.mutations.map((m) => m.op)).toEqual([
      "createPlaylist",
      "addTracks",
    ]);
    expect(res.warnings).toEqual([
      expect.stringContaining("1 missing, 1 failed"),
    ]);
    if (!res.ok) {
      expect(res.error.message).toContain("boom after write");
    }
  });

  test("delete() inspects playlist and refuses without confirm: true, then deletes when confirmed", async () => {
    const fake = makeFakeMusic();
    const runtime = createRuntime({ config: WRITES_ON, execFn: fake.execFn });

    const unconfirmed = await runtime.execute(`
      const p = await playlist("Chill")
      return await p.delete()
    `);
    expect(unconfirmed.ok).toBe(false);
    if (!unconfirmed.ok) {
      expect(unconfirmed.error.code).toBe("validation_error");
      expect(unconfirmed.error.message).toContain('"Chill" (2 tracks)');
      expect(unconfirmed.error.message).toContain("confirm: true");
      expect(unconfirmed.mutations).toEqual([]);
    }

    const confirmed = expectOk(
      await runtime.execute(`
        const p = await playlist("Chill")
        return await p.delete({ confirm: true })
      `)
    );
    expect(confirmed.value).toEqual({
      deletedPlaylistId: "PLST0001AAAA",
      name: "Chill",
    });
    expect(confirmed.mutations).toHaveLength(1);
    const [firstMutation] = confirmed.mutations;
    expect(firstMutation?.op).toBe("deletePlaylist");
  });

  test("supports folder handles, allTracks pagination, library ops, and playback ops", async () => {
    const fake = makeFakeMusic();
    const focus = fake.playlists.find((p) => p.id === "PLST0002BBBB");
    if (focus !== undefined) {
      for (let i = 0; i < 125; i += 1) {
        focus.tracks.push({
          album: "Album",
          artist: "Artist",
          duration: 180,
          id: `TRK${String(i).padStart(9, "0")}`,
          name: `Track ${i}`,
        });
      }
    }

    const runtime = createRuntime({ config: WRITES_ON, execFn: fake.execFn });
    const res = expectOk(
      await runtime.execute(`
        const f = await folder("Moods")
        const inMoods = await f.playlists()
        const renamedFolder = await f.rename("Vibes")
        const focusPl = await playlist("Focus")
        const all = await focusPl.allTracks({ max: 115 })
        const found = await library.find({ artist: "Nujabes" })
        const searched = await library.search("Feather")
        const updated = await library.updateTrack("TRK00001AAAA", { favorited: true, rating: 4 })
        const now = await player.nowPlaying()
        const ctrl = await player.control("pause")
        const status = await player.set({ volume: 65, shuffle: true, repeat: "all" })
        return {
          inMoodsCount: inMoods.length,
          renamedFolderName: renamedFolder.name,
          focusTrackCount: all.length,
          foundCount: found.tracks.length,
          searchCount: searched.length,
          updatedRating: updated.rating,
          nowName: now.name,
          ctrlState: ctrl.playerState,
          volume: status.volume,
        }
      `)
    );

    expect(res.value).toEqual({
      ctrlState: "paused",
      focusTrackCount: 115,
      foundCount: 2,
      inMoodsCount: 2,
      nowName: "Feather",
      renamedFolderName: "Vibes",
      searchCount: 1,
      updatedRating: 4,
      volume: 65,
    });
    expect(res.mutations.map((m) => m.op)).toEqual([
      "renamePlaylist",
      "updateTrack",
      "playbackControl",
      "setPlayer",
    ]);
  });

  test("supports createPlaylistFromCriteria, move(), and remove() with cache invalidation", async () => {
    const fake = makeFakeMusic();
    const runtime = createRuntime({ config: WRITES_ON, execFn: fake.execFn });

    const res = expectOk(
      await runtime.execute(`
        const before = await playlists()
        const built = await createPlaylistFromCriteria({
          name: "Nujabes Mix",
          criteria: { artist: "Nujabes" },
        })
        const moved = await built.playlist.move("FOLD0001AAAA")
        const removed = await built.playlist.remove(["TRK00001AAAA", "MISS00000001"])
        const after = await playlists()
        return {
          beforeCount: before.length,
          afterCount: after.length,
          matched: built.matched,
          added: built.added,
          movedFolderId: moved.folderId,
          removedCount: removed.removed,
          missingCount: removed.missingTrackIds.length,
        }
      `)
    );

    expect(res.value).toEqual({
      added: 2,
      afterCount: 5,
      beforeCount: 4,
      matched: 2,
      missingCount: 1,
      movedFolderId: "FOLD0001AAAA",
      removedCount: 1,
    });
    expect(fake.entriesReadCount).toBe(2);
    expect(res.mutations.map((m) => m.op)).toEqual([
      "createPlaylistFromCriteria",
      "movePlaylist",
      "removeTracks",
    ]);
    expect(res.warnings).toEqual([expect.stringContaining("1 missing")]);
  });

  test("strips methods when returning a handle directly", async () => {
    const fake = makeFakeMusic();
    const runtime = createRuntime({ config: WRITES_ON, execFn: fake.execFn });
    const res = expectOk(
      await runtime.execute('return await createPlaylist({ name: "Plain" })')
    );
    expect(res.value).toEqual({
      id: "PLST0011NEW",
      isSmart: false,
      name: "Plain",
      trackCount: 0,
    });
  });

  test("enforces timeoutMs and AbortSignal", async () => {
    const runtime = createRuntime({
      config: READ_ONLY,
      limits: { timeoutMs: 30 },
    });
    const timedOut = await runtime.execute("while (true) {}");
    expect(timedOut.ok).toBe(false);
    if (!timedOut.ok) {
      expect(timedOut.error.code).toBe("TimeoutExceeded");
    }

    const controller = new AbortController();
    controller.abort();
    const aborted = await runtime.execute("return 1", {
      signal: controller.signal,
    });
    expect(aborted.ok).toBe(false);
    if (!aborted.ok) {
      expect(aborted.error.code).toBe("aborted");
    }
  });
});
