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
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import pg from "npm:pg@8.23.1";
import {
  checkSchemaName,
  PgStore,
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
) {
  const schema = `inv_test_${crypto.randomUUID().slice(0, 8)}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  const store = new PgStore(url!, schema);
  try {
    await fn(store, async (sql) => (await admin.query(sql)).rows, schema);
  } finally {
    await store.close();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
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
        scan([row("vpc-1"), row("vpc-2")], [{ region: "us-east-1" }]),
      );
      assertEquals(first, { inserted: 2, updated: 0, removed: 0 });

      // vpc-2 is gone from a fully covered region.
      const second = await store.write(
        scan([row("vpc-1", { name: "main" })], [{ region: "us-east-1" }]),
      );
      assertEquals(second, { inserted: 0, updated: 1, removed: 1 });

      // Seen again: removed_at is cleared and first_seen_at is kept.
      const third = await store.write(
        scan([row("vpc-1"), row("vpc-2")], [{ region: "us-east-1" }]),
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
      ], [{ region: "us-east-1" }, { region: "us-west-2" }]));

      // Only VPCs read in us-east-1; us-west-2 not read at all.
      const r = await store.write(
        scan([], [{ region: "us-east-1", types: ["AWS::EC2::VPC"] }]),
      );
      assertEquals(r.removed, 1); // vpc-1 only
    }),
});

Deno.test({
  name: "store: a failed write changes nothing",
  ...opts,
  fn: () =>
    withSchema(async (store, q, schema) => {
      await store.write(scan([row("vpc-1")], [{ region: "us-east-1" }]));
      const bad = scan([row("vpc-2")], [{ region: "us-east-1" }]);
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
        scan([row("vpc-1")], [{ region: "us-east-1" }]),
      );
      assertEquals(ok.updated, 1);
    }),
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
