/**
 * Usage of resources that cost money while idle, from one CloudWatch metric
 * per type, read a day at a time.
 *
 * @module
 */
import { z } from "npm:zod@4";
import {
  GetMetricDataCommand,
  type GetMetricDataCommandOutput,
  type MetricDataQuery,
} from "npm:@aws-sdk/client-cloudwatch@3.1177.0";
import type { ScanClient } from "./aws.ts";
import type { ResourceRow } from "./store.ts";

/** The metric that shows whether a type of resource is used. */
export interface UsageMetric {
  namespace: string;
  metric: string;
  unit: string;
  dimension: string;
  /** Totals add up over the days; levels (CPU, connections) do not. */
  kind: "total" | "level";
}

const LOAD_BALANCER = "AWS::ElasticLoadBalancingV2::LoadBalancer";

export const METRICS: ReadonlyMap<string, UsageMetric> = new Map([
  ["AWS::EC2::Instance", {
    namespace: "AWS/EC2",
    metric: "CPUUtilization",
    unit: "percent",
    dimension: "InstanceId",
    kind: "level",
  }],
  ["AWS::RDS::DBInstance", {
    namespace: "AWS/RDS",
    metric: "DatabaseConnections",
    unit: "connections",
    dimension: "DBInstanceIdentifier",
    kind: "level",
  }],
  ["AWS::EC2::NatGateway", {
    namespace: "AWS/NATGateway",
    metric: "BytesOutToDestination",
    unit: "bytes",
    dimension: "NatGatewayId",
    kind: "total",
  }],
  [LOAD_BALANCER, {
    namespace: "AWS/ApplicationELB",
    metric: "RequestCount",
    unit: "requests",
    dimension: "LoadBalancer",
    kind: "total",
  }],
  ["AWS::EFS::FileSystem", {
    namespace: "AWS/EFS",
    metric: "ClientConnections",
    // Each client counts once a minute.
    unit: "connection-minutes",
    dimension: "FileSystemId",
    kind: "total",
  }],
]);

export const UsageRowSchema = z.object({
  region: z.string(),
  type: z.string(),
  identifier: z.string(),
  name: z.string().nullable(),
  metric: z.string().describe("CloudWatch metric, as namespace/name."),
  unit: z.string(),
  daysWithData: z.number().describe(
    "Days CloudWatch had data for. 0 means it recorded nothing: a stopped server, a file system nobody mounted, a load balancer without requests, or something created today.",
  ),
  total: z.number().nullable().describe(
    "Sum over the period; null for levels (CPU, database connections) and without data.",
  ),
  average: z.number().nullable().describe(
    "Mean of the daily averages; null for totals and without data.",
  ),
  peak: z.number().nullable().describe(
    "Highest value for levels, busiest day for totals; null without data.",
  ),
});

type UsageRow = z.infer<typeof UsageRowSchema>;

/**
 * RDS also lists DocumentDB and Neptune instances. DocumentDB has the same
 * metric in its own namespace; Neptune has no such metric, so it is left out.
 */
const engineOf = (row: ResourceRow) => String(row.properties?.Engine ?? "");

/** Whether a listed resource has a metric to read. */
export const isMeasured = (row: ResourceRow) => engineOf(row) !== "neptune";

/** The metric for one resource; some types need more than one. */
function metricFor(metric: UsageMetric, row: ResourceRow): UsageMetric {
  if (engineOf(row) === "docdb") return { ...metric, namespace: "AWS/DocDB" };
  // Network and gateway load balancers count bytes, not requests.
  if (row.resourceType !== LOAD_BALANCER) return metric;
  const kind = row.identifier?.split(":loadbalancer/")[1]?.split("/")[0];
  if (kind === "app") return metric;
  return {
    ...metric,
    namespace: kind === "gwy" ? "AWS/GatewayELB" : "AWS/NetworkELB",
    metric: "ProcessedBytes",
    unit: "bytes",
  };
}

/** CloudWatch takes at most 500 queries a call. */
const QUERIES_PER_CALL = 500;

const round = (n: number) => Math.round(n * 1000) / 1000;

/** Read the metric of every row, all of one type and region. */
export async function measure(
  cw: ScanClient,
  metric: UsageMetric,
  rows: ResourceRow[],
  from: Date,
  to: Date,
  signal?: AbortSignal,
): Promise<UsageRow[]> {
  const stats = metric.kind === "total" ? ["Sum"] : ["Average", "Maximum"];
  const queries: MetricDataQuery[] = rows.flatMap((row, i) => {
    const m = metricFor(metric, row);
    const id = row.identifier ?? "";
    return stats.map((Stat) => ({
      Id: `${Stat.toLowerCase()}_${i}`,
      MetricStat: {
        Metric: {
          Namespace: m.namespace,
          MetricName: m.metric,
          Dimensions: [{
            Name: m.dimension,
            // Load balancers go by the end of their ARN.
            Value: id.split(":loadbalancer/")[1] ?? id,
          }],
        },
        Period: 86_400,
        Stat,
      },
    }));
  });
  const values = new Map<string, number[]>();
  const complete = new Set<string>();
  for (let at = 0; at < queries.length; at += QUERIES_PER_CALL) {
    let NextToken: string | undefined;
    do {
      const page = await cw.send<GetMetricDataCommandOutput>(
        new GetMetricDataCommand({
          StartTime: from,
          EndTime: to,
          MetricDataQueries: queries.slice(at, at + QUERIES_PER_CALL),
          NextToken,
        }),
        { abortSignal: signal },
      );
      for (const r of page.MetricDataResults ?? []) {
        const id = r.Id ?? "";
        if (r.StatusCode === "Complete") complete.add(id);
        values.set(id, [...(values.get(id) ?? []), ...(r.Values ?? [])]);
      }
      NextToken = page.NextToken;
    } while (NextToken);
  }
  // Data that is missing, partial or refused must not read as an idle resource.
  const unread = queries.filter((q) => !complete.has(q.Id!)).length;
  if (unread > 0) {
    throw new Error(
      `CloudWatch did not return complete data for ${unread} of ${queries.length} metrics`,
    );
  }
  return rows.map((row, i) => {
    const m = metricFor(metric, row);
    const main = values.get(`${stats[0].toLowerCase()}_${i}`) ?? [];
    const highs = metric.kind === "total"
      ? main
      : values.get(`maximum_${i}`) ?? [];
    const sum = main.reduce((a, b) => a + b, 0);
    const has = main.length > 0;
    return {
      region: row.region,
      type: row.resourceType,
      identifier: row.identifier ?? "",
      name: row.name,
      metric: `${m.namespace}/${m.metric}`,
      unit: m.unit,
      daysWithData: main.length,
      total: has && metric.kind === "total" ? round(sum) : null,
      average: has && metric.kind === "level" ? round(sum / main.length) : null,
      peak: highs.length ? round(Math.max(...highs)) : null,
    };
  });
}
