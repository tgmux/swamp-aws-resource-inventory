/**
 * Postgres storage for the resource inventory.
 *
 * Two tables in one schema (default `aws_inventory`):
 *
 * - `resources`: one row per resource ever seen, keyed by `resource_key` (the
 *   ARN when known, otherwise a Cloud Control identity). A scan upserts what
 *   it saw and stamps `removed_at` on rows in the scopes it covered completely
 *   but did not see; a row seen again has `removed_at` cleared.
 * - `scans`: one row per scan, with per-region coverage and errors.
 *
 * Everything a scan writes goes in one transaction, so a failed scan leaves
 * the previous state untouched.
 *
 * @module
 */
import pg from "npm:pg@8.23.1";
import { redactProperties } from "./sensitive.ts";

/** One resource as a scan saw it. */
export interface ResourceRow {
  resourceKey: string;
  accountId: string;
  label: string | null;
  /** AWS region, or `global` for account-wide resources such as IAM roles. */
  region: string;
  source: "resource-explorer" | "cloud-control";
  service: string | null;
  /** Resource Explorer type (`ec2:instance`) or CloudFormation type. */
  resourceType: string;
  cfnType: string | null;
  arn: string | null;
  identifier: string | null;
  name: string | null;
  tags: Record<string, string> | null;
  properties: Record<string, unknown> | null;
}

/**
 * A part of the account a scan read completely. Rows in it from `source` that
 * the scan did not see are marked removed. `types` narrows the scope to those
 * CloudFormation types; without it every row from `source` in the region is
 * covered. Rows from the other source are never touched, since the two read
 * different sets of types.
 */
export interface CoveredScope {
  region: string;
  source: ResourceRow["source"];
  types?: string[];
}

/** Everything one scan writes. */
export interface ScanWrite {
  scanId: string;
  accountId: string;
  label: string | null;
  startedAt: string;
  finishedAt: string;
  complete: boolean;
  rows: ResourceRow[];
  covered: CoveredScope[];
  /** Per-region coverage and errors, stored as JSON on the scan row. */
  regions: unknown;
  errors: unknown;
}

/** What a write changed. */
export interface WriteResult {
  inserted: number;
  updated: number;
  removed: number;
}

/** Storage the scan writes to. Tests pass a fake through `_store`. */
export interface InventoryStore {
  write(scan: ScanWrite): Promise<WriteResult>;
  close(): Promise<void>;
}

const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

/** Rows per INSERT statement. */
const BATCH = 1000;

/** Every statement that sets up the schema; `s` is already quoted. */
function ddl(s: string): string[] {
  return [
    `CREATE SCHEMA IF NOT EXISTS ${s}`,
    `CREATE TABLE IF NOT EXISTS ${s}.resources (
      resource_key  text PRIMARY KEY,
      account_id    text NOT NULL,
      label         text,
      region        text NOT NULL,
      source        text NOT NULL,
      service       text,
      resource_type text NOT NULL,
      cfn_type      text,
      arn           text,
      identifier    text,
      name          text,
      tags          jsonb,
      properties    jsonb,
      first_seen_at timestamptz NOT NULL,
      last_seen_at  timestamptz NOT NULL,
      last_scan_id  uuid NOT NULL,
      removed_at    timestamptz
    )`,
    `CREATE INDEX IF NOT EXISTS resources_account_region
      ON ${s}.resources (account_id, region)`,
    `CREATE INDEX IF NOT EXISTS resources_resource_type
      ON ${s}.resources (resource_type)`,
    `CREATE INDEX IF NOT EXISTS resources_cfn_type ON ${s}.resources (cfn_type)`,
    `CREATE INDEX IF NOT EXISTS resources_tags ON ${s}.resources USING gin (tags)`,
    `CREATE TABLE IF NOT EXISTS ${s}.scans (
      scan_id        uuid PRIMARY KEY,
      account_id     text NOT NULL,
      label          text,
      started_at     timestamptz NOT NULL,
      finished_at    timestamptz NOT NULL,
      complete       boolean NOT NULL,
      resource_count integer NOT NULL,
      inserted       integer NOT NULL,
      updated        integer NOT NULL,
      removed        integer NOT NULL,
      regions        jsonb NOT NULL,
      errors         jsonb NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS scans_account_started
      ON ${s}.scans (account_id, started_at DESC)`,
    `CREATE OR REPLACE VIEW ${s}.current_resources AS
      SELECT * FROM ${s}.resources WHERE removed_at IS NULL`,
  ];
}

/**
 * Validate a schema name; it is interpolated into SQL (quoted, so reserved
 * words such as `user` work), so it must be plain.
 */
export function checkSchemaName(name: string): string {
  if (!SCHEMA_NAME.test(name)) {
    throw new Error(
      `databaseSchema must be a lower-case SQL identifier (letters, digits, underscores), got ${
        JSON.stringify(name)
      }`,
    );
  }
  return name;
}

/**
 * `text` with the database URL and its password taken out, for error messages.
 */
export function redact(text: string, databaseUrl: string): string {
  const secrets = new Set([databaseUrl]);
  try {
    const password = new URL(databaseUrl).password;
    if (password) {
      secrets.add(password);
      try {
        secrets.add(decodeURIComponent(password));
      } catch {
        // Not percent-encoded validly; the raw form is already covered.
      }
    }
  } catch {
    // Not a URL: the whole string is covered.
  }
  let out = text;
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    if (secret) out = out.split(secret).join("***");
  }
  return out;
}

/**
 * Check the database URL before a scan spends an hour reading AWS. The error
 * never repeats the URL, which holds the password.
 */
export function checkDatabaseUrl(databaseUrl: string): void {
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    throw new Error(
      "databaseUrl is not a valid URL: check the port, and that special characters in the user name or password are percent-encoded",
    );
  }
  try {
    decodeURIComponent(url.username);
    decodeURIComponent(url.password);
  } catch {
    throw new Error(
      "databaseUrl has a user name or password that isn't validly percent-encoded (a bare % must be written %25)",
    );
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new Error(
      `databaseUrl must start with postgres:// or postgresql://, not ${url.protocol}//`,
    );
  }
}

/**
 * JSON for Postgres: jsonb refuses the NUL character, which an occasional
 * tag or property holds, so it is dropped rather than failing the whole write.
 */
function pgJson(value: unknown): string {
  return JSON.stringify(value).replace(/(?<!\\)((?:\\\\)*)\\u0000/g, "$1");
}

/** The Postgres store. Connects lazily on the first write. */
export class PgStore implements InventoryStore {
  #client: pg.Client;
  #schema: string;
  #databaseUrl: string;
  #connected = false;

  constructor(databaseUrl: string, schema: string) {
    this.#schema = checkSchemaName(schema);
    this.#databaseUrl = databaseUrl;
    checkDatabaseUrl(databaseUrl);
    try {
      this.#client = new pg.Client({ connectionString: databaseUrl });
    } catch (e) {
      throw new Error(
        `databaseUrl could not be used: ${
          redact(e instanceof Error ? e.message : String(e), databaseUrl)
        }`,
      );
    }
  }

  async write(scan: ScanWrite): Promise<WriteResult> {
    try {
      return await this.#write(scan);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      throw new Error(redact(message, this.#databaseUrl));
    }
  }

  async #write(scan: ScanWrite): Promise<WriteResult> {
    const c = this.#client;
    const s = `"${this.#schema}"`;
    if (!this.#connected) {
      await c.connect();
      this.#connected = true;
    }
    await c.query("BEGIN");
    try {
      // Serialise schema creation and writes between concurrent scans.
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
        `aws-resource-inventory:${this.#schema}`,
      ]);
      // Only when missing: CREATE OR REPLACE VIEW would lock the view against
      // readers for the whole write.
      const ready = await c.query(
        "SELECT to_regclass($1) IS NOT NULL AS ready",
        [`${s}.current_resources`],
      );
      if (!ready.rows[0]?.ready) {
        for (const stmt of ddl(s)) await c.query(stmt);
      }

      let inserted = 0;
      let updated = 0;
      for (let i = 0; i < scan.rows.length; i += BATCH) {
        const batch = scan.rows.slice(i, i + BATCH).map((r) => ({
          resource_key: r.resourceKey,
          account_id: r.accountId,
          label: r.label,
          region: r.region,
          source: r.source,
          service: r.service,
          resource_type: r.resourceType,
          cfn_type: r.cfnType,
          arn: r.arn,
          identifier: r.identifier,
          name: r.name,
          tags: r.tags,
          properties: r.properties,
        }));
        // xmax = 0 only on a freshly inserted row: counts inserts vs updates.
        const res = await c.query(
          `INSERT INTO ${s}.resources AS t (
             resource_key, account_id, label, region, source, service,
             resource_type, cfn_type, arn, identifier, name, tags, properties,
             first_seen_at, last_seen_at, last_scan_id, removed_at)
           SELECT x.resource_key, x.account_id, x.label, x.region, x.source,
             x.service, x.resource_type, x.cfn_type, x.arn, x.identifier,
             x.name, x.tags, x.properties, $2, $2, $3, NULL
           FROM jsonb_to_recordset($1::jsonb) AS x (
             resource_key text, account_id text, label text, region text,
             source text, service text, resource_type text, cfn_type text,
             arn text, identifier text, name text, tags jsonb,
             properties jsonb)
           ON CONFLICT (resource_key) DO UPDATE SET
             account_id = EXCLUDED.account_id, label = EXCLUDED.label,
             region = EXCLUDED.region, source = EXCLUDED.source,
             service = EXCLUDED.service,
             resource_type = EXCLUDED.resource_type,
             cfn_type = EXCLUDED.cfn_type, arn = EXCLUDED.arn,
             identifier = EXCLUDED.identifier, name = EXCLUDED.name,
             tags = EXCLUDED.tags, properties = EXCLUDED.properties,
             last_seen_at = EXCLUDED.last_seen_at,
             last_scan_id = EXCLUDED.last_scan_id, removed_at = NULL
           RETURNING (xmax = 0) AS inserted`,
          [pgJson(batch), scan.finishedAt, scan.scanId],
        );
        for (const row of res.rows) {
          if (row.inserted) inserted++;
          else updated++;
        }
      }

      await this.#redactOldRows(scan.scanId);

      let removed = 0;
      for (const scope of scan.covered) {
        if (scope.types && !scope.types.length) continue;
        const res = await c.query(
          `UPDATE ${s}.resources SET removed_at = $4
           WHERE account_id = $1 AND region = $2 AND source = $3
             AND ($5::text[] IS NULL OR cfn_type = ANY($5::text[]))
             AND last_scan_id <> $6 AND removed_at IS NULL`,
          [
            scan.accountId,
            scope.region,
            scope.source,
            scan.finishedAt,
            scope.types ?? null,
            scan.scanId,
          ],
        );
        removed += res.rowCount ?? 0;
      }

      await c.query(
        `INSERT INTO ${s}.scans (scan_id, account_id, label, started_at,
           finished_at, complete, resource_count, inserted, updated, removed,
           regions, errors)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          scan.scanId,
          scan.accountId,
          scan.label,
          scan.startedAt,
          scan.finishedAt,
          scan.complete,
          scan.rows.length,
          inserted,
          updated,
          removed,
          pgJson(scan.regions),
          pgJson(scan.errors),
        ],
      );
      await c.query("COMMIT");
      return { inserted, updated, removed };
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    }
  }

  /**
   * Versions before 2026.12.26.1 stored plain-text secrets, and a resource that
   * is gone is never read again, so rows this scan didn't write are cleaned
   * here. Rows already clean are read but not written.
   */
  async #redactOldRows(scanId: string): Promise<void> {
    const table = `"${this.#schema}".resources`;
    let after = "";
    for (;;) {
      const { rows } = await this.#client.query(
        `SELECT resource_key, resource_type, properties FROM ${table}
         WHERE resource_key > $1 AND last_scan_id <> $2
           AND jsonb_typeof(properties) = 'object'
         ORDER BY resource_key LIMIT ${BATCH}`,
        [after, scanId],
      );
      if (rows.length === 0) return;
      after = rows[rows.length - 1].resource_key;
      const changed = (rows as {
        resource_key: string;
        resource_type: string;
        properties: Record<string, unknown>;
      }[]).flatMap((r) => {
        const properties = redactProperties(r.resource_type, r.properties);
        return JSON.stringify(properties) === JSON.stringify(r.properties)
          ? []
          : [{ resource_key: r.resource_key, properties }];
      });
      if (changed.length === 0) continue;
      await this.#client.query(
        `UPDATE ${table} AS t SET properties = x.properties
         FROM jsonb_to_recordset($1::jsonb)
           AS x (resource_key text, properties jsonb)
         WHERE t.resource_key = x.resource_key`,
        [pgJson(changed)],
      );
    }
  }

  async close(): Promise<void> {
    if (this.#connected) await this.#client.end();
    this.#connected = false;
  }
}
