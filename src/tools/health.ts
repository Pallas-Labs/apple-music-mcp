import { runAppleScript } from "../applescript/runner.js";
import type { ExecFn } from "../applescript/runner.js";
import { SERVER_NAME, SERVER_VERSION } from "../config.js";
import { MusicToolError } from "../types.js";

export interface MusicHealth {
  musicRunning: boolean;
  permissionGranted: boolean;
  serverName: string;
  serverVersion: string;
}

const isMusicRunning = async (execFn?: ExecFn): Promise<boolean> => {
  const script = `
try
    if application "Music" is running then
        return "running"
    else
        return "not_running"
    end if
on error
    return "not_running"
end try
`;
  const result = await runAppleScript(script, 2000, execFn);
  return result.stdout === "running";
};

const checkMusicPermission = async (execFn?: ExecFn): Promise<boolean> => {
  const script = `
try
    tell application "Music" to launch
    return "ok"
on error errMsg number errNum
    return "error:" & errNum
end try
`;
  const result = await runAppleScript(script, 5000, execFn);
  if (!result.stdout.startsWith("error:")) {
    return true;
  }

  const errorNumber = Number(result.stdout.replace("error:", ""));
  if (errorNumber === -1743 || errorNumber === -10_004) {
    return false;
  }
  if (
    errorNumber === -600 ||
    errorNumber === -10_810 ||
    errorNumber === -1728 ||
    errorNumber === -43
  ) {
    return false;
  }
  return true;
};

export const createHealthOperations = (execFn?: ExecFn) => ({
  async getHealth(): Promise<MusicHealth> {
    const musicRunning = await isMusicRunning(execFn);
    let permissionGranted = false;

    if (musicRunning) {
      try {
        permissionGranted = await checkMusicPermission(execFn);
      } catch (error) {
        if (!(error instanceof MusicToolError)) {
          throw error;
        }
        if (
          error.code !== "permission_denied" &&
          error.code !== "music_not_running"
        ) {
          throw error;
        }
      }
    }

    return {
      musicRunning,
      permissionGranted,
      serverName: SERVER_NAME,
      serverVersion: SERVER_VERSION,
    };
  },
});
