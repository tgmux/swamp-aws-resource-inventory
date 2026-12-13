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

/** A Resource Explorer view the scan can list from, or why it can't. */
export type ViewCheck =
  | { usable: true; viewArn: string; includesTags: boolean }
  | { usable: false; reason: string };

/**
 * The region's default view, if it lists everything: a view with a filter
 * would silently hide resources, so it is not used.
 */
export async function defaultView(
  re: ScanClient,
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
  /** The type does not exist in this region, so nothing of it can either. */
  | { kind: "absent" }
  | { kind: "error"; error: string };

/** Errors that say a type can never be listed without more input. */
function unlistableReason(e: unknown): string | null {
  const name = errorName(e);
  const text = errorText(e);
  if (name === "UnsupportedActionException") return "no list handler";
  if (
    name === "InvalidRequestException" &&
    /ResourceModel|required key/i.test(text)
  ) {
    return "list needs a parent resource";
  }
  return null;
}

/** List one type in one region, every page. */
export async function listType(
  cc: ScanClient,
  typeName: string,
  signal?: AbortSignal,
): Promise<TypeListing> {
  const resources: {
    identifier: string;
    properties: Record<string, unknown>;
  }[] = [];
  let NextToken: string | undefined;
  try {
    do {
      const page = await cc.send<CcListResourcesCommandOutput>(
        new CcListResourcesCommand({
          TypeName: typeName,
          MaxResults: 100,
          NextToken,
        }),
        { abortSignal: signal },
      );
      for (const d of page.ResourceDescriptions ?? []) {
        if (!d.Identifier) continue;
        let properties: Record<string, unknown> = {};
        try {
          properties = d.Properties ? JSON.parse(d.Properties) : {};
        } catch {
          // Keep the identifier even if the properties don't parse.
        }
        resources.push({ identifier: d.Identifier, properties });
      }
      NextToken = page.NextToken;
    } while (NextToken);
  } catch (e) {
    if (signal?.aborted) throw e;
    if (errorName(e) === "TypeNotFoundException") return { kind: "absent" };
    const reason = unlistableReason(e);
    if (reason) return { kind: "unlistable", reason };
    return { kind: "error", error: errorText(e) };
  }
  return { kind: "listed", resources };
}
