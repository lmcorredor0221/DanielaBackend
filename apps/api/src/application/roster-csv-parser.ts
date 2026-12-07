export type RosterCsvDelimiter = ',' | ';' | '\t';

export interface ParseRosterCsvOptions {
  delimiter?: RosterCsvDelimiter;
  /** Only the legacy endpoint may accept its retired column names. */
  allowLegacyHeaders?: boolean;
}

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_DATA_ROWS = 5_000;
const MAX_COLUMNS = 32;
const MAX_CELL_BYTES = 64 * 1024;
const DELIMITERS = new Set<RosterCsvDelimiter>([',', ';', '\t']);
const CANONICAL_HEADERS = new Set(['email', 'name', 'role', 'subjectcode', 'sectionid']);
const LEGACY_HEADERS = new Set(['sectioncode', 'ssogroups']);
const HEADER_KEYS: Record<string, string> = {
  email: 'email', name: 'name', role: 'role', subjectcode: 'subjectCode', sectionid: 'sectionId',
  sectioncode: 'sectionCode', ssogroups: 'ssoGroups'
};

interface CsvRecord {
  cells: string[];
  startLine: number;
}

export class RosterCsvParseError extends Error {
  readonly code = 'ROSTER_CSV_INVALID';

  constructor(message: string, readonly row: number, readonly column: number) {
    super(`${message} (fila ${row}, columna ${column})`);
    this.name = 'RosterCsvParseError';
  }
}

function parseError(message: string, row: number, column: number): RosterCsvParseError {
  return new RosterCsvParseError(message, row, column);
}

/**
 * Parses bounded roster CSV. Delimiters are never guessed: callers choose one
 * of comma, semicolon or tab. Formula-looking values remain ordinary strings.
 */
export function parseRosterCsv(
  csvContent: string,
  options: ParseRosterCsvOptions = {}
): Array<Record<string, string>> {
  if (typeof csvContent !== 'string') throw parseError('El contenido CSV debe ser texto.', 1, 1);

  const sourceBytes = Buffer.byteLength(csvContent, 'utf8');
  if (sourceBytes > MAX_BYTES) throw parseError('El archivo CSV supera el máximo de 5 MiB.', 1, 1);

  const delimiter = options.delimiter ?? ',';
  if (!DELIMITERS.has(delimiter)) throw parseError('El delimitador debe ser coma, punto y coma o tabulación.', 1, 1);

  const source = csvContent.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (!source.trim()) return [];

  const records: CsvRecord[] = [];
  let cells: string[] = [];
  let cell = '';
  let inQuotes = false;
  let afterQuote = false;
  let line = 1;
  let column = 1;
  let recordStartLine = 1;
  let recordTouched = false;

  const pushCell = (): void => {
    if (Buffer.byteLength(cell, 'utf8') > MAX_CELL_BYTES) {
      throw parseError('La celda supera el máximo de 64 KiB.', line, column);
    }
    if (cells.length >= MAX_COLUMNS) throw parseError('La fila supera el máximo de 32 columnas.', line, column);
    cells.push(cell);
    cell = '';
    afterQuote = false;
  };

  const pushRecord = (): void => {
    pushCell();
    const isBlank = cells.length === 1 && cells[0].trim() === '';
    if (!isBlank) {
      if (records.length > MAX_DATA_ROWS) throw parseError('El CSV supera el máximo de 5.000 filas de datos.', recordStartLine, 1);
      records.push({ cells, startLine: recordStartLine });
    }
    cells = [];
    recordTouched = false;
  };

  for (let i = 0; i < source.length; i++) {
    const char = source[i];

    if (inQuotes) {
      if (char === '"') {
        if (source[i + 1] === '"') {
          cell += '"';
          i++;
          column += 2;
          recordTouched = true;
          continue;
        }
        inQuotes = false;
        afterQuote = true;
        column++;
        continue;
      }
      if (char === '\n') {
        cell += '\n';
        line++;
        column = 1;
        recordTouched = true;
        continue;
      }
      cell += char;
      column++;
      recordTouched = true;
      continue;
    }

    if (afterQuote) {
      if (char === delimiter) {
        pushCell();
        recordTouched = true;
        column++;
        continue;
      }
      if (char === '\n') {
        pushRecord();
        line++;
        column = 1;
        recordStartLine = line;
        continue;
      }
      if (char === ' ') {
        column++;
        continue;
      }
      throw parseError('Hay contenido inesperado después de cerrar comillas.', line, column);
    }

    if (char === delimiter) {
      pushCell();
      recordTouched = true;
      column++;
      continue;
    }
    if (char === '\n') {
      if (recordTouched || cells.length > 0 || cell.length > 0) pushRecord();
      line++;
      column = 1;
      recordStartLine = line;
      continue;
    }
    if (char === '"') {
      if (cell.length !== 0) throw parseError('Las comillas deben iniciar una celda.', line, column);
      inQuotes = true;
      recordTouched = true;
      column++;
      continue;
    }

    cell += char;
    column++;
    recordTouched = true;
  }

  if (inQuotes) throw parseError('Las comillas de la celda no se cerraron.', line, column);
  if (recordTouched || cells.length > 0 || cell.length > 0 || afterQuote) pushRecord();
  if (records.length === 0) return [];

  const headerRecord = records[0];
  const headers = headerRecord.cells.map(value => value.trim().toLowerCase());
  const allowedHeaders = options.allowLegacyHeaders
    ? new Set([...CANONICAL_HEADERS, ...LEGACY_HEADERS])
    : CANONICAL_HEADERS;
  const seen = new Set<string>();

  headers.forEach((header, index) => {
    const headerColumn = index + 1;
    if (!header) throw parseError('El encabezado no puede estar vacío.', headerRecord.startLine, headerColumn);
    if (seen.has(header)) throw parseError(`El encabezado «${header}» está duplicado.`, headerRecord.startLine, headerColumn);
    if (!allowedHeaders.has(header)) throw parseError(`El encabezado «${header}» no está permitido.`, headerRecord.startLine, headerColumn);
    seen.add(header);
  });

  return records.slice(1).map(record => {
    if (record.cells.length !== headers.length) {
      throw parseError('La fila no tiene la misma cantidad de celdas que el encabezado.', record.startLine, Math.min(record.cells.length, headers.length) + 1);
    }
    return Object.fromEntries(headers.map((header, index) => [HEADER_KEYS[header] || header, record.cells[index]]));
  });
}
