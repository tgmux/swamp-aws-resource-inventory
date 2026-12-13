/**
 * Unit tests for @dodgy-cloud/aws-resource-inventory. AWS is replaced by a
 * fake client factory (`_clients`) and Postgres by a fake store (`_store`);
 * no network calls are made. The account ID is AWS's documentation example.
 *
 * Postgres itself is covered by store_test.ts, which needs TEST_DATABASE_URL.
 *
 * @module
 */
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261211.92";
import {
  behavior,
  type ClientFactory,
  globalRegionOf,
  type InventoryStore,
  rowFromCloudControl,
  rowFromExplorer,
  type ScanClient,
  type ScanWrite,
} from "./aws_resource_inventory.ts";

const ACCOUNT = "111122223333";
const VIEW_E2 =
  `arn:aws:resource-explorer-2:us-east-2:${ACCOUNT}:view/all/0000-e2`;
const VIEW_E1 =
  `arn:aws:resource-explorer-2:us-east-1:${ACCOUNT}:view/all/0000-e1`;

type Input = Record<string, unknown>;
type Handler = (input: Input, signal?: AbortSignal) => unknown;

interface Call {
  service: string;
  region: string;
  command: string;
  input: Input;
}

/**
 * Fake AWS. Handlers are keyed `<service>:<region>:<Command>` (services: ec2,
 * sts, re, cc, cfn), with `*` as a region wildcard; a call with no handler
 * fails the test.
 */
class FakeAws implements ClientFactory {
  created: string[] = [];
  destroyed: string[] = [];
  calls: Call[] = [];

  constructor(public handlers: Record<string, Handler>) {}

  ec2 = (region: string) => this.client("ec2", region);
  sts = (region: string) => this.client("sts", region);
  resourceExplorer = (region: string) => this.client("re", region);
  cloudControl = (region: string) => this.client("cc", region);
  cloudFormation = (region: string) => this.client("cfn", region);

  callsTo(service: string, command: string, region?: string): Call[] {
    return this.calls.filter((c) =>
      c.service === service && c.command === command &&
      (region === undefined || c.region === region)
    );
  }

  ccCallsFor(type: string): Call[] {
    return this.callsTo("cc", "ListResources").filter((c) =>
      c.input.TypeName === type
    );
  }

  private client(service: string, region: string): ScanClient {
    const id = `${service}:${region}`;
    this.created.push(id);
    return {
      send: async <T>(
        command: object,
        options?: { abortSignal?: AbortSignal },
      ): Promise<T> => {
        const name = command.constructor.name.replace(/Command$/, "");
        const input = (command as { input?: Input }).input ?? {};
        this.calls.push({ service, region, command: name, input });
        const handler = this.handlers[`${service}:${region}:${name}`] ??
          this.handlers[`${service}:*:${name}`];
        if (!handler) throw new Error(`Unexpected call: ${id} ${name}`);
        return await handler(
          { ...input, _region: region },
          options?.abortSignal,
        ) as T;
      },
      destroy: () => {
        this.destroyed.push(id);
      },
    };
  }
}

/** A call that never answers, rejecting only when its signal aborts. */
function hang(_input: Input, signal?: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    // Like the SDK: an already-aborted signal rejects at once.
    if (signal?.aborted) return reject(signal.reason);
    signal?.addEventListener("abort", () => reject(signal.reason), {
      once: true,
    });
  });
}

function awsError(name: string, message: string): Error {
  return Object.assign(new Error(message), { name });
}

const TYPES = [
  "AWS::EC2::VPC",
  "AWS::EC2::Route",
  "AWS::Lambda::Function",
  "AWS::IAM::Role",
  "AWS::S3::Bucket",
  "AWS::GlobalAccelerator::Accelerator",
];

/** Cloud Control answers per type; the region comes in as `_region`. */
const ccByType: Record<string, Handler> = {
  "AWS::EC2::VPC": (i) => ({
    ResourceDescriptions: [{
      Identifier: `vpc-${i._region}`,
      Properties: JSON.stringify({ VpcId: `vpc-${i._region}` }),
    }],
  }),
  "AWS::EC2::Route": () => {
    throw awsError(
      "InvalidRequestException",
      "Missing or invalid ResourceModel property in AWS::EC2::Route list handler request input. Required property: (#: required key [RouteTableId] not found)",
    );
  },
  "AWS::Lambda::Function": () => ({ ResourceDescriptions: [] }),
  "AWS::IAM::Role": () => ({
    ResourceDescriptions: [{
      Identifier: "deploy",
      Properties: JSON.stringify({ RoleName: "deploy" }),
    }],
  }),
  "AWS::S3::Bucket": () => ({
    ResourceDescriptions: [{
      Identifier: "example-bucket",
      Properties: JSON.stringify({ BucketName: "example-bucket" }),
    }],
  }),
  "AWS::GlobalAccelerator::Accelerator": () => ({ ResourceDescriptions: [] }),
};

/** Resource Explorer's view in us-east-2: one instance, one global role. */
const explorerResources = () => ({
  Resources: [
    {
      Arn: `arn:aws:ec2:us-east-2:${ACCOUNT}:instance/i-0abc`,
      Region: "us-east-2",
      OwningAccountId: ACCOUNT,
      ResourceType: "ec2:instance",
      Service: "ec2",
      Properties: [{
        Name: "tags",
        Data: [{ Key: "Name", Value: "web-1" }, { Key: "env", Value: "dev" }],
      }],
    },
    {
      Arn: `arn:aws:iam::${ACCOUNT}:role/deploy`,
      Region: "global",
      OwningAccountId: ACCOUNT,
      ResourceType: "iam:role",
      Service: "iam",
      Properties: [],
    },
  ],
});

/**
 * Baseline account: us-east-1, us-east-2 and us-west-2 enabled, af-south-1
 * not opted in. Resource Explorer has a local index with an unfiltered
 * default view in us-east-2 only.
 */
function account(overrides: Record<string, Handler> = {}): FakeAws {
  return new FakeAws({
    "sts:*:GetCallerIdentity": () => ({ Account: ACCOUNT }),
    "ec2:us-east-2:DescribeRegions": () => ({
      Regions: [
        { RegionName: "us-west-2", OptInStatus: "opt-in-not-required" },
        { RegionName: "af-south-1", OptInStatus: "not-opted-in" },
        { RegionName: "us-east-2", OptInStatus: "opt-in-not-required" },
        { RegionName: "us-east-1", OptInStatus: "opt-in-not-required" },
      ],
    }),
    "re:us-east-2:ListIndexes": () => ({
      Indexes: [{ Region: "us-east-2", Type: "LOCAL" }],
    }),
    "re:us-east-2:GetDefaultView": () => ({ ViewArn: VIEW_E2 }),
    "re:*:GetView": (i) => ({
      View: {
        ViewArn: i.ViewArn,
        Filters: { FilterString: "" },
        IncludedProperties: [{ Name: "tags" }],
      },
    }),
    "re:us-east-2:ListResources": explorerResources,
    "cfn:us-east-2:ListTypes": (i) => ({
      TypeSummaries: (i.ProvisioningType === "FULLY_MUTABLE" ? TYPES : [])
        .map((TypeName) => ({ TypeName })),
    }),
    "cc:*:ListResources": (i, s) => {
      const h = ccByType[i.TypeName as string];
      if (!h) throw awsError("TypeNotFoundException", "no such type");
      return h(i, s);
    },
    ...overrides,
  });
}

class FakeStore implements InventoryStore {
  writes: ScanWrite[] = [];
  closed = 0;
  constructor(private fail?: Error) {}
  write(scan: ScanWrite) {
    this.writes.push(scan);
    if (this.fail) return Promise.reject(this.fail);
    return Promise.resolve({
      inserted: scan.rows.length,
      updated: 0,
      removed: 0,
    });
  }
  close() {
    this.closed++;
    return Promise.resolve();
  }
}

interface RunOptions {
  globalArgs?: Record<string, unknown>;
  args?: Record<string, unknown>;
  signal?: AbortSignal;
  stored?: Record<string, Record<string, unknown>>;
  store?: FakeStore;
}

function setup(fake: FakeAws, options: RunOptions = {}) {
  const store = options.store ?? new FakeStore();
  const test = createModelTestContext({
    globalArgs: {
      homeRegion: "us-east-2",
      label: "test",
      skipRegions: [],
      databaseUrl: "postgres://unused",
      databaseSchema: "aws_inventory",
      ...options.globalArgs,
    },
    methodName: "scan",
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.stored ? { storedResources: options.stored } : {}),
  });
  const run = () =>
    behavior.methods.scan.execute(
      {
        mode: "auto",
        concurrency: 4,
        typeConcurrency: 4,
        callTimeoutSeconds: 30,
        includeGlobal: true,
        refreshCatalog: false,
        catalogMaxAgeDays: 7,
        ...options.args,
        _clients: fake,
        _store: store,
      } as never,
      test.context as never,
    );
  const written = (name: string) =>
    test.getWrittenResources().find((r) => r.name === name)?.data as
      | Record<string, unknown>
      | undefined;
  const scan = () => store.writes[0];
  const row = (key: string) => scan().rows.find((r) => r.resourceKey === key);
  return { ...test, run, written, store, scan, row };
}

type Region = { region: string; [k: string]: unknown };
const regionOf = (summary: Record<string, unknown>, name: string) =>
  (summary.regions as Region[]).find((r) => r.region === name)!;

Deno.test("auto: Resource Explorer where indexed, Cloud Control elsewhere, global types once", async () => {
  const fake = account();
  const t = setup(fake);
  await t.run();

  const s = t.written("summary")!;
  assertEquals(s.resourceExplorerRegions, ["us-east-2"]);
  assertEquals(s.cloudControlRegions, ["us-east-1", "us-west-2"]);
  assertEquals(s.disabledRegions, ["af-south-1"]);
  assertEquals(s.complete, true);
  assertEquals(regionOf(s, "us-west-1" as never), undefined);
  assertEquals(
    regionOf(s, "us-east-1").fallbackReason,
    "no Resource Explorer index",
  );

  // The Resource Explorer row keeps its tags and Name.
  const inst = t.row(`arn:aws:ec2:us-east-2:${ACCOUNT}:instance/i-0abc`)!;
  assertEquals(inst.source, "resource-explorer");
  assertEquals(inst.name, "web-1");
  assertEquals(inst.tags, { Name: "web-1", env: "dev" });
  assertEquals(inst.identifier, "i-0abc");
  // Explorer's global row is dropped; the global sweep supplies account-wide
  // resources, once, under region 'global'.
  assertEquals(t.row(`arn:aws:iam::${ACCOUNT}:role/deploy`), undefined);
  const role = t.row(`cloudcontrol:${ACCOUNT}:global:AWS::IAM::Role:deploy`)!;
  assertEquals(role.region, "global");
  assertEquals(fake.ccCallsFor("AWS::IAM::Role").length, 1);
  assertEquals(fake.ccCallsFor("AWS::IAM::Role")[0].region, "us-east-1");
  assertEquals(
    fake.ccCallsFor("AWS::GlobalAccelerator::Accelerator")[0].region,
    "us-west-2",
  );
  assertEquals(fake.ccCallsFor("AWS::S3::Bucket").length, 1);

  // Regional types are swept in the non-indexed regions only.
  const vpcRegions = fake.ccCallsFor("AWS::EC2::VPC").map((c) => c.region)
    .sort();
  assertEquals(vpcRegions, ["us-east-1", "us-west-2"]);
  assert(
    t.row(`cloudcontrol:${ACCOUNT}:us-west-2:AWS::EC2::VPC:vpc-us-west-2`),
  );

  // Whole regions covered: so absent rows there will be marked removed.
  const covered = t.scan().covered.map((c) => JSON.stringify(c)).sort();
  assertEquals(covered, [
    JSON.stringify({ region: "af-south-1" }),
    JSON.stringify({ region: "global" }),
    JSON.stringify({ region: "us-east-1" }),
    JSON.stringify({ region: "us-east-2" }),
    JSON.stringify({ region: "us-west-2" }),
  ]);

  // The parent-needing type is learned as unlistable.
  const catalog = t.written("type-catalog")!;
  assertEquals(catalog.types, [...TYPES].sort());
  assertStringIncludes(
    (catalog.unlistable as Record<string, string>)["AWS::EC2::Route"],
    "parent",
  );
  assertEquals(t.store.closed, 1);
  // Every client is released.
  assertEquals(fake.destroyed.sort(), fake.created.sort());
});

Deno.test("a fresh cached catalog is reused, and unlistable types are not called", async () => {
  const fake = account();
  const t = setup(fake, {
    stored: {
      "type-catalog": {
        builtAt: new Date().toISOString(),
        builtIn: "us-east-2",
        types: TYPES,
        unlistable: { "AWS::EC2::Route": "list needs a parent resource" },
      },
    },
  });
  await t.run();
  assertEquals(fake.callsTo("cfn", "ListTypes").length, 0);
  assertEquals(fake.ccCallsFor("AWS::EC2::Route").length, 0);
  assertEquals(t.written("summary")!.complete, true);
});

Deno.test("a stale catalog, or refreshCatalog, rebuilds it", async () => {
  const stale = {
    "type-catalog": {
      builtAt: new Date(Date.now() - 30 * 86_400_000).toISOString(),
      builtIn: "us-east-2",
      types: ["AWS::EC2::VPC"],
      unlistable: {},
    },
  };
  const a = account();
  await setup(a, { stored: stale }).run();
  assertEquals(a.callsTo("cfn", "ListTypes").length, 2);

  const fresh = structuredClone(stale);
  fresh["type-catalog"].builtAt = new Date().toISOString();
  const b = account();
  await setup(b, { stored: fresh, args: { refreshCatalog: true } }).run();
  assertEquals(b.callsTo("cfn", "ListTypes").length, 2);
});

Deno.test("a filtered default view is not trusted: the region is swept instead", async () => {
  const fake = account({
    "re:*:GetView": (i) => ({
      View: {
        ViewArn: i.ViewArn,
        Filters: { FilterString: "service:ec2" },
      },
    }),
  });
  const t = setup(fake);
  await t.run();
  const s = t.written("summary")!;
  assertEquals(s.resourceExplorerRegions, []);
  assertStringIncludes(
    regionOf(s, "us-east-2").fallbackReason as string,
    "filter (service:ec2)",
  );
  assertEquals(fake.callsTo("re", "ListResources").length, 0);
});

Deno.test("no Resource Explorer access: every region is swept", async () => {
  const fake = account({
    "re:us-east-2:ListIndexes": () => {
      throw awsError("AccessDeniedException", "not allowed");
    },
  });
  const t = setup(fake);
  await t.run();
  const s = t.written("summary")!;
  assertEquals(s.cloudControlRegions, ["us-east-1", "us-east-2", "us-west-2"]);
  assertEquals(s.complete, true);
  const warnings = t.getLogsByLevel("warning").map((l) => JSON.stringify(l));
  assert(warnings.some((w) => w.includes("not allowed")));
});

Deno.test("a failed Resource Explorer listing falls back to the sweep", async () => {
  const fake = account({
    "re:us-east-2:ListResources": () => {
      throw awsError("ThrottlingException", "slow down");
    },
  });
  const t = setup(fake);
  await t.run();
  const s = t.written("summary")!;
  assertEquals(s.resourceExplorerRegions, []);
  const e2 = regionOf(s, "us-east-2");
  assertEquals(e2.source, "cloud-control");
  assertStringIncludes(e2.fallbackReason as string, "slow down");
  assert(
    fake.ccCallsFor("AWS::EC2::VPC").some((c) => c.region === "us-east-2"),
  );
});

Deno.test("an aggregator index serves every indexed region in one listing", async () => {
  const fake = account({
    "re:us-east-2:ListIndexes": () => ({
      Indexes: [
        { Region: "us-east-1", Type: "AGGREGATOR" },
        { Region: "us-east-2", Type: "LOCAL" },
      ],
    }),
    "re:us-east-1:GetDefaultView": () => ({ ViewArn: VIEW_E1 }),
    "re:us-east-1:ListResources": () => ({
      Resources: [
        ...explorerResources().Resources,
        {
          Arn: `arn:aws:sqs:us-east-1:${ACCOUNT}:jobs`,
          Region: "us-east-1",
          ResourceType: "sqs:queue",
          Service: "sqs",
        },
        // A region the scan skips is never stored.
        {
          Arn: `arn:aws:sqs:us-west-2:${ACCOUNT}:other`,
          Region: "us-west-2",
          ResourceType: "sqs:queue",
          Service: "sqs",
        },
      ],
    }),
  });
  const t = setup(fake);
  await t.run();
  const s = t.written("summary")!;
  assertEquals(s.resourceExplorerRegions, ["us-east-1", "us-east-2"]);
  assertEquals(s.cloudControlRegions, ["us-west-2"]);
  assertEquals(fake.callsTo("re", "ListResources").length, 1);
  assertEquals(fake.callsTo("re", "GetDefaultView", "us-east-2").length, 0);
  assert(t.row(`arn:aws:sqs:us-east-1:${ACCOUNT}:jobs`));
  // us-west-2 isn't indexed, so its explorer row is ignored; the sweep owns it.
  assertEquals(t.row(`arn:aws:sqs:us-west-2:${ACCOUNT}:other`), undefined);
});

Deno.test("a failing type leaves the region incomplete, covered type by type", async () => {
  const fake = account({
    "cc:us-west-2:ListResources": (i, s) => {
      if (i.TypeName === "AWS::Lambda::Function") {
        throw awsError("AccessDeniedException", "lambda:ListFunctions denied");
      }
      return fake.handlers["cc:*:ListResources"](i, s);
    },
  });
  const t = setup(fake);
  await t.run();
  const s = t.written("summary")!;
  assertEquals(s.complete, false);
  const w2 = regionOf(s, "us-west-2");
  assertEquals(w2.complete, false);
  assertEquals(w2.typeErrors, 1);
  assertStringIncludes(
    JSON.stringify(w2.errors),
    "lambda:ListFunctions denied",
  );
  const scope = t.scan().covered.find((c) => c.region === "us-west-2")!;
  assertEquals(scope.types, ["AWS::EC2::VPC"]);
  assertEquals(regionOf(s, "us-east-1").complete, true);
});

Deno.test("a type that times out is an error; the rest of the region is read", async () => {
  const fake = account({
    "cc:us-east-1:ListResources": (i, s) =>
      i.TypeName === "AWS::Lambda::Function"
        ? hang(i, s)
        : fake.handlers["cc:*:ListResources"](i, s),
  });
  const t = setup(fake, { args: { callTimeoutSeconds: 0.05 } });
  await t.run();
  const e1 = regionOf(t.written("summary")!, "us-east-1");
  assertEquals(e1.typeErrors, 1);
  assertStringIncludes(JSON.stringify(e1.errors), "Timed out after 0.05s");
  assert(
    t.row(`cloudcontrol:${ACCOUNT}:us-east-1:AWS::EC2::VPC:vpc-us-east-1`),
  );
});

Deno.test("onlyTypes and onlyRegions never claim whole coverage", async () => {
  const fake = account();
  const t = setup(fake, {
    args: {
      mode: "cloud-control",
      onlyRegions: ["us-west-2"],
      onlyTypes: ["AWS::EC2::"],
      includeGlobal: false,
    },
  });
  await t.run();
  const s = t.written("summary")!;
  assertEquals(s.complete, false);
  assertEquals(t.scan().covered, [
    { region: "us-west-2", types: ["AWS::EC2::VPC"] },
  ]);
  assertEquals(fake.ccCallsFor("AWS::IAM::Role").length, 0);
  assertEquals(fake.callsTo("re", "ListIndexes").length, 0);
});

Deno.test("skipped regions are not read; global types they serve are reported", async () => {
  const fake = account();
  const t = setup(fake, { globalArgs: { skipRegions: ["us-west-2"] } });
  await t.run();
  const s = t.written("summary")!;
  assertEquals(s.skippedRegions, ["us-west-2"]);
  assert(!fake.calls.some((c) => c.region === "us-west-2"));
  // GlobalAccelerator is served from us-west-2, so global isn't complete.
  assertEquals(regionOf(s, "global").complete, false);
  assertEquals(s.complete, false);
  assert(!t.scan().covered.some((c) => c.region === "us-west-2"));
  const warnings = t.getLogsByLevel("warning").map((l) => JSON.stringify(l));
  assert(warnings.some((w) => w.includes("us-west-2")));
});

Deno.test("when every listing fails the scan throws and writes nothing", async () => {
  const fake = account({
    "re:us-east-2:ListIndexes": () => ({ Indexes: [] }),
    "cc:*:ListResources": () => {
      throw awsError("AccessDeniedException", "denied");
    },
  });
  const t = setup(fake);
  const error = await assertRejects(() => t.run(), Error);
  assertStringIncludes(error.message, "Every listing failed");
  assertEquals(t.store.writes.length, 0);
});

Deno.test("an account-level failure throws a clear error", async () => {
  const fake = account({
    "sts:*:GetCallerIdentity": () => {
      throw awsError("InvalidClientTokenId", "bad token");
    },
  });
  const t = setup(fake);
  const error = await assertRejects(() => t.run(), Error);
  assertStringIncludes(error.message, "Account-level call in us-east-2 failed");
  assertEquals(t.store.writes.length, 0);
});

Deno.test("a database failure fails the scan but keeps the learned catalog", async () => {
  const fake = account();
  const store = new FakeStore(new Error("connection refused"));
  const t = setup(fake, { store });
  const error = await assertRejects(() => t.run(), Error);
  assertStringIncludes(error.message, "nothing was changed");
  assertStringIncludes(error.message, "connection refused");
  assert(t.written("type-catalog"));
  assertEquals(t.written("summary"), undefined);
  assertEquals(store.closed, 1);
});

Deno.test("cancelling the run stops it instead of recording errors", async () => {
  const controller = new AbortController();
  const fake = account({
    "cc:*:ListResources": (i, s) => {
      controller.abort();
      return hang(i, s);
    },
  });
  const t = setup(fake, { signal: controller.signal });
  await assertRejects(() => t.run());
  assertEquals(t.store.writes.length, 0);
});

for (
  const [name, creds] of [
    ["only an access key", { accessKeyId: "AKIAEXAMPLE" }],
    ["blank keys", { accessKeyId: " ", secretAccessKey: "" }],
    ["a session token alone", { sessionToken: "token" }],
  ] as const
) {
  Deno.test(`refuses incomplete credentials: ${name}`, async () => {
    const fake = account();
    const t = setup(fake, { globalArgs: creds });
    const error = await assertRejects(() => t.run(), Error);
    assertStringIncludes(error.message, "Credential arguments are incomplete");
    assertEquals(fake.calls.length, 0);
  });
}

Deno.test("refuses a schema name that isn't a plain identifier", async () => {
  const t = setup(account(), {
    globalArgs: { databaseSchema: "x; drop table y" },
  });
  const error = await assertRejects(() => t.run(), Error);
  assertStringIncludes(error.message, "databaseSchema");
});

Deno.test("row helpers: ARNs become keys, tags become a map", () => {
  const withArn = rowFromCloudControl(
    "AWS::ElasticLoadBalancingV2::LoadBalancer",
    "us-east-1",
    `arn:aws:elasticloadbalancing:us-east-1:${ACCOUNT}:loadbalancer/app/web/1`,
    {},
    ACCOUNT,
    null,
  );
  assertEquals(withArn.resourceKey, withArn.identifier);
  assertEquals(withArn.service, "elasticloadbalancingv2");

  const arnProp = rowFromCloudControl(
    "AWS::SNS::Topic",
    "us-east-1",
    "topic-id",
    {
      TopicArn: `arn:aws:sns:us-east-1:${ACCOUNT}:alerts`,
      Tags: [{ Key: "Name", Value: "alerts" }],
    },
    ACCOUNT,
    "dev",
  );
  assertEquals(arnProp.arn, `arn:aws:sns:us-east-1:${ACCOUNT}:alerts`);
  assertEquals(arnProp.name, "alerts");
  assertEquals(arnProp.label, "dev");

  const plain = rowFromCloudControl(
    "AWS::EC2::VPC",
    "us-east-1",
    "vpc-1",
    {},
    ACCOUNT,
    null,
  );
  assertEquals(
    plain.resourceKey,
    `cloudcontrol:${ACCOUNT}:us-east-1:AWS::EC2::VPC:vpc-1`,
  );

  assertEquals(rowFromExplorer({ Region: "us-east-1" }, ACCOUNT, null), null);
  assertEquals(
    rowFromExplorer(
      { Arn: "arn:aws:s3:::bucket", Region: "us-east-1" },
      ACCOUNT,
      null,
    )?.identifier,
    "bucket",
  );
});

Deno.test("globalRegionOf matches prefixes and exact names", () => {
  assertEquals(globalRegionOf("AWS::IAM::Role"), "us-east-1");
  assertEquals(globalRegionOf("AWS::S3::Bucket"), "us-east-1");
  assertEquals(globalRegionOf("AWS::S3::BucketPolicy"), null);
  assertEquals(globalRegionOf("AWS::Route53Resolver::ResolverRule"), null);
  assertEquals(globalRegionOf("AWS::GlobalAccelerator::Listener"), "us-west-2");
  assertEquals(globalRegionOf("AWS::EC2::VPC"), null);
});
