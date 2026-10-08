"use server";

import { prisma } from "@/lib/prisma";
import { revalidatePath } from "next/cache";

import { requireAuth } from "@/lib/auth";
import { canAdd } from "@/lib/plan-limits";
import { ingestSource, introspectDatabase, slugTableName } from "@/lib/datasource";

export async function getConnections() {
  const user = await requireAuth();
  return prisma.dataConnection.findMany({
    where: { userId: user.id },
    orderBy: { createdAt: "desc" },
  });
}

export interface CreateConnectionInput {
  name: string;
  type: string; // POSTGRESQL | MYSQL | GOOGLESHEETS | CSV_PARQUET_FILE | PASTE
  connectionString?: string;
  sheetUrl?: string;
  fileUrl?: string;
  // Conteúdo bruto para ingestão real
  fileText?: string;     // CSV como texto
  fileBase64?: string;   // Excel (.xlsx) em base64
  pastedData?: string;   // Colar (CSV/TSV/JSON)
}

export async function createConnection(data: CreateConnectionInput) {
  const user = await requireAuth();

  // Verificar limite do plano
  const currentCount = await prisma.dataConnection.count({
    where: { userId: user.id },
  });
  const planType = user.subscription?.planType || "FREE";
  const check = canAdd("connections", currentCount, planType);
  if (!check.allowed) {
    throw new Error(`Limite de conexões do plano ${planType} atingido (${check.limit}). Faça upgrade para adicionar mais.`);
  }

  const tableName = slugTableName(data.name);
  let sampleData: string | null = null;
  let schemaJson: string | null = null;
  let rowCount: number | null = null;

  // Ingestão REAL da fonte (é aqui que a conexão passa a "ler de verdade")
  if (data.type === "POSTGRESQL" || data.type === "MYSQL") {
    if (!data.connectionString) throw new Error("String de conexão obrigatória para bancos de dados.");
    // Introspecta o banco (também valida credenciais/acesso). Lança erro se falhar.
    const result = await introspectDatabase(data.type, data.connectionString);
    schemaJson = JSON.stringify(result.schema);
    rowCount = null; // dados ficam no banco; a query roda ao vivo
  } else if (data.type === "GOOGLESHEETS" || data.type === "CSV_PARQUET_FILE" || data.type === "PASTE") {
    const result = await ingestSource({
      type: data.type,
      tableName,
      sheetUrl: data.sheetUrl,
      fileText: data.fileText,
      fileBase64: data.fileBase64,
      pastedData: data.pastedData,
    });
    sampleData = JSON.stringify(result.rows);
    schemaJson = JSON.stringify(result.schema);
    rowCount = result.rowCount;
  } else {
    throw new Error(`Tipo de fonte desconhecido: ${data.type}`);
  }

  const newConn = await prisma.dataConnection.create({
    data: {
      userId: user.id,
      name: data.name,
      type: data.type,
      connectionString: data.connectionString || null,
      sheetUrl: data.sheetUrl || null,
      fileUrl: data.fileUrl || null,
      sampleData,
      schemaJson,
      rowCount,
      isActive: true,
    },
  });

  revalidatePath("/dashboard");
  revalidatePath("/dashboard/connections");
  return { id: newConn.id, name: newConn.name, rowCount, tableName };
}

/**
 * Testa a conexão de VERDADE.
 * - Bancos: tenta conectar e introspectar o esquema.
 * - Sheets/CSV/Excel/Colar: tenta ingerir e conta as linhas/colunas.
 * Retorna um resumo para exibir na UI (nº de tabelas/linhas/colunas).
 */
export async function testConnection(data: CreateConnectionInput): Promise<{
  success: boolean;
  message: string;
  tables?: number;
  rows?: number;
  columns?: number;
}> {
  try {
    if (data.type === "POSTGRESQL" || data.type === "MYSQL") {
      if (!data.connectionString) throw new Error("Informe a string de conexão.");
      const result = await introspectDatabase(data.type, data.connectionString);
      const cols = result.schema.reduce((acc, t) => acc + t.columns.length, 0);
      return {
        success: true,
        message: `Conectado! ${result.schema.length} tabela(s) e ${cols} coluna(s) encontradas.`,
        tables: result.schema.length,
        columns: cols,
      };
    }

    const result = await ingestSource({
      type: data.type,
      tableName: slugTableName(data.name),
      sheetUrl: data.sheetUrl,
      fileText: data.fileText,
      fileBase64: data.fileBase64,
      pastedData: data.pastedData,
    });
    const cols = result.schema[0]?.columns.length || 0;
    return {
      success: true,
      message: `Fonte lida! ${result.rowCount} linha(s) e ${cols} coluna(s) detectadas.`,
      rows: result.rowCount,
      columns: cols,
    };
  } catch (err: any) {
    return { success: false, message: err.message || "Falha ao testar a fonte." };
  }
}

export async function deleteConnection(id: string) {
  await prisma.widget.updateMany({
    where: { connectionId: id },
    data: { connectionId: null },
  });

  const deletedConn = await prisma.dataConnection.delete({
    where: { id },
  });

  revalidatePath("/dashboard");
  revalidatePath("/dashboard/connections");
  return deletedConn;
}
