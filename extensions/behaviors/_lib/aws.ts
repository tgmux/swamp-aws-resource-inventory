/**
 * AWS calls for the resource inventory: account discovery, Resource Explorer
 * listing, and the Cloud Control sweep. Every call here is read-only.
 *
 * @module
 */
import {
  DescribeRegionsCommand,
  type DescribeRegionsCommandOutput,
  EC2Client,
} from "npm:@aws-sdk/client-ec2@3.1177.0";
import {
  GetCallerIdentityCommand,
  type GetCallerIdentityCommandOutput,
  STSClient,
} from "npm:@aws-sdk/client-sts@3.1177.0";
import {
  GetDefaultViewCommand,
  type GetDefaultViewCommandOutput,
  GetIndexCommand,
  type GetIndexCommandOutput,
  GetViewCommand,
  type GetViewCommandOutput,
  type Index,
  ListIndexesCommand,
  type ListIndexesCommandOutput,
  ListResourcesCommand as ReListResourcesCommand,
  type ListResourcesCommandOutput as ReListResourcesCommandOutput,
  type Resource,
  ResourceExplorer2Client,
} from "npm:@aws-sdk/client-resource-explorer-2@3.1177.0";
import {
  CloudControlClient,
  ListResourcesCommand as CcListResourcesCommand,
  type ListResourcesCommandOutput as CcListResourcesCommandOutput,
} from "npm:@aws-sdk/client-cloudcontrol@3.1177.0";
import {
  CloudFormationClient,
  ListTypesCommand,
  type ListTypesCommandOutput,
} from "npm:@aws-sdk/client-cloudformation@3.1177.0";

import { CloudWatchClient } from "npm:@aws-sdk/client-cloudwatch@3.1177.0";

export type { Index, Resource };

/** The slice of an AWS SDK client the scan uses. */
export interface ScanClient {
  /** Send a command; `T` is the command's output type. */
  send<T>(
    command: object,
    options?: { abortSignal?: AbortSignal },
  ): Promise<T>;
  /** Release the client's connections. */
  destroy(): void;
}

/** Builds the clients a scan uses. Tests pass stubs through `_clients`. */
export interface ClientFactory {
  ec2(region: string): ScanClient;
  sts(region: string): ScanClient;
  resourceExplorer(region: string): ScanClient;
  cloudControl(region: string): ScanClient;
  cloudFormation(region: string): ScanClient;
  cloudWatch(region: string): ScanClient;
}

/** Static credentials; absent means the default credential chain. */
export interface Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

interface SdkClient {
  send(
    command: never,
    options?: { abortSignal?: AbortSignal },
  ): Promise<unknown>;
  destroy(): void;
}

function wrap(client: SdkClient): ScanClient {
  return {
    send: <T>(command: object, options?: { abortSignal?: AbortSignal }) =>
      // The SDK's overloads can't be expressed generically; the caller names
      // the output type of the command it sends.
      client.send(command as never, options) as Promise<T>,
    destroy: () => client.destroy(),
  };
}

/** Real SDK clients. Cloud Control throttles, so it retries adaptively. */
export function sdkClients(credentials?: Credentials): ClientFactory {
  return {
    ec2: (region) =>
      wrap(new EC2Client({ region, credentials, maxAttempts: 5 })),
    sts: (region) => wrap(new STSClient({ region, credentials })),
    resourceExplorer: (region) =>
      wrap(
        new ResourceExplorer2Client({ region, credentials, maxAttempts: 5 }),
      ),
    cloudControl: (region) =>
      wrap(
        new CloudControlClient({
          region,
          credentials,
          maxAttempts: 8,
          retryMode: "adaptive",
        }),
      ),
    cloudFormation: (region) =>
      wrap(
        new CloudFormationClient({ region, credentials, maxAttempts: 5 }),
      ),
    cloudWatch: (region) =>
      wrap(new CloudWatchClient({ region, credentials, maxAttempts: 5 })),
  };
}

/** The AWS error code, e.g. `AccessDeniedException`, or undefined. */
export function errorName(e: unknown): string | undefined {
  if (e && typeof e === "object") {
    const err = e as { name?: string; Code?: string };
    return err.Code ?? err.name;
  }
  return undefined;
}

export function errorText(e: unknown): string {
  if (e && typeof e === "object") {
    const err = e as { message?: string };
    const code = errorName(e);
    return code && err.message && !err.message.startsWith(code)
      ? `${code}: ${err.message}`
      : err.message ?? String(code);
  }
  return String(e);
}

/** Run `fn` over `items` with at most `limit` in flight. */
export async function mapPool<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await fn(items[i]);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

/** The caller's account ID. */
export async function accountId(
  sts: ScanClient,
  signal?: AbortSignal,
): Promise<string> {
  const out = await sts.send<GetCallerIdentityCommandOutput>(
    new GetCallerIdentityCommand({}),
    { abortSignal: signal },
  );
  if (!out.Account) throw new Error("GetCallerIdentity returned no account");
  return out.Account;
}

/** Every region with its opt-in status. */
export async function describeRegions(
  ec2: ScanClient,
  signal?: AbortSignal,
): Promise<{ name: string; enabled: boolean }[]> {
  const out = await ec2.send<DescribeRegionsCommandOutput>(
    new DescribeRegionsCommand({ AllRegions: true }),
    { abortSignal: signal },
  );
  return (out.Regions ?? [])
    .filter((r) => r.RegionName)
    .map((r) => ({
      name: r.RegionName as string,
      enabled: r.OptInStatus === "opt-in-not-required" ||
        r.OptInStatus === "opted-in",
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The account's Resource Explorer indexes, in every region. */
export async function listIndexes(
  re: ScanClient,
  signal?: AbortSignal,
): Promise<Index[]> {
  const indexes: Index[] = [];
  let NextToken: string | undefined;
  do {
    const page = await re.send<ListIndexesCommandOutput>(
      new ListIndexesCommand({ MaxResults: 100, NextToken }),
      { abortSignal: signal },
    );
    indexes.push(...(page.Indexes ?? []));
    NextToken = page.NextToken;
  } while (NextToken);
  return indexes;
}

/** A Resource Explorer index's state, and for an aggregator the regions it holds. */
export interface IndexCheck {
  state: string;
  /** Regions an aggregator holds, besides its own; empty for a local index. */
  replicatingFrom: string[];
}

/**
 * The state of the index in the client's region. Only an ACTIVE index has
 * finished building; one being created, updated or deleted can return a
 * partial listing.
 */
export async function indexState(
  re: ScanClient,
  signal?: AbortSignal,
): Promise<IndexCheck> {
  const out = await re.send<GetIndexCommandOutput>(
    new GetIndexCommand({}),
    { abortSignal: signal },
  );
  return {
    state: out.State ?? "UNKNOWN",
    replicatingFrom: out.ReplicatingFrom ?? [],
  };
}

/** A Resource Explorer view the scan can list from, or why it can't. */
export type ViewCheck =
  | { usable: true; viewArn: string; includesTags: boolean }
  | { usable: false; reason: string };

/**
 * The region's default view, if it lists exactly this account: a view with a
 * filter would silently hide resources, and one scoped to an organization or
 * OU would list other accounts', so neither is used.
 */
export async function defaultView(
  re: ScanClient,
  accountId: string,
  signal?: AbortSignal,
): Promise<ViewCheck> {
  const dv = await re.send<GetDefaultViewCommandOutput>(
    new GetDefaultViewCommand({}),
    { abortSignal: signal },
  );
  if (!dv.ViewArn) return { usable: false, reason: "no default view" };
  const view = await re.send<GetViewCommandOutput>(
    new GetViewCommand({ ViewArn: dv.ViewArn }),
    { abortSignal: signal },
  );
  const filter = view.View?.Filters?.FilterString?.trim();
  if (filter) {
    return {
      usable: false,
      reason: `default view has a filter (${filter})`,
    };
  }
  const scope = view.View?.Scope;
  if (scope && !scope.endsWith(`:iam::${accountId}:root`)) {
    return {
      usable: false,
      reason: `default view covers more than this account (${scope})`,
    };
  }
  return {
    usable: true,
    viewArn: dv.ViewArn,
    includesTags: (view.View?.IncludedProperties ?? []).some((p) =>
      p.Name === "tags"
    ),
  };
}

/** Every resource a view can see. */
export async function listViewResources(
  re: ScanClient,
  viewArn: string,
  signal?: AbortSignal,
): Promise<Resource[]> {
  const resources: Resource[] = [];
  let NextToken: string | undefined;
  do {
    const page = await re.send<ReListResourcesCommandOutput>(
      new ReListResourcesCommand({
        ViewArn: viewArn,
        MaxResults: 1000,
        NextToken,
      }),
      { abortSignal: signal },
    );
    resources.push(...(page.Resources ?? []));
    NextToken = page.NextToken;
  } while (NextToken);
  return resources;
}

/** Every public AWS resource type CloudFormation (and Cloud Control) knows. */
export async function listResourceTypes(
  cfn: ScanClient,
  signal?: AbortSignal,
): Promise<string[]> {
  const types = new Set<string>();
  // NON_PROVISIONABLE types have no handlers, so Cloud Control can't list them.
  for (const ProvisioningType of ["FULLY_MUTABLE", "IMMUTABLE"] as const) {
    let NextToken: string | undefined;
    do {
      const page = await cfn.send<ListTypesCommandOutput>(
        new ListTypesCommand({
          Visibility: "PUBLIC",
          Type: "RESOURCE",
          ProvisioningType,
          Filters: { Category: "AWS_TYPES" },
          MaxResults: 100,
          NextToken,
        }),
        { abortSignal: signal },
      );
      for (const t of page.TypeSummaries ?? []) {
        if (t.TypeName) types.add(t.TypeName);
      }
      NextToken = page.NextToken;
    } while (NextToken);
  }
  return [...types].sort();
}

/** Outcome of listing one type in one region with Cloud Control. */
export type TypeListing =
  | {
    kind: "listed";
    resources: { identifier: string; properties: Record<string, unknown> }[];
  }
  /** The type can't be listed on its own (needs a parent, or has no list handler). */
  | { kind: "unlistable"; reason: string }
  /**
   * The type does not exist in this region, or its service was never set up
   * here, so there is nothing of it to list. `confirmed` is false when the
   * error only suggests it (the endpoint couldn't be reached, say): then rows
   * already stored for the type are left as they are.
   */
  | { kind: "absent"; confirmed: boolean }
  /**
   * Not allowed to list. `identityPolicy` is true when the caller's own
   * policies lack the permission, which holds in every region; otherwise
   * (an SCP, say) it may be specific to this region.
   */
  | { kind: "denied"; reason: string; identityPolicy: boolean }
  | { kind: "error"; error: string };

/** Errors saying the type's service was never set up in this region. */
const NOT_SET_UP = new RegExp(
  [
    "not subscribed",
    "subscription does not exist",
    "complete .{0,60}setup",
    "has not been (set up|enabled|onboarded)",
    "is not (enabled|onboarded) for",
    "not supported in this region",
    "not available in (this|the) region",
    "doesn't have access to cost category",
    "Account not initialized|UninitializedAccount",
    "No default admin could be found",
    "no detector was found",
    "is not registered as a publisher",
    "Access Grants Instance does not exist",
    "is setting up this region",
    "TelemetryEnrichmentStatus is not found",
    "Invoking account is not enabled",
    "region is not supported",
  ].join("|"),
  "i",
);

/**
 * Errors that usually mean the service isn't here, but can also be a passing
 * network failure or something else being disabled: nothing is listed, and
 * nothing already stored is marked removed.
 */
const PROBABLY_ABSENT = new RegExp(
  [
    "isn't enabled",
    // AWS's own handler can't reach the service here (retired or absent).
    "Unable to execute HTTP request: Connect to",
    // The service has no endpoint in this region.
    "UnknownHostException",
  ].join("|"),
  "i",
);

/** A server-side failure: never read as "needs a parent". */
const SERVER_FAULT =
  /Status Code: 5\d\d\b|^(InternalFailure|InternalServerError|ServiceInternalError|ServiceUnavailable)/i;

/** Errors saying the list call needs input, such as a parent's ID. */
const NEEDS_INPUT = new RegExp(
  [
    "ResourceModel",
    "required key",
    "is required",
    "required argument",
    "must be provided",
    "must not be null",
    "Value null at",
    "List operation is not supported",
    "should be one of ARN or Type Name",
    "undefined does not exist",
    "Invalid request provided: Missing",
  ].join("|"),
  "i",
);

const DENIED = new RegExp(
  [
    "not authorized to perform",
    "don't have permissions?",
    "AccessDenied",
    "status FAILED: (Unauthorized|Forbidden)",
    "Not authorized to make this request",
    // Seen for services the account can't use in an opt-in region.
    "security token included in the request is invalid",
  ].join("|"),
  "i",
);

/** A handler rejecting the page size: some allow at most 20 or 50. */
const PAGE_SIZE = /maxResults|pageSize|max (records|results)/i;

/** Throttling that outlasted the SDK's retries. */
export const THROTTLED = /Throttl|Rate exceeded/i;

/**
 * Types whose list call needs a parent but fails with a generic error, so the
 * message can't tell.
 */
const NEEDS_PARENT_TYPES = new Set([
  "AWS::DataZone::PolicyGrant",
  "AWS::DataZone::ProjectProfile",
]);

/** Its old rows are retired with the secrets; see the sweep. */
export const SECRET_ATTACHMENT = "AWS::SecretsManager::SecretTargetAttachment";

/**
 * Types never to list, because AWS's list handler opens the resources to
 * answer: SecretTargetAttachment calls GetSecretValue on every secret, with
 * the caller's credentials. (Its rows also shared their key with the secrets.)
 */
const READS_SECRETS_TYPES = new Set([
  "AWS::MSK::BatchScramSecret",
  SECRET_ATTACHMENT,
]);

/**
 * Types listed one parent at a time: the parent type, and the property that
 * takes the parent's identifier.
 */
export const PARENT_TYPES: ReadonlyMap<
  string,
  { type: string; property: string }
> = new Map([
  ...[
    "AccessEntry",
    "Addon",
    "FargateProfile",
    "Nodegroup",
    "PodIdentityAssociation",
  ].map((t) =>
    [`AWS::EKS::${t}`, {
      type: "AWS::EKS::Cluster",
      property: "ClusterName",
    }] as const
  ),
  ["AWS::ElasticLoadBalancingV2::Listener", {
    type: "AWS::ElasticLoadBalancingV2::LoadBalancer",
    property: "LoadBalancerArn",
  }],
]);

/** An EKS cluster that has no access entries, only the aws-auth ConfigMap. */
export const NO_ACCESS_ENTRIES = /authentication mode must be set to/i;

/** Classify a failed list call; null means a genuine error. */
export function classifyListError(
  e: unknown,
): Exclude<TypeListing, { kind: "listed" } | { kind: "error" }> | null {
  const name = errorName(e) ?? "";
  const text = errorText(e);
  if (name === "TypeNotFoundException") {
    return { kind: "absent", confirmed: true };
  }
  if (name === "UnsupportedActionException") {
    return { kind: "unlistable", reason: "no list handler" };
  }
  // Checked before denial: some services answer "access denied" until set up.
  if (NOT_SET_UP.test(text)) return { kind: "absent", confirmed: true };
  if (PROBABLY_ABSENT.test(text)) return { kind: "absent", confirmed: false };
  if (SERVER_FAULT.test(name) || SERVER_FAULT.test(text)) return null;
  if (NEEDS_INPUT.test(text)) {
    return { kind: "unlistable", reason: "list needs a parent resource" };
  }
  if (/AccessDenied/i.test(name) || DENIED.test(text)) {
    const action = text.match(/perform: ([\w-]+:\w+)/)?.[1];
    return {
      kind: "denied",
      reason: action ? `${action} not allowed` : "access denied",
      identityPolicy: /no identity-based policy allows/i.test(text),
    };
  }
  return null;
}

/**
 * List one type in one region, every page. `model` narrows it to a parent,
 * for the types in PARENT_TYPES; its properties are added to each resource.
 */
export async function listType(
  cc: ScanClient,
  typeName: string,
  signal?: AbortSignal,
  model?: Record<string, string>,
): Promise<TypeListing> {
  if (READS_SECRETS_TYPES.has(typeName)) {
    return { kind: "unlistable", reason: "listing it reads secret values" };
  }
  const resources: {
    identifier: string;
    properties: Record<string, unknown>;
  }[] = [];
  if (NEEDS_PARENT_TYPES.has(typeName)) {
    return { kind: "unlistable", reason: "list needs a parent resource" };
  }
  let NextToken: string | undefined;
  // Left to the handler's own default once it has rejected 100.
  let MaxResults: number | undefined = 100;
  try {
    for (;;) {
      let page: CcListResourcesCommandOutput;
      try {
        page = await cc.send<CcListResourcesCommandOutput>(
          new CcListResourcesCommand({
            TypeName: typeName,
            MaxResults,
            NextToken,
            ...(model ? { ResourceModel: JSON.stringify(model) } : {}),
          }),
          { abortSignal: signal },
        );
      } catch (e) {
        if (MaxResults === undefined || !PAGE_SIZE.test(errorText(e))) throw e;
        MaxResults = undefined;
        continue; // Same page again, without a page size.
      }
      for (const d of page.ResourceDescriptions ?? []) {
        if (!d.Identifier) continue;
        let properties: Record<string, unknown> = {};
        try {
          properties = d.Properties ? JSON.parse(d.Properties) : {};
        } catch {
          // Keep the identifier even if the properties don't parse.
        }
        resources.push({
          identifier: d.Identifier,
          properties: { ...model, ...properties },
        });
      }
      NextToken = page.NextToken;
      if (!NextToken) break;
    }
  } catch (e) {
    if (signal?.aborted) throw e;
    return classifyListError(e) ?? { kind: "error", error: errorText(e) };
  }
  return { kind: "listed", resources };
}
