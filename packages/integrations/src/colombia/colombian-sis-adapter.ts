import type { GradeDto } from '@plataforma/contracts';

export type ColombianPerformanceScale = 'SUPERIOR' | 'ALTO' | 'BÁSICO' | 'BAJO';

export interface SisGradeRow {
  studentDocument?: string;
  studentName: string;
  studentEmail?: string;
  subjectCode: string;
  groupName: string;
  workshopTitle?: string;
  numericScore: number; // 0.0 a 5.0
  performanceLevel: ColombianPerformanceScale;
  period: string;
  publishedAt?: number;
}

export interface SisExportOptions {
  includeDocument?: boolean;
  includeActivity?: boolean;
}

export class ColombianSisAdapter {
  /**
   * Determina la escala cualitativa nacional del Decreto 1290 de 2009 (MEN)
   */
  static getPerformanceLevel(score: number): ColombianPerformanceScale {
    if (score >= 4.6) return 'SUPERIOR';
    if (score >= 4.0) return 'ALTO';
    if (score >= 3.0) return 'BÁSICO';
    return 'BAJO';
  }

  /**
   * Neutraliza posibles ataques de inyección CSV (CSV Formula Injection)
   * según OWASP: cualquier celda que comience por =, +, -, @ debe llevar
   * el prefijo comilla simple (') para que Excel/Hojas de cálculo la interpreten como texto plano.
   */
  static sanitizeCsvField(field: any): string {
    if (field == null) return '';
    let str = String(field).trim();
    // Neutralizar inyección de fórmulas
    if (/^[=+\-@]/.test(str)) {
      str = `'${str}`;
    }
    // Escapar comillas dobles si contiene punto y coma, saltos de línea o comillas
    if (str.includes(';') || str.includes('\n') || str.includes('\r') || str.includes('"')) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  }

  /**
   * Formatea un número decimal a estándar colombiano (coma decimal, 1 dígito)
   */
  static formatScore(score: number): string {
    return Number(score).toFixed(1).replace('.', ',');
  }

  /**
   * Genera el contenido CSV estándar para exportar a sistemas colombianos (Q10 / Phidias / Saberes)
   * Incluye Byte Order Mark (BOM) UTF-8 (\uFEFF) para correcta interpretación de tildes y caracteres en Excel.
   */
  static exportToCsv(rows: SisGradeRow[], options: SisExportOptions = {}): string {
    const includeDoc = options.includeDocument !== undefined ? !!options.includeDocument : true;
    const includeAct = !!options.includeActivity;

    const headers: string[] = [];
    if (includeDoc) headers.push('Documento');
    headers.push('Estudiante', 'Materia', 'Grupo');
    if (includeAct) headers.push('Actividad');
    headers.push('Nota', 'Desempeño', 'Periodo');

    const lines = [headers.join(';')];

    for (const r of rows) {
      const rowData: string[] = [];
      if (includeDoc) rowData.push(this.sanitizeCsvField(r.studentDocument || ''));
      rowData.push(
        `"${this.sanitizeCsvField(r.studentName)}"`,
        this.sanitizeCsvField(r.subjectCode),
        this.sanitizeCsvField(r.groupName)
      );
      if (includeAct) rowData.push(this.sanitizeCsvField(r.workshopTitle || 'General'));
      rowData.push(
        this.formatScore(r.numericScore),
        this.sanitizeCsvField(r.performanceLevel),
        this.sanitizeCsvField(r.period)
      );

      lines.push(rowData.join(';'));
    }

    // UTF-8 BOM (\uFEFF) al inicio
    return '\uFEFF' + lines.join('\r\n');
  }

  /**
   * Transforma una lista de calificaciones publicadas en filas listas para planilla de notas
   */
  static mapGradesToSisRows(
    grades: Array<GradeDto & {
      studentName: string;
      studentDoc?: string;
      studentEmail?: string;
      subjectCode: string;
      groupName: string;
      workshopTitle?: string;
      period: string;
    }>
  ): SisGradeRow[] {
    return grades.map((g) => ({
      studentDocument: g.studentDoc,
      studentName: g.studentName,
      studentEmail: g.studentEmail,
      subjectCode: g.subjectCode,
      groupName: g.groupName,
      workshopTitle: g.workshopTitle,
      numericScore: g.score,
      performanceLevel: this.getPerformanceLevel(g.score),
      period: g.period,
      publishedAt: g.publishedAt
    }));
  }
}
