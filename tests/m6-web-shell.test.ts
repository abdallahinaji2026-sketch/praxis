import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { readFile } from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";
import { buildServer } from "../src/server.js";
import {
  cleanupTestDatabase,
  createUser,
  getTestDatabaseUrls,
  issueTestToken,
  resetAndMigrate,
} from "./helpers.js";
import { grantRole } from "./m3-helpers.js";

const SESSION_COOKIE = "__Host-praxis_session";
const BROWSER_ORIGIN = "http://localhost:3000";

let appPool: Pool;
let ownerPool: Pool;

beforeAll(async () => {
  const databaseUrls = await resetAndMigrate();
  ownerPool = new Pool({ connectionString: databaseUrls.ownerDatabaseUrl });
  appPool = new Pool({ connectionString: getTestDatabaseUrls().appDatabaseUrl });
});

afterAll(async () => {
  await Promise.all([appPool.end(), ownerPool.end()]);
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
    "/kyc",
    "/admin",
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
      const kycPage = await server.inject({
        method: "GET",
        url: "/kyc",
        headers: { cookie: `${SESSION_COOKIE}=${token}` },
      });
      const publicLogPage = await server.inject({
        method: "GET",
        url: "/markets/00000000-0000-0000-0000-000000000001/log",
        headers: { cookie: `${SESSION_COOKIE}=${token}` },
      });
      const adminPage = await server.inject({
        method: "GET",
        url: "/admin",
        headers: { cookie: `${SESSION_COOKIE}=${token}` },
      });

      expect(response.statusCode).toBe(200);
      expect(portfolioPage.statusCode).toBe(200);
      expect(kycPage.statusCode).toBe(200);
      expect(publicLogPage.statusCode).toBe(200);
      expect(adminPage.statusCode).toBe(200);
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

  it("returns only the authenticated user's server-assigned admin roles", async () => {
    const user = await createUser(appPool);
    const other = await createUser(appPool);
    await grantRole(ownerPool, user.userId, "resolver");
    const token = await issueTestToken(appPool, user.userId);
    const server = makeServer();
    try {
      const response = await server.inject({
        method: "GET",
        url: "/v1/me/admin-roles",
        headers: { authorization: `Bearer ${token}` },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ roles: ["resolver"] });
      expect(response.body).not.toContain(other.userId);

      const noRole = await server.inject({
        method: "GET",
        url: "/v1/me/admin-roles",
        headers: {
          authorization: `Bearer ${await issueTestToken(appPool, other.userId)}`,
        },
      });
      expect(noRole.statusCode).toBe(200);
      expect(noRole.json()).toEqual({ roles: [] });

      const crossUser = await server.inject({
        method: "GET",
        url: `/v1/me/admin-roles?userId=${other.userId}`,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(crossUser.statusCode).toBe(400);
      expect(crossUser.body).not.toContain(other.userId);

      const anonymous = await server.inject({
        method: "GET",
        url: "/v1/me/admin-roles",
      });
      expect(anonymous.statusCode).toBe(401);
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

  it("uses cookie CSRF and idempotency headers for admin lifecycle writes", async () => {
    const appSource = await readFile(
      path.join(process.cwd(), "web", "app.js"),
      "utf8"
    );
    const sourceFile = ts.createSourceFile(
      "app.js",
      appSource,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.JS
    );
    const functions = new Map<string, string>();
    for (const statement of sourceFile.statements) {
      if (ts.isFunctionDeclaration(statement) && statement.name) {
        functions.set(statement.name.text, statement.getText(sourceFile));
      }
    }

    const helperSource = [
      functions.get("readCookie"),
      functions.get("cookieMutationHeaders"),
      functions.get("adminRequestOptions"),
    ];
    expect(helperSource.every(Boolean)).toBe(true);

    const program = `
      const csrfCookieName = "__Host-praxis_csrf";
      ${helperSource.join("\n")}
      JSON.stringify(adminRequestOptions({ reason: "reviewed" }, "retry-key"))
    `;
    const options = vm.runInNewContext(program, {
      document: { cookie: "__Host-praxis_csrf=synthetic-csrf-value" },
    });

    expect(JSON.parse(options)).toEqual({
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-auth-transport": "cookie",
        "x-csrf-token": "synthetic-csrf-value",
        "idempotency-key": "retry-key",
      },
      body: JSON.stringify({ reason: "reviewed" }),
    });
    expect(() =>
      vm.runInNewContext(program, { document: { cookie: "" } })
    ).toThrow("The security check is missing");
  });

  it("offers emergency VOID only for market states accepted by the lifecycle", async () => {
    const appSource = await readFile(
      path.join(process.cwd(), "web", "app.js"),
      "utf8"
    );
    const sourceFile = ts.createSourceFile(
      "app.js",
      appSource,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.JS
    );
    const functions = new Map<string, string>();
    for (const statement of sourceFile.statements) {
      if (ts.isFunctionDeclaration(statement) && statement.name) {
        functions.set(statement.name.text, statement.getText(sourceFile));
      }
    }

    const eligibleMarkets = functions.get("emergencyVoidMarkets") ?? "";
    const emergencyVoidRenderer = functions.get("renderAdminEmergencyVoid") ?? "";
    expect(eligibleMarkets).not.toBe("");
    expect(emergencyVoidRenderer).toContain(
      "emergencyVoidMarkets(adminState.markets)"
    );

    const markets = [
      { symbol: "open", status: "open" },
      { symbol: "closed", status: "closed" },
      { symbol: "proposed", status: "proposed" },
      { symbol: "resolved", status: "resolved" },
      { symbol: "voided", status: "voided" },
    ];
    const result = vm.runInNewContext(
      `${eligibleMarkets}\nJSON.stringify(emergencyVoidMarkets(${JSON.stringify(markets)}))`
    );
    expect(JSON.parse(result).map((market: { status: string }) => market.status))
      .toEqual(["open", "closed"]);
  });
});
