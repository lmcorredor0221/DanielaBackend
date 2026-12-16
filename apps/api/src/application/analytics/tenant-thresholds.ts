export interface AnalyticsThresholds {
  minK: number;
  greenMin: number;
  yellowMin: number;
}

const DEFAULT_THRESHOLDS: AnalyticsThresholds = {
  minK: 5,
  greenMin: 70.0,
  yellowMin: 50.0
};

export async function getTenantThresholds(client: any, tenantId: string): Promise<AnalyticsThresholds> {
  try {
    const res = await client.query(
      `SELECT min_k_anonymity, green_min_percentage, yellow_min_percentage
       FROM tenant_analytics_thresholds
       WHERE tenant_id = $1;`,
      [tenantId]
    );
    if (res.rows && res.rows.length > 0) {
      const row = res.rows[0];
      return {
        minK: Number(row.min_k_anonymity) || DEFAULT_THRESHOLDS.minK,
        greenMin: Number(row.green_min_percentage) || DEFAULT_THRESHOLDS.greenMin,
        yellowMin: Number(row.yellow_min_percentage) || DEFAULT_THRESHOLDS.yellowMin
      };
    }
  } catch (_e) {}
  return DEFAULT_THRESHOLDS;
}
