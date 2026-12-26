/**
 * Unit tests for the file store: swamp's files are replaced by two strings.
 *
 * @module
 */
import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.19";
import {
  type FileAccess,
  FileStore,
  type InventoryFile,
  toCsv,
} from "./_lib/file_store.ts";
import type { ResourceRow, ScanWrite } from "./_lib/store.ts";

const ACCOUNT = "111122223333";

function row(key: string, overrides: Partial<ResourceRow> = {}): ResourceRow {
  return {
    resourceKey: key,
    accountId: ACCOUNT,
    label: "test",
    region: "us-east-1",
    source: "cloud-control",
    service: "ec2",
    resourceType: "AWS::EC2::Instance",
    cfnType: "AWS::EC2::Instance",
    arn: null,
    identifier: key,
    name: null,
    tags: null,
    properties: { InstanceId: key },
    ...overrides,
  };
}

function scan(
  id: string,
  at: string,
  rows: ResourceRow[],
  covered: ScanWrite["covered"],
): ScanWrite {
  return {
    scanId: id,
    accountId: ACCOUNT,
    label: "test",
    startedAt: at,
    finishedAt: at,
    complete: true,
    rows,
    covered,
    regions: [],
    errors: [],
  };
}

class MemoryFiles implements FileAccess {
  csv: string | null = null;
  failJson = false;
  constructor(public json: string | null = null) {}
  read() {
    return Promise.resolve(this.json);
  }
  writeJson(text: string) {
    if (this.failJson) return Promise.reject(new Error("disk full"));
    this.json = text;
    return Promise.resolve();
  }
  writeCsv(text: string) {
    this.csv = text;
    return Promise.resolve();
  }
  get(key: string) {
    return (JSON.parse(this.json!) as InventoryFile).resources
      .find((r) => r.resourceKey === key);
  }
}

const T1 = "2026-01-01T00:00:00.000Z";
const T2 = "2026-01-02T00:00:00.000Z";
const T3 = "2026-01-03T00:00:00.000Z";
const ALL = [{
  region: "us-east-1",
  source: "cloud-control" as const,
  types: ["AWS::EC2::Instance"],
}];

Deno.test("file store: insert, update, mark removed, and bring back", async () => {
  const files = new MemoryFiles();
  const store = new FileStore(files);
  assertEquals(
    await store.write(scan("s1", T1, [row("i-a"), row("i-b")], ALL)),
    { inserted: 2, updated: 0, removed: 0 },
  );
  assertEquals(
    await store.write(scan("s2", T2, [row("i-a", { name: "web" })], ALL)),
    { inserted: 0, updated: 1, removed: 1 },
  );
  assertEquals(files.get("i-a")!.name, "web");
  assertEquals(files.get("i-a")!.firstSeenAt, T1);
  assertEquals(files.get("i-a")!.lastSeenAt, T2);
  assertEquals(files.get("i-b")!.removedAt, T2);
  assertEquals(files.get("i-b")!.lastSeenAt, T1);
  assertEquals(files.csv!.includes("i-b"), false);

  // Already removed: not counted again. Seen again: brought back.
  assertEquals((await store.write(scan("s3", T3, [], ALL))).removed, 1);
  assertEquals(files.get("i-b")!.removedAt, T2);
  await store.write(scan("s4", T3, [row("i-b")], ALL));
  assertEquals(files.get("i-b")!.removedAt, null);
  assertEquals(files.get("i-b")!.firstSeenAt, T1);
});

Deno.test("file store: only covered types, regions, sources and accounts are marked removed", async () => {
  const files = new MemoryFiles();
  const store = new FileStore(files);
  await store.write(scan("s1", T1, [
    row("type", { cfnType: "AWS::EC2::VPC" }),
    row("region", { region: "eu-west-1" }),
    row("source", { source: "resource-explorer" }),
    row("account", { accountId: "444455556666" }),
    row("gone"),
  ], []));
  const { removed } = await store.write(scan("s2", T2, [], ALL));
  assertEquals(removed, 1);
  for (const key of ["type", "region", "source", "account"]) {
    assertEquals(files.get(key)!.removedAt, null, key);
  }
  // No types: the whole region, for that source. Empty types: nothing.
  await store.write(
    scan("s3", T3, [], [{ ...ALL[0], types: [] }]),
  );
  assertEquals(files.get("type")!.removedAt, null);
  await store.write(
    scan("s4", T3, [], [{ region: "us-east-1", source: "cloud-control" }]),
  );
  assertEquals(files.get("type")!.removedAt, T3);
  assertEquals(files.get("source")!.removedAt, null);
});

Deno.test("file store: an unreadable history is an error, never overwritten", async () => {
  for (const bad of ["not json", "[]", "null", '{"formatVersion":2}']) {
    const files = new MemoryFiles(bad);
    await assertRejects(
      () => new FileStore(files).write(scan("s1", T1, [row("i-a")], ALL)),
      Error,
      "stored inventory file",
    );
    assertEquals(files.json, bad);
    assertEquals(files.csv, null);
  }
});

Deno.test("file store: a failed write leaves the history as it was", async () => {
  const files = new MemoryFiles();
  const store = new FileStore(files);
  await store.write(scan("s1", T1, [row("i-a")], ALL));
  const before = files.json;
  files.failJson = true;
  await assertRejects(
    () => store.write(scan("s2", T2, [row("i-b")], ALL)),
    Error,
    "disk full",
  );
  assertEquals(files.json, before);
});

Deno.test("file store: an inventory that can't be serialised writes neither file", async () => {
  const files = new MemoryFiles();
  // `service` is only in the JSON, so the CSV alone would have succeeded.
  const bad = row("i-a", { service: 1n as never });
  await assertRejects(
    () => new FileStore(files).write(scan("s1", T1, [bad], ALL)),
    TypeError,
  );
  assertEquals([files.json, files.csv], [null, null]);
});

Deno.test("CSV: quoting, empty cells, and text a spreadsheet would run", () => {
  const stored = {
    firstSeenAt: T1,
    lastSeenAt: T1,
    lastScanId: "s1",
    removedAt: null,
  };
  const csv = toCsv([
    { ...row("i-a", { name: 'a "b", c', tags: { k: "v" } }), ...stored },
    { ...row("i-b", { name: "=HYPERLINK(1)" }), ...stored },
    { ...row("i-c"), ...stored, removedAt: T2 },
  ]);
  const lines = csv.trimEnd().split("\n");
  assertEquals(lines.length, 3);
  assertStringIncludes(lines[0], "accountId,label,region,resourceType");
  assertStringIncludes(lines[1], '"a ""b"", c",,cloud-control');
  assertStringIncludes(lines[1], '"{""k"":""v""}"');
  assertStringIncludes(lines[2], ",'=HYPERLINK(1),");
});

Deno.test("file store: secrets an older version stored are cleaned, even of removed resources", async () => {
  const files = new MemoryFiles();
  await new FileStore(files).write(scan("s1", T1, [row("fn")], []));
  // As version 2026.12.25.1 wrote it.
  const old = JSON.parse(files.json!) as InventoryFile;
  Object.assign(old.resources[0], {
    resourceType: "AWS::Lambda::Function",
    cfnType: "AWS::Lambda::Function",
    properties: { Environment: { Variables: { TOKEN: "hunter2" } } },
  });
  files.json = JSON.stringify(old);
  await new FileStore(files).write(scan("s2", T2, [], [{
    region: "us-east-1",
    source: "cloud-control",
    types: ["AWS::Lambda::Function"],
  }]));
  assertEquals(files.get("fn")!.removedAt, T2);
  assertEquals(files.get("fn")!.properties, {
    Environment: { Variables: { TOKEN: "[redacted]" } },
  });
  assertEquals((files.json! + files.csv!).includes("hunter2"), false);
});
