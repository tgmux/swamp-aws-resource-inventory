/**
 * Integration tests for the Postgres store. They need a database to write to:
 *
 *   TEST_DATABASE_URL=postgres://user@localhost:5432/scratch deno test -A
 *
 * Each test uses its own throwaway schema and drops it afterwards. Without
 * TEST_DATABASE_URL the tests are skipped.
 *
 * @module
 */
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.19";
import pg from "npm:pg@8.23.1";
import {
  checkSchemaName,
  PgStore,
  redact,
  type ResourceRow,
  type ScanWrite,
} from "./_lib/store.ts";

const url = Deno.env.get("TEST_DATABASE_URL");
const ACCOUNT = "111122223333";

function row(key: string, overrides: Partial<ResourceRow> = {}): ResourceRow {
  return {
    resourceKey: key,
    accountId: ACCOUNT,
    label: "test",
    region: "us-east-1",
    source: "cloud-control",
    service: "ec2",
    resourceType: "AWS::EC2::VPC",
    cfnType: "AWS::EC2::VPC",
    arn: null,
    identifier: key,
    name: null,
    tags: { env: "dev" },
    properties: { VpcId: key },
    ...overrides,
  };
}

function scan(rows: ResourceRow[], covered: ScanWrite["covered"]): ScanWrite {
  const now = new Date().toISOString();
  return {
    scanId: crypto.randomUUID(),
    accountId: ACCOUNT,
    label: "test",
    startedAt: now,
    finishedAt: now,
    complete: true,
    rows,
    covered,
    regions: [],
    errors: [],
  };
}

async function withSchema(
  fn: (
    store: PgStore,
    q: (sql: string) => Promise<unknown[]>,
    schema: string,
  ) => Promise<void>,
  schema = `inv_test_${crypto.randomUUID().slice(0, 8)}`,
) {
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  const store = new PgStore(url!, schema);
  try {
    await fn(store, async (sql) => (await admin.query(sql)).rows, schema);
  } finally {
    await store.close();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
}

const opts = { ignore: !url, sanitizeResources: false, sanitizeOps: false };

Deno.test({
  name: "store: insert, update, mark removed, and bring back",
  ...opts,
  fn: () =>
    withSchema(async (store, q, schema) => {
      const first = await store.write(
        scan([row("vpc-1"), row("vpc-2")], [{
          region: "us-east-1",
          source: "cloud-control",
        }]),
      );
      assertEquals(first, { inserted: 2, updated: 0, removed: 0 });

      // vpc-2 is gone from a fully covered region.
      const second = await store.write(
        scan([row("vpc-1", { name: "main" })], [{
          region: "us-east-1",
          source: "cloud-control",
        }]),
      );
      assertEquals(second, { inserted: 0, updated: 1, removed: 1 });

      // Seen again: removed_at is cleared and first_seen_at is kept.
      const third = await store.write(
        scan([row("vpc-1"), row("vpc-2")], [{
          region: "us-east-1",
          source: "cloud-control",
        }]),
      );
      assertEquals(third, { inserted: 0, updated: 2, removed: 0 });

      const rows = await q(
        `SELECT resource_key, removed_at, first_seen_at < last_seen_at AS aged
         FROM ${schema}.resources ORDER BY resource_key`,
      ) as { resource_key: string; removed_at: Date | null }[];
      assertEquals(rows.map((r) => [r.resource_key, r.removed_at]), [
        ["vpc-1", null],
        ["vpc-2", null],
      ]);
      const scans = await q(
        `SELECT inserted, updated, removed FROM ${schema}.scans
         ORDER BY started_at`,
      );
      assertEquals(scans.length, 3);
    }),
});

Deno.test({
  name: "store: per-type scopes and uncovered regions leave other rows alone",
  ...opts,
  fn: () =>
    withSchema(async (store) => {
      await store.write(scan([
        row("vpc-1"),
        row("fn-1", {
          resourceType: "AWS::Lambda::Function",
          cfnType: "AWS::Lambda::Function",
        }),
        row("vpc-west", { region: "us-west-2" }),
      ], [
        { region: "us-east-1", source: "cloud-control" },
        { region: "us-west-2", source: "cloud-control" },
      ]));

      // Only VPCs read in us-east-1; us-west-2 not read at all.
      const r = await store.write(
        scan([], [{
          region: "us-east-1",
          source: "cloud-control",
          types: ["AWS::EC2::VPC"],
        }]),
      );
      assertEquals(r.removed, 1); // vpc-1 only
    }),
});

Deno.test({
  name: "store: a failed write changes nothing",
  ...opts,
  fn: () =>
    withSchema(async (store, q, schema) => {
      await store.write(
        scan([row("vpc-1")], [{
          region: "us-east-1",
          source: "cloud-control",
        }]),
      );
      const bad = scan([row("vpc-2")], [{
        region: "us-east-1",
        source: "cloud-control",
      }]);
      bad.scanId = "not-a-uuid";
      await assertRejects(() => store.write(bad));
      const rows = await q(
        `SELECT resource_key, removed_at FROM ${schema}.resources`,
      ) as { resource_key: string; removed_at: Date | null }[];
      assertEquals(rows.map((x) => [x.resource_key, x.removed_at]), [
        ["vpc-1", null],
      ]);
      // The store still works after the rollback.
      const ok = await store.write(
        scan([row("vpc-1")], [{
          region: "us-east-1",
          source: "cloud-control",
        }]),
      );
      assertEquals(ok.updated, 1);
    }),
});

Deno.test({
  name: "store: a scope only touches rows from its own source",
  ...opts,
  fn: () =>
    withSchema(async (store) => {
      await store.write(scan([
        row("lambda-perm"), // from an earlier Cloud Control sweep
        row("arn:aws:ec2:us-east-1:111122223333:instance/i-1", {
          source: "resource-explorer",
        }),
      ], []));
      // Now Resource Explorer covers the region, and sees nothing new.
      const r = await store.write(
        scan([], [{ region: "us-east-1", source: "resource-explorer" }]),
      );
      assertEquals(r.removed, 1); // the instance, not the swept row
    }),
});

Deno.test({
  name: "store: NUL characters are dropped, not fatal",
  ...opts,
  fn: () =>
    withSchema(async (store, q, schema) => {
      await store.write(scan([
        row("vpc-1", { tags: { note: "a\u0000b", path: "c:\\u0000" } }),
      ], []));
      const [r] = await q(`SELECT tags FROM ${schema}.resources`) as {
        tags: Record<string, string>;
      }[];
      // A real NUL goes; a literal backslash-u0000 is text and stays.
      assertEquals(r.tags, { note: "ab", path: "c:\\u0000" });
    }),
});

Deno.test({
  name: "store: a reserved word works as the schema name",
  ...opts,
  fn: () =>
    withSchema(async (store) => {
      const r = await store.write(scan([row("vpc-1")], []));
      assertEquals(r.inserted, 1);
    }, "user"),
});

Deno.test({
  name: "store: a reader of current_resources doesn't block a later scan",
  ...opts,
  fn: () =>
    withSchema(async (store, _q, schema) => {
      await store.write(scan([row("vpc-1")], []));
      const reader = new pg.Client({ connectionString: url });
      await reader.connect();
      try {
        await reader.query("BEGIN");
        await reader.query(`SELECT * FROM ${schema}.current_resources`);
        const write = store.write(scan([row("vpc-1")], []));
        const timeout = new Promise((_, reject) =>
          setTimeout(() => reject(new Error("write blocked by reader")), 3000)
        );
        await Promise.race([write, timeout]);
      } finally {
        await reader.query("ROLLBACK");
        await reader.end();
      }
    }),
});

Deno.test({
  name: "store: secrets an older version stored are cleaned, in every batch",
  ...opts,
  fn: () =>
    withSchema(async (store, q, schema) => {
      const old = Array.from(
        { length: 2100 },
        (_, n) => row(`fn-${n}`, { resourceType: "AWS::Lambda::Function" }),
      );
      await store.write(scan([...old, row("vpc-1")], []));
      // As version 2026.12.25.1 stored them, some already removed.
      await q(
        `UPDATE ${schema}.resources SET removed_at = now(), properties =
           '{"Environment": {"Variables": {"TOKEN": "hunter2"}}}'
         WHERE resource_type = 'AWS::Lambda::Function'`,
      );
      await q(
        `UPDATE ${schema}.resources SET properties = NULL
         WHERE resource_key = 'fn-7'`,
      );
      await store.write(scan([], []));
      const rows = await q(
        `SELECT properties, count(*)::int AS n FROM ${schema}.resources
         GROUP BY properties ORDER BY n DESC, properties NULLS LAST`,
      );
      assertEquals(
        rows,
        [
          {
            properties: { Environment: { Variables: { TOKEN: "[redacted]" } } },
            n: 2099,
          },
          { properties: { VpcId: "vpc-1" }, n: 1 },
          { properties: null, n: 1 },
        ].sort((a, b) => b.n - a.n) as unknown[],
      );
    }),
});

Deno.test("a bad database URL fails at once without showing the password", () => {
  for (
    const bad of [
      "postgres://inv:S3cret@localhost:5x432/db",
      "postgres://inv:S3cret%@localhost/db",
      "mysql://inv:S3cret@localhost/db",
    ]
  ) {
    let message = "";
    try {
      new PgStore(bad, "aws_inventory");
    } catch (e) {
      message = (e as Error).message;
    }
    assertStringIncludes(message, "databaseUrl", bad);
    assert(!message.includes("S3cret"), message);
  }
});

Deno.test("redact takes the URL and its password out of error text", () => {
  const url = "postgres://inv:p%40ss@db.example/inv";
  assertEquals(
    redact(`failed for ${url}: password p@ss or p%40ss rejected`, url),
    "failed for ***: password *** or *** rejected",
  );
});

Deno.test("checkSchemaName accepts identifiers and rejects anything else", () => {
  assertEquals(checkSchemaName("aws_inventory"), "aws_inventory");
  for (
    const bad of ["", "Inventory", "a-b", "x;drop", "1abc", "a".repeat(64)]
  ) {
    let threw = false;
    try {
      checkSchemaName(bad);
    } catch {
      threw = true;
    }
    assertEquals(threw, true, bad);
  }
});
