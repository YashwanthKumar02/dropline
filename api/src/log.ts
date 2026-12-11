// CloudWatch Embedded Metric Format: a specially shaped log line that CloudWatch turns into a metric.
// No PutMetricData call, so no extra latency or IAM permission, and the metric costs nothing until it's emitted.
export function metric(name: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({
    _aws: {
      Timestamp: Date.now(),
      CloudWatchMetrics: [{ Namespace: 'DropLine', Dimensions: [[]], Metrics: [{ Name: name, Unit: 'Count' }] }],
    },
    [name]: 1,
    ...fields,
  }));
}
