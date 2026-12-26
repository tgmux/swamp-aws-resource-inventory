/**
 * File storage for the resource inventory: the same rows the Postgres store
 * keeps, as two swamp files instead of tables.
 *
 * - `inventory` (JSON): every resource ever seen, with `firstSeenAt`,
 *   `lastSeenAt`, `lastScanId` and `removedAt`. The next scan reads it back, so
 *   it is the state as well as the output.
 * - `inventory-csv` (CSV): the resources that are not removed, for a
 *   spreadsheet.
 *
 * @module
 */
import type {
  InventoryStore,
  ResourceRow,
  ScanWrite,
  WriteResult,
} from "./store.ts";
import { redactProperties } from "./sensitive.ts";

/** A resource with its history, as the JSON file holds it. */
export interface StoredRow extends ResourceRow {
  firstSeenAt: string;
  lastSeenAt: string;
  lastScanId: string;
  removedAt: string | null;
}

/** The JSON file. */
export interface InventoryFile {
  formatVersion: 1;
  scanId: string;
  accountId: string;
  finishedAt: string;
  resources: StoredRow[];
}

/** How the store reaches swamp's files. */
export interface FileAccess {
  /**
   * The JSON file's current content, or null before the first scan. A file
   * that exists but can't be read must throw, or its history would be lost.
   */
  read(): Promise<string | null>;
  writeJson(text: string): Promise<void>;
  writeCsv(text: string): Promise<void>;
}

const CSV_COLUMNS = [
  "accountId",
  "label",
  "region",
  "resourceType",
  "identifier",
  "name",
  "arn",
  "source",
  "firstSeenAt",
  "lastSeenAt",
  "tags",
  "properties",
] as const;

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  let text = typeof value === "string" ? value : JSON.stringify(value);
  // Names and tags are free text: keep a spreadsheet from running one.
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** The rows that are not removed, as CSV with a header line. */
export function toCsv(rows: StoredRow[]): string {
  const lines = rows.filter((r) => r.removedAt === null).map((r) =>
    CSV_COLUMNS.map((c) => csvCell(r[c])).join(",")
  );
  return [CSV_COLUMNS.join(","), ...lines].join("\n") + "\n";
}

/**
 * Parse the stored file. Anything unexpected is an error: treating it as empty
 * would overwrite the history it holds.
 */
function parsePrevious(text: string): StoredRow[] {
  let file: InventoryFile;
  try {
    file = JSON.parse(text);
  } catch {
    throw new Error("the stored inventory file is not valid JSON");
  }
  if (file?.formatVersion !== 1 || !Array.isArray(file.resources)) {
    throw new Error("the stored inventory file is not in a known format");
  }
  // Versions before 2026.12.26.1 stored plain-text secrets, and a resource that
  // is gone is never read again, so its old row is cleaned here.
  return file.resources.map((r) => ({
    ...r,
    properties: r.properties && redactProperties(r.resourceType, r.properties),
  }));
}

/** Keeps the inventory in swamp files, with the Postgres store's semantics. */
export class FileStore implements InventoryStore {
  #files: FileAccess;

  constructor(files: FileAccess) {
    this.#files = files;
  }

  async write(scan: ScanWrite): Promise<WriteResult> {
    const previous = await this.#files.read();
    const rows = new Map<string, StoredRow>(
      (previous === null ? [] : parsePrevious(previous))
        .map((r) => [r.resourceKey, r]),
    );

    let inserted = 0;
    let updated = 0;
    for (const row of scan.rows) {
      const before = rows.get(row.resourceKey);
      if (before) updated++;
      else inserted++;
      rows.set(row.resourceKey, {
        ...row,
        firstSeenAt: before?.firstSeenAt ?? scan.finishedAt,
        lastSeenAt: scan.finishedAt,
        lastScanId: scan.scanId,
        removedAt: null,
      });
    }

    let removed = 0;
    for (const scope of scan.covered) {
      const types = scope.types ? new Set(scope.types) : null;
      for (const row of rows.values()) {
        if (
          row.accountId === scan.accountId && row.region === scope.region &&
          row.source === scope.source &&
          (!types || (row.cfnType !== null && types.has(row.cfnType))) &&
          row.lastScanId !== scan.scanId && row.removedAt === null
        ) {
          row.removedAt = scan.finishedAt;
          removed++;
        }
      }
    }

    const resources = [...rows.values()].sort((a, b) =>
      a.resourceKey < b.resourceKey ? -1 : a.resourceKey > b.resourceKey ? 1 : 0
    );
    const file: InventoryFile = {
      formatVersion: 1,
      scanId: scan.scanId,
      accountId: scan.accountId,
      finishedAt: scan.finishedAt,
      resources,
    };
    // Both built before either is written, so an inventory too large for one
    // string changes nothing.
    const csv = toCsv(resources);
    const json = JSON.stringify(file, null, 2) + "\n";
    // The CSV first: the JSON is what the next scan builds on, so it only
    // moves forward once everything else is written.
    await this.#files.writeCsv(csv);
    await this.#files.writeJson(json);
    return { inserted, updated, removed };
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}
