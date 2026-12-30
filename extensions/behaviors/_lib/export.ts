/**
 * Copies of the inventory as ordinary files in a folder of the user's choice.
 * Swamp's own files stay the record the next scan builds on; these are only
 * written, never read back.
 *
 * @module
 */
import { isAbsolute, join, resolve } from "node:path";

/** The inventory as text, by file extension. */
export interface ExportTexts {
  csv: string;
  json: string;
}

/**
 * `dir` as an absolute path: `~` is the home directory, and a relative path
 * starts at the swamp repository.
 */
export function resolveOutputDir(dir: string, repoDir?: string): string {
  if (dir.trim() === "") throw new Error("outputDir must not be blank");
  if (dir === "~" || dir.startsWith("~/")) {
    const home = Deno.env.get("HOME") ?? Deno.env.get("USERPROFILE");
    if (!home) {
      throw new Error("outputDir starts with ~, but no home directory is set");
    }
    return join(home, dir.slice(1));
  }
  if (isAbsolute(dir)) return resolve(dir);
  if (!repoDir) {
    throw new Error("outputDir must be an absolute path here");
  }
  return resolve(repoDir, dir);
}

/** The file name, without extension, for a behavior's exports. */
export function exportName(behaviorName: string): string {
  return behaviorName.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_");
}

function reason(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Create `dir` if missing and prove a file can be written in it. */
export async function checkOutputDir(dir: string): Promise<void> {
  const probe = join(dir, `.${crypto.randomUUID()}.tmp`);
  try {
    await Deno.mkdir(dir, { recursive: true });
    await Deno.writeTextFile(probe, "", { createNew: true });
  } catch (e) {
    throw new Error(`outputDir ${dir} can't be written to: ${reason(e)}`);
  } finally {
    await Deno.remove(probe).catch(() => {});
  }
}

/** The permissions of the file at `path`, or null if there are none to keep. */
async function modeOf(path: string): Promise<number | null> {
  if (Deno.build.os === "windows") return null;
  try {
    const { mode } = await Deno.stat(path);
    return mode === null ? null : mode & 0o777;
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return null;
    throw e;
  }
}

/**
 * Write `<name>.csv` and `<name>.json` in `dir` and return their paths. Each
 * is written in full under a temporary name first, so a reader never sees half
 * a file and a full disk leaves the previous ones as they were. A file that
 * is replaced keeps its permissions.
 */
export async function exportFiles(
  dir: string,
  name: string,
  texts: ExportTexts,
): Promise<string[]> {
  const files = (["csv", "json"] as const).map((ext) => ({
    path: join(dir, `${name}.${ext}`),
    temp: join(dir, `.${name}.${ext}.${crypto.randomUUID()}.tmp`),
    text: texts[ext],
  }));
  try {
    for (const f of files) {
      const mode = await modeOf(f.path);
      await Deno.writeTextFile(f.temp, f.text, {
        createNew: true,
        ...(mode === null ? {} : { mode }),
      });
      // The mode above is still subject to the umask.
      if (mode !== null) await Deno.chmod(f.temp, mode);
    }
    for (const f of files) await Deno.rename(f.temp, f.path);
  } finally {
    for (const f of files) await Deno.remove(f.temp).catch(() => {});
  }
  return files.map((f) => f.path);
}
