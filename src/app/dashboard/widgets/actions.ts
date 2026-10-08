"use server";

import { prisma } from "@/lib/prisma";
import { revalidatePath } from "next/cache";
import { requireAuth } from "@/lib/auth";
import { canAdd } from "@/lib/plan-limits";
import { callUnifiedAI } from "@/lib/ai";
import { runQuery, formatForWidget, ingestSource, slugTableName } from "@/lib/datasource";

export async function getWidgetsWithRelations() {
  const user = await requireAuth();

  const page = await prisma.page.findFirst({
    where: { userId: user.id },
  });

  if (!page) return [];

  return prisma.widget.findMany({
    where: { pageId: page.id },
    include: {
      connection: {
        select: { name: true, type: true },
      },
      folder: {
        select: { name: true },
      },
    },
    orderBy: { sortOrder: "asc" },
  });
}

export async function getFormDependencies() {
  const user = await requireAuth();

  const page = await prisma.page.findFirst({
    where: { userId: user.id },
  });

  const connections = await prisma.dataConnection.findMany({
    where: { userId: user.id, isActive: true },
    select: { id: true, name: true, type: true },
  });

  const folders = page
    ? await prisma.folder.findMany({
        where: { pageId: page.id },
        select: { id: true, name: true },
      })
    : [];

  return { connections, folders };
}

export async function createWidget(data: {
  connectionId?: string;
  folderId?: string;
  title: string;
  type: string;
  query: string;
  cachedData: string;
}) {
  const user = await requireAuth();

  const page = await prisma.page.findFirst({
    where: { userId: user.id },
  });

  if (!page) throw new Error("Página pública não encontrada");

  const currentCount = await prisma.widget.count({
    where: { pageId: page.id },
  });

  const planType = user.subscription?.planType || "FREE";
  const check = canAdd("widgets", currentCount, planType);

  if (!check.allowed) {
    throw new Error(`Limite de widgets do plano ${planType} atingido (${check.limit}). Faça upgrade para adicionar mais.`);
  }

  const lastWidget = await prisma.widget.findFirst({
    where: { pageId: page.id },
    orderBy: { sortOrder: "desc" },
  });

  const nextOrder = (lastWidget?.sortOrder || 0) + 1;

  const newWidget = await prisma.widget.create({
    data: {
      pageId: page.id,
      connectionId: data.connectionId || null,
      folderId: data.folderId || null,
      title: data.title,
      type: data.type,
      query: data.query,
      cachedData: data.cachedData,
      sortOrder: nextOrder,
      lastRefreshed: new Date(),
    },
  });

  revalidatePath("/dashboard");
  revalidatePath("/dashboard/widgets");
  revalidatePath(`/${page.username}`);
  return newWidget;
}

export async function deleteWidget(id: string) {
  const deletedWidget = await prisma.widget.delete({
    where: { id },
  });

  const page = await prisma.page.findFirst({
    where: { id: deletedWidget.pageId },
  });

  revalidatePath("/dashboard");
  revalidatePath("/dashboard/widgets");
  if (page) {
    revalidatePath(`/${page.username}`);
  }
  return deletedWidget;
}

// ----------------------------------------------------------------------------
// ESQUEMA REAL DA FONTE SELECIONADA (tabelas + colunas de verdade)
// ----------------------------------------------------------------------------
export async function getSchemaSuggestions(connectionId: string) {
  try {
    const connection = await prisma.dataConnection.findUnique({
      where: { id: connectionId },
    });
    if (!connection) return { tables: [] };

    // Esquema real capturado na ingestão da conexão
    if (connection.schemaJson) {
      try {
        const tables = JSON.parse(connection.schemaJson);
        if (Array.isArray(tables) && tables.length > 0) return { tables };
      } catch {
        /* ignora e tenta reingerir abaixo */
      }
    }

    // Fallback para planilhas antigas sem snapshot: reingere ao vivo só o esquema
    if (connection.type === "GOOGLESHEETS" && connection.sheetUrl) {
      const res = await ingestSource({
        type: "GOOGLESHEETS",
        tableName: slugTableName(connection.name),
        sheetUrl: connection.sheetUrl,
      });
      return { tables: res.schema };
    }

    return { tables: [] };
  } catch (error) {
    console.error("Erro ao obter esquema real da fonte:", error);
    return { tables: [] };
  }
}

// ----------------------------------------------------------------------------
// EXECUÇÃO REAL: roda a query na fonte selecionada e formata para o widget.
// (Bancos: SQL ao vivo. Sheets/CSV/Excel/Colar: AlaSQL sobre os dados reais.)
// Sem IA aqui — os números vêm sempre da fonte, de forma determinística.
// ----------------------------------------------------------------------------
export async function generateMockDataFromSQL(
  connectionId: string,
  query: string,
  type: string,
  _provider: string = "gemini"
) {
  try {
    const connection = await prisma.dataConnection.findUnique({
      where: { id: connectionId },
    });
    if (!connection) throw new Error("Conexão de dados não encontrada.");

    const rows = await runQuery(connection, query);
    const formatted = formatForWidget(type, rows);

    return {
      success: true,
      cachedData: JSON.stringify(formatted, null, 2),
      rowCount: rows.length,
    };
  } catch (error: any) {
    console.error("Erro ao executar a query na fonte real:", error);
    return { success: false, error: error.message };
  }
}

// ----------------------------------------------------------------------------
// NLP -> SQL usando o ESQUEMA REAL da fonte e o PROVEDOR de IA escolhido.
// ----------------------------------------------------------------------------
export async function translateNLPToSQL(
  connectionId: string,
  nlpText: string,
  provider: string = "gemini"
) {
  try {
    const connection = await prisma.dataConnection.findUnique({
      where: { id: connectionId },
    });
    if (!connection) throw new Error("Conexão de dados não encontrada.");

    const { tables } = await getSchemaSuggestions(connectionId);
    if (!tables || tables.length === 0) {
      throw new Error("Esta fonte ainda não tem um esquema lido. Recadastre a conexão para importar os dados reais.");
    }
    const schemaDesc = JSON.stringify(tables);

    const dialect =
      connection.type === "POSTGRESQL"
        ? "PostgreSQL"
        : connection.type === "MYSQL"
        ? "MySQL"
        : "SQL padrão compatível com SQLite/AlaSQL";

    const quotingHint =
      connection.type === "POSTGRESQL"
        ? 'Envolva nomes de colunas/tabelas com espaços, acentos ou símbolos ($, %) em aspas duplas: "coluna".'
        : connection.type === "MYSQL"
        ? "Envolva nomes de colunas/tabelas com espaços, acentos ou símbolos ($, %) em crases: `coluna`."
        : "Envolva nomes de colunas/tabelas com espaços, acentos ou símbolos ($, %) em colchetes. Ex.: [vendas_realizado_R$].";

    const systemInstruction = `Você é um tradutor especialista de Linguagem Natural para consultas SQL no dialeto ${dialect}.
Receba o pedido do usuário em português e o esquema REAL de tabelas/colunas da fonte de dados dele.

Esquema real disponível (use EXATAMENTE estes nomes de tabelas e colunas):
${schemaDesc}

Regras:
1. Gere apenas UMA consulta SQL válida que responda ao pedido.
2. Use somente tabelas e colunas que existam no esquema acima. Nunca invente nomes.
3. Para totais/agregações use SUM(), COUNT(), AVG(), GROUP BY conforme necessário.
4. ${quotingHint}
5. NÃO use palavras reservadas como apelido (alias). Evite AS name, AS value, AS total, AS key.
   Prefira apelidos simples como rotulo, valor, qtd, soma, media.
6. Retorne ESTRITAMENTE um objeto JSON no formato: {"sql": "SUA QUERY AQUI"}
   Não adicione markdown, comentários ou texto fora do JSON.`;

    const userPrompt = `Pedido do usuário: "${nlpText}"
Gere o objeto JSON {"sql": "..."} com a consulta correspondente usando o esquema real informado.`;

    const raw = await callUnifiedAI({ systemInstruction, userPrompt, provider });

    const cleanSql = extractSql(raw);
    if (!cleanSql) throw new Error("A IA não retornou uma consulta SQL válida.");

    return { success: true, query: cleanSql };
  } catch (error: any) {
    console.error("Erro no tradutor NLP->SQL:", error);
    return { success: false, error: error.message };
  }
}

// Extrai a query SQL da resposta da IA, seja ela JSON {"sql":...} ou texto/markdown.
function extractSql(raw: string): string {
  let text = (raw || "").trim();

  // 1) Tenta JSON {"sql": "..."}
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed.sql === "string") return parsed.sql.trim();
  } catch {
    /* não era JSON puro */
  }

  // 2) Tenta achar um objeto JSON embutido
  const jsonMatch = text.match(/\{[\s\S]*"sql"[\s\S]*\}/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]);
      if (parsed && typeof parsed.sql === "string") return parsed.sql.trim();
    } catch {
      /* segue para limpeza de markdown */
    }
  }

  // 3) Remove blocos de código markdown e devolve o texto como SQL
  text = text
    .replace(/^```sql\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/```$/i, "")
    .trim();

  return text;
}
