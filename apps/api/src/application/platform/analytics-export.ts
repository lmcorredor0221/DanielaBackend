export interface PlatformAnalyticsExportRow {
  id: string;
  tenant_id: string;
  tenant_name: string;
  provider: string;
  model: string;
  feature: string;
  usage_stage: string | null;
  input_tokens: number | string | null;
  output_tokens: number | string | null;
  cached_tokens: number | string | null;
  estimated_cost_usd: number | string | null;
  latency_ms: number | string | null;
  call_status: string;
  simulated: boolean;
  attempt_count: number | string;
  created_at: number | string;
}

const columns = [
  'Fecha UTC', 'Institución', 'Proveedor', 'Modelo', 'Funcionalidad', 'Etapa',
  'Tokens entrada', 'Tokens salida', 'Tokens caché', 'Costo estimado USD',
  'Latencia ms', 'Estado', 'Simulada', 'Intentos'
];

function cell(value: unknown): string {
  let text = value == null || value === '' ? 'N/D' : String(value);
  // Excel/LibreOffice may execute formulas after CSV import, even in quoted cells.
  if (/^[\s\u0000-\u001f]*[=+\-@]/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

export function platformAnalyticsCallsCsv(rows: PlatformAnalyticsExportRow[]): string {
  const lines = [columns.map(cell).join(',')];
  for (const row of rows) {
    const createdAt = new Date(Number(row.created_at));
    if (!Number.isFinite(createdAt.getTime())) throw new Error('Fecha inválida en el ledger de consumo.');
    lines.push([
      createdAt.toISOString(), row.tenant_name, row.provider, row.model, row.feature, row.usage_stage,
      row.input_tokens, row.output_tokens, row.cached_tokens, row.estimated_cost_usd, row.latency_ms,
      row.call_status, row.simulated ? 'Sí' : 'No', row.attempt_count
    ].map(cell).join(','));
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}
