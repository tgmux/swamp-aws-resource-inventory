# @dodgy-cloud/aws-resource-inventory

A [swamp](https://swamp.club) behavior that inventories every resource in an AWS
account, in every enabled region, into Postgres or into files.

- **Regions are discovered**, not listed: `DescribeRegions` finds every enabled
  region, so a region someone forgot about is still read.
- **Resource Explorer first.** A region with an active Resource Explorer index
  and an unfiltered default view scoped to this account (local, or an aggregator
  the region replicates to) is read in one fast listing.
- **Cloud Control sweep everywhere else.** Every resource type CloudFormation
  knows (about 1,600) is listed with Cloud Control `ListResources`. Types that
  can't be listed on their own, because they need a parent (routes need a route
  table), are learned on the first run and skipped afterwards.
- **Account-wide types once.** IAM, CloudFront, Route 53, S3 buckets and the
  like return the same resources in every region, so they are swept once, in the
  region that serves them, and stored with region `global`.
- **Postgres is the record.** Rows are upserted; a resource that is no longer
  there, in a part of the account the scan actually read, gets `removed_at`.
  Every successful scan is logged.

- **Or files, with no database.** Set `output: files` to keep the same record as
  a JSON file and a CSV in swamp's datastore (see [Files](#files)).

Read-only against AWS.

## Usage

```sh
swamp extension pull @dodgy-cloud/aws-resource-inventory
swamp behavior create @dodgy-cloud/aws-resource-inventory resource-inventory-prod
```

```yaml
globalArguments:
  accessKeyId: "${{ vault.get(aws, PROD_AWS_ACCESS_KEY_ID) }}"
  secretAccessKey: "${{ vault.get(aws, PROD_AWS_SECRET_ACCESS_KEY) }}"
  homeRegion: us-east-2
  label: prod
  skipRegions: []
  databaseUrl: "${{ vault.get(aws, INVENTORY_DATABASE_URL) }}"
  databaseSchema: aws_inventory
```

Keep the database URL in a vault; it holds the database password:

```sh
swamp vault put aws INVENTORY_DATABASE_URL   # prompts for the URL
swamp behavior run resource-inventory-prod scan
```

One definition per account; a workflow can `forEach` over them.

To do without a database:

```yaml
globalArguments:
  homeRegion: us-east-2
  label: dev
  output: files
```

### Global arguments

| Argument                                         | Description                                                                                                                         |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `accessKeyId`, `secretAccessKey`, `sessionToken` | Optional credentials (sensitive; use `vault.get`). Set both keys or none; a blank value is an error.                                |
| `homeRegion`                                     | Region for account-level calls (STS, DescribeRegions, ListIndexes, ListTypes). Default `us-east-2`.                                 |
| `label`                                          | Free-form label stored on every row, e.g. the profile name.                                                                         |
| `skipRegions`                                    | Regions never to read, e.g. unreachable ones. Their rows are left as they are. Default `[]`.                                        |
| `output`                                         | `postgres` (default) or `files`.                                                                                                    |
| `outputDir`                                      | Optional, with `output: files`: a folder that also gets the inventory as ordinary files (see [Files](#files)).                      |
| `databaseUrl`                                    | Postgres connection URL (sensitive), required for `output: postgres`: store it with `swamp vault put` and wire it with `vault.get`. |
| `databaseSchema`                                 | Schema for the tables, created if missing. A lower-case identifier. Default `aws_inventory`.                                        |

### `scan` arguments

| Argument             | Default | Description                                                                                                                                                 |
| -------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mode`               | `auto`  | `auto`: Resource Explorer where it covers a region, Cloud Control elsewhere. `cloud-control`: sweep every region.                                           |
| `concurrency`        | 4       | Regions read at once.                                                                                                                                       |
| `typeConcurrency`    | 8       | Cloud Control listings in flight per region.                                                                                                                |
| `callTimeoutSeconds` | 120     | Limit for one listing (one type in one region, or one view, all pages) and each account-level call.                                                         |
| `onlyRegions`        | all     | Read only these regions (testing, a quick look). The scan is then never marked complete.                                                                    |
| `onlyTypes`          | all     | Read only these types: a full name (`AWS::EC2::Instance`), or a prefix ending in `::` or `*` (`AWS::EC2::`). Every region is then swept with Cloud Control. |
| `includeGlobal`      | `true`  | Read account-wide types into region `global`.                                                                                                               |
| `includeAwsManaged`  | `false` | Keep resources AWS owns or provides in every account (see below).                                                                                           |
| `refreshCatalog`     | `false` | Rebuild the cached type catalog now.                                                                                                                        |
| `catalogMaxAgeDays`  | 7       | Rebuild the catalog when it is older than this.                                                                                                             |

## Postgres

Tables are created on the first write, in one transaction with the data, so a
failed scan changes nothing.

`<schema>.resources`: one row per resource ever seen.

| Column                                 | Meaning                                                                                                                                |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `resource_key`                         | Primary key: the ARN (prefixed `<account>\|` when another account or AWS owns it), else `cloudcontrol:<account>:<region>:<type>:<id>`. |
| `account_id`, `label`, `region`        | `region` is `global` for account-wide types.                                                                                           |
| `source`                               | `resource-explorer` or `cloud-control`.                                                                                                |
| `service`, `resource_type`, `cfn_type` | Resource Explorer types look like `ec2:instance`; Cloud Control types like `AWS::EC2::Instance` (`cfn_type`).                          |
| `arn`, `identifier`, `name`            | `name` is the `Name` tag.                                                                                                              |
| `tags`, `properties`                   | JSONB. Resource Explorer gives tags; Cloud Control's list gives the identifying properties.                                            |
| `first_seen_at`, `last_seen_at`        | When the resource was first and last seen.                                                                                             |
| `last_scan_id`, `removed_at`           | `removed_at` is set when a scan read the resource's type and region and didn't see it; cleared if seen again.                          |

`<schema>.current_resources` is a view of the rows that are not removed.
`<schema>.scans` records every scan that wrote to the database: counts,
completeness, and per-region source, coverage and errors. A scan that fails
writes nothing there; its error is in the swamp run.

```sql
SELECT label, region, resource_type, count(*)
FROM aws_inventory.current_resources
GROUP BY 1, 2, 3 ORDER BY 4 DESC;
```

## Files

With `output: files` a scan writes two swamp files on the behavior, and the
database arguments are ignored:

- `inventory` (JSON): every resource ever seen, with the same fields as the
  Postgres table in camelCase, including `firstSeenAt`, `lastSeenAt` and
  `removedAt`. The next scan reads it back and builds on it. If it can't be read
  the scan fails rather than start the history over.
- `inventory-csv`: the resources that are not removed.

```sh
swamp data query 'behavior("resource-inventory-dev") && name == "inventory"' --select content
```

To also get ordinary files, set `outputDir` to a folder:

```yaml
globalArguments:
  output: files
  outputDir: ~/inventory
```

Each successful scan then writes `<behavior name>-aws.csv` and
`<behavior name>-aws.json` there, replacing the ones from the scan before. The
folder is created if missing, and checked before the scan starts.

- `~` is the home directory of the user swamp runs as, and a relative path
  starts at the swamp repository. The files are written on the machine that runs
  the scan; on a remote worker, use an absolute path.
- They are copies: swamp's own files are still what the next scan builds on, so
  editing or deleting the copies loses no history. If only the copy fails, the
  run fails but the scan is stored, and one copy can be newer than the other
  until the next successful scan.
- Behaviors with different names can share a folder; two repositories with a
  behavior of the same name should not.
- Anyone who can read the folder can read the copies. New files get the default
  permissions; if you change them, later scans keep your change.

Use one behavior per account. A workflow step that sets `vary` on the data of
one shared behavior fails with `output: files`, because each scan has to find
the history of the one before.

Swamp keeps the last 20 versions of its own files. Properties are stored as AWS
returns them, except for likely secrets (see [Things to know](#things-to-know)),
and anyone who can read the behavior's data can read them. The whole file is
rewritten on every scan, and a scan fails once the JSON passes about 500 MB: for
a full sweep of a large account, prefer Postgres.

The two files are written one after the other. If a scan fails between them, the
CSV can be newer than the JSON until the next successful scan. To start the
history over, delete it with `swamp data delete <behavior> inventory`.

## When rows are marked removed

Only where the scan knows it saw everything:

- a region read by Resource Explorer: its Resource Explorer rows not seen. A
  listing that returns nothing for a region marks nothing, since an enabled
  region always holds something (its default VPC);
- a region (or `global`) swept by Cloud Control: rows of each type that listed
  without error, or whose service the error says was never set up there.

Everything else is left alone: skipped and disabled regions, regions outside
`onlyRegions`, and types that failed, were denied, need a parent, or couldn't be
reached. Losing a permission therefore never makes resources look deleted.

Each source only marks its own rows, since the two read different sets of types.
When a region moves from one source to the other (Resource Explorer turned on,
say), the old source's rows stay as they were last seen; their `last_seen_at`
stops moving, and you can mark them removed yourself:

```sql
UPDATE aws_inventory.resources SET removed_at = now()
WHERE region = 'us-east-1' AND source = 'cloud-control' AND removed_at IS NULL;
```

## Output in swamp

- `scan` (`summary`): scan ID, per-region source, completeness, counts, fallback
  reason and up to 20 errors; `deniedTypes`; inserted, updated and removed
  counts.
- `catalog` (`type-catalog`): the cached type list, the types each region can't
  list, and the types the credentials' own policies deny.

- `usage` (`usage`): from the `usage` method, see below.

## Finding idle resources

`usage` reads one CloudWatch metric per resource over the last `days` (14 by
default) in every enabled region. It doesn't touch the inventory.

| Resource         | Metric                                             |
| ---------------- | -------------------------------------------------- |
| EC2 instances    | CPU, average and peak                              |
| RDS instances    | Connections, average and peak                      |
| NAT gateways     | Bytes sent out, total                              |
| Load balancers   | Requests (application) or bytes (network, gateway) |
| EFS file systems | Connection-minutes, total                          |

`daysWithData: 0` means CloudWatch recorded nothing: a stopped server, a file
system nobody mounted, a load balancer without requests, or something created
today (the period ends at 00:00 UTC). What could not be read is in `errors`,
never shown as unused. Low usage doesn't prove nobody needs a resource: an
application load balancer that only redirects counts no requests, for one.
Neptune instances are left out. It needs `cloudwatch:GetMetricData` as well as
the list permissions, and AWS charges for the metrics read (about $0.01 per
1,000).

## Things to know

- **Speed.** Resource Explorer reads a region in about a second. The sweep takes
  several minutes per region; a full account with many regions takes the better
  part of an hour. Turning on Resource Explorer (an aggregator index plus a
  default view) in an account makes it much faster.
- **Coverage.** Resource Explorer and Cloud Control each support types the other
  doesn't. EKS node groups, add-ons, access entries, Fargate profiles and pod
  identities, and load balancer listeners are listed for each parent. Other
  types that need a parent are not swept, so some child resources (routes, for
  example) appear only through Resource Explorer.
- **Secrets are kept out.** Values of environment variables, user data and
  properties named like passwords, tokens or keys are replaced with `[redacted]`
  before anything is stored; names and references to secrets stay. This covers
  the usual places, not every free-text field, such as a container's command
  line. Versions before 2026.12.26.1 stored such values. The first scan with
  this version cleans every stored row, removed resources included, but not
  older versions of the files or database backups: delete those yourself, and
  consider changing the secrets.
- **Secret attachments are never listed.** To list
  `AWS::SecretsManager::SecretTargetAttachment`, AWS reads the value of every
  secret with your credentials. Versions before 2026.12.26.1 listed it, so those
  scans show up as `GetSecretValue` calls in CloudTrail. The values were not
  returned or stored.
- **Redshift Serverless is read only when you ask for it.** The first request to
  that service, even a list, makes AWS create the role
  `AWSServiceRoleForRedshift` in your account. To include it, name it in
  `onlyTypes`, for example `AWS::RedshiftServerless::`. Versions before
  2026.12.26.2 listed it in every Cloud Control sweep. Its stored rows stay as
  they are until you scan it again. It is the only service known to do this;
  others may.
- **AWS-owned resources are left out.** Cloud Control lists, in every region,
  things AWS provides to every account: managed IAM policies, AWS-managed prefix
  lists, public CloudFormation types, default patch baselines and parameter
  groups, `alias/aws/*` KMS aliases, the `FARGATE` capacity providers. Resource
  Explorer never returns them, so the sweep drops them too: anything whose ARN
  belongs to `aws` or to another account, a regional ARN with no account, and a
  short list of AWS's naming patterns. Set `includeAwsManaged` to keep them. The
  account's own defaults (default VPC, default security groups) are real
  resources and are kept. A few AWS-provided items with nothing to tell them
  apart (CloudFront managed policies, partners' public SSM documents) still
  appear.
- **S3 buckets** come only from the account-wide sweep, so their region is
  always `global` (and they aren't read when `includeGlobal` is false).
- **How failed listings are treated.** The sweep sorts them:
  - _needs a parent_ (`... is required`, `Value null at ...`): learned and
    skipped from then on;
  - _service never set up here_ (`not subscribed`, `complete ... setup`):
    nothing to list, so the type counts as read and empty;
  - _probably absent_ (the handler couldn't reach the service's endpoint, or
    something `isn't enabled`): not an error, but stored rows of the type are
    left as they are, since a network blip looks the same;
  - _permission denied_: reported in `deniedTypes` and not counted as an error.
    When the credentials' own policy lacks the permission, the type is skipped
    on later runs until the catalog is rebuilt; an SCP denial may be regional,
    so it is retried everywhere. Resources of denied types are not inventoried:
    grant the permission to include them;
  - anything else (throttling that outlasts the retries and one more unhurried
    try at the end of the region, handler failures, server errors, timeouts) is
    an error and leaves the region incomplete.
- **Completeness.** A region is complete when every type the credentials may
  list was read without error; denied types are reported, not counted. A region
  where nothing at all could be listed is never complete, and a scan in which
  nothing could be listed anywhere fails, so bad permissions can't make the
  inventory look empty.
- **Database URL.** It is checked before the scan starts, and errors never
  repeat it or its password. Percent-encode special characters in the password.
- **Overlapping scans.** Writes to one schema are serialised, but two scans of
  the same account running at once can still leave `last_seen_at` from the one
  that started earlier. Run one scan per account at a time.

## Permissions

Read-only. AWS's `ReadOnlyAccess` managed policy covers it: STS
`GetCallerIdentity`, EC2 `DescribeRegions`, Resource Explorer `ListIndexes`,
`GetIndex`, `GetDefaultView`, `GetView` and `ListResources`, CloudFormation
`ListTypes`, Cloud Control `ListResources`, and each type's own list
permissions.

## Development

Unit tests replace AWS and Postgres with fakes:

```sh
deno test --allow-env --allow-read --allow-write extensions/behaviors/
```

The Postgres store tests run when `TEST_DATABASE_URL` points at a database they
can create schemas in:

```sh
TEST_DATABASE_URL=postgres://user@localhost:5432/scratch \
  deno test --allow-env --allow-read --allow-write --allow-net extensions/behaviors/
```

## License

MIT — see [LICENSE](LICENSE).
