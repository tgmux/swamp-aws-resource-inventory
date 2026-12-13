# @dodgy-cloud/aws-resource-inventory

A [swamp](https://swamp.club) behavior that inventories every resource in an AWS
account, in every enabled region, into Postgres.

- **Regions are discovered**, not listed: `DescribeRegions` finds every enabled
  region, so a region someone forgot about is still read.
- **Resource Explorer first.** A region covered by a Resource Explorer index
  with an unfiltered default view (local, or an aggregator covering it) is read
  in one fast listing.
- **Cloud Control sweep everywhere else.** Every resource type CloudFormation
  knows (about 1,600) is listed with Cloud Control `ListResources`. Types that
  can't be listed on their own, because they need a parent (routes need a route
  table), are learned on the first run and skipped afterwards.
- **Account-wide types once.** IAM, CloudFront, Route 53, S3 buckets and the
  like return the same resources in every region, so they are swept once, in the
  region that serves them, and stored with region `global`.
- **Postgres is the record.** Rows are upserted; a resource that has gone from a
  scope the scan read completely gets `removed_at`. Every scan is logged.

Read-only against AWS. Exports to other formats are meant to read from Postgres.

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

### Global arguments

| Argument                                         | Description                                                                                          |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| `accessKeyId`, `secretAccessKey`, `sessionToken` | Optional credentials (sensitive; use `vault.get`). Set both keys or none; a blank value is an error. |
| `homeRegion`                                     | Region for account-level calls (STS, DescribeRegions, ListIndexes, ListTypes). Default `us-east-2`.  |
| `label`                                          | Free-form label stored on every row, e.g. the profile name.                                          |
| `skipRegions`                                    | Regions never to read, e.g. unreachable ones. Their rows are left as they are. Default `[]`.         |
| `databaseUrl`                                    | Postgres connection URL (sensitive): store it with `swamp vault put` and wire it with `vault.get`.   |
| `databaseSchema`                                 | Schema for the tables, created if missing. A lower-case identifier. Default `aws_inventory`.         |

### `scan` arguments

| Argument             | Default | Description                                                                                                       |
| -------------------- | ------- | ----------------------------------------------------------------------------------------------------------------- |
| `mode`               | `auto`  | `auto`: Resource Explorer where it covers a region, Cloud Control elsewhere. `cloud-control`: sweep every region. |
| `concurrency`        | 4       | Regions read at once.                                                                                             |
| `typeConcurrency`    | 8       | Cloud Control listings in flight per region.                                                                      |
| `callTimeoutSeconds` | 120     | Limit for one listing (one type in one region, or one view, all pages) and each account-level call.               |
| `onlyRegions`        | all     | Read only these regions (testing, a quick look). The scan is then never marked complete.                          |
| `onlyTypes`          | all     | Sweep only types starting with these prefixes, e.g. `AWS::EC2::`. Removal marking is limited to those types.      |
| `includeGlobal`      | `true`  | Read account-wide types into region `global`.                                                                     |
| `refreshCatalog`     | `false` | Rebuild the cached type catalog now.                                                                              |
| `catalogMaxAgeDays`  | 7       | Rebuild the catalog when it is older than this.                                                                   |

## Postgres

Tables are created on the first write, in one transaction with the data, so a
failed scan changes nothing.

`<schema>.resources`: one row per resource ever seen.

| Column                                 | Meaning                                                                                                        |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `resource_key`                         | Primary key: the ARN when known, otherwise `cloudcontrol:<account>:<region>:<type>:<identifier>`.              |
| `account_id`, `label`, `region`        | `region` is `global` for account-wide types.                                                                   |
| `source`                               | `resource-explorer` or `cloud-control`.                                                                        |
| `service`, `resource_type`, `cfn_type` | Resource Explorer types look like `ec2:instance`; Cloud Control types like `AWS::EC2::Instance` (`cfn_type`).  |
| `arn`, `identifier`, `name`            | `name` is the `Name` tag.                                                                                      |
| `tags`, `properties`                   | JSONB. Resource Explorer gives tags; Cloud Control's list gives the identifying properties.                    |
| `first_seen_at`, `last_seen_at`        | When the resource was first and last seen.                                                                     |
| `last_scan_id`, `removed_at`           | `removed_at` is set when a scan read the resource's scope completely and didn't see it; cleared if seen again. |

`<schema>.current_resources` is a view of the rows that are not removed.
`<schema>.scans` records every scan: counts, completeness, and per-region
source, coverage and errors.

```sql
SELECT label, region, resource_type, count(*)
FROM aws_inventory.current_resources
GROUP BY 1, 2, 3 ORDER BY 4 DESC;
```

### When rows are marked removed

Only where the scan knows it saw everything:

- a region read completely (by Resource Explorer, or a sweep in which every type
  listed without error): any row in that region not seen;
- a sweep with some failing types: rows of the types that listed fine;
- a region that has been disabled: every row in it.

Skipped regions, regions outside `onlyRegions`, and failing types are left
alone. When a region moves from one source to the other (for example Resource
Explorer is turned on there), the other source's rows are marked removed and the
region's resources reappear under the new source's keys and type names.

## Output in swamp

- `scan` (`summary`): scan ID, per-region source, completeness, counts, fallback
  reason and up to 10 errors; inserted, updated and removed counts.
- `catalog` (`type-catalog`): the cached type list and the types learned to be
  unlistable.

## Things to know

- **Speed.** Resource Explorer reads a region in about a second. The sweep takes
  several minutes per region; a full account with many regions takes the better
  part of an hour. Turning on Resource Explorer (an aggregator index plus a
  default view) in an account makes it much faster.
- **Coverage.** Resource Explorer and Cloud Control each support types the other
  doesn't. Types that need a parent are not swept, so some child resources
  (routes, for example) appear only through Resource Explorer.
- **Noise.** Every region has default and AWS-owned resources (the default VPC,
  default security groups, AWS-managed prefix lists), and they are inventoried
  like anything else.
- **S3 buckets** come from the account-wide sweep, so their region is `global`
  when swept by Cloud Control.
- **Errors.** Some services error on listing in accounts or regions where they
  were never set up. A type that errors leaves its region incomplete; see the
  `errors` in the summary or in `scans.regions`.

## Permissions

Read-only. AWS's `ReadOnlyAccess` managed policy covers it: STS
`GetCallerIdentity`, EC2 `DescribeRegions`, Resource Explorer `ListIndexes`,
`GetDefaultView`, `GetView` and `ListResources`, CloudFormation `ListTypes`,
Cloud Control `ListResources`, and each type's own list permissions.

## Development

Unit tests replace AWS and Postgres with fakes:

```sh
deno test --allow-env --allow-read extensions/behaviors/
```

The Postgres store tests run when `TEST_DATABASE_URL` points at a database they
can create schemas in:

```sh
TEST_DATABASE_URL=postgres://user@localhost:5432/scratch \
  deno test --allow-env --allow-read --allow-net extensions/behaviors/
```

## License

MIT — see [LICENSE](LICENSE).
