/**
 * Unit tests for the outputDir copies, in a temporary directory.
 *
 * @module
 */
import {
  assertEquals,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.19";
import { join } from "node:path";
import {
  checkOutputDir,
  exportFiles,
  exportName,
  resolveOutputDir,
} from "./_lib/export.ts";

const list = (dir: string) =>
  [...Deno.readDirSync(dir)].map((f) => f.name).sort();

Deno.test("outputDir: absolute, relative to the repository, and ~", () => {
  assertEquals(resolveOutputDir("/data/inv/", "/repo"), "/data/inv");
  assertEquals(resolveOutputDir("out/inv", "/repo"), "/repo/out/inv");
  const home = Deno.env.get("HOME")!;
  assertEquals(resolveOutputDir("~/inv", "/repo"), join(home, "inv"));
  assertEquals(resolveOutputDir("~", "/repo").replace(/\/$/, ""), home);
  assertThrows(() => resolveOutputDir("  ", "/repo"), Error, "blank");
  assertThrows(() => resolveOutputDir("out"), Error, "absolute");
});

Deno.test("export names can't leave the folder", () => {
  assertEquals(
    exportName("resource-inventory-prod"),
    "resource-inventory-prod",
  );
  assertEquals(exportName("../../etc/x"), "__.._etc_x");
  assertEquals(exportName("@me/inv"), "_me_inv");
});

Deno.test("export: creates the folder, replaces old files, leaves nothing else", async () => {
  const root = await Deno.makeTempDir();
  try {
    const dir = join(root, "a", "b");
    await checkOutputDir(dir);
    assertEquals(list(dir), []);
    await exportFiles(dir, "inv", { csv: "1", json: "{}" });
    if (Deno.build.os !== "windows") {
      Deno.chmodSync(join(dir, "inv.csv"), 0o600);
    }
    const paths = await exportFiles(dir, "inv", { csv: "2", json: "[]" });
    if (Deno.build.os !== "windows") {
      assertEquals(Deno.statSync(paths[0]).mode! & 0o777, 0o600);
    }
    assertEquals(paths, [join(dir, "inv.csv"), join(dir, "inv.json")]);
    assertEquals(paths.map((p) => Deno.readTextFileSync(p)), ["2", "[]"]);
    assertEquals(list(dir), ["inv.csv", "inv.json"]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("export: a path that isn't a folder is refused, and a failed write cleans up", async () => {
  const root = await Deno.makeTempDir();
  try {
    const file = join(root, "file");
    await Deno.writeTextFile(file, "x");
    await assertRejects(() => checkOutputDir(file), Error, "can't be written");
    // A folder is in the JSON file's place.
    await Deno.mkdir(join(root, "inv.json", "x"), { recursive: true });
    await assertRejects(() =>
      exportFiles(root, "inv", { csv: "1", json: "{}" })
    );
    assertEquals(list(root).filter((n) => n.endsWith(".tmp")), []);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
