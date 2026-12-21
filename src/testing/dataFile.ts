/**
 * Data files of data-driven runs: CSV (RFC 4180, header row first) or a JSON
 * array of objects. Each row is one iteration's data (`{{column}}`,
 * `pm.iterationData`).
 */

import type { DataFileFormat } from "./types";
import { MAX_DATA_FILE_BYTES } from "./types";

export type DataRow = Record<string, unknown>;

export interface ParsedDataFile {
  columns: string[];
  rows: DataRow[];
}

export class DataFileError extends Error {}

/** The format a file's name says, else what its text looks like. */
export function detectDataFormat(name: string, content: string): DataFileFormat {
  const lower = name.trim().toLowerCase();
  if (lower.endsWith(".json")) return "json";
  if (lower.endsWith(".csv") || lower.endsWith(".tsv") || lower.endsWith(".txt")) return "csv";
  return content.replace(/^\uFEFF/, "").trimStart().startsWith("[") ? "json" : "csv";
}

/** Splits CSV text into records of fields (quotes, `""` escapes, CRLF/LF/CR line ends, a BOM). */
export function parseCsvRecords(text: string): string[][] {
  const input = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let inQuotes = false;
  let quoteLine = 0;
  let line = 1;
  let fieldStarted = false;
  let i = 0;

  const endField = () => {
    record.push(field);
    field = "";
    fieldStarted = false;
  };
  const endRecord = () => {
    endField();
    // A line with nothing on it is not a record.
    if (!(record.length === 1 && record[0] === "")) records.push(record);
    record = [];
  };

  while (i < input.length) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        continue;
      }
      if (ch === "\n") line += 1;
      field += ch;
      i += 1;
      continue;
    }
    if (ch === '"' && !fieldStarted) {
      inQuotes = true;
      fieldStarted = true;
      quoteLine = line;
      i += 1;
      continue;
    }
    if (ch === ",") {
      endField();
      i += 1;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      endRecord();
      i += ch === "\r" && input[i + 1] === "\n" ? 2 : 1;
      line += 1;
      continue;
    }
    field += ch;
    fieldStarted = true;
    i += 1;
  }
  if (inQuotes) {
    throw new DataFileError(`Unclosed quote starting on line ${quoteLine}.`);
  }
  if (fieldStarted || field || record.length > 0) endRecord();
  return records;
}

export function parseCsvData(text: string): ParsedDataFile {
  const records = parseCsvRecords(text);
  if (records.length === 0) return { columns: [], rows: [] };
  const columns = records[0].map((name, idx) => name.trim() || `column${idx + 1}`);
  const seen = new Set<string>();
  for (const name of columns) {
    if (seen.has(name)) {
      throw new DataFileError(`Column "${name}" appears twice in the header row.`);
    }
    seen.add(name);
  }
  const rows: DataRow[] = [];
  for (let r = 1; r < records.length; r += 1) {
    const fields = records[r];
    const row: DataRow = {};
    columns.forEach((name, idx) => {
      row[name] = fields[idx] ?? "";
    });
    rows.push(row);
  }
  return { columns, rows };
}

export function parseJsonData(text: string): ParsedDataFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (err) {
    throw new DataFileError(
      `Not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new DataFileError("A JSON data file must be an array of objects.");
  }
  const columns: string[] = [];
  const seen = new Set<string>();
  const rows: DataRow[] = [];
  parsed.forEach((item, idx) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      throw new DataFileError(`Row ${idx + 1} is not an object.`);
    }
    for (const key of Object.keys(item)) {
      if (!seen.has(key)) {
        seen.add(key);
        columns.push(key);
      }
    }
    rows.push({ ...(item as DataRow) });
  });
  return { columns, rows };
}

export function parseDataFile(format: DataFileFormat, content: string): ParsedDataFile {
  if (content.length > MAX_DATA_FILE_BYTES) {
    throw new DataFileError(
      `Data files can be at most ${Math.round(MAX_DATA_FILE_BYTES / (1024 * 1024))} MB.`,
    );
  }
  return format === "json" ? parseJsonData(content) : parseCsvData(content);
}

/** The data of iteration `index`: its row, or the last row once the rows run out. */
export function rowForIteration(rows: DataRow[], index: number): DataRow | undefined {
  if (rows.length === 0) return undefined;
  return rows[Math.min(index, rows.length - 1)];
}

/** UTF-8 length of a string. */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}
