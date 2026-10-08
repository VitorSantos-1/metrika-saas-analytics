import "server-only";
import Papa from "papaparse";

/**
 * lib/datasource.ts
 * Camada de acesso REAL às fontes de dados do Metrika.
 * - Ingestão: Google Sheets (link público), CSV/Excel (upload) e Colar (CSV/JSON).
 * - Introspecção e execução ao vivo em bancos reais (PostgreSQL / MySQL).
 * - Execução de SQL sobre dados de arquivo via AlaSQL (determinístico, sem IA).
 *
 * A ideia central: a fonte selecionada é a ÚNICA verdade (estilo RAG). A IA só
 * traduz linguagem natural -> SQL; os números vêm sempre da fonte real.
 */

export interface SchemaTable {
  name: string;
  columns: string[];
}

export interface IngestResult {
  rows: Record<string, any>[];
  schema: SchemaTable[];
  rowCount: number;
}

const MAX_ROWS = 5000; // limite de segurança para o snapshot guardado

// ── Helpers de esquema ───────────────────────────────────────────────────────

/** Converte um nome amigável em um identificador SQL seguro (ex.: "Banco de Metas" -> "banco_de_metas"). */
export function slugTableName(name: string | null | undefined): string {
  const base = (name || "dados")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
  return base || "dados";
}

function deriveSchema(tableName: string, rows: Record<string, any>[]): SchemaTable[] {
  const cols = new Set<string>();
  for (const r of rows.slice(0, 50)) {
    if (r) Object.keys(r).forEach((k) => cols.add(k));
  }
  return [{ name: tableName, columns: Array.from(cols) }];
}

// ── Normalização de números no formato brasileiro ────────────────────────────
// Converte "R$ 103.379,00" -> 103379, "45,2%" -> 45.2, "1.234,56" -> 1234.56.
// Mantém como texto o que não for claramente um número (nomes, datas, códigos).
function coerceBRNumber(v: any): any {
  if (typeof v !== "string") return v;
  const s = v.trim();
  if (!s) return v;

  const hasCurrency = /r\$/i.test(s);
  const hasPercent = /%/.test(s);
  const core = s.replace(/r\$/i, "").replace(/%/g, "").replace(/\s/g, "");

  const brGrouped = /^-?\d{1,3}(\.\d{3})+(,\d+)?$/; // 103.379,00 | 1.234
  const brDecimal = /^-?\d+,\d+$/; // 45,2 | 103379,00

  if (brGrouped.test(core)) {
    const n = Number(core.replace(/\./g, "").replace(",", "."));
    return isNaN(n) ? v : n;
  }
  if (brDecimal.test(core)) {
    const n = Number(core.replace(",", "."));
    return isNaN(n) ? v : n;
  }
  // "R$ 1000" ou "20%" (inteiro puro com marcador) também vira número
  if ((hasCurrency || hasPercent) && /^-?\d+$/.test(core)) {
    return Number(core);
  }
  return v;
}

function normalizeRow(row: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const k of Object.keys(row)) out[k] = coerceBRNumber(row[k]);
  return out;
}

// ── Parsers ──────────────────────────────────────────────────────────────────

function parseDelimited(text: string): Record<string, any>[] {
  const parsed = Papa.parse<Record<string, any>>(text.trim(), {
    header: true,
    skipEmptyLines: true,
    dynamicTyping: true,
  });
  return (parsed.data || [])
    .filter((r) => r && Object.keys(r).length > 0)
    .slice(0, MAX_ROWS)
    .map(normalizeRow);
}

function parsePasted(text: string): Record<string, any>[] {
  const t = text.trim();
  if (t.startsWith("[") || t.startsWith("{")) {
    try {
      const j = JSON.parse(t);
      const arr = Array.isArray(j) ? j : [j];
      return arr.slice(0, MAX_ROWS).map(normalizeRow);
    } catch {
      /* não é JSON — cai para parsing delimitado (CSV/TSV) */
    }
  }
  return parseDelimited(t);
}

async function fetchSheetCsv(sheetUrl: string): Promise<string> {
  const m = sheetUrl.match(/\/d\/([a-zA-Z0-9-_]+)/);
  if (!m) throw new Error("Link do Google Sheets inválido. Copie a URL completa da planilha.");
  // Respeita a aba (gid) escolhida no link — senão o Google devolve a 1ª aba.
  const gidMatch = sheetUrl.match(/[?#&]gid=([0-9]+)/);
  const gidParam = gidMatch ? `&gid=${gidMatch[1]}` : "";
  const url = `https://docs.google.com/spreadsheets/d/${m[1]}/gviz/tq?tqx=out:csv${gidParam}`;
  const resp = await fetch(url, { cache: "no-store" });
  if (!resp.ok) {
    throw new Error("Não foi possível acessar a planilha. Verifique se o compartilhamento é 'Qualquer pessoa com o link'.");
  }
  const csv = await resp.text();
  if (csv.trim().startsWith("<!DOCTYPE html>")) {
    throw new Error("A planilha parece privada. Mude o compartilhamento para 'Qualquer pessoa com o link' (Leitor).");
  }
  return csv;
}

// ── Ingestão de fontes de arquivo / texto / planilha ─────────────────────────

export async function ingestSource(opts: {
  type: string;
  tableName: string;
  sheetUrl?: string;
  fileText?: string;
  fileBase64?: string;
  pastedData?: string;
}): Promise<IngestResult> {
  const { type, tableName } = opts;
  let rows: Record<string, any>[] = [];

  if (type === "GOOGLESHEETS") {
    if (!opts.sheetUrl) throw new Error("URL da planilha ausente.");
    rows = parseDelimited(await fetchSheetCsv(opts.sheetUrl));
  } else if (type === "CSV_PARQUET_FILE") {
    if (opts.fileBase64) {
      const XLSX = await import("xlsx");
      const buf = Buffer.from(opts.fileBase64, "base64");
      const wb = XLSX.read(buf, { type: "buffer" });
      const first = wb.SheetNames[0];
      rows = (XLSX.utils.sheet_to_json(wb.Sheets[first], { defval: null }) as Record<string, any>[])
        .slice(0, MAX_ROWS)
        .map(normalizeRow);
    } else if (opts.fileText) {
      rows = parseDelimited(opts.fileText);
    } else {
      throw new Error("Conteúdo do arquivo ausente.");
    }
  } else if (type === "PASTE") {
    if (!opts.pastedData) throw new Error("Nenhum dado colado.");
    rows = parsePasted(opts.pastedData);
  } else {
    throw new Error(`Tipo de fonte não suportado para ingestão direta: ${type}`);
  }

  if (rows.length === 0) {
    throw new Error("Nenhuma linha encontrada. Verifique se há um cabeçalho e se o formato está correto.");
  }

  return { rows, schema: deriveSchema(tableName, rows), rowCount: rows.length };
}

// ── Bancos de dados reais (PostgreSQL / MySQL) ───────────────────────────────

function groupColumns(pairs: { table: string; column: string }[]): SchemaTable[] {
  const map = new Map<string, string[]>();
  for (const { table, column } of pairs) {
    if (!map.has(table)) map.set(table, []);
    map.get(table)!.push(column);
  }
  return Array.from(map.entries()).map(([name, columns]) => ({ name, columns }));
}

function pgSsl(cs: string): false | { rejectUnauthorized: boolean } {
  if (/localhost|127\.0\.0\.1/.test(cs)) return false;
  if (/sslmode=disable/i.test(cs)) return false;
  return { rejectUnauthorized: false };
}

/** Testa e introspecta um banco real, retornando o esquema de tabelas/colunas. */
export async function introspectDatabase(type: string, connectionString: string): Promise<IngestResult> {
  if (type === "POSTGRESQL") {
    const pg = await import("pg");
    const client = new pg.Client({ connectionString, connectionTimeoutMillis: 10000, ssl: pgSsl(connectionString) });
    await client.connect();
    try {
      const res = await client.query(
        `SELECT table_name, column_name
         FROM information_schema.columns
         WHERE table_schema NOT IN ('pg_catalog','information_schema')
         ORDER BY table_name, ordinal_position`
      );
      const schema = groupColumns(res.rows.map((r: any) => ({ table: r.table_name, column: r.column_name })));
      return { rows: [], schema, rowCount: 0 };
    } finally {
      await client.end();
    }
  }

  if (type === "MYSQL") {
    const mysql = await import("mysql2/promise");
    const conn = await mysql.createConnection(connectionString);
    try {
      const [rows]: any = await conn.query(
        `SELECT TABLE_NAME AS t, COLUMN_NAME AS c
         FROM information_schema.columns
         WHERE TABLE_SCHEMA = DATABASE()
         ORDER BY TABLE_NAME, ORDINAL_POSITION`
      );
      const schema = groupColumns((rows as any[]).map((r) => ({ table: r.t, column: r.c })));
      return { rows: [], schema, rowCount: 0 };
    } finally {
      await conn.end();
    }
  }

  throw new Error(`Tipo de banco não suportado: ${type}`);
}

// ── Execução de query (a fonte selecionada é a única verdade) ─────────────────

export interface ConnectionLike {
  type: string;
  name: string;
  connectionString?: string | null;
  sheetUrl?: string | null;
  sampleData?: string | null;
  schemaJson?: string | null;
}

export async function runQuery(connection: ConnectionLike, sql: string): Promise<Record<string, any>[]> {
  const clean = sql.trim().replace(/;+\s*$/, "");
  if (!clean) throw new Error("Query vazia.");

  // 1) Bancos reais: executa ao vivo no próprio banco
  if (connection.type === "POSTGRESQL") {
    const pg = await import("pg");
    const cs = connection.connectionString!;
    const client = new pg.Client({ connectionString: cs, connectionTimeoutMillis: 10000, ssl: pgSsl(cs) });
    await client.connect();
    try {
      const res = await client.query(clean);
      return res.rows as Record<string, any>[];
    } finally {
      await client.end();
    }
  }
  if (connection.type === "MYSQL") {
    const mysql = await import("mysql2/promise");
    const conn = await mysql.createConnection(connection.connectionString!);
    try {
      const [rows]: any = await conn.query(clean);
      return rows as Record<string, any>[];
    } finally {
      await conn.end();
    }
  }

  // 2) Fontes de arquivo/planilha/colar: roda o SQL de verdade via AlaSQL
  let rows: Record<string, any>[];
  if (connection.type === "GOOGLESHEETS" && connection.sheetUrl) {
    // planilha sempre ao vivo (dados frescos)
    rows = parseDelimited(await fetchSheetCsv(connection.sheetUrl));
  } else {
    rows = JSON.parse(connection.sampleData || "[]");
  }

  const schema: SchemaTable[] = connection.schemaJson
    ? JSON.parse(connection.schemaJson)
    : deriveSchema(slugTableName(connection.name), rows);
  const tableName = schema[0]?.name || slugTableName(connection.name);

  const alasql = (await import("alasql")).default as any;
  try {
    alasql.tables[tableName] = { data: rows };
    const result = alasql(clean);
    return Array.isArray(result) ? result : [];
  } catch (e: any) {
    throw new Error(
      `Erro ao executar o SQL sobre os dados da fonte: ${e.message}. ` +
        `Dica: use o nome de tabela "${tableName}" (mostrado no Esquema da Fonte).`
    );
  } finally {
    delete alasql.tables[tableName];
  }
}

// ── Formatação determinística do resultado para o formato de cada widget ──────

function formatValue(v: any): string {
  const n = Number(v);
  if (v !== null && v !== "" && !isNaN(n) && typeof v !== "boolean") {
    return n.toLocaleString("pt-BR");
  }
  return String(v ?? "—");
}

function isNumericColumn(rows: Record<string, any>[], col: string): boolean {
  const sample = rows.slice(0, 20).map((r) => r[col]).filter((v) => v !== null && v !== undefined && v !== "");
  if (sample.length === 0) return false;
  return sample.every((v) => typeof v === "number" || !isNaN(Number(v)));
}

export function formatForWidget(type: string, rows: Record<string, any>[]): any {
  if (!rows || rows.length === 0) {
    if (type === "KPI_CARD") return { value: "—", change: "", isPositive: true, subtext: "Sem resultados" };
    return [];
  }

  const cols = Object.keys(rows[0]);
  const numericCol = cols.find((c) => isNumericColumn(rows, c));
  const labelCol = cols.find((c) => c !== numericCol) || cols[0];

  if (type === "KPI_CARD") {
    const first = rows[0];
    const raw = numericCol ? first[numericCol] : first[cols[0]];
    return { value: formatValue(raw), change: "", isPositive: true, subtext: numericCol || cols[0] };
  }

  if (type === "TABLE") {
    return rows.slice(0, 100);
  }

  // LINE / BAR / PIE — precisa de { name, value }
  return rows.slice(0, 100).map((r) => ({
    name: String(r[labelCol] ?? ""),
    value: numericCol ? Number(r[numericCol]) || 0 : 0,
  }));
}
