import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Pacotes usados apenas no servidor (drivers de banco, parsers e motor SQL).
  // Não são empacotados pelo Turbopack — evita erros ao parsear dependências
  // opcionais (ex.: alasql -> react-native-fs) e usa o require nativo do Node.
  serverExternalPackages: ["alasql", "pg", "mysql2", "xlsx"],
};

export default nextConfig;
