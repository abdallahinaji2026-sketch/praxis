export interface Config {
  ownerDatabaseUrl: string;
  appDatabaseUrl: string;
  host: string;
  port: number;
}

export const LOCAL_OWNER_DATABASE_URL = "postgres://praxis:praxis@localhost:5435/praxis";
export const LOCAL_APP_DATABASE_URL = "postgres://praxis_app:praxis_app@localhost:5435/praxis";

export function loadConfig(): Config {
  const port = Number(process.env.PORT ?? "3000");
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT must be an integer between 1 and 65535");
  }

  return {
    ownerDatabaseUrl: process.env.DATABASE_URL ?? LOCAL_OWNER_DATABASE_URL,
    appDatabaseUrl: process.env.APP_DATABASE_URL ?? LOCAL_APP_DATABASE_URL,
    host: process.env.HOST ?? "127.0.0.1",
    port,
  };
}
