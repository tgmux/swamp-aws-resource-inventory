/**
 * Inventories every resource in an AWS account, in every enabled region, into
 * Postgres.
 *
 * Each region is read from AWS Resource Explorer when the account has an index
 * there with an unfiltered default view (or an aggregator index covers it):
 * one fast, paginated listing. Every other region gets the slow sweep: Cloud
 * Control `ListResources` for every resource type CloudFormation knows. Types
 * that can't be listed on their own (they need a parent) are learned and
 * skipped on later runs. Account-wide types (IAM, CloudFront, Route 53, S3
 * buckets, ...) are swept once and stored with region `global`.
 *
 * Rows are upserted into `<schema>.resources`; resources no longer seen in a
 * scope the scan read completely get `removed_at`. Each scan is recorded in
 * `<schema>.scans`. Regions come from DescribeRegions, so nobody has to keep
 * a list.
 *
 * Read-only against AWS: sts:GetCallerIdentity, ec2:DescribeRegions,
 * resource-explorer-2 ListIndexes/GetDefaultView/GetView/ListResources,
 * cloudformation:ListTypes, cloudformation:ListResources (Cloud Control) and
 * the per-service list permissions each type's list handler needs.
 *
 * @module
 */
import { z } from "npm:zod@4";
import {
  accountId as getAccountId,
  type ClientFactory,
  type Credentials,
  defaultView,
  describeRegions,
  errorText,
  type Index,
  listIndexes,
  listResourceTypes,
  listType,
  listViewResources,
  mapPool,
  type Resource,
  type ScanClient,
  sdkClients,
} from "./_lib/aws.ts";
import {
  checkSchemaName,
  type CoveredScope,
  type InventoryStore,
  PgStore,
  type ResourceRow,
} from "./_lib/store.ts";

export type { ClientFactory, ScanClient } from "./_lib/aws.ts";
export type {
  InventoryStore,
  ResourceRow,
  ScanWrite,
  WriteResult,
} from "./_lib/store.ts";

const GlobalArgsSchema = z.object({
  accessKeyId: z.string().meta({ sensitive: true }).describe(
    "AWS access key ID. Wire with a vault.get(...) expression.",
  ).optional(),
  secretAccessKey: z.string().meta({ sensitive: true }).describe(
    "AWS secret access key. Wire with a vault.get(...) expression.",
  ).optional(),
  sessionToken: z.string().meta({ sensitive: true }).describe(
    "AWS session token for temporary credentials.",
  ).optional(),
  homeRegion: z.string().default("us-east-2").describe(
    "Region for the account-level calls (STS, DescribeRegions, ListIndexes, ListTypes).",
  ),
  label: z.string().optional().describe(
    "Free-form account label stored on every row, e.g. the profile name.",
  ),
  skipRegions: z.array(z.string()).default([]).describe(
    "Regions never to read, e.g. ones whose endpoints are unreachable from where swamp runs. Their rows in Postgres are left as they are.",
  ),
  databaseUrl: z.string().min(1).meta({ sensitive: true }).describe(
    "Postgres connection URL, including credentials and sslmode. Store it with swamp vault put and wire it with a vault.get(...) expression.",
  ),
  databaseSchema: z.string().default("aws_inventory").describe(
    "Postgres schema for the tables; created if missing.",
  ),
});

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const ScanArgsSchema = z.object({
  mode: z.enum(["auto", "cloud-control"]).default("auto").describe(
    "auto: Resource Explorer where it covers a region, Cloud Control elsewhere. cloud-control: sweep every region.",
  ),
  concurrency: z.number().int().min(1).max(20).default(4).describe(
    "How many regions to read at once.",
  ),
  typeConcurrency: z.number().int().min(1).max(32).default(8).describe(
    "Cloud Control listings in flight per region.",
  ),
  callTimeoutSeconds: z.number().int().min(5).max(900).default(120).describe(
    "Time limit for one listing (one Cloud Control type in one region, or one Resource Explorer view, all pages) and for each account-level call.",
  ),
  onlyRegions: z.array(z.string()).optional().describe(
    "Read only these regions (for testing or a quick look). Global types are still read unless includeGlobal is false.",
  ),
  onlyTypes: z.array(z.string()).optional().describe(
    "Sweep only CloudFormation types starting with one of these prefixes, e.g. AWS::EC2::. Resource Explorer regions are unaffected.",
  ),
  includeGlobal: z.boolean().default(true).describe(
    "Read account-wide types (IAM, CloudFront, Route 53, S3 buckets, ...) into region 'global'.",
  ),
  refreshCatalog: z.boolean().default(false).describe(
    "Rebuild the resource type catalog now instead of reusing the cached one.",
  ),
  catalogMaxAgeDays: z.number().int().min(1).max(90).default(7).describe(
    "Rebuild the cached type catalog when it is older than this.",
  ),
});

type ScanArgs = z.infer<typeof ScanArgsSchema>;

const RegionResultSchema = z.object({
  region: z.string().describe(
    "AWS region, or 'global' for account-wide types.",
  ),
  source: z.enum(["resource-explorer", "cloud-control"]),
  complete: z.boolean().describe(
    "Every resource in the region was read; rows not seen are marked removed.",
  ),
  resources: z.number(),
  typesListed: z.number().nullable().describe(
    "Cloud Control types listed; null for Resource Explorer.",
  ),
  typeErrors: z.number(),
  errors: z.array(z.object({ type: z.string().nullable(), error: z.string() }))
    .describe("Up to 10 errors, for diagnosis."),
  fallbackReason: z.string().nullable().describe(
    "Why a region was swept with Cloud Control instead of Resource Explorer.",
  ),
  seconds: z.number(),
});

type RegionResult = z.infer<typeof RegionResultSchema>;

const SummarySchema = z.object({
  scanId: z.string(),
  accountId: z.string(),
  label: z.string().nullable(),
  homeRegion: z.string(),
  mode: z.string(),
  databaseSchema: z.string(),
  regions: z.array(RegionResultSchema),
  skippedRegions: z.array(z.string()),
  disabledRegions: z.array(z.string()),
  resourceExplorerRegions: z.array(z.string()),
  cloudControlRegions: z.array(z.string()),
  resources: z.number(),
  inserted: z.number(),
  updated: z.number(),
  removed: z.number(),
  complete: z.boolean().describe(
    "Every region (and the global types) was read completely.",
  ),
  startedAt: z.string(),
  finishedAt: z.string(),
});

const CatalogSchema = z.object({
  builtAt: z.string(),
  builtIn: z.string(),
  types: z.array(z.string()),
  unlistable: z.record(z.string(), z.string()).describe(
    "Types Cloud Control can't list on their own, with the reason.",
  ),
});

type Catalog = z.infer<typeof CatalogSchema>;

/**
 * Account-wide types: their list call returns the same resources in every
 * region, so they are read once, in the region that serves them.
 */
const GLOBAL_TYPES: { match: string; region: string }[] = [
  { match: "AWS::IAM::", region: "us-east-1" },
  { match: "AWS::CloudFront::", region: "us-east-1" },
  { match: "AWS::Route53::", region: "us-east-1" },
  { match: "AWS::Organizations::", region: "us-east-1" },
  { match: "AWS::Shield::", region: "us-east-1" },
  { match: "AWS::WAF::", region: "us-east-1" },
  { match: "AWS::Budgets::", region: "us-east-1" },
  { match: "AWS::CE::", region: "us-east-1" },
  { match: "AWS::S3::Bucket", region: "us-east-1" },
  { match: "AWS::GlobalAccelerator::", region: "us-west-2" },
  { match: "AWS::NetworkManager::", region: "us-west-2" },
  { match: "AWS::Route53RecoveryControl::", region: "us-west-2" },
  { match: "AWS::Route53RecoveryReadiness::", region: "us-west-2" },
];

/** The region serving an account-wide type, or null for a regional one. */
export function globalRegionOf(type: string): string | null {
  for (const g of GLOBAL_TYPES) {
    if (g.match.endsWith("::") ? type.startsWith(g.match) : type === g.match) {
      return g.region;
    }
  }
  return null;
}

/**
 * Explicit keys when any credential argument is set, otherwise the default
 * chain. A credential argument that is set but blank is an error, never a
 * silent fallback to whatever ambient credentials the host has.
 */
function credentialsFrom(g: GlobalArgs): Credentials | undefined {
  const { accessKeyId, secretAccessKey, sessionToken } = g;
  if (
    accessKeyId === undefined && secretAccessKey === undefined &&
    sessionToken === undefined
  ) {
    return undefined;
  }
  if (
    !accessKeyId?.trim() || !secretAccessKey?.trim() ||
    (sessionToken !== undefined && !sessionToken.trim())
  ) {
    throw new Error(
      "Credential arguments are incomplete: set both accessKeyId and secretAccessKey to non-empty values (sessionToken optional, but not empty), or set none of them to use the default AWS credential chain.",
    );
  }
  return {
    accessKeyId,
    secretAccessKey,
    ...(sessionToken ? { sessionToken } : {}),
  };
}

function tagsFrom(value: unknown): Record<string, string> | null {
  if (!Array.isArray(value)) return null;
  const tags: Record<string, string> = {};
  for (const t of value) {
    if (t && typeof t === "object" && typeof t.Key === "string") {
      tags[t.Key] = typeof t.Value === "string" ? t.Value : "";
    }
  }
  return tags;
}

/** A row from a Resource Explorer resource. */
export function rowFromExplorer(
  r: Resource,
  accountId: string,
  label: string | null,
): ResourceRow | null {
  if (!r.Arn || !r.Region) return null;
  const tags = tagsFrom(
    (r.Properties ?? []).find((p) => p.Name === "tags")?.Data,
  );
  return {
    resourceKey: r.Arn,
    accountId: r.OwningAccountId ?? accountId,
    label,
    region: r.Region,
    source: "resource-explorer",
    service: r.Service ?? null,
    resourceType: r.ResourceType ?? "unknown",
    cfnType: r.CfnResourceType ?? null,
    arn: r.Arn,
    // The resource ID is the ARN's last segment (after / or :).
    identifier: r.Arn.split(/[/:]/).pop() || null,
    name: tags?.Name ?? null,
    tags,
    properties: null,
  };
}

/** A row from a Cloud Control resource description. */
export function rowFromCloudControl(
  type: string,
  region: string,
  identifier: string,
  properties: Record<string, unknown>,
  accountId: string,
  label: string | null,
): ResourceRow {
  const arnProp = Object.entries(properties).find(([k, v]) =>
    /arn$/i.test(k) && typeof v === "string" && v.startsWith("arn:")
  )?.[1] as string | undefined;
  const arn = arnProp ?? (identifier.startsWith("arn:") ? identifier : null);
  const tags = tagsFrom(properties.Tags);
  return {
    resourceKey: arn ??
      `cloudcontrol:${accountId}:${region}:${type}:${identifier}`,
    accountId,
    label,
    region,
    source: "cloud-control",
    service: type.split("::")[1]?.toLowerCase() ?? null,
    resourceType: type,
    cfnType: type,
    arn,
    identifier,
    name: tags?.Name ?? null,
    tags,
    properties,
  };
}

interface Context {
  globalArgs: GlobalArgs;
  signal?: AbortSignal;
  logger?: {
    info: (msg: string, props?: Record<string, unknown>) => void;
    warning: (msg: string, props?: Record<string, unknown>) => void;
  };
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
  readResource?: (
    instanceName: string,
  ) => Promise<Record<string, unknown> | null>;
}

const MAX_ERRORS = 10;

/** Behavior type that inventories every AWS resource into Postgres. */
export const behavior = {
  type: "@dodgy-cloud/aws-resource-inventory",
  version: "2026.12.13.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    scan: {
      description:
        "Result of the latest scan: per-region source, coverage and errors, and what changed in Postgres",
      schema: SummarySchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    catalog: {
      description:
        "Cached list of resource types for the Cloud Control sweep, with the ones that can't be listed",
      schema: CatalogSchema,
      lifetime: "infinite",
      garbageCollection: 5,
    },
  },
  methods: {
    scan: {
      description:
        "Read every resource in every enabled region (Resource Explorer where available, Cloud Control elsewhere) and upsert it into Postgres",
      arguments: ScanArgsSchema,
      execute: async (
        // `_clients` and `_store` are for tests only; not in the schema.
        args: ScanArgs & { _clients?: ClientFactory; _store?: InventoryStore },
        context: Context,
      ) => {
        const g = context.globalArgs;
        const log = context.logger;
        const signal = context.signal;
        const startedAt = new Date().toISOString();
        const scanId = crypto.randomUUID();
        const homeRegion = (g.homeRegion ?? "us-east-2").trim().toLowerCase();
        const label = g.label ?? null;
        const mode = args.mode ?? "auto";
        const timeoutSeconds = args.callTimeoutSeconds ?? 120;
        const schema = checkSchemaName(g.databaseSchema ?? "aws_inventory");
        const credentials = credentialsFrom(g);
        const clients = args._clients ?? sdkClients(credentials);

        const bounded = () => {
          const timeout = AbortSignal.timeout(timeoutSeconds * 1000);
          return {
            timeout,
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          };
        };
        /** Run one bounded call; a timeout becomes a clear error. */
        const call = async <T>(
          fn: (s: AbortSignal) => Promise<T>,
        ): Promise<T> => {
          const b = bounded();
          try {
            return await fn(b.signal);
          } catch (e) {
            if (signal?.aborted) throw e;
            if (b.timeout.aborted) {
              throw new Error(`Timed out after ${timeoutSeconds}s`);
            }
            throw e;
          }
        };
        /** Use a client for the duration of `fn`, then release it. */
        const using = async <T>(
          client: ScanClient,
          fn: (c: ScanClient) => Promise<T>,
        ): Promise<T> => {
          try {
            return await fn(client);
          } finally {
            client.destroy();
          }
        };

        log?.info("Inventorying {label} via {homeRegion} ({mode})", {
          label: label ?? "(unlabelled account)",
          homeRegion,
          mode,
        });

        // Account level: failure here means bad credentials or an
        // unreachable home region, so the scan fails.
        let accountId: string;
        let allRegions: { name: string; enabled: boolean }[];
        try {
          accountId = await using(
            clients.sts(homeRegion),
            (c) => call((s) => getAccountId(c, s)),
          );
          allRegions = await using(
            clients.ec2(homeRegion),
            (c) => call((s) => describeRegions(c, s)),
          );
        } catch (e) {
          if (signal?.aborted) throw e;
          throw new Error(
            `Account-level call in ${homeRegion} failed (check the credentials and that ${homeRegion} is reachable): ${
              errorText(e)
            }`,
          );
        }

        const norm = (list?: string[]) =>
          new Set(
            (list ?? []).map((r) => r.trim().toLowerCase()).filter(Boolean),
          );
        const skip = norm(g.skipRegions);
        const only = args.onlyRegions ? norm(args.onlyRegions) : null;
        const known = new Set(allRegions.map((r) => r.name));
        for (const r of [...skip, ...(only ?? [])]) {
          if (!known.has(r)) {
            log?.warning(
              "Region {region} is not one this account has; check the spelling",
              { region: r },
            );
          }
        }
        const disabledRegions = allRegions.filter((r) => !r.enabled).map((r) =>
          r.name
        );
        const skippedRegions = allRegions
          .filter((r) => r.enabled && skip.has(r.name)).map((r) => r.name);
        const targets = allRegions
          .filter((r) => r.enabled && !skip.has(r.name))
          .filter((r) => !only || only.has(r.name))
          .map((r) => r.name);
        const reachable = (r: string) =>
          known.has(r) && !skip.has(r) &&
          !disabledRegions.includes(r);

        // ---- Plan: which regions Resource Explorer can serve.
        /** region -> where to list it from. */
        const explorerPlan = new Map<
          string,
          { viewArn: string; via: string }
        >();
        const fallback = new Map<string, string>();
        if (mode === "auto") {
          let indexes: Index[] = [];
          try {
            indexes = await using(
              clients.resourceExplorer(homeRegion),
              (c) => call((s) => listIndexes(c, s)),
            );
          } catch (e) {
            if (signal?.aborted) throw e;
            log?.warning(
              "Could not list Resource Explorer indexes; sweeping every region with Cloud Control: {error}",
              { error: errorText(e) },
            );
          }
          const indexed = new Set(
            indexes.map((i) => i.Region).filter((r): r is string => !!r),
          );
          const aggregator = indexes.find((i) =>
            i.Type === "AGGREGATOR" && i.Region && reachable(i.Region)
          )?.Region;
          if (aggregator) {
            try {
              const view = await using(
                clients.resourceExplorer(aggregator),
                (c) => call((s) => defaultView(c, s)),
              );
              if (view.usable) {
                for (const r of targets) {
                  if (indexed.has(r)) {
                    explorerPlan.set(r, {
                      viewArn: view.viewArn,
                      via: aggregator,
                    });
                  }
                }
              } else {
                log?.warning(
                  "Aggregator index in {region} not used: {reason}",
                  { region: aggregator, reason: view.reason },
                );
              }
            } catch (e) {
              if (signal?.aborted) throw e;
              log?.warning(
                "Aggregator index in {region} not used: {error}",
                { region: aggregator, error: errorText(e) },
              );
            }
          }
          const locals = targets.filter((r) =>
            indexed.has(r) && !explorerPlan.has(r)
          );
          await mapPool(locals, args.concurrency ?? 4, async (r) => {
            try {
              const view = await using(
                clients.resourceExplorer(r),
                (c) => call((s) => defaultView(c, s)),
              );
              if (view.usable) {
                explorerPlan.set(r, { viewArn: view.viewArn, via: r });
              } else fallback.set(r, `Resource Explorer: ${view.reason}`);
            } catch (e) {
              if (signal?.aborted) throw e;
              fallback.set(r, `Resource Explorer: ${errorText(e)}`);
            }
          });
          for (const r of targets) {
            if (!explorerPlan.has(r) && !fallback.has(r)) {
              fallback.set(r, "no Resource Explorer index");
            }
          }
        }

        // ---- Explorer listings, one per view (an aggregator serves many).
        const rows = new Map<string, ResourceRow>();
        const add = (row: ResourceRow) => rows.set(row.resourceKey, row);
        const results: RegionResult[] = [];
        const covered: CoveredScope[] = [];

        const byView = new Map<string, { via: string; regions: string[] }>();
        for (const [region, p] of explorerPlan) {
          const v = byView.get(p.viewArn) ??
            { via: p.via, regions: [] as string[] };
          v.regions.push(region);
          byView.set(p.viewArn, v);
        }
        const sweepRegions = mode === "auto"
          ? targets.filter((r) => !explorerPlan.has(r))
          : [...targets];
        await mapPool(
          [...byView.entries()],
          args.concurrency ?? 4,
          async ([viewArn, { via, regions }]) => {
            const started = Date.now();
            try {
              const resources = await using(
                clients.resourceExplorer(via),
                (c) => call((s) => listViewResources(c, viewArn, s)),
              );
              const wanted = new Set(regions);
              const counts = new Map<string, number>();
              for (const r of resources) {
                // Account-wide resources come from the global sweep instead,
                // so every account's global rows come from one place.
                if (!r.Region || !wanted.has(r.Region)) continue;
                const row = rowFromExplorer(r, accountId, label);
                if (!row) continue;
                add(row);
                counts.set(r.Region, (counts.get(r.Region) ?? 0) + 1);
              }
              for (const region of regions) {
                covered.push({ region });
                results.push({
                  region,
                  source: "resource-explorer",
                  complete: true,
                  resources: counts.get(region) ?? 0,
                  typesListed: null,
                  typeErrors: 0,
                  errors: [],
                  fallbackReason: null,
                  seconds: (Date.now() - started) / 1000,
                });
              }
            } catch (e) {
              if (signal?.aborted) throw e;
              const error = errorText(e);
              log?.warning(
                "Resource Explorer listing via {region} failed, sweeping its regions with Cloud Control instead: {error}",
                { region: via, error },
              );
              for (const region of regions) {
                fallback.set(region, `Resource Explorer failed: ${error}`);
                sweepRegions.push(region);
              }
            }
          },
        );

        // ---- Cloud Control catalog: every type, minus the learned unlistable.
        let catalog: Catalog | null = null;
        const maxAgeMs = (args.catalogMaxAgeDays ?? 7) * 86_400_000;
        if (!args.refreshCatalog) {
          try {
            const prev = await context.readResource?.("type-catalog");
            const parsed = prev ? CatalogSchema.safeParse(prev) : null;
            if (
              parsed?.success &&
              Date.now() - Date.parse(parsed.data.builtAt) < maxAgeMs
            ) {
              catalog = parsed.data;
            }
          } catch (e) {
            log?.warning(
              "Could not read the cached type catalog; rebuilding it: {error}",
              { error: errorText(e) },
            );
          }
        }
        const includeGlobal = args.includeGlobal ?? true;
        if (!catalog && (sweepRegions.length > 0 || includeGlobal)) {
          try {
            const types = await using(
              clients.cloudFormation(homeRegion),
              (c) => call((s) => listResourceTypes(c, s)),
            );
            catalog = {
              builtAt: new Date().toISOString(),
              builtIn: homeRegion,
              types,
              unlistable: {},
            };
            log?.info("Built the type catalog: {count} resource types", {
              count: types.length,
            });
          } catch (e) {
            if (signal?.aborted) throw e;
            throw new Error(
              `Could not list resource types for the Cloud Control sweep: ${
                errorText(e)
              }`,
            );
          }
        }
        const unlistable = new Map(Object.entries(catalog?.unlistable ?? {}));
        const typeFilter = args.onlyTypes?.length ? args.onlyTypes : null;
        const filtered = (t: string) =>
          !typeFilter || typeFilter.some((p) => t.startsWith(p));

        /**
         * Sweep `types` in `region` (`rowRegion` is what rows are stored
         * under: the region, or 'global').
         */
        const sweep = async (
          region: string,
          rowRegion: string,
          types: string[],
          wholeScope: boolean,
          fallbackReason: string | null,
        ) => {
          const started = Date.now();
          const errors: { type: string | null; error: string }[] = [];
          const done: string[] = [];
          let typeErrors = 0;
          let listed = 0;
          let count = 0;
          const cc = clients.cloudControl(region);
          try {
            await mapPool(types, args.typeConcurrency ?? 8, async (type) => {
              if (unlistable.has(type)) return;
              let outcome;
              try {
                outcome = await call((s) => listType(cc, type, s));
              } catch (e) {
                if (signal?.aborted) throw e;
                outcome = { kind: "error" as const, error: errorText(e) };
              }
              switch (outcome.kind) {
                case "listed":
                  listed++;
                  done.push(type);
                  for (const r of outcome.resources) {
                    add(rowFromCloudControl(
                      type,
                      rowRegion,
                      r.identifier,
                      r.properties,
                      accountId,
                      label,
                    ));
                    count++;
                  }
                  break;
                case "absent":
                  done.push(type);
                  break;
                case "unlistable":
                  unlistable.set(type, outcome.reason);
                  break;
                case "error":
                  typeErrors++;
                  if (errors.length < MAX_ERRORS) {
                    errors.push({ type, error: outcome.error });
                  }
              }
            });
          } finally {
            cc.destroy();
          }
          const complete = typeErrors === 0 && wholeScope;
          if (complete) covered.push({ region: rowRegion });
          else if (done.length) {
            covered.push({ region: rowRegion, types: done });
          }
          const result: RegionResult = {
            region: rowRegion,
            source: "cloud-control",
            complete,
            resources: count,
            typesListed: listed,
            typeErrors,
            errors,
            fallbackReason,
            seconds: (Date.now() - started) / 1000,
          };
          results.push(result);
          log?.info(
            "{region}: {count} resources from {listed} types via Cloud Control in {seconds}s ({errors} type errors)",
            {
              region: rowRegion,
              count,
              listed,
              seconds: Math.round(result.seconds),
              errors: typeErrors,
            },
          );
        };

        const catalogTypes = catalog?.types ?? [];
        const regionalTypes = catalogTypes.filter((t) =>
          !globalRegionOf(t) && filtered(t)
        );
        await mapPool(sweepRegions, args.concurrency ?? 4, (region) =>
          sweep(
            region,
            region,
            regionalTypes,
            !typeFilter,
            fallback.get(region) ??
              (mode === "auto" ? null : "mode cloud-control"),
          ));

        // ---- Account-wide types, once each, in the region that serves them.
        let globalComplete = !includeGlobal;
        if (includeGlobal) {
          const byRegion = new Map<string, string[]>();
          for (const t of catalogTypes) {
            const r = globalRegionOf(t);
            if (!r || !filtered(t)) continue;
            byRegion.set(r, [...(byRegion.get(r) ?? []), t]);
          }
          const unreachable = [...byRegion.keys()].filter((r) => !reachable(r));
          for (const r of unreachable) {
            log?.warning(
              "Account-wide types served from {region} not read: the region is skipped or disabled",
              { region: r },
            );
          }
          const before = results.length;
          for (const [r, types] of byRegion) {
            if (!reachable(r)) continue;
            await sweep(
              r,
              "global",
              types,
              false, // Scoped per type: global is split across regions.
              null,
            );
          }
          // Merge the per-serving-region results into one 'global' entry.
          const parts = results.splice(before);
          if (parts.length) {
            const errors = parts.flatMap((p) => p.errors).slice(0, MAX_ERRORS);
            const typeErrors = parts.reduce((n, p) => n + p.typeErrors, 0);
            globalComplete = typeErrors === 0 && !typeFilter &&
              unreachable.length === 0;
            if (globalComplete) {
              // Every account-wide type was read: the whole scope is known.
              for (let i = covered.length - 1; i >= 0; i--) {
                if (covered[i].region === "global") covered.splice(i, 1);
              }
              covered.push({ region: "global" });
            }
            results.push({
              region: "global",
              source: "cloud-control",
              complete: globalComplete,
              resources: parts.reduce((n, p) => n + p.resources, 0),
              typesListed: parts.reduce((n, p) => n + (p.typesListed ?? 0), 0),
              typeErrors,
              errors,
              fallbackReason: null,
              seconds: parts.reduce((n, p) => n + p.seconds, 0),
            });
          }
        }

        // A disabled region has nothing in it any more.
        for (const r of disabledRegions) {
          if (!only || only.has(r)) covered.push({ region: r });
        }

        // Nothing read at all means something is wrong, not an empty account.
        const regionResults = results.filter((r) => r.region !== "global");
        const nothingRead = results.length > 0 &&
          results.every((r) =>
            r.source === "cloud-control" && r.typesListed === 0 &&
            r.typeErrors > 0
          );
        if (nothingRead) {
          throw new Error(
            `Every listing failed; first error: ${
              results.flatMap((r) => r.errors)[0]?.error ?? "unknown"
            }`,
          );
        }

        const handles = [];
        // Save what the sweep learned even if the database write fails.
        if (catalog) {
          handles.push(
            await context.writeResource("catalog", "type-catalog", {
              ...catalog,
              unlistable: Object.fromEntries(
                [...unlistable].sort(([a], [b]) => a.localeCompare(b)),
              ),
            }),
          );
        }

        const complete = regionResults.every((r) => r.complete) &&
          globalComplete && !only;
        const finishedAt = new Date().toISOString();
        results.sort((a, b) => a.region.localeCompare(b.region));
        const store = args._store ?? new PgStore(g.databaseUrl, schema);
        let written;
        try {
          written = await store.write({
            scanId,
            accountId,
            label,
            startedAt,
            finishedAt,
            complete,
            rows: [...rows.values()],
            covered,
            regions: results,
            errors: results.flatMap((r) =>
              r.errors.map((e) => ({ region: r.region, ...e }))
            ),
          });
        } catch (e) {
          throw new Error(
            `Writing ${rows.size} resources to Postgres failed (nothing was changed): ${
              errorText(e)
            }`,
          );
        } finally {
          await store.close().catch(() => {});
        }

        handles.push(
          await context.writeResource("scan", "summary", {
            scanId,
            accountId,
            label,
            homeRegion,
            mode,
            databaseSchema: schema,
            regions: results,
            skippedRegions,
            disabledRegions,
            resourceExplorerRegions: results
              .filter((r) => r.source === "resource-explorer")
              .map((r) => r.region),
            cloudControlRegions: regionResults
              .filter((r) => r.source === "cloud-control")
              .map((r) => r.region),
            resources: rows.size,
            ...written,
            complete,
            startedAt,
            finishedAt,
          }),
        );

        log?.info(
          "Account {accountId}: {resources} resources ({inserted} new, {removed} removed) across {regions} regions; complete: {complete}",
          {
            accountId,
            resources: rows.size,
            inserted: written.inserted,
            removed: written.removed,
            regions: regionResults.length,
            complete,
          },
        );
        return { dataHandles: handles };
      },
    },
  },
};
