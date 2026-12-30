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
  awsProvided,
  behavior,
  type ClientFactory,
  globalRegionOf,
  type InventoryStore,
  rowFromCloudControl,
  rowFromExplorer,
  type ScanClient,
  type ScanWrite,
  selectsType,
} from "./aws_resource_inventory.ts";
import { classifyListError } from "./_lib/aws.ts";
import { REDACTED, redactProperties } from "./_lib/sensitive.ts";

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
 * sts, re, cc, cfn, cw), with `*` as a region wildcard; a call with no handler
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
  cloudWatch = (region: string) => this.client("cw", region);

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
    "re:*:GetIndex": () => ({ State: "ACTIVE", Type: "LOCAL" }),
    "re:us-east-2:GetDefaultView": () => ({ ViewArn: VIEW_E2 }),
    "re:*:GetView": (i) => ({
      View: {
        ViewArn: i.ViewArn,
        Filters: { FilterString: "" },
        IncludedProperties: [{ Name: "tags" }],
        Scope: `arn:aws:iam::${ACCOUNT}:root`,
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

  // Resource Explorer covers its region's explorer rows; the sweep covers
  // exactly the types it read. The disabled region isn't touched.
  const covered = t.scan().covered.map((c) =>
    JSON.stringify({ ...c, types: c.types?.toSorted() })
  ).sort();
  assertEquals(covered, [
    JSON.stringify({
      region: "global",
      source: "cloud-control",
      types: ["AWS::GlobalAccelerator::Accelerator"],
    }),
    JSON.stringify({
      region: "global",
      source: "cloud-control",
      types: ["AWS::IAM::Role", "AWS::S3::Bucket"],
    }),
    JSON.stringify({
      region: "us-east-1",
      source: "cloud-control",
      types: ["AWS::EC2::VPC", "AWS::Lambda::Function"],
    }),
    JSON.stringify({ region: "us-east-2", source: "resource-explorer" }),
    JSON.stringify({
      region: "us-west-2",
      source: "cloud-control",
      types: ["AWS::EC2::VPC", "AWS::Lambda::Function"],
    }),
  ]);

  // The parent-needing type is learned as unlistable.
  const catalog = t.written("type-catalog")!;
  assertEquals(catalog.types, [...TYPES].sort());
  assertStringIncludes(
    Object.values(catalog.unlistable as Record<string, Input>)[0][
      "AWS::EC2::Route"
    ] as string,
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
        unlistable: Object.fromEntries(
          ["us-east-1", "us-east-2", "us-west-2", "eu-west-1"].map((r) => [
            r,
            { "AWS::EC2::Route": "list needs a parent resource" },
          ]),
        ),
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
    "re:us-east-1:GetIndex": () => ({
      State: "ACTIVE",
      Type: "AGGREGATOR",
      ReplicatingFrom: ["us-east-2"],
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
        throw awsError("GeneralServiceException", "lambda handler broke");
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
    "lambda handler broke",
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
    { region: "us-west-2", source: "cloud-control", types: ["AWS::EC2::VPC"] },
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

for (
  const [name, error] of [
    ["fails", awsError("GeneralServiceException", "broken")],
    [
      "is denied",
      awsError(
        "AccessDeniedException",
        `User: arn:aws:iam::${ACCOUNT}:user/ro is not authorized to perform: cloudformation:ListResources because no identity-based policy allows the cloudformation:ListResources action`,
      ),
    ],
  ] as const
) {
  Deno.test(`when every listing ${name} the scan throws and writes nothing`, async () => {
    const fake = account({
      "re:us-east-2:ListIndexes": () => ({ Indexes: [] }),
      "cc:*:ListResources": () => {
        throw error;
      },
    });
    const t = setup(fake);
    const e = await assertRejects(() => t.run(), Error);
    assertStringIncludes(e.message, "Every listing failed or was denied");
    assertEquals(t.store.writes.length, 0);
  });
}

const baseCc = account().handlers["cc:*:ListResources"];
const identityDenial = (action: string) =>
  awsError(
    "AccessDeniedException",
    `Handler returned status FAILED: User: arn:aws:iam::${ACCOUNT}:user/ro is not authorized to perform: ${action} because no identity-based policy allows the ${action} action`,
  );

Deno.test("permission gaps are reported, learned, and don't make a region incomplete", async () => {
  const fake = account({
    "cc:*:ListResources": (i, s) => {
      if (i.TypeName === "AWS::Lambda::Function") {
        throw identityDenial("lambda:ListFunctions");
      }
      return baseCc(i, s);
    },
  });
  const t = setup(fake, { args: { concurrency: 1 } });
  await t.run();
  const s = t.written("summary")!;
  assertEquals(s.deniedTypes, [{
    type: "AWS::Lambda::Function",
    reason: "lambda:ListFunctions not allowed",
  }]);
  assertEquals(s.complete, true);
  assertEquals(regionOf(s, "us-east-1").typesDenied, 1);
  assertEquals(regionOf(s, "us-east-1").typeErrors, 0);
  // Learned in the first region swept, so the second never tries it.
  assertEquals(fake.ccCallsFor("AWS::Lambda::Function").length, 1);
  assertEquals(
    (t.written("type-catalog")!.denied as Record<string, string>)[
      "AWS::Lambda::Function"
    ],
    "lambda:ListFunctions not allowed",
  );
});

Deno.test("an SCP denial is reported but retried in every region", async () => {
  const fake = account({
    "cc:*:ListResources": (i, s) => {
      if (i.TypeName === "AWS::Lambda::Function") {
        throw awsError(
          "AccessDeniedException",
          "User is not authorized to perform: lambda:ListFunctions with an explicit deny in a service control policy",
        );
      }
      return baseCc(i, s);
    },
  });
  const t = setup(fake, { args: { concurrency: 1 } });
  await t.run();
  assertEquals(fake.ccCallsFor("AWS::Lambda::Function").length, 2);
  assertEquals(t.written("type-catalog")!.denied, {});
  assertEquals((t.written("summary")!.deniedTypes as unknown[]).length, 1);
});

Deno.test("a cached denial is skipped and still reported", async () => {
  const fake = account();
  const t = setup(fake, {
    stored: {
      "type-catalog": {
        builtAt: new Date().toISOString(),
        builtIn: "us-east-2",
        types: TYPES,
        unlistable: {},
        denied: { "AWS::Lambda::Function": "lambda:ListFunctions not allowed" },
      },
    },
  });
  await t.run();
  assertEquals(fake.ccCallsFor("AWS::Lambda::Function").length, 0);
  assertEquals((t.written("summary")!.deniedTypes as unknown[]).length, 1);
});

Deno.test("a region where every type is denied is never complete", async () => {
  const fake = account({
    "cc:us-west-2:ListResources": () => {
      throw awsError(
        "AccessDeniedException",
        "not authorized to perform: x:List with an explicit deny in a service control policy",
      );
    },
  });
  const t = setup(fake);
  await t.run();
  const s = t.written("summary")!;
  assertEquals(regionOf(s, "us-west-2").complete, false);
  assert(!t.scan().covered.some((c) => c.region === "us-west-2"));
  assertEquals(s.complete, false);
});

Deno.test("services never set up count as empty, not as errors", async () => {
  const fake = account({
    "cc:*:ListResources": (i, s) => {
      if (i.TypeName === "AWS::Lambda::Function") {
        throw awsError(
          "InvalidRequestException",
          "Handler returned status FAILED: Invalid request provided: Your account has not subscribed to this service yet",
        );
      }
      return baseCc(i, s);
    },
  });
  const t = setup(fake);
  await t.run();
  const s = t.written("summary")!;
  assertEquals(s.complete, true);
  assertEquals(regionOf(s, "us-east-1").typeErrors, 0);
});

Deno.test("AWS-owned resources are left out unless asked for", async () => {
  const handlers = {
    "cc:*:ListResources": (i: Input, s?: AbortSignal) => {
      if (i.TypeName === "AWS::KMS::Alias") {
        return {
          ResourceDescriptions: [
            { Identifier: "alias/aws/ssm", Properties: "{}" },
            { Identifier: "alias/app", Properties: "{}" },
          ],
        };
      }
      if (i.TypeName === "AWS::IAM::Role") {
        return {
          ResourceDescriptions: [{
            Identifier: "arn:aws:iam::aws:policy/ReadOnlyAccess",
            Properties: "{}",
          }],
        };
      }
      return baseCc(i, s);
    },
    "cfn:us-east-2:ListTypes": (i: Input) => ({
      TypeSummaries:
        (i.ProvisioningType === "FULLY_MUTABLE"
          ? [...TYPES, "AWS::KMS::Alias"]
          : []).map((TypeName) => ({ TypeName })),
    }),
  };
  const t = setup(account(handlers), { args: { onlyRegions: ["us-east-1"] } });
  await t.run();
  const keys = t.scan().rows.map((r) => r.resourceKey);
  assert(
    keys.includes(
      `cloudcontrol:${ACCOUNT}:us-east-1:AWS::KMS::Alias:alias/app`,
    ),
  );
  assert(!keys.some((k) => k.includes("alias/aws/")));
  assert(!keys.some((k) => k.includes(":aws:policy/")));
  const e1 = regionOf(t.written("summary")!, "us-east-1");
  assertEquals(e1.awsManagedSkipped, 1);

  const all = setup(account(handlers), {
    args: { onlyRegions: ["us-east-1"], includeAwsManaged: true },
  });
  await all.run();
  assert(all.scan().rows.some((r) => r.resourceKey.includes("alias/aws/ssm")));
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

const covers = (t: { scan: () => ScanWrite }, region: string, type?: string) =>
  t.scan().covered.some((c) =>
    c.region === region && (!type || !c.types || c.types.includes(type))
  );

Deno.test("a denied type is never covered, so its stored rows stay", async () => {
  for (const reason of ["identity", "scp"]) {
    const fake = account({
      "cc:*:ListResources": (i, s) => {
        if (i.TypeName === "AWS::Lambda::Function") {
          throw reason === "identity"
            ? identityDenial("lambda:ListFunctions")
            : awsError(
              "AccessDeniedException",
              "not authorized to perform: lambda:ListFunctions with an explicit deny in a service control policy",
            );
        }
        return baseCc(i, s);
      },
    });
    const t = setup(fake);
    await t.run();
    for (const r of ["us-east-1", "us-west-2"]) {
      assert(covers(t, r, "AWS::EC2::VPC"), r);
      assert(!covers(t, r, "AWS::Lambda::Function"), `${reason} ${r}`);
    }
  }
});

Deno.test("when every account-wide type is denied, no global row is touched", async () => {
  const fake = account({
    "cc:*:ListResources": (i, s) => {
      if (globalRegionOf(i.TypeName as string)) {
        throw identityDenial("iam:ListRoles");
      }
      return baseCc(i, s);
    },
  });
  const t = setup(fake);
  await t.run();
  const s = t.written("summary")!;
  assertEquals(regionOf(s, "global").complete, false);
  assert(!covers(t, "global"));
});

Deno.test("an unlistable type is never covered", async () => {
  const t = setup(account());
  await t.run();
  assert(!covers(t, "us-east-1", "AWS::EC2::Route"));
});

Deno.test("a network failure is not taken as proof a service is absent", async () => {
  const fake = account({
    "cc:us-east-1:ListResources": (i, s) => {
      if (i.TypeName === "AWS::Lambda::Function") {
        throw awsError(
          "GeneralServiceException",
          "Unable to execute HTTP request: Connect to lambda.us-east-1.amazonaws.com:443 failed: connect timed out",
        );
      }
      return baseCc(i, s);
    },
  });
  const t = setup(fake);
  await t.run();
  assert(!covers(t, "us-east-1", "AWS::Lambda::Function"));
  assert(covers(t, "us-west-2", "AWS::Lambda::Function"));
});

Deno.test("a server error is an error, not a type that needs a parent", async () => {
  const fake = account({
    "cc:us-west-2:ListResources": (i, s) => {
      if (i.TypeName === "AWS::Lambda::Function") {
        throw awsError(
          "GeneralServiceException",
          "Handler returned status FAILED: Authentication is required (Service: Lambda, Status Code: 500, Request ID: x)",
        );
      }
      return baseCc(i, s);
    },
  });
  const t = setup(fake);
  await t.run();
  const s = t.written("summary")!;
  assertEquals(regionOf(s, "us-west-2").typeErrors, 1);
  const unlistable = t.written("type-catalog")!.unlistable as Record<
    string,
    string
  >;
  assertEquals(unlistable["AWS::Lambda::Function"], undefined);
  assert(!covers(t, "us-west-2", "AWS::Lambda::Function"));
});

Deno.test("an index that isn't ACTIVE is not used", async () => {
  const fake = account({
    "re:us-east-2:GetIndex": () => ({ State: "UPDATING", Type: "LOCAL" }),
  });
  const t = setup(fake);
  await t.run();
  const s = t.written("summary")!;
  assertEquals(s.resourceExplorerRegions, []);
  assertStringIncludes(
    regionOf(s, "us-east-2").fallbackReason as string,
    "index is UPDATING",
  );
  assertEquals(fake.callsTo("re", "ListResources").length, 0);
});

Deno.test("an aggregator serves only the regions that replicate to it", async () => {
  const fake = account({
    "re:us-east-2:ListIndexes": () => ({
      Indexes: [
        { Region: "us-east-1", Type: "AGGREGATOR" },
        { Region: "us-east-2", Type: "LOCAL" },
      ],
    }),
    "re:us-east-1:GetIndex": () => ({
      State: "ACTIVE",
      Type: "AGGREGATOR",
      ReplicatingFrom: [],
    }),
    "re:us-east-1:GetDefaultView": () => ({ ViewArn: VIEW_E1 }),
    "re:us-east-1:ListResources": () => ({
      Resources: [{
        Arn: `arn:aws:sqs:us-east-1:${ACCOUNT}:jobs`,
        Region: "us-east-1",
        ResourceType: "sqs:queue",
      }],
    }),
  });
  const t = setup(fake);
  await t.run();
  const s = t.written("summary")!;
  // us-east-2's own index serves it; the aggregator only itself.
  assertEquals(s.resourceExplorerRegions, ["us-east-1", "us-east-2"]);
  assertEquals(fake.callsTo("re", "ListResources", "us-east-2").length, 1);
});

Deno.test("an empty Resource Explorer listing covers nothing", async () => {
  const fake = account({
    "re:us-east-2:ListResources": () => ({ Resources: [] }),
  });
  const t = setup(fake);
  await t.run();
  const s = t.written("summary")!;
  assertEquals(regionOf(s, "us-east-2").complete, false);
  assert(!covers(t, "us-east-2"));
});

Deno.test("an organization-wide view is not used, and other accounts' rows never stored", async () => {
  const fake = account({
    "re:*:GetView": (i) => ({
      View: {
        ViewArn: i.ViewArn,
        Filters: { FilterString: "" },
        Scope: "arn:aws:organizations::999988887777:organization/o-abc",
      },
    }),
  });
  const t = setup(fake);
  await t.run();
  const s = t.written("summary")!;
  assertEquals(s.resourceExplorerRegions, []);
  assertStringIncludes(
    regionOf(s, "us-east-2").fallbackReason as string,
    "more than this account",
  );
  assertEquals(
    rowFromExplorer(
      {
        Arn: "arn:aws:sqs:us-east-1:444455556666:q",
        Region: "us-east-1",
        OwningAccountId: "444455556666",
      },
      ACCOUNT,
      null,
    ),
    null,
  );
});

Deno.test("S3 buckets come only from the global sweep", async () => {
  const fake = account({
    "re:us-east-2:ListResources": () => ({
      Resources: [
        ...explorerResources().Resources,
        {
          Arn: "arn:aws:s3:::example-bucket",
          Region: "us-east-2",
          ResourceType: "s3:bucket",
          Service: "s3",
        },
      ],
    }),
  });
  const t = setup(fake);
  await t.run();
  const buckets = t.scan().rows.filter((r) => r.service === "s3");
  assertEquals(buckets.map((r) => r.region), ["global"]);
});

Deno.test("onlyTypes sweeps every region instead of using Resource Explorer", async () => {
  const fake = account();
  const t = setup(fake, { args: { onlyTypes: ["AWS::EC2::"] } });
  await t.run();
  const s = t.written("summary")!;
  assertEquals(s.resourceExplorerRegions, []);
  assertEquals(fake.callsTo("re", "ListResources").length, 0);
  assertEquals(regionOf(s, "us-east-2").fallbackReason, "onlyTypes set");
  for (const c of t.scan().covered) {
    assertEquals(c.types, ["AWS::EC2::VPC"]);
  }
});

Deno.test("a bad database URL fails before any AWS call", async () => {
  const fake = account();
  const t = setup(fake, {
    globalArgs: { databaseUrl: "postgres://inv:S3cret@localhost:5x432/db" },
  });
  // The fake store would hide the real one, so pass none.
  const error = await assertRejects(
    () =>
      behavior.methods.scan.execute(
        { _clients: fake } as never,
        t.context as never,
      ),
    Error,
  );
  assertStringIncludes(error.message, "databaseUrl");
  assert(!error.message.includes("S3cret"));
  assertEquals(fake.calls.length, 0);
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

  // Another resource's ARN (the role it uses) is never the key.
  const usesRole = rowFromCloudControl(
    "AWS::Config::ConfigurationRecorder",
    "us-east-1",
    "default",
    { RoleARN: `arn:aws:iam::${ACCOUNT}:role/config` },
    ACCOUNT,
    null,
  );
  assertEquals(usesRole.arn, null);
  assertEquals(
    usesRole.resourceKey,
    `cloudcontrol:${ACCOUNT}:us-east-1:AWS::Config::ConfigurationRecorder:default`,
  );
  const ownArnProp = rowFromCloudControl(
    "AWS::Lambda::Function",
    "us-east-1",
    "fn",
    {
      Role: `arn:aws:iam::${ACCOUNT}:role/fn`,
      FunctionArn: `arn:aws:lambda:us-east-1:${ACCOUNT}:function:fn`,
    },
    ACCOUNT,
    null,
  );
  assertEquals(
    ownArnProp.arn,
    `arn:aws:lambda:us-east-1:${ACCOUNT}:function:fn`,
  );

  // A resource owned elsewhere gets a key naming this account too, so two
  // accounts' scans don't take the row from each other.
  const managed = rowFromCloudControl(
    "AWS::IAM::ManagedPolicy",
    "global",
    "arn:aws:iam::aws:policy/ReadOnlyAccess",
    {},
    ACCOUNT,
    null,
  );
  assertEquals(
    managed.resourceKey,
    `${ACCOUNT}|arn:aws:iam::aws:policy/ReadOnlyAccess`,
  );
  assertEquals(managed.arn, "arn:aws:iam::aws:policy/ReadOnlyAccess");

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

Deno.test("awsProvided recognises AWS's resources and leaves the account's", () => {
  const row = (type: string, identifier: string, properties = {}) =>
    rowFromCloudControl(
      type,
      "af-south-1",
      identifier,
      properties,
      ACCOUNT,
      null,
    );
  const cases: [ReturnType<typeof row>, boolean][] = [
    [
      row("AWS::IAM::ManagedPolicy", "arn:aws:iam::aws:policy/ReadOnlyAccess"),
      true,
    ],
    [
      row("AWS::IAM::ManagedPolicy", `arn:aws:iam::${ACCOUNT}:policy/mine`),
      false,
    ],
    [
      row("AWS::EC2::PrefixList", "pl-1", {
        Arn: "arn:aws:ec2:af-south-1:aws:prefix-list/pl-1",
      }),
      true,
    ],
    [
      row(
        "AWS::SSM::PatchBaseline",
        "arn:aws:ssm:af-south-1:999988887777:patchbaseline/pb-1",
      ),
      true,
    ],
    [
      row(
        "AWS::CloudFormation::PublicTypeVersion",
        "arn:aws:cloudformation:af-south-1::type/resource/x/Y/1.0.0",
      ),
      true,
    ],
    [row("AWS::S3::Bucket", "bucket", { Arn: "arn:aws:s3:::bucket" }), false],
    [
      row("AWS::Organizations::Organization", "o-1", {
        Arn: "arn:aws:organizations::999988887777:organization/o-1",
      }),
      false,
    ],
    [
      row("AWS::CodeDeploy::DeploymentConfig", "CodeDeployDefault.AllAtOnce"),
      true,
    ],
    [row("AWS::CodeDeploy::DeploymentConfig", "Mine.AllAtOnce"), false],
    [row("AWS::ElastiCache::ParameterGroup", "default.redis7"), true],
    [row("AWS::ECS::CapacityProvider", "FARGATE_SPOT"), true],
    [row("AWS::ECS::CapacityProvider", "my-asg-provider"), false],
    [row("AWS::EC2::VPC", "vpc-1"), false],
    [row("AWS::SSM::Document", "AWS-RunShellScript"), true],
    [row("AWS::SSM::Document", "AmazonCloudWatch-ManageAgent"), true],
    [row("AWS::SSM::Document", "deploy-app"), false],
    [row("AWS::CodePipeline::CustomActionType", "Source|S3|1"), true],
    [row("AWS::CodePipeline::CustomActionType", "Build|MyJenkins|1"), false],
    [row("AWS::Athena::WorkGroup", "primary"), false],
    [row("AWS::GameLift::Location", "us-east-1-mia-2"), true],
    [row("AWS::GameLift::Location", "custom-office"), false],
    [row("AWS::IoT::DomainConfiguration", "iot:Data-ATS"), true],
    [row("AWS::SecurityAgent::SecurityRequirementPack", "srp-am-base"), true],
  ];
  for (const [r, expected] of cases) {
    assertEquals(awsProvided(r, ACCOUNT) !== null, expected, r.resourceKey);
  }
});

Deno.test("classifyListError sorts the errors real accounts return", () => {
  const cases: [string, string, string | null][] = [
    [
      "InvalidRequestException",
      "Missing or invalid ResourceModel property in AWS::EC2::Route list handler request input. Required property:  (#: required key [RouteTableId] not found)",
      "unlistable",
    ],
    [
      "GeneralServiceException",
      "Handler returned status FAILED: Unable to marshall request to JSON: Parameter 'apiId' must not be null",
      "unlistable",
    ],
    [
      "InvalidRequestException",
      "Handler returned status FAILED: 1 validation error detected: Value null at 'serviceNamespace' failed to satisfy constraint",
      "unlistable",
    ],
    [
      "InvalidRequestException",
      "Handler returned status FAILED: AutoScalingGroupName is required to list LifecycleHooks.",
      "unlistable",
    ],
    [
      "GeneralServiceException",
      "Handler returned status FAILED: AcceleratorArn is required argument",
      "unlistable",
    ],
    [
      "InvalidRequestException",
      "Error executing request, Exception : Job Queue must be provided.",
      "unlistable",
    ],
    [
      "InvalidRequestException",
      "Invalid request provided: Your account has not subscribed to this service yet",
      "absent",
    ],
    [
      "AccessDeniedException",
      "Please complete AWS Audit Manager setup from home page to enable this action in this account.",
      "absent",
    ],
    [
      "ResourceNotFoundException",
      "Handler returned status FAILED: The subscription does not exist. (Service: Shield)",
      "absent",
    ],
    [
      "GeneralServiceException",
      "Failed to list Cost Categories: Linked account doesn't have access to cost category.",
      "absent",
    ],
    [
      "AccessDeniedException",
      `User: arn:aws:iam::${ACCOUNT}:user/ro is not authorized to perform: b2bi:ListProfiles because no identity-based policy allows the b2bi:ListProfiles action`,
      "denied",
    ],
    [
      "GeneralServiceException",
      `User: arn:aws:iam::${ACCOUNT}:user/ro is not authorized to perform: b2bi:ListTransformers because no identity-based policy allows the b2bi:ListTransformers action`,
      "denied",
    ],
    [
      "AccessDeniedException",
      "You don't have permissions to access this resource. (Service: Organizations)",
      "denied",
    ],
    [
      "TypeNotFoundException",
      "The type 'AWS::Foo::Bar' cannot be found.",
      "absent",
    ],
    [
      "InvalidRequestException",
      'Handler returned status FAILED: Account not initialized Response body: {"__type":"com.amazon.drs#UninitializedAccountException"}',
      "absent",
    ],
    [
      "GeneralServiceException",
      "No default admin could be found for account in Region af-south-1",
      "absent",
    ],
    [
      "InvalidRequestException",
      "The request is rejected because no detector was found for your account.",
      "absent",
    ],
    [
      "GeneralServiceException",
      "Lightsail is setting up this region for your account, please try again later.",
      "absent",
    ],
    [
      "HandlerInternalFailureException",
      "Received an UnknownHostException when attempting to interact with a service.",
      "absent",
    ],
    [
      "InvalidRequestException",
      "List operation is not supported for AWS::S3::MultiRegionAccessPointPolicy.",
      "unlistable",
    ],
    [
      "GeneralServiceException",
      "The LoadBalancer undefined does not exist",
      "unlistable",
    ],
    [
      "GeneralServiceException",
      "Handler returned status FAILED: Unauthorized (Service: ObservabilityAdmin, Status Code: 401)",
      "denied",
    ],
    [
      "GeneralServiceException",
      "Handler returned status FAILED: The security token included in the request is invalid (Service: Glue)",
      "denied",
    ],
    [
      "GeneralServiceException",
      "Error occurred during operation 'ListPolicyGrants'.",
      null,
    ],
    [
      "ResourceNotFoundException",
      "The request failed because Security Lake isn't enabled in this Region.",
      "absent",
    ],
    [
      "GeneralServiceException",
      "This region is not supported. (Service: GameLift)",
      "absent",
    ],
    [
      "HandlerInternalFailureException",
      "Unable to execute HTTP request: Connect to inspector.af-south-1.amazonaws.com:443 failed",
      "absent",
    ],
    [
      "InvalidRequestException",
      "Invalid request provided: Missing ServiceNetworkIdentifier",
      "unlistable",
    ],
    [
      "GeneralServiceException",
      "Handler returned status FAILED: Invoking account is not enabled. (Service: Inspector2)",
      "absent",
    ],
    [
      "GeneralServiceException",
      "Handler returned status FAILED: Not authorized to make this request. (Service: Athena)",
      "denied",
    ],
    ["ThrottlingException", "Rate exceeded", null],
    ["HandlerInternalFailureException", "Internal failure", null],
    [
      "GeneralServiceException",
      "Handler returned status FAILED: Authentication is required (Service: Lambda, Status Code: 500, Request ID: x)",
      null,
    ],
    ["InternalFailure", "An internal error occurred: Missing value", null],
  ];
  for (const [name, message, expected] of cases) {
    assertEquals(
      classifyListError(awsError(name, message))?.kind ?? null,
      expected,
      message,
    );
  }
  // Absence is only certain when the error says so.
  const sure = classifyListError(
    awsError("InvalidRequestException", "Your account is not subscribed"),
  );
  assertEquals(sure, { kind: "absent", confirmed: true });
  for (
    const message of [
      "Unable to execute HTTP request: Connect to x.amazonaws.com:443 failed",
      "java.net.UnknownHostException: x.me-south-1.amazonaws.com",
      "Key 'abc' isn't enabled",
    ]
  ) {
    assertEquals(
      classifyListError(awsError("GeneralServiceException", message)),
      { kind: "absent", confirmed: false },
      message,
    );
  }
  const d = classifyListError(awsError("AccessDeniedException", cases[10][1]));
  assertEquals(d, {
    kind: "denied",
    reason: "b2bi:ListProfiles not allowed",
    identityPolicy: true,
  });
});

Deno.test("a handler that rejects the page size is listed with its own default", async () => {
  const fake = account({
    "cc:*:ListResources": (i, s) => {
      if (i.TypeName === "AWS::Lambda::Function" && i.MaxResults === 100) {
        throw awsError(
          "InvalidRequestException",
          "1 validation error detected: Value '100' at 'maxResults' failed to satisfy constraint: Member must have value less than or equal to 25",
        );
      }
      return baseCc(i, s);
    },
  });
  const t = setup(fake, { args: { onlyRegions: ["us-east-1"] } });
  await t.run();
  const calls = fake.ccCallsFor("AWS::Lambda::Function");
  assertEquals(calls.map((c) => c.input.MaxResults), [100, undefined]);
  assertEquals(regionOf(t.written("summary")!, "us-east-1").typeErrors, 0);
});

Deno.test("throttled types get one more, unhurried try at the end", async () => {
  let throttle = true;
  const fake = account({
    "cc:*:ListResources": (i, s) => {
      if (i.TypeName === "AWS::Lambda::Function" && throttle) {
        throttle = false;
        throw awsError("ThrottlingException", "Rate exceeded");
      }
      return baseCc(i, s);
    },
  });
  const t = setup(fake, { args: { onlyRegions: ["us-east-1"] } });
  await t.run();
  assertEquals(fake.ccCallsFor("AWS::Lambda::Function").length, 2);
  assertEquals(regionOf(t.written("summary")!, "us-east-1").typeErrors, 0);
});

Deno.test("a type throttled twice is an error", async () => {
  const fake = account({
    "cc:*:ListResources": (i, s) => {
      if (i.TypeName === "AWS::Lambda::Function") {
        throw awsError("ThrottlingException", "Rate exceeded");
      }
      return baseCc(i, s);
    },
  });
  const t = setup(fake, { args: { onlyRegions: ["us-east-1"] } });
  await t.run();
  assertEquals(fake.ccCallsFor("AWS::Lambda::Function").length, 2);
  assertEquals(regionOf(t.written("summary")!, "us-east-1").typeErrors, 1);
});

Deno.test("known parent-needing types are never called", async () => {
  const fake = account({
    "cfn:us-east-2:ListTypes": (i) => ({
      TypeSummaries: (i.ProvisioningType === "FULLY_MUTABLE"
        ? [...TYPES, "AWS::DataZone::PolicyGrant"]
        : []).map((TypeName) => ({ TypeName })),
    }),
  });
  const t = setup(fake);
  await t.run();
  assertEquals(fake.ccCallsFor("AWS::DataZone::PolicyGrant").length, 0);
  assert(
    Object.values(
      t.written("type-catalog")!.unlistable as Record<string, Input>,
    ).some((types) => "AWS::DataZone::PolicyGrant" in types),
  );
});

Deno.test("output files: a scan writes JSON and CSV with no database, and builds on the last one", async () => {
  const contents = new Map<string, Uint8Array>();
  const context = (overrides: Record<string, unknown> = {}) => {
    const test = createModelTestContext({
      globalArgs: { homeRegion: "us-east-2", label: "test", output: "files" },
      methodName: "scan",
    });
    Object.assign(test.context, {
      modelId: "m1",
      createFileWriter: (_spec: string, name: string) => ({
        writeText: (text: string) => {
          contents.set(name, new TextEncoder().encode(text));
          return Promise.resolve({ name });
        },
      }),
      dataRepository: {
        getContent: (_t: unknown, _id: string, name: string) =>
          Promise.resolve(contents.get(name) ?? null),
        findByName: (_t: unknown, _id: string, name: string) =>
          Promise.resolve(contents.has(name) ? { name } : null),
      },
      ...overrides,
    });
    return test;
  };
  const scan = (c: ReturnType<typeof context>) =>
    behavior.methods.scan.execute(
      { mode: "auto", _clients: account() } as never,
      c.context as never,
    );
  const first = context();
  const { dataHandles } = await scan(first);
  const names = dataHandles.map((h) => h.name);
  assert(names.includes("inventory") && names.includes("inventory-csv"));
  const summary = first.getWrittenResources().find((r) => r.name === "summary")!
    .data as Record<string, unknown>;
  assertEquals(summary.output, "files");
  assertEquals(summary.databaseSchema, null);
  assertEquals(summary.inserted, summary.resources);
  const json = JSON.parse(new TextDecoder().decode(contents.get("inventory")));
  assertEquals(json.resources.length, summary.resources);

  const second = context();
  await scan(second);
  const again = second.getWrittenResources().find((r) => r.name === "summary")!
    .data as Record<string, unknown>;
  assertEquals([again.inserted, again.removed], [0, 0]);
  assertEquals(again.updated, summary.resources);

  // Listed, but its content is gone: not a first scan.
  const before = contents.get("inventory-csv");
  const lost = context({
    dataRepository: {
      getContent: () => Promise.resolve(null),
      findByName: () => Promise.resolve({ name: "inventory" }),
    },
  });
  await assertRejects(() => scan(lost), Error, "its content is missing");
  assertEquals(contents.get("inventory-csv"), before);

  const old = context({ createFileWriter: undefined });
  await assertRejects(() => scan(old), Error, "output files needs");
});

Deno.test("output postgres without a databaseUrl fails before reading AWS", async () => {
  const fake = account();
  const test = createModelTestContext({
    globalArgs: { homeRegion: "us-east-2" },
    methodName: "scan",
  });
  await assertRejects(
    () =>
      behavior.methods.scan.execute(
        { mode: "auto", _clients: fake } as never,
        test.context as never,
      ),
    Error,
    "databaseUrl is required",
  );
  assertEquals(fake.calls, []);
});

Deno.test("upgrading keeps an existing definition as it is, on Postgres", () => {
  const old = {
    homeRegion: "us-east-2",
    databaseUrl: "postgres://unused",
    databaseSchema: "aws_inventory",
  };
  const upgraded = behavior.upgrades.reduce<Record<string, unknown>>(
    (args, u) => u.upgradeAttributes(args),
    old,
  );
  assertEquals(upgraded, old);
  assertEquals(behavior.globalArguments.parse(upgraded).output, "postgres");
  assertEquals(behavior.upgrades.at(-1)!.toVersion, behavior.version);
});

/** An account whose catalog is `types`, with Cloud Control answered by `cc`. */
function accountWith(types: string[], cc: Handler): FakeAws {
  return account({
    "cfn:us-east-2:ListTypes": (i) => ({
      TypeSummaries: (i.ProvisioningType === "FULLY_MUTABLE" ? types : [])
        .map((TypeName) => ({ TypeName })),
    }),
    "cc:*:ListResources": cc,
  });
}

const described = (Identifier: string, properties: Input = {}) => ({
  Identifier,
  Properties: JSON.stringify(properties),
});

Deno.test("the type whose listing reads secret values is never listed", async () => {
  const attachment = "AWS::SecretsManager::SecretTargetAttachment";
  const secret = "AWS::SecretsManager::Secret";
  const arn = `arn:aws:secretsmanager:us-east-2:${ACCOUNT}:secret:db-AbCdEf`;
  for (
    const onlyTypes of [undefined, ["AWS::SecretsManager::"], [attachment]]
  ) {
    const fake = accountWith(
      [secret, attachment, "AWS::EC2::VPC"],
      (i) => ({
        ResourceDescriptions: i.TypeName === secret
          ? [described(arn, { Id: arn })]
          : [described("x")],
      }),
    );
    const t = setup(fake, { args: { mode: "cloud-control", onlyTypes } });
    // Asking for nothing else leaves nothing read, which is an error.
    if (onlyTypes?.[0] === attachment) await assertRejects(() => t.run());
    else {
      await t.run();
      assertEquals(t.row(arn)?.resourceType, secret);
    }
    assertEquals(fake.ccCallsFor(attachment), []);
  }
});

Deno.test("onlyTypes entries are full names, or prefixes ending in :: or *", () => {
  assert(selectsType("AWS::EC2::VPC", "AWS::EC2::VPC"));
  assert(!selectsType("AWS::EC2::VPC", "AWS::EC2::VPCEndpoint"));
  assert(!selectsType("AWS::EC2", "AWS::EC2::VPC"));
  assert(selectsType("AWS::EC2::", "AWS::EC2::VPC"));
  assert(selectsType(" AWS::EC2::VPC* ", "AWS::EC2::VPCEndpoint"));
});

Deno.test("onlyTypes that match nothing fail clearly, before any listing", async () => {
  const fake = account();
  const t = setup(fake, { args: { onlyTypes: ["AWS::EC2"] } });
  await assertRejects(
    () => t.run(),
    Error,
    "onlyTypes matches no resource type",
  );
  assertEquals(fake.callsTo("cc", "ListResources"), []);
  assertEquals(t.store.writes, []);
});

const CLUSTER = "AWS::EKS::Cluster";
const NODEGROUP = "AWS::EKS::Nodegroup";

Deno.test("child types are listed for every parent, even if learned as unlistable", async () => {
  const fake = accountWith([CLUSTER, NODEGROUP], (i) => {
    if (i.TypeName === CLUSTER) {
      return { ResourceDescriptions: [described("a"), described("b")] };
    }
    const { ClusterName } = JSON.parse(i.ResourceModel as string);
    return { ResourceDescriptions: [described(`${ClusterName}/workers`)] };
  });
  const t = setup(fake, {
    args: { onlyTypes: [NODEGROUP], onlyRegions: ["us-east-2"] },
    stored: {
      "type-catalog": {
        builtAt: new Date().toISOString(),
        builtIn: "us-east-2",
        types: [CLUSTER, NODEGROUP],
        unlistable: { [NODEGROUP]: "list needs a parent resource" },
        denied: {},
      },
    },
  });
  await t.run();
  // The clusters were only read to find the node groups.
  assertEquals(t.scan().rows.map((r) => r.identifier).sort(), [
    "a/workers",
    "b/workers",
  ]);
  assertEquals(t.scan().rows[0].properties?.ClusterName, "a");
  assertEquals(t.scan().covered[0].types, [NODEGROUP]);
});

Deno.test("children are not covered unless every parent's were read", async () => {
  for (
    const [failing, error] of [
      [CLUSTER, awsError("InternalFailure", "try later")],
      [NODEGROUP, awsError("InternalFailure", "try later")],
      [NODEGROUP, awsError("TypeNotFoundException", "gone")],
    ] as const
  ) {
    const fake = accountWith([CLUSTER, NODEGROUP, "AWS::EC2::VPC"], (i) => {
      if (i.TypeName === "AWS::EC2::VPC") {
        return { ResourceDescriptions: [described("vpc-1")] };
      }
      const second = i.TypeName === CLUSTER ||
        (i.ResourceModel as string).includes('"b"');
      if (i.TypeName === failing && second) throw error;
      return i.TypeName === CLUSTER
        ? { ResourceDescriptions: [described("a"), described("b")] }
        : { ResourceDescriptions: [described("a/workers")] };
    });
    const t = setup(fake, {
      args: { onlyTypes: ["AWS::EC2::VPC", NODEGROUP], includeGlobal: false },
    });
    await t.run();
    for (const c of t.scan().covered) assertEquals(c.types, ["AWS::EC2::VPC"]);
    assertEquals(t.scan().complete, false);
  }
});

Deno.test("types identified by another resource's ARN don't take its row", () => {
  const role = `arn:aws:iam::${ACCOUNT}:role/admin|a`;
  const secret = `arn:aws:secretsmanager:us-east-2:${ACCOUNT}:secret:db`;
  for (
    const [type, id] of [
      ["AWS::EKS::AccessEntry", role],
      ["AWS::SecretsManager::RotationSchedule", secret],
      ["AWS::SecretsManager::ResourcePolicy", secret],
    ]
  ) {
    const row = rowFromCloudControl(type, "us-east-2", id, {}, ACCOUNT, null);
    assertEquals(row.arn, null);
    assertStringIncludes(row.resourceKey, `${type}:${id}`);
  }
});

Deno.test("secret values are redacted, names and references kept", () => {
  const ref = `arn:aws:secretsmanager:us-east-2:${ACCOUNT}:secret:db`;
  assertEquals(
    redactProperties("AWS::ECS::TaskDefinition", {
      Family: "app",
      ContainerDefinitions: [{
        Image: "app:1",
        Environment: [
          { Name: "SEED", Value: "hunter2" },
          { Name: "TOPIC", Value: ref },
        ],
        Secrets: [{ Name: "DB", ValueFrom: ref }],
      }],
    }),
    {
      Family: "app",
      ContainerDefinitions: [{
        Image: "app:1",
        Environment: [
          { Name: "SEED", Value: REDACTED },
          { Name: "TOPIC", Value: ref },
        ],
        Secrets: [{ Name: "DB", ValueFrom: ref }],
      }],
    },
  );
  assertEquals(
    redactProperties("AWS::Lambda::Function", {
      Environment: { Variables: { TOKEN: "hunter2", EMPTY: "" } },
    }),
    { Environment: { Variables: { TOKEN: REDACTED, EMPTY: "" } } },
  );
  // CodeBuild's Environment describes the build machine; only its variables
  // hold values, and only PLAINTEXT ones the value itself.
  assertEquals(
    redactProperties("AWS::CodeBuild::Project", {
      Environment: {
        Image: "standard:7.0",
        EnvironmentVariables: [
          { Name: "A", Type: "PLAINTEXT", Value: "hunter2" },
          { Name: "B", Type: "PARAMETER_STORE", Value: "/app/b" },
        ],
      },
    }),
    {
      Environment: {
        Image: "standard:7.0",
        EnvironmentVariables: [
          { Name: "A", Type: "PLAINTEXT", Value: REDACTED },
          { Name: "B", Type: "PARAMETER_STORE", Value: "/app/b" },
        ],
      },
    },
  );
  assertEquals(
    redactProperties("AWS::SageMaker::Model", {
      PrimaryContainer: { Environment: { KEY: "hunter2" } },
    }),
    { PrimaryContainer: { Environment: { KEY: REDACTED } } },
  );
  assertEquals(
    redactProperties("AWS::EC2::LaunchTemplate", {
      LaunchTemplateData: { UserData: "aHVudGVyMg==", KeyName: "ops" },
    }),
    { LaunchTemplateData: { UserData: REDACTED, KeyName: "ops" } },
  );
  assertEquals(
    redactProperties("AWS::RDS::DBInstance", {
      MasterUserPassword: "hunter2",
      ManageMasterUserPassword: true,
      MasterUserSecret: { SecretArn: ref },
    }),
    {
      MasterUserPassword: REDACTED,
      ManageMasterUserPassword: true,
      MasterUserSecret: { SecretArn: ref },
    },
  );
  assertEquals(
    redactProperties("AWS::ElasticBeanstalk::Environment", {
      OptionSettings: [{
        Namespace: "aws:elasticbeanstalk:application:environment",
        OptionName: "KEY",
        Value: "hunter2",
      }],
    }),
    {
      OptionSettings: [{
        Namespace: "aws:elasticbeanstalk:application:environment",
        OptionName: "KEY",
        Value: REDACTED,
      }],
    },
  );
  assertEquals(
    redactProperties("AWS::SSM::Parameter", { Name: "/a", Value: "hunter2" }),
    { Name: "/a", Value: REDACTED },
  );
});

Deno.test("a scan stores redacted properties", async () => {
  const fake = accountWith(["AWS::Lambda::Function"], () => ({
    ResourceDescriptions: [
      described("fn", { Environment: { Variables: { TOKEN: "hunter2" } } }),
    ],
  }));
  const t = setup(fake, { args: { mode: "cloud-control" } });
  await t.run();
  assert(!JSON.stringify(t.scan()).includes("hunter2"));
});

/** Run `usage` in us-east-2 with these Cloud Control and CloudWatch answers. */
async function runUsage(
  cc: Record<string, unknown[]>,
  cw: Handler,
) {
  const fake = account({
    "cc:*:ListResources": (i) => ({
      ResourceDescriptions: cc[i.TypeName as string] ?? [],
    }),
    "cw:*:GetMetricData": cw,
  });
  const test = createModelTestContext({
    globalArgs: { homeRegion: "us-east-2", output: "files" },
    methodName: "usage",
  });
  await behavior.methods.usage.execute(
    { days: 3, onlyRegions: ["us-east-2"], _clients: fake } as never,
    test.context as never,
  );
  const usage = test.getWrittenResources()[0].data as {
    resources: Record<string, unknown>[];
    errors: Record<string, unknown>[];
  };
  return { fake, usage };
}

type Query = {
  Id: string;
  MetricStat: { Metric: { Namespace: string; Dimensions: Input[] } };
};

Deno.test("usage: levels are averaged, totals summed, and no data is not zero", async () => {
  const lb = (kind: string) =>
    `arn:aws:elasticloadbalancing:us-east-2:${ACCOUNT}:loadbalancer/${kind}/x/1`;
  const { fake, usage } = await runUsage({
    "AWS::EC2::Instance": [described("i-busy"), described("i-stopped")],
    "AWS::ElasticLoadBalancingV2::LoadBalancer": [
      described(lb("app")),
      described(lb("net")),
    ],
  }, (i) => ({
    MetricDataResults: (i.MetricDataQueries as Query[]).map((q) => {
      const id = q.MetricStat.Metric.Dimensions[0].Value;
      const Values = id === "i-stopped"
        ? []
        : q.Id.startsWith("maximum")
        ? [50, 90, 10]
        : [1, 2, 3];
      return { Id: q.Id, StatusCode: "Complete", Values };
    }),
  }));
  const by = (id: string) => usage.resources.find((r) => r.identifier === id)!;
  assertEquals(
    [by("i-busy").average, by("i-busy").peak, by("i-busy").total],
    [2, 90, null],
  );
  assertEquals(
    [by("i-stopped").daysWithData, by("i-stopped").average],
    [0, null],
  );
  assertEquals([by(lb("app")).total, by(lb("app")).unit], [6, "requests"]);
  assertEquals(by(lb("net")).metric, "AWS/NetworkELB/ProcessedBytes");
  const sent = fake.callsTo("cw", "GetMetricData").flatMap((c) =>
    c.input.MetricDataQueries as Query[]
  );
  assert(
    sent.some((q) => q.MetricStat.Metric.Dimensions[0].Value === "net/x/1"),
  );
  assertEquals(fake.created.length, fake.destroyed.length);
});

Deno.test("usage: pages are joined, and more than 500 queries are split", async () => {
  const { fake, usage } = await runUsage({
    "AWS::EC2::Instance": Array.from(
      { length: 251 },
      (_, n) => described(`i-${n}`),
    ),
  }, (i) => ({
    MetricDataResults: (i.MetricDataQueries as Query[]).map((q) => ({
      Id: q.Id,
      StatusCode: i.NextToken ? "Complete" : "PartialData",
      Values: [i.NextToken ? 3 : 1],
    })),
    NextToken: i.NextToken ? undefined : "more",
  }));
  assertEquals(fake.callsTo("cw", "GetMetricData").length, 4);
  assertEquals(usage.resources.length, 251);
  assert(usage.resources.every((r) => r.daysWithData === 2 && r.average === 2));
});

Deno.test("usage: data that is refused, partial or missing is an error, never an idle resource", async () => {
  for (
    const StatusCode of ["InternalError", "Forbidden", "PartialData", null]
  ) {
    const { usage } = await runUsage({
      "AWS::EC2::Instance": [described("i-1")],
      "AWS::EFS::FileSystem": [described("fs-1")],
    }, (i) => ({
      MetricDataResults: (i.MetricDataQueries as Query[]).flatMap((q) => {
        const ok = q.MetricStat.Metric.Namespace !== "AWS/EC2";
        if (!ok && StatusCode === null) return [];
        return [{
          Id: q.Id,
          StatusCode: ok ? "Complete" : StatusCode,
          Values: [],
        }];
      }),
    }));
    assertEquals(usage.resources.map((r) => r.identifier), ["fs-1"]);
    assertEquals(usage.errors.map((e) => e.type), ["AWS::EC2::Instance"]);
  }
});

Deno.test("usage: an unreachable service is an error; one confirmed absent is not", async () => {
  const run = (error: Error) => {
    const fake = account({
      "cc:*:ListResources": (i) => {
        if (i.TypeName === "AWS::RDS::DBInstance") throw error;
        return { ResourceDescriptions: [] };
      },
    });
    const test = createModelTestContext({
      globalArgs: { homeRegion: "us-east-2" },
      methodName: "usage",
    });
    return behavior.methods.usage.execute(
      { onlyRegions: ["us-east-2"], _clients: fake } as never,
      test.context as never,
    ).then(() =>
      (test.getWrittenResources()[0].data as { errors: { type: string }[] })
        .errors.map((e) => e.type)
    );
  };
  assertEquals(
    await run(awsError("GeneralServiceException", "UnknownHostException: rds")),
    ["AWS::RDS::DBInstance"],
  );
  assertEquals(await run(awsError("TypeNotFoundException", "no")), []);
});

Deno.test("usage: when nothing can be read it fails instead of saving nothing", async () => {
  await assertRejects(
    () =>
      runUsage({
        "AWS::EC2::Instance": [described("i-1")],
        "AWS::RDS::DBInstance": [described("db-1")],
        "AWS::EC2::NatGateway": [described("nat-1")],
        "AWS::ElasticLoadBalancingV2::LoadBalancer": [described("lb-1")],
        "AWS::EFS::FileSystem": [described("fs-1")],
      }, () => {
        throw awsError("AccessDenied", "no");
      }),
    Error,
    "Nothing could be read",
  );
});

Deno.test("usage: DocumentDB has its own namespace, and Neptune is left out", async () => {
  const { usage } = await runUsage({
    "AWS::RDS::DBInstance": [
      described("pg", { Engine: "postgres" }),
      described("doc", { Engine: "docdb" }),
      described("graph", { Engine: "neptune" }),
    ],
  }, (i) => ({
    MetricDataResults: (i.MetricDataQueries as Query[]).map((q) => ({
      Id: q.Id,
      StatusCode: "Complete",
      Values: [1],
    })),
  }));
  assertEquals(usage.resources.map((r) => [r.identifier, r.metric]), [
    ["doc", "AWS/DocDB/DatabaseConnections"],
    ["pg", "AWS/RDS/DatabaseConnections"],
  ]);
});

Deno.test("load balancer listeners are listed by load balancer ARN", async () => {
  const LB = "AWS::ElasticLoadBalancingV2::LoadBalancer";
  const LISTENER = "AWS::ElasticLoadBalancingV2::Listener";
  const fake = accountWith([LB, LISTENER], (i) => ({
    ResourceDescriptions: [
      described(i.TypeName === LB ? "lb-arn" : "listener-1"),
    ],
  }));
  await setup(fake, {
    args: { onlyTypes: [LISTENER], onlyRegions: ["us-east-2"] },
  }).run();
  assertEquals(
    fake.ccCallsFor(LISTENER).map((c) =>
      JSON.parse(c.input.ResourceModel as string)
    ),
    [{ LoadBalancerArn: "lb-arn" }],
  );
});

Deno.test("one cluster's failure keeps the others' children, and covers none", async () => {
  const ENTRY = "AWS::EKS::AccessEntry";
  const run = async (error: Error) => {
    const fake = accountWith([CLUSTER, ENTRY, "AWS::EC2::VPC"], (i) => {
      if (i.TypeName === "AWS::EC2::VPC") return { ResourceDescriptions: [] };
      if (i.TypeName === CLUSTER) {
        return { ResourceDescriptions: [described("a"), described("b")] };
      }
      if ((i.ResourceModel as string).includes('"a"')) throw error;
      return { ResourceDescriptions: [described("role|b")] };
    });
    const t = setup(fake, {
      args: {
        onlyTypes: [ENTRY, "AWS::EC2::VPC"],
        onlyRegions: ["us-east-2"],
      },
    });
    await t.run();
    assertEquals(t.scan().rows.map((r) => r.identifier), ["role|b"]);
    return {
      covered: t.scan().covered[0].types?.includes(ENTRY),
      errors: regionOf(t.written("summary")!, "us-east-2").typeErrors,
      unlistable: Object.values(
        t.written("type-catalog")!.unlistable as Record<string, Input>,
      ).find((types) => ENTRY in types),
    };
  };
  // A cluster without access entries has none; that is an answer.
  assertEquals(
    await run(awsError(
      "InvalidRequestException",
      "The cluster's authentication mode must be set to one of [API, API_AND_CONFIG_MAP] to perform this operation.",
    )),
    { covered: true, errors: 0, unlistable: undefined },
  );
  // "Needs input" from one parent must not stop the type everywhere.
  for (const message of ["try later", "Value null at 'clusterName'"]) {
    assertEquals(
      await run(awsError("GeneralServiceException", message)),
      { covered: false, errors: 1, unlistable: undefined },
    );
  }
});

Deno.test("listing secrets also retires the rows of the type no longer listed", async () => {
  const fake = accountWith(
    ["AWS::SecretsManager::Secret"],
    () => ({ ResourceDescriptions: [] }),
  );
  const t = setup(fake, { args: { mode: "cloud-control" } });
  await t.run();
  assertEquals(
    t.scan().covered.find((c) => c.region === "us-east-2")?.types?.sort(),
    [
      "AWS::SecretsManager::Secret",
      "AWS::SecretsManager::SecretTargetAttachment",
    ],
  );
});

Deno.test("secret values are found under every name AWS gives them", () => {
  const hidden: [string, Input][] = [
    ["AWS::Batch::JobDefinition", {
      EksProperties: {
        PodProperties: { Containers: [{ Env: [{ Name: "A", Value: "x" }] }] },
      },
    }],
    ["AWS::ECS::TaskDefinition", {
      LogConfiguration: { Options: { "splunk-token": "x" } },
    }],
    ["AWS::AppRunner::Service", {
      RuntimeEnvironmentVariables: [{ Name: "A", Value: "x" }],
    }],
    ["AWS::SageMaker::AppImageConfig", {
      ContainerEnvironmentVariables: [{ Key: "A", Value: "x" }],
    }],
    ["AWS::GameLift::ContainerGroupDefinition", {
      EnvironmentOverride: [{ Name: "A", Value: "x" }],
    }],
    ["AWS::CodePipeline::Pipeline", {
      Configuration: { EnvironmentVariables: '[{"name":"A","value":"x"}]' },
    }],
    ["AWS::ApiGateway::ApiKey", { Value: "x" }],
    ["AWS::CloudFront::Distribution", {
      OriginCustomHeaders: [{ HeaderName: "A", HeaderValue: "x" }],
    }],
    ["AWS::ImageBuilder::ImageRecipe", { UserDataOverride: "x" }],
    ["AWS::EC2::EC2Fleet", { LaunchTemplateSpecificationUserData: "x" }],
    ...[
      "--api-key",
      "AccessToken",
      "AuthKey",
      "auth_token",
      "client_secret",
      "ConnectionString",
      "Passphrase",
      "PreSharedKey",
      "PrivateKey",
      "Secret",
      "SecretAccessKey",
      "SecretString",
      "SecretToken",
    ].map((k): [string, Input] => ["AWS::Glue::Job", { Args: { [k]: "x" } }]),
  ];
  for (const [type, properties] of hidden) {
    const out = JSON.stringify(redactProperties(type, properties));
    assertStringIncludes(out, REDACTED, `${type} ${out}`);
    assert(!/"x"|\\"x/.test(out), `${type} ${out}`);
  }
});

Deno.test("harmless properties and pointers to secrets are kept", () => {
  const kept: [string, Input][] = [
    ["AWS::EC2::LaunchTemplate", {
      MetadataOptions: { HttpTokens: "required" },
      ClientToken: "abc",
      KeyName: "ops",
    }],
    ["AWS::Glue::Job", {
      Password: "{{resolve:secretsmanager:db}}",
      SecretKey: "",
      ApiKeyId: "k1",
      ApiKeySourceType: "HEADER",
      Environment: "production",
    }],
    ["AWS::IoTSiteWise::AssetModel", {
      Variables: [{ Name: "t", Value: { PropertyId: "p-1" } }],
    }],
    ["AWS::KMS::Key", { EnableKeyRotation: true, Tags: [{ Key: "a" }] }],
  ];
  for (const [type, properties] of kept) {
    assertEquals(redactProperties(type, properties), properties);
  }
});

Deno.test("a service that creates a role when listed is read only when named", async () => {
  const workgroup = "AWS::RedshiftServerless::Workgroup";
  const cluster = "AWS::Redshift::Cluster";
  const cases: [string[] | undefined, boolean][] = [
    [undefined, false],
    [["AWS::*"], false],
    [["AWS::Redshift*"], false],
    [["AWS::Redshift*", workgroup], true],
    [["AWS::RedshiftServerless::"], true],
    [[workgroup], true],
  ];
  for (const [onlyTypes, read] of cases) {
    const fake = accountWith(
      [cluster, workgroup],
      () => ({ ResourceDescriptions: [described("a")] }),
    );
    const t = setup(fake, {
      args: {
        mode: "cloud-control",
        onlyRegions: ["us-east-2"],
        ...(onlyTypes ? { onlyTypes } : {}),
      },
    });
    await t.run();
    const name = JSON.stringify(onlyTypes);
    assertEquals(fake.ccCallsFor(workgroup).length > 0, read, name);
    // Unread, so its stored rows must not be marked removed.
    const covered = t.scan().covered.flatMap((c) => c.types ?? []);
    assertEquals(covered.includes(workgroup), read, name);
  }
});

Deno.test("a type one region can't list is still listed in the others, now and on later runs", async () => {
  const CERT = "AWS::CertificateManager::Certificate";
  const VPC = "AWS::EC2::VPC";
  const regions = ["us-east-1", "us-east-2"];
  const make = () =>
    account({
      "ec2:us-east-2:DescribeRegions": () => ({
        Regions: regions.map((RegionName) => ({
          RegionName,
          OptInStatus: "opt-in-not-required",
        })),
      }),
      "cfn:us-east-2:ListTypes": (i) => ({
        TypeSummaries:
          (i.ProvisioningType === "FULLY_MUTABLE" ? [CERT, VPC] : []).map((
            TypeName,
          ) => ({ TypeName })),
      }),
      "cc:*:ListResources": () => ({
        ResourceDescriptions: [described("x")],
      }),
      // Swept first, one region at a time.
      "cc:us-east-1:ListResources": (i) => {
        if (i.TypeName === CERT) {
          throw awsError("UnsupportedActionException", "no list here");
        }
        return { ResourceDescriptions: [described("x")] };
      },
    });
  const certCalls = (fake: FakeAws) =>
    fake.ccCallsFor(CERT).map((c) => c.region);
  const args = { mode: "cloud-control", concurrency: 1 } as const;

  const first = make();
  const t = setup(first, { args });
  await t.run();
  assertEquals(certCalls(first), regions);
  const catalog = t.written("type-catalog")!;
  assertEquals(catalog.unlistable, {
    "us-east-1": { [CERT]: "no list handler" },
  });

  // The next run remembers it for that region only.
  const second = make();
  await setup(second, { args, stored: { "type-catalog": catalog } }).run();
  assertEquals(certCalls(second), ["us-east-2"]);
  assertEquals(second.callsTo("cfn", "ListTypes").length, 0);

  // A catalog from before 2026.12.26.3 skipped it everywhere: rebuilt.
  const third = make();
  await setup(third, {
    args,
    stored: {
      "type-catalog": { ...catalog, unlistable: { [CERT]: "no list handler" } },
    },
  }).run();
  assertEquals(third.callsTo("cfn", "ListTypes").length > 0, true);
  assertEquals(certCalls(third), regions);
});

Deno.test("outputDir: a scan also writes ordinary files, and a bad setting fails first", async () => {
  const root = await Deno.makeTempDir();
  const run = (
    globalArgs: Record<string, unknown>,
    onWrite = () => {},
    suffix = "",
  ) => {
    const test = createModelTestContext({
      globalArgs: { homeRegion: "us-east-2", ...globalArgs },
      methodName: "scan",
    });
    const written: Record<string, string> = {};
    Object.assign(test.context, {
      modelId: "m1",
      repoDir: root,
      definition: { name: "inv-prod" },
      createFileWriter: (_spec: string, name: string) => ({
        writeText: (text: string) => {
          written[name] = text;
          onWrite();
          return Promise.resolve({ name: name + suffix });
        },
      }),
      dataRepository: {
        getContent: () => Promise.resolve(null),
        findByName: () => Promise.resolve(null),
      },
    });
    const args = { mode: "auto", _clients: account() };
    const result = behavior.methods.scan.execute(
      args as never,
      test.context as never,
    );
    const summary = () =>
      test.getWrittenResources().find((r) => r.name === "summary")?.data as
        | Record<string, unknown>
        | undefined;
    return { result, written, summary };
  };
  try {
    const ok = run({ output: "files", outputDir: "out" });
    await ok.result;
    assertEquals(ok.summary()!.outputDir, `${root}/out`);
    assertEquals(
      Deno.readTextFileSync(`${root}/out/inv-prod-aws.csv`),
      ok.written["inventory-csv"],
    );
    assertEquals(
      Deno.readTextFileSync(`${root}/out/inv-prod-aws.json`),
      ok.written["inventory"],
    );

    // The folder goes away during the scan: stored and reported, but failed.
    const lost = run(
      { output: "files", outputDir: "lost" },
      () => {
        try {
          Deno.removeSync(`${root}/lost`);
        } catch {
          // Already removed.
        }
      },
    );
    await assertRejects(() => lost.result, Error, "stored in swamp, but");
    assert(lost.summary());

    // Stored under another name, the history would never be read back.
    const varied = run({ output: "files" }, undefined, "-prod");
    await assertRejects(() => varied.result, Error, "don't use vary");
    assertEquals(Object.keys(varied.written), ["inventory-csv"]);

    Deno.writeTextFileSync(`${root}/file`, "x");
    const bad = run({ output: "files", outputDir: "file" });
    await assertRejects(() => bad.result, Error, "can't be written to");
    assertEquals(bad.written, {});

    const pg = run({ databaseUrl: "postgres://h/db", outputDir: "out" });
    await assertRejects(() => pg.result, Error, "only applies when output is");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
