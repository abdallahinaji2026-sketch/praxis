import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { readFile } from "node:fs/promises";
import path from "node:path";
import ts from "typescript";
import { buildServer } from "../src/server.js";
import {
  cleanupTestDatabase,
  createUser,
  getTestDatabaseUrls,
  issueTestToken,
  resetAndMigrate,
} from "./helpers.js";

const SESSION_COOKIE = "__Host-praxis_session";
const BROWSER_ORIGIN = "http://localhost:3000";

let appPool: Pool;

beforeAll(async () => {
  await resetAndMigrate();
  appPool = new Pool({ connectionString: getTestDatabaseUrls().appDatabaseUrl });
});

afterAll(async () => {
  await appPool.end();
  await cleanupTestDatabase();
});

function makeServer() {
  return buildServer({
    pool: appPool,
    auth: { browserOrigin: BROWSER_ORIGIN },
  });
}

describe("M6 protected web shell", () => {
  it.each([
    "/",
    "/markets/00000000-0000-0000-0000-000000000001",
    "/markets/00000000-0000-0000-0000-000000000001/log",
    "/portfolio",
  ])(
    "redirects unauthenticated visits to %s before serving the app",
    async (url) => {
      const server = makeServer();
      try {
        const response = await server.inject({ method: "GET", url });
        expect(response.statusCode).toBe(302);
        expect(response.headers.location).toBe(
          `/login?next=${encodeURIComponent(url)}`
        );
        expect(response.body).not.toContain("Market pages are coming next");
      } finally {
        await server.close();
      }
    }
  );

  it("serves the authenticated shell only with a valid session cookie", async () => {
    const user = await createUser(appPool);
    const token = await issueTestToken(appPool, user.userId);
    const server = makeServer();
    try {
      const response = await server.inject({
        method: "GET",
        url: "/",
        headers: { cookie: `${SESSION_COOKIE}=${token}` },
      });
      const portfolioPage = await server.inject({
        method: "GET",
        url: "/portfolio",
        headers: { cookie: `${SESSION_COOKIE}=${token}` },
      });
      const publicLogPage = await server.inject({
        method: "GET",
        url: "/markets/00000000-0000-0000-0000-000000000001/log",
        headers: { cookie: `${SESSION_COOKIE}=${token}` },
      });

      expect(response.statusCode).toBe(200);
      expect(portfolioPage.statusCode).toBe(200);
      expect(publicLogPage.statusCode).toBe(200);
      expect(response.headers["content-type"]).toContain("text/html");
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.headers["content-security-policy"]).toContain(
        "default-src 'self'"
      );
      expect(response.body).toContain("/assets/app.js");
      expect(response.body).not.toContain(token);
    } finally {
      await server.close();
    }
  });

  it("redirects when the session is expired, even if the cookie is still present", async () => {
    const user = await createUser(appPool);
    const token = await issueTestToken(appPool, user.userId, 1);
    const server = makeServer();
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 1_100));
      const response = await server.inject({
        method: "GET",
        url: "/",
        headers: { cookie: `${SESSION_COOKIE}=${token}` },
      });

      expect(response.statusCode).toBe(302);
      expect(response.headers.location).toBe("/login?next=%2F");
    } finally {
      await server.close();
    }
  });

  it("serves public auth screens and same-origin assets without private data", async () => {
    const server = makeServer();
    try {
      const [login, signup, script, ticketModule, verifierModule, style, icon] = await Promise.all([
        server.inject({ method: "GET", url: "/login" }),
        server.inject({ method: "GET", url: "/signup" }),
        server.inject({ method: "GET", url: "/assets/app.js" }),
        server.inject({ method: "GET", url: "/assets/order-ticket.js" }),
        server.inject({ method: "GET", url: "/assets/public-log-verifier.js" }),
        server.inject({ method: "GET", url: "/assets/app.css" }),
        server.inject({ method: "GET", url: "/assets/favicon.svg" }),
      ]);
      const verifierSource = await readFile(
        path.join(process.cwd(), "src", "publicLogVerifier.ts"),
        "utf8"
      );
      const generatedVerifier = ts.transpileModule(verifierSource, {
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ES2022,
        },
      }).outputText;

      expect(login.statusCode).toBe(200);
      expect(signup.statusCode).toBe(200);
      expect(script.statusCode).toBe(200);
      expect(ticketModule.statusCode).toBe(200);
      expect(verifierModule.statusCode).toBe(200);
      expect(style.statusCode).toBe(200);
      expect(icon.statusCode).toBe(200);
      expect(login.headers["cache-control"]).toBe("no-store");
      expect(script.headers["cache-control"]).toBe("no-store");
      expect(ticketModule.headers["cache-control"]).toBe("no-store");
      expect(verifierModule.headers["cache-control"]).toBe("no-store");
      expect(style.headers["cache-control"]).toBe("no-store");
      expect(script.headers["content-type"]).toContain("text/javascript");
      expect(ticketModule.headers["content-type"]).toContain("text/javascript");
      expect(verifierModule.headers["content-type"]).toContain("text/javascript");
      expect(ticketModule.body).toContain("parsePlayAmountCents");
      expect(verifierModule.body).toBe(generatedVerifier);
      expect(script.body).toContain("./public-log-verifier.js");
      expect(style.headers["content-type"]).toContain("text/css");
      expect(login.body).toContain("PLAY MONEY — no cash value");
      expect(script.body).not.toContain("localStorage");
      expect(script.body).not.toContain("sessionStorage");
    } finally {
      await server.close();
    }
  });
});
