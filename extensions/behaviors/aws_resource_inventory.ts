/**
 * Inventories every resource in an AWS account, in every enabled region, into
 * Postgres or, with `output: files`, into swamp files (JSON and CSV).
 *
 * Each region is read from AWS Resource Explorer when the account has an index
 * there with an unfiltered default view (or an aggregator index covers it):
 * one fast, paginated listing. Every other region gets the slow sweep: Cloud
 * Control `ListResources` for every resource type CloudFormation knows. Types
 * that can't be listed on their own (they need a parent) are learned and
 * skipped on later runs, except the few in PARENT_TYPES, which are listed for
 * each parent. Values of environment variables, user data and passwords are
 * replaced before anything is stored, and a type whose listing makes AWS read
 * secret values is never listed. Account-wide types (IAM, CloudFront, Route 53, S3
 * buckets, ...) are swept once and stored with region `global`.
 *
 * Rows are upserted into `<schema>.resources`; resources no longer seen, of a
 * type and region the scan actually read, get `removed_at`. Each scan is recorded in
 * `<schema>.scans`. Regions come from DescribeRegions, so nobody has to keep
 * a list.
 *
 * Read-only against AWS: sts:GetCallerIdentity, ec2:DescribeRegions,
 * resource-explorer-2 ListIndexes/GetIndex/GetDefaultView/GetView/ListResources,
 * cloudformation:ListTypes, cloudformation:ListResources (Cloud Control) and
 * the per-service list permissions each type's list handler needs. The usage
 * method also needs cloudwatch:GetMetricData.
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
  indexState,
  listIndexes,
  listResourceTypes,
  listType,
  listViewResources,
  mapPool,
  NO_ACCESS_ENTRIES,
  PARENT_TYPES,
  type Resource,
  type ScanClient,
  sdkClients,
  SECRET_ATTACHMENT,
  THROTTLED,
  type TypeListing,
} from "./_lib/aws.ts";
import {
  checkSchemaName,
  type CoveredScope,
  type InventoryStore,
  PgStore,
  redact,
  type ResourceRow,
} from "./_lib/store.ts";
import { FileStore } from "./_lib/file_store.ts";
import {
  checkOutputDir,
  exportFiles,
  exportName,
  type ExportTexts,
  resolveOutputDir,
} from "./_lib/export.ts";
import { redactProperties } from "./_lib/sensitive.ts";
import { isMeasured, measure, METRICS, UsageRowSchema } from "./_lib/usage.ts";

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
    "Regions never to read, e.g. ones whose endpoints are unreachable from where swamp runs. Their stored rows are left as they are.",
  ),
  output: z.enum(["postgres", "files"]).default("postgres").describe(
    "Where the inventory goes. postgres: tables in databaseUrl. files: swamp files on this behavior, inventory (JSON, with history) and inventory-csv (current resources).",
  ),
  outputDir: z.string().min(1).optional().describe(
    "With output files: a folder that also gets each scan's inventory as ordinary files, <behavior name>-aws.csv and <behavior name>-aws.json. Created if missing; ~ is the home directory and a relative path starts at the swamp repository. Swamp's own files are written either way.",
  ),
  databaseUrl: z.string().min(1).meta({ sensitive: true }).optional().describe(
    "Postgres connection URL, including credentials and sslmode. Required when output is postgres. Store it with swamp vault put and wire it with a vault.get(...) expression.",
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
    "Read only these CloudFormation types: a full name such as AWS::EC2::Instance, or a prefix ending in :: or *, such as AWS::EC2::. Every region is then swept with Cloud Control, since Resource Explorer can't be narrowed to the same types. AWS::RedshiftServerless:: types are read only when named here, because listing them can create a service role.",
  ),
  includeAwsManaged: z.boolean().default(false).describe(
    "Keep resources AWS owns or provides in every account (managed IAM policies, AWS-managed prefix lists, default parameter groups, public CloudFormation types, ...). Resource Explorer never returns them.",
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

const UsageArgsSchema = z.object({
  days: z.number().int().min(1).max(90).default(14).describe(
    "How many whole days to look back, up to today at 00:00 UTC.",
  ),
  onlyRegions: z.array(z.string()).optional().describe(
    "Read only these regions; otherwise every enabled region except skipRegions.",
  ),
  concurrency: z.number().int().min(1).max(20).default(4).describe(
    "How many regions to read at once.",
  ),
  callTimeoutSeconds: z.number().int().min(5).max(900).default(120).describe(
    "Time limit for one listing, and for the metrics of one type in one region.",
  ),
});

type UsageArgs = z.infer<typeof UsageArgsSchema>;

const UsageSchema = z.object({
  accountId: z.string(),
  label: z.string().nullable(),
  from: z.string(),
  to: z.string(),
  days: z.number(),
  skippedRegions: z.array(z.string()),
  resources: z.array(UsageRowSchema),
  errors: z.array(
    z.object({ region: z.string(), type: z.string(), error: z.string() }),
  ).describe("What could not be read; those resources are missing above."),
});

const RegionResultSchema = z.object({
  region: z.string().describe(
    "AWS region, or 'global' for account-wide types.",
  ),
  source: z.enum(["resource-explorer", "cloud-control"]),
  complete: z.boolean().describe(
    "Everything the scan may read here was read without error. Denied and unlistable types are not read; see typesDenied.",
  ),
  resources: z.number(),
  typesListed: z.number().nullable().describe(
    "Cloud Control types listed; null for Resource Explorer.",
  ),
  typeErrors: z.number(),
  typesDenied: z.number().describe(
    "Types the credentials may not list here; not counted as errors.",
  ),
  awsManagedSkipped: z.number().describe(
    "AWS-owned resources left out (see includeAwsManaged).",
  ),
  errors: z.array(z.object({ type: z.string().nullable(), error: z.string() }))
    .describe(
      "Up to 20 errors, for diagnosis; typeErrors has the full count.",
    ),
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
  output: z.enum(["postgres", "files"]).default("postgres"),
  databaseSchema: z.string().nullable().describe(
    "Postgres schema written to; null when output is files.",
  ),
  outputDir: z.string().nullable().default(null).describe(
    "Folder the inventory is copied to after the scan; null when not set.",
  ),
  regions: z.array(RegionResultSchema),
  skippedRegions: z.array(z.string()),
  disabledRegions: z.array(z.string()),
  deniedTypes: z.array(z.object({ type: z.string(), reason: z.string() }))
    .describe(
      "Types the credentials may not list (in at least one region). Resources of these types are not inventoried; grant the permission to include them.",
    ),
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
  // Up to 2026.12.26.2 this was one list for all regions, so a type one region
  // could not list was skipped in every other. Such a catalog doesn't parse, and
  // is rebuilt.
  unlistable: z.record(z.string(), z.record(z.string(), z.string())).describe(
    "Per region, the types Cloud Control can't list on their own, with the reason.",
  ),
  denied: z.record(z.string(), z.string()).default({}).describe(
    "Types the credentials' own policies don't allow listing; skipped until the catalog is rebuilt.",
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

/** Whether an onlyTypes entry (a full name, or a prefix) selects a type. */
export function selectsType(entry: string, type: string): boolean {
  const e = entry.trim();
  if (e.endsWith("*")) return type.startsWith(e.slice(0, -1));
  return e.endsWith("::") ? type.startsWith(e) : type === e;
}

/**
 * Services where even listing changes the account: the first Redshift
 * Serverless request creates the role AWSServiceRoleForRedshift. They are read
 * only when an onlyTypes entry names the service.
 */
const CREATES_ROLE_SERVICES = ["AWS::RedshiftServerless::"];

/** Whether a run with these onlyTypes entries reads a type. */
export function readsType(only: string[] | null, type: string): boolean {
  const service = CREATES_ROLE_SERVICES.find((s) => type.startsWith(s));
  if (!only) return !service;
  return only.some((entry) =>
    selectsType(entry, type) &&
    (!service || entry.trim().startsWith(service))
  );
}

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

/**
 * The key for a resource with this ARN. A resource another account (or AWS)
 * owns can turn up in several accounts' scans, so its key names this account
 * too; otherwise the scans would take the row from each other.
 */
function keyFor(arn: string, accountId: string): string {
  const owner = arn.split(":")[4];
  return owner && owner !== accountId ? `${accountId}|${arn}` : arn;
}

/**
 * A Cloud Control resource's own ARN: its identifier when that is one, or a
 * property named `Arn` or after the type (`FunctionArn` for a Lambda
 * function). Other ARN properties (`RoleArn`, `KmsKeyArn`) name other
 * resources.
 */
function ownArn(
  type: string,
  identifier: string,
  properties: Record<string, unknown>,
): string | null {
  if (identifier.startsWith("arn:")) return identifier;
  const own = `${type.split("::").pop()?.toLowerCase()}arn`;
  for (const [k, v] of Object.entries(properties)) {
    if (typeof v !== "string" || !v.startsWith("arn:")) continue;
    const key = k.toLowerCase();
    if (key === "arn" || key === own) return v;
  }
  return null;
}

/**
 * A row from a Resource Explorer resource, or null when it has no ARN or
 * belongs to another account (an organization-wide view lists those).
 */
export function rowFromExplorer(
  r: Resource,
  accountId: string,
  label: string | null,
): ResourceRow | null {
  if (!r.Arn || !r.Region) return null;
  if (r.OwningAccountId && r.OwningAccountId !== accountId) return null;
  const tags = tagsFrom(
    (r.Properties ?? []).find((p) => p.Name === "tags")?.Data,
  );
  return {
    resourceKey: keyFor(r.Arn, accountId),
    accountId,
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

/** Names AWS gives the resources it provides in every account, by type. */
const AWS_PROVIDED_NAMES: Record<string, RegExp> = {
  "AWS::AppConfig::DeploymentStrategy": /^AppConfig\./,
  "AWS::Athena::DataCatalog": /^AwsDataCatalog$/,
  "AWS::Bedrock::IntelligentPromptRouter": /default-prompt-router\//,
  "AWS::Cassandra::Keyspace": /^system/,
  // Built-in and partner action types every account sees: Category|Provider|Version.
  "AWS::CodePipeline::CustomActionType": new RegExp(
    "^[^|]+\\|(" + [
      "AlexaSkillsKit",
      "AppConfig",
      "CloudFormation",
      "CloudFormationStackInstances",
      "CloudFormationStackSet",
      "CodeBuild",
      "CodeCommit",
      "CodeDeploy",
      "CodeDeployToECS",
      "CodePipeline",
      "CodeStarSourceConnection",
      "Commands",
      "DeviceFarm",
      "EC2",
      "ECR",
      "ECRBuildAndPublish",
      "ECS",
      "EKS",
      "ElasticBeanstalk",
      "GhostInspector",
      "GitHub",
      "InspectorScan",
      "Lambda",
      "Manual",
      "MFStormRunner",
      "OpsWorks",
      "Runscope",
      "S3",
      "S3PublishDev",
      "ServiceCatalog",
      "StepFunctions",
    ].join("|") + ")\\|",
  ),
  "AWS::AppConfig::Extension": /^AWS\./,
  "AWS::CodeDeploy::DeploymentConfig": /^CodeDeployDefault\./,
  "AWS::DAX::ParameterGroup": /^default\./,
  "AWS::DocDB::DBClusterParameterGroup": /^default\./,
  "AWS::ECS::CapacityProvider": /^FARGATE(_SPOT)?$/,
  "AWS::ElastiCache::ParameterGroup": /^default\./,
  "AWS::ElastiCache::User": /^default(\.|$)/,
  "AWS::ElastiCache::UserGroup": /^default(\.|$)/,
  // AWS's locations; only custom ones belong to the account.
  "AWS::GameLift::Location": /^(?!custom-)/,
  "AWS::IoT::DomainConfiguration": /^iot:/,
  "AWS::KMS::Alias": /^alias\/aws\//,
  "AWS::MemoryDB::ACL": /^open-access$/,
  "AWS::MemoryDB::ParameterGroup": /^default\./,
  "AWS::MemoryDB::User": /^default$/,
  "AWS::Neptune::DBClusterParameterGroup": /^default\./,
  "AWS::RDS::DBClusterParameterGroup": /^default\./,
  "AWS::RDS::DBParameterGroup": /^default\./,
  "AWS::RDS::OptionGroup": /^default:/,
  "AWS::Redshift::ClusterParameterGroup": /^default\./,
  "AWS::SecurityAgent::SecurityRequirementPack": /^srp-am-/,
  "AWS::SSM::PatchBaseline": /^AWS-/,
  // SSM refuses customer document names starting with these.
  "AWS::SSM::Document": /^(aws|amazon|amzn)/i,
};

/**
 * Why a Cloud Control resource is AWS's rather than the account's, or null.
 * Resource Explorer leaves these out; the sweep lists them in every region.
 */
export function awsProvided(
  row: ResourceRow,
  accountId: string,
): string | null {
  if (row.arn) {
    const [, , , region, owner] = row.arn.split(":");
    if (owner === "aws") return "AWS-managed";
    // The organization belongs to the management account, but is the
    // account's organization all the same.
    if (
      /^\d{12}$/.test(owner ?? "") && owner !== accountId &&
      !row.resourceType.startsWith("AWS::Organizations::")
    ) {
      return "owned by another account";
    }
    if (region && !owner) return "public (no owning account)";
  }
  const pattern = AWS_PROVIDED_NAMES[row.resourceType];
  const name = row.identifier?.split("/").pop() ?? "";
  if (
    pattern && row.identifier &&
    (pattern.test(row.identifier) || pattern.test(name))
  ) {
    return "provided by AWS";
  }
  return null;
}

/** Types identified by the ARN of the resource they belong to, not their own. */
const BORROWED_ARN_TYPES = new Set([
  "AWS::APS::ResourcePolicy",
  "AWS::ECR::PullTimeUpdateExclusion",
  "AWS::EKS::AccessEntry",
  "AWS::EventsV2::ResourcePolicy",
  "AWS::FMS::NotificationChannel",
  "AWS::S3Tables::TableBucketPolicy",
  "AWS::S3Vectors::VectorBucketPolicy",
  "AWS::SMSVOICE::ResourcePolicy",
  "AWS::SecretsManager::ResourcePolicy",
  "AWS::SecretsManager::RotationSchedule",
  "AWS::SecurityLake::SubscriberNotification",
  "AWS::WAFv2::LoggingConfiguration",
]);

/** A row from a Cloud Control resource description. */
export function rowFromCloudControl(
  type: string,
  region: string,
  identifier: string,
  properties: Record<string, unknown>,
  accountId: string,
  label: string | null,
): ResourceRow {
  const arn = BORROWED_ARN_TYPES.has(type)
    ? null
    : ownArn(type, identifier, properties);
  const tags = tagsFrom(properties.Tags);
  return {
    resourceKey: arn
      ? keyFor(arn, accountId)
      : `cloudcontrol:${accountId}:${region}:${type}:${identifier}`,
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
    properties: redactProperties(type, properties),
  };
}

type Listed = Extract<TypeListing, { kind: "listed" }>;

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
  // The rest is only used when output is files.
  repoDir?: string;
  definition?: { name: string };
  modelType?: unknown;
  modelId?: string;
  createFileWriter?: (
    specName: string,
    name: string,
  ) => { writeText: (text: string) => Promise<{ name: string }> };
  dataRepository?: {
    getContent: (
      type: unknown,
      modelId: string,
      dataName: string,
    ) => Promise<Uint8Array | null>;
    findByName: (
      type: unknown,
      modelId: string,
      dataName: string,
    ) => Promise<unknown>;
  };
}

/**
 * A FileStore on this behavior's swamp files; handles go to `handles`, and what
 * was written to `texts`.
 */
function fileStoreFor(
  context: Context,
  handles: { name: string }[],
  texts: Partial<ExportTexts>,
): FileStore {
  const { createFileWriter, dataRepository, modelId, modelType } = context;
  if (!createFileWriter || !dataRepository || !modelId) {
    throw new Error("output files needs a swamp version with file outputs");
  }
  const write = async (name: string, text: string) => {
    const handle = await createFileWriter(name, name).writeText(text);
    // A workflow's `vary` stores under a suffixed name, which the next scan
    // wouldn't read back: every scan would look like the first.
    if (handle.name !== name) {
      throw new Error(
        `swamp stored ${name} as ${handle.name}, so the next scan would not find the history: don't use vary with output files, use one behavior per account`,
      );
    }
    handles.push(handle);
  };
  return new FileStore({
    read: async () => {
      const bytes = await dataRepository.getContent(
        modelType,
        modelId,
        "inventory",
      );
      if (bytes) return new TextDecoder().decode(bytes);
      // No content is only a first scan when swamp has no record of the file
      // either; otherwise its content is missing, not empty.
      if (await dataRepository.findByName(modelType, modelId, "inventory")) {
        throw new Error(
          "swamp lists the stored inventory file but its content is missing; sync or restore the datastore, or delete the behavior's inventory data to start the history over",
        );
      }
      return null;
    },
    writeJson: async (text) => {
      await write("inventory", text);
      texts.json = text;
    },
    writeCsv: async (text) => {
      await write("inventory-csv", text);
      texts.csv = text;
    },
  });
}

const MAX_ERRORS = 20;

/** Behavior type that inventories every AWS resource into Postgres or files. */
export const behavior = {
  type: "@dodgy-cloud/aws-resource-inventory",
  version: "2026.12.30.1",
  globalArguments: GlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.25.1",
      description:
        "Add output (default postgres); databaseUrl is only required for postgres. Existing arguments stay as they are.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.26.1",
      description:
        "No argument changes. onlyTypes now matches full type names; end an entry with :: or * for a prefix.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.26.2",
      description:
        "No argument changes. Redshift Serverless is read only when onlyTypes names it, because listing it can create a service role.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.26.3",
      description:
        "No argument changes. Types that can't be listed are remembered per region; the cached type catalog is rebuilt once.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.30.1",
      description:
        "Add outputDir (optional). Existing arguments stay as they are.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  resources: {
    scan: {
      description:
        "Result of the latest scan: per-region source, coverage and errors, and what changed in the inventory",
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
    usage: {
      description:
        "How much servers, databases, NAT gateways, load balancers and file systems were used, from CloudWatch",
      schema: UsageSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  files: {
    inventory: {
      description:
        "With output files: every resource seen, as JSON, with first and last seen times and removedAt",
      contentType: "application/json",
      lifetime: "infinite",
      garbageCollection: 20,
    },
    "inventory-csv": {
      description: "With output files: the current resources, as CSV",
      contentType: "text/csv",
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  methods: {
    scan: {
      description:
        "Read every resource in every enabled region (Resource Explorer where available, Cloud Control elsewhere) and store it in Postgres or files",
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
        const output = g.output ?? "postgres";
        const schema = output === "postgres"
          ? checkSchemaName(g.databaseSchema ?? "aws_inventory")
          : null;
        const credentials = credentialsFrom(g);
        const clients = args._clients ?? sdkClients(credentials);
        // Built now so a bad URL fails before the scan, not an hour into it.
        const handles: { name: string }[] = [];
        const texts: Partial<ExportTexts> = {};
        const makeStore = (): InventoryStore => {
          if (schema === null) return fileStoreFor(context, handles, texts);
          if (!g.databaseUrl) {
            throw new Error(
              "databaseUrl is required when output is postgres; set output to files to do without a database",
            );
          }
          return new PgStore(g.databaseUrl, schema);
        };
        const store = args._store ?? makeStore();
        if (g.outputDir !== undefined && output !== "files") {
          throw new Error(
            "outputDir only applies when output is files; set output to files, or leave outputDir out",
          );
        }
        const outputDir = g.outputDir === undefined
          ? null
          : resolveOutputDir(g.outputDir, context.repoDir);
        const behaviorName = context.definition?.name;
        if (outputDir !== null) {
          if (!behaviorName) {
            throw new Error("outputDir needs a behavior with a name");
          }
          await checkOutputDir(outputDir);
        }
        const includeGlobal = args.includeGlobal ?? true;
        const typeFilter = args.onlyTypes?.length ? args.onlyTypes : null;
        const filtered = (t: string) => readsType(typeFilter, t);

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
        // Resource Explorer can't be narrowed to onlyTypes, so those runs sweep.
        const useExplorer = mode === "auto" && !typeFilter;
        if (useExplorer) {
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
              const { index, view } = await using(
                clients.resourceExplorer(aggregator),
                async (c) => ({
                  index: await call((s) => indexState(c, s)),
                  view: await call((s) => defaultView(c, accountId, s)),
                }),
              );
              if (index.state !== "ACTIVE") {
                log?.warning(
                  "Aggregator index in {region} not used: it is {state}",
                  { region: aggregator, state: index.state },
                );
              } else if (view.usable) {
                // Only regions whose local index already replicates to it.
                const holds = new Set([aggregator, ...index.replicatingFrom]);
                for (const r of targets) {
                  if (indexed.has(r) && holds.has(r)) {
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
              const check = await using(
                clients.resourceExplorer(r),
                async (c) => {
                  const index = await call((s) => indexState(c, s));
                  // An index still building can return a partial listing.
                  if (index.state !== "ACTIVE") {
                    return {
                      usable: false as const,
                      reason: `index is ${index.state}`,
                    };
                  }
                  return await call((s) => defaultView(c, accountId, s));
                },
              );
              if (check.usable) {
                explorerPlan.set(r, { viewArn: check.viewArn, via: r });
              } else fallback.set(r, `Resource Explorer: ${check.reason}`);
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
        /** Every type denied anywhere this run (or learned), with why. */
        const deniedTypes = new Map<string, string>();

        const byView = new Map<string, { via: string; regions: string[] }>();
        for (const [region, p] of explorerPlan) {
          const v = byView.get(p.viewArn) ??
            { via: p.via, regions: [] as string[] };
          v.regions.push(region);
          byView.set(p.viewArn, v);
        }
        const sweepRegions = useExplorer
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
                if (!r.Region || !wanted.has(r.Region)) continue;
                // Account-wide types (S3 buckets have a region here) come
                // from the global sweep instead, so they are stored once.
                if (
                  (r.CfnResourceType && globalRegionOf(r.CfnResourceType)) ||
                  r.ResourceType === "s3:bucket"
                ) continue;
                const row = rowFromExplorer(r, accountId, label);
                if (!row) continue;
                add(row);
                counts.set(r.Region, (counts.get(r.Region) ?? 0) + 1);
              }
              for (const region of regions) {
                // An enabled region always has something (its default VPC);
                // nothing at all means the index isn't telling the whole
                // story, so nothing stored there is marked removed.
                const found = counts.get(region) ?? 0;
                if (found > 0) {
                  covered.push({ region, source: "resource-explorer" });
                }
                results.push({
                  region,
                  source: "resource-explorer",
                  complete: found > 0,
                  resources: found,
                  typesListed: null,
                  typeErrors: 0,
                  typesDenied: 0,
                  awsManagedSkipped: 0,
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

        // ---- Cloud Control catalog: every type, and what each region can't list.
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
              denied: {},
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
        for (const entry of catalog && typeFilter ? typeFilter : []) {
          const matches = catalog!.types.filter((t) => selectsType(entry, t));
          if (matches.length === 0) {
            log?.warning(
              "onlyTypes entry {entry} matches no resource type; end it with :: or * to match a prefix",
              { entry },
            );
          } else if (
            !includeGlobal && matches.every((t) => globalRegionOf(t))
          ) {
            log?.warning(
              "onlyTypes entry {entry} is account-wide, so it is not read: includeGlobal is false",
              { entry },
            );
          }
        }
        if (catalog && typeFilter && !catalog.types.some(filtered)) {
          throw new Error(
            `onlyTypes matches no resource type: ${
              typeFilter.join(", ")
            }. Use full names, or prefixes ending in :: or *`,
          );
        }
        /** By region, since regions differ in what they can list. */
        const unlistable = new Map(
          Object.entries(catalog?.unlistable ?? {}).map((
            [region, types],
          ) => [region, new Map(Object.entries(types))]),
        );
        /** Learned identity-policy denials, skipped on later runs. */
        const denied = new Map(Object.entries(catalog?.denied ?? {}));
        for (const [t, r] of denied) deniedTypes.set(t, r);
        const includeAwsManaged = args.includeAwsManaged ?? false;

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
          let typesDenied = 0;
          let awsManagedSkipped = 0;
          let listed = 0;
          let count = 0;
          const cc = clients.cloudControl(region);
          const skip = unlistable.get(region) ?? new Map<string, string>();
          unlistable.set(region, skip);
          try {
            /** Types throttled past the SDK's retries, tried again at the end. */
            const throttled: string[] = [];
            const parents = new Map<string, TypeListing>();
            /**
             * List a type; one that needs a parent, for every parent. When one
             * parent fails, `partial` has what the others gave.
             */
            const fetchType = async (
              type: string,
            ): Promise<
              { outcome: TypeListing; partial?: Listed["resources"] }
            > => {
              const parent = PARENT_TYPES.get(type);
              if (!parent) {
                return { outcome: await call((s) => listType(cc, type, s)) };
              }
              const found = parents.get(parent.type) ??
                await call((s) => listType(cc, parent.type, s));
              // Without the parents there is nothing to say about the children.
              if (found.kind !== "listed") return { outcome: found };
              parents.set(parent.type, found);
              const resources: Listed["resources"] = [];
              let failed: TypeListing | undefined;
              for (const p of found.resources) {
                let part: TypeListing;
                try {
                  part = await call((s) =>
                    listType(cc, type, s, { [parent.property]: p.identifier })
                  );
                } catch (e) {
                  if (signal?.aborted) throw e;
                  part = { kind: "error", error: errorText(e) };
                }
                if (part.kind === "listed") resources.push(...part.resources);
                else if (
                  part.kind === "error" && NO_ACCESS_ENTRIES.test(part.error)
                ) continue;
                // Anything else says nothing about the type as a whole, except
                // a denial.
                else if (part.kind === "denied") failed ??= part;
                else {
                  const why = part.kind === "error"
                    ? part.error
                    : part.kind === "unlistable"
                    ? part.reason
                    : "not found";
                  failed ??= {
                    kind: "error",
                    error: `${p.identifier}: ${why}`,
                  };
                }
              }
              return failed
                ? { outcome: failed, partial: resources }
                : { outcome: { kind: "listed", resources } };
            };
            const keep = (type: string, found: Listed["resources"]) => {
              for (const r of found) {
                const row = rowFromCloudControl(
                  type,
                  rowRegion,
                  r.identifier,
                  r.properties,
                  accountId,
                  label,
                );
                if (!includeAwsManaged && awsProvided(row, accountId)) {
                  awsManagedSkipped++;
                  continue;
                }
                add(row);
                count++;
              }
            };
            const listOne = async (type: string, retry: boolean) => {
              if (skip.has(type) || denied.has(type)) {
                if (denied.has(type)) typesDenied++;
                return;
              }
              let outcome: TypeListing;
              let partial: Listed["resources"] = [];
              try {
                const fetched = await fetchType(type);
                outcome = fetched.outcome;
                partial = fetched.partial ?? [];
              } catch (e) {
                if (signal?.aborted) throw e;
                outcome = { kind: "error", error: errorText(e) };
              }
              if (
                outcome.kind === "error" && !retry &&
                THROTTLED.test(outcome.error)
              ) {
                throttled.push(type);
                return;
              }
              keep(type, partial);
              switch (outcome.kind) {
                case "listed":
                  listed++;
                  done.push(type);
                  keep(type, outcome.resources);
                  // Rows older versions stored for the type no longer listed:
                  // it has the secret's own ARN, so a live secret took it back.
                  if (type === "AWS::SecretsManager::Secret") {
                    done.push(SECRET_ATTACHMENT);
                  }
                  break;
                case "absent":
                  if (outcome.confirmed) done.push(type);
                  break;
                case "unlistable":
                  skip.set(type, outcome.reason);
                  break;
                case "denied":
                  typesDenied++;
                  deniedTypes.set(type, outcome.reason);
                  // Only the caller's own policy holds everywhere; an SCP
                  // denial may be regional, so the type is tried again.
                  if (outcome.identityPolicy) denied.set(type, outcome.reason);
                  break;
                case "error":
                  typeErrors++;
                  if (errors.length < MAX_ERRORS) {
                    errors.push({ type, error: outcome.error });
                  }
              }
            };
            await mapPool(
              types,
              args.typeConcurrency ?? 8,
              (type) => listOne(type, false),
            );
            // One at a time, once the region's burst is over.
            for (const type of throttled) await listOne(type, true);
          } finally {
            cc.destroy();
          }
          // Listing nothing at all (every type denied, say) proves nothing
          // about what exists, so it never counts as complete.
          const complete = typeErrors === 0 && wholeScope && listed > 0;
          // Removal is always type by type: only types actually read (or
          // confirmed absent) count, never denied, unlistable or failed ones.
          if (done.length) {
            covered.push({
              region: rowRegion,
              source: "cloud-control",
              types: done,
            });
          }
          const result: RegionResult = {
            region: rowRegion,
            source: "cloud-control",
            complete,
            resources: count,
            typesListed: listed,
            typeErrors,
            typesDenied,
            awsManagedSkipped,
            errors,
            fallbackReason,
            seconds: (Date.now() - started) / 1000,
          };
          results.push(result);
          log?.info(
            "{region}: {count} resources from {listed} types via Cloud Control in {seconds}s ({errors} type errors, {denied} denied)",
            {
              region: rowRegion,
              count,
              listed,
              seconds: Math.round(result.seconds),
              errors: typeErrors,
              denied: typesDenied,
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
              (mode === "auto"
                ? (typeFilter ? "onlyTypes set" : null)
                : "mode cloud-control"),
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
            const listed = parts.reduce((n, p) => n + (p.typesListed ?? 0), 0);
            globalComplete = typeErrors === 0 && !typeFilter &&
              unreachable.length === 0 && listed > 0;
            results.push({
              region: "global",
              source: "cloud-control",
              complete: globalComplete,
              resources: parts.reduce((n, p) => n + p.resources, 0),
              typesListed: listed,
              typeErrors,
              typesDenied: parts.reduce((n, p) => n + p.typesDenied, 0),
              awsManagedSkipped: parts.reduce(
                (n, p) => n + p.awsManagedSkipped,
                0,
              ),
              errors,
              fallbackReason: null,
              seconds: parts.reduce((n, p) => n + p.seconds, 0),
            });
          }
        }

        // Disabled regions aren't read, and AWS can keep resources in one, so
        // their rows are left as they are.

        // Nothing read at all means something is wrong, not an empty account.
        const regionResults = results.filter((r) => r.region !== "global");
        const nothingRead = results.length > 0 &&
          results.every((r) =>
            r.source === "cloud-control"
              ? r.typesListed === 0
              : r.resources === 0
          );
        if (nothingRead) {
          const first = results.flatMap((r) => r.errors)[0]?.error ??
            [...deniedTypes.values()][0] ?? "unknown";
          throw new Error(
            `Every listing failed or was denied; check the credentials' permissions. First problem: ${first}`,
          );
        }

        // Save what the sweep learned even if storing the inventory fails.
        if (catalog) {
          handles.push(
            await context.writeResource("catalog", "type-catalog", {
              ...catalog,
              unlistable: Object.fromEntries(
                [...unlistable].filter(([, types]) => types.size > 0)
                  .sort(([a], [b]) => a.localeCompare(b))
                  .map(([region, types]) => [
                    region,
                    Object.fromEntries(
                      [...types].sort(([a], [b]) => a.localeCompare(b)),
                    ),
                  ]),
              ),
              denied: Object.fromEntries(
                [...denied].sort(([a], [b]) => a.localeCompare(b)),
              ),
            }),
          );
        }

        const complete = regionResults.every((r) => r.complete) &&
          globalComplete && !only;
        const finishedAt = new Date().toISOString();
        results.sort((a, b) => a.region.localeCompare(b.region));
        signal?.throwIfAborted();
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
          const reason = g.databaseUrl
            ? redact(errorText(e), g.databaseUrl)
            : errorText(e);
          throw new Error(
            output === "files"
              ? `Writing ${rows.size} resources to files failed (the stored history was not changed): ${reason}`
              : `Writing ${rows.size} resources to Postgres failed (nothing was changed): ${reason}`,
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
            output,
            databaseSchema: schema,
            outputDir,
            regions: results,
            skippedRegions,
            disabledRegions,
            deniedTypes: [...deniedTypes]
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([type, reason]) => ({ type, reason })),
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

        // Last, once the scan is stored and reported: a failed copy fails the
        // run, but loses nothing.
        if (outputDir !== null && behaviorName) {
          const { csv, json } = texts;
          if (csv === undefined || json === undefined) {
            throw new Error("There is no inventory to copy to outputDir");
          }
          signal?.throwIfAborted();
          try {
            const paths = await exportFiles(
              outputDir,
              `${exportName(behaviorName)}-aws`,
              { csv, json },
            );
            log?.info("Copied the inventory to {paths}", {
              paths: paths.join(", "),
            });
          } catch (e) {
            throw new Error(
              `The scan is stored in swamp, but copying it to ${outputDir} failed: ${
                errorText(e)
              }`,
            );
          }
        }
        return { dataHandles: handles };
      },
    },
    usage: {
      description:
        "Read how much servers, databases, NAT gateways, load balancers and file systems were used over the last days, from CloudWatch, to find idle ones. Doesn't change the inventory",
      arguments: UsageArgsSchema,
      execute: async (
        // `_clients` is for tests only; not in the schema.
        args: UsageArgs & { _clients?: ClientFactory },
        context: Context,
      ) => {
        const g = context.globalArgs;
        const clients = args._clients ?? sdkClients(credentialsFrom(g));
        const homeRegion = (g.homeRegion ?? "us-east-2").trim().toLowerCase();
        const days = args.days ?? 14;
        const to = new Date();
        to.setUTCHours(0, 0, 0, 0);
        const from = new Date(to.getTime() - days * 86_400_000);
        const call = <T>(fn: (s: AbortSignal) => Promise<T>): Promise<T> => {
          const timeout = AbortSignal.timeout(
            (args.callTimeoutSeconds ?? 120) * 1000,
          );
          return fn(
            context.signal
              ? AbortSignal.any([context.signal, timeout])
              : timeout,
          );
        };
        const sts = clients.sts(homeRegion);
        const ec2 = clients.ec2(homeRegion);
        let accountId: string;
        let enabled: string[];
        try {
          accountId = await call((s) => getAccountId(sts, s));
          enabled = (await call((s) => describeRegions(ec2, s)))
            .filter((r) => r.enabled).map((r) => r.name);
        } finally {
          sts.destroy();
          ec2.destroy();
        }
        const norm = (list?: string[]) =>
          new Set((list ?? []).map((r) => r.trim().toLowerCase()));
        const skip = norm(g.skipRegions);
        const only = args.onlyRegions ? norm(args.onlyRegions) : null;
        const regions = enabled.filter((r) =>
          !skip.has(r) && (!only || only.has(r))
        );
        if (regions.length === 0) {
          throw new Error("No enabled region is left to read");
        }
        for (const r of only ?? []) {
          if (!regions.includes(r)) {
            context.logger?.warning(
              "Region {region} not read: it is skipped, not enabled or misspelled",
              { region: r },
            );
          }
        }

        const resources: z.infer<typeof UsageRowSchema>[] = [];
        const errors: { region: string; type: string; error: string }[] = [];
        await mapPool(regions, args.concurrency ?? 4, async (region) => {
          const cc = clients.cloudControl(region);
          const cw = clients.cloudWatch(region);
          try {
            for (const [type, metric] of METRICS) {
              try {
                const found = await call((s) => listType(cc, type, s));
                if (found.kind === "absent" && found.confirmed) continue;
                if (found.kind !== "listed") {
                  const error = found.kind === "error"
                    ? found.error
                    : found.kind === "absent"
                    ? "the service could not be reached"
                    : found.reason;
                  errors.push({ region, type, error });
                  continue;
                }
                const rows = found.resources
                  .map((r) =>
                    rowFromCloudControl(
                      type,
                      region,
                      r.identifier,
                      r.properties,
                      accountId,
                      null,
                    )
                  )
                  .filter((r) => !awsProvided(r, accountId) && isMeasured(r));
                resources.push(
                  ...await call((s) => measure(cw, metric, rows, from, to, s)),
                );
              } catch (e) {
                if (context.signal?.aborted) throw e;
                errors.push({ region, type, error: errorText(e) });
              }
            }
          } finally {
            cc.destroy();
            cw.destroy();
          }
        });
        if (errors.length === regions.length * METRICS.size) {
          throw new Error(
            `Nothing could be read. First problem: ${errors[0].error}`,
          );
        }
        for (const e of errors) {
          context.logger?.warning("{region} {type} not read: {error}", e);
        }
        const order = (
          r: { region: string; type: string; identifier: string },
        ) => `${r.region} ${r.type} ${r.identifier}`;
        resources.sort((a, b) => order(a).localeCompare(order(b)));
        return {
          dataHandles: [
            await context.writeResource("usage", "usage", {
              accountId,
              label: g.label ?? null,
              from: from.toISOString(),
              to: to.toISOString(),
              days,
              skippedRegions: enabled.filter((r) => skip.has(r)),
              resources,
              errors,
            }),
          ],
        };
      },
    },
  },
};
