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

function normalizeLineEndings(value: string): string {
  return value.replace(/\r\n?/g, "\n");
}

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

async function readAppFunctions(): Promise<Map<string, string>> {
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
  return functions;
}

describe("M6 protected web shell", () => {
  it.each([
    "/",
    "/markets/00000000-0000-0000-0000-000000000001",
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

  it("serves the public help page without redirecting", async () => {
    const server = makeServer();
    try {
      const response = await server.inject({ method: "GET", url: "/help" });
      expect(response.statusCode).toBe(200);
      expect(response.headers.location).toBeUndefined();
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.headers["content-security-policy"]).toContain(
        "default-src 'self'"
      );
      expect(response.headers["content-type"]).toContain("text/html");
      expect(response.body).toContain("/assets/app.js");
      expect(response.body).toContain("PLAY MONEY — no cash value");
    } finally {
      await server.close();
    }
  });

  it("serves the public log shell without redirecting", async () => {
    const server = makeServer();
    try {
      const shell = await server.inject({
        method: "GET",
        url: "/markets/00000000-0000-0000-0000-000000000001/log",
      });
      expect(shell.statusCode).toBe(200);
      expect(shell.headers.location).toBeUndefined();
      expect(shell.headers["cache-control"]).toBe("no-store");
      expect(shell.headers["content-security-policy"]).toContain(
        "default-src 'self'"
      );
      expect(shell.headers["content-type"]).toContain("text/html");
      expect(shell.body).toContain("/assets/app.js");
    } finally {
      await server.close();
    }
  });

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
      const [login, signup, script, ticketModule, verifierModule, style, icon, manifest] = await Promise.all([
        server.inject({ method: "GET", url: "/login" }),
        server.inject({ method: "GET", url: "/signup" }),
        server.inject({ method: "GET", url: "/assets/app.js" }),
        server.inject({ method: "GET", url: "/assets/order-ticket.js" }),
        server.inject({ method: "GET", url: "/assets/public-log-verifier.js" }),
        server.inject({ method: "GET", url: "/assets/app.css" }),
        server.inject({ method: "GET", url: "/assets/favicon.svg" }),
        server.inject({ method: "GET", url: "/assets/manifest.webmanifest" }),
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
      expect(manifest.statusCode).toBe(200);
      expect(login.headers["cache-control"]).toBe("no-store");
      expect(script.headers["cache-control"]).toBe("no-store");
      expect(ticketModule.headers["cache-control"]).toBe("no-store");
      expect(verifierModule.headers["cache-control"]).toBe("no-store");
      expect(style.headers["cache-control"]).toBe("no-store");
      expect(manifest.headers["cache-control"]).toBe("no-store");
      expect(script.headers["content-type"]).toContain("text/javascript");
      expect(ticketModule.headers["content-type"]).toContain("text/javascript");
      expect(verifierModule.headers["content-type"]).toContain("text/javascript");
      expect(manifest.headers["content-type"]).toContain("application/manifest+json");
      expect(ticketModule.body).toContain("parsePlayAmountCents");
      expect(normalizeLineEndings(verifierModule.body)).toBe(
        normalizeLineEndings(generatedVerifier)
      );
      expect(script.body).toContain("./public-log-verifier.js");
      expect(style.headers["content-type"]).toContain("text/css");
      expect(login.body).toContain("PLAY MONEY — no cash value");
      expect(login.body).toContain('rel="manifest" href="/assets/manifest.webmanifest"');
      expect(login.body).toContain('name="description"');
      expect(login.body).toContain('name="theme-color" content="#090a0c"');
      expect(login.body).toContain('name="mobile-web-app-capable" content="yes"');
      const manifestJson = JSON.parse(manifest.body);
      expect(manifestJson).toMatchObject({
        scope: "/",
        display: "standalone",
        theme_color: "#090a0c",
        background_color: "#090a0c",
      });
      expect(manifestJson.icons).toContainEqual({
        src: "/assets/favicon.svg",
        sizes: "any",
        type: "image/svg+xml",
        purpose: "any",
      });
      expect(manifestJson.icons).toContainEqual({
        src: "/assets/favicon.svg",
        sizes: "any",
        type: "image/svg+xml",
        purpose: "maskable",
      });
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

  it("returns to /kyc after login when the protected page redirected there", async () => {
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
    const safeNextPath = functions.get("safeNextPath");
    expect(safeNextPath).toBeTruthy();

    const resolveNext = (search: string) =>
      vm.runInNewContext(
        `${safeNextPath}\nsafeNextPath()`,
        {
          URL,
          URLSearchParams,
          window: {
            location: {
              origin: "http://localhost:3000",
              search,
            },
          },
        }
      );

    expect(resolveNext("?next=%2Fkyc")).toBe("/kyc");
    expect(resolveNext("?next=%2Fportfolio")).toBe("/portfolio");
    expect(resolveNext("?next=%2Fhelp")).toBe("/help");
    expect(resolveNext("?next=%2F%2Fevil.example")).toBe("/");
    expect(resolveNext("?next=%2Fkyc%3Ffoo%3Dbar")).toBe("/");
  });

  it("keeps portfolio privacy in memory and prefills sell orders only from a real best bid", async () => {
    const functions = await readAppFunctions();
    const privatePortfolioValue = functions.get("privatePortfolioValue");
    const consumeDetailSellPrefill = functions.get("consumeDetailSellPrefill");
    expect(privatePortfolioValue).toBeTruthy();
    expect(consumeDetailSellPrefill).toBeTruthy();

    const privacyProgram = `
      const portfolioState = { balancesHidden: false };
      ${privatePortfolioValue}
      const shown = privatePortfolioValue("10.00 PLAY");
      portfolioState.balancesHidden = true;
      const hidden = [
        privatePortfolioValue("10.00 PLAY"),
        privatePortfolioValue("Unavailable"),
        privatePortfolioValue("Unavailable — no reliable mark"),
      ];
      JSON.stringify({ shown, hidden });
    `;
    expect(JSON.parse(vm.runInNewContext(privacyProgram, {}))).toEqual({
      shown: "10.00 PLAY",
      hidden: ["Hidden", "Unavailable", "Unavailable — no reliable mark"],
    });

    const prefillProgram = `
      const marketDetailState = {
        marketId: "m-1",
        queryPrefill: { side: "sell", outcome: "YES" },
        ticket: {
          side: "buy",
          outcome: "YES",
          priceCents: "",
          quantity: "",
          quote: null,
          quoteInput: null,
          quoteError: "",
          submitError: "",
          quoteNotice: "",
        },
        resources: {
          detail: {
            data: {
              status: "open",
              pricing: {
                book: {
                  yes: { bids: [{ priceCents: 42 }] },
                  no: { bids: [] },
                },
              },
            },
          },
          positions: {
            data: {
              positions: [{ marketId: "m-1", outcome: "YES", shares: "10" }],
            },
            error: null,
          },
        },
      };
      function formatInteger(value) {
        return BigInt(value).toLocaleString();
      }
      ${consumeDetailSellPrefill}
      const openResult = consumeDetailSellPrefill();
      const ticketAfterOpen = { ...marketDetailState.ticket };
      const secondCall = consumeDetailSellPrefill();
      marketDetailState.queryPrefill = { side: "sell", outcome: "NO" };
      marketDetailState.resources.detail.data = {
        status: "open",
        pricing: { book: { yes: { bids: [] }, no: { bids: [] } } },
      };
      marketDetailState.resources.positions.data = {
        positions: [{ marketId: "m-1", outcome: "NO", shares: "5" }],
      };
      const noBidResult = consumeDetailSellPrefill();
      const ticketAfterNoBid = { ...marketDetailState.ticket };
      marketDetailState.queryPrefill = { side: "sell", outcome: "YES" };
      marketDetailState.resources.detail.data = {
        status: "closed",
        pricing: { book: { yes: { bids: [{ priceCents: 42 }] } } },
      };
      const closedResult = consumeDetailSellPrefill();
      const ticketAfterClosed = { ...marketDetailState.ticket };
      JSON.stringify({
        openResult,
        ticketAfterOpen,
        secondCall,
        noBidResult,
        ticketAfterNoBid,
        closedResult,
        ticketAfterClosed,
      });
    `;
    const prefill = JSON.parse(vm.runInNewContext(prefillProgram, {}));
    expect(prefill.openResult).toEqual({
      message:
        "Sell YES prefilled at best bid 42¢ for 10 shares you hold. Review the quote before placing.",
      openTicket: true,
    });
    expect(prefill.ticketAfterOpen).toMatchObject({
      side: "sell",
      outcome: "YES",
      priceCents: "42",
      quantity: "10",
    });
    expect(prefill.secondCall).toBeNull();
    expect(prefill.noBidResult.openTicket).toBe(true);
    expect(prefill.noBidResult.message).toContain(
      "No bid is available for NO right now"
    );
    expect(prefill.ticketAfterNoBid).toMatchObject({
      side: "sell",
      outcome: "NO",
      priceCents: "",
      quantity: "5",
    });
    expect(prefill.closedResult.openTicket).toBe(false);
    expect(prefill.closedResult.message).toContain("cannot be placed");
    expect(prefill.ticketAfterClosed).toMatchObject({
      priceCents: "",
      quantity: "",
    });

    const appSource = await readFile(
      path.join(process.cwd(), "web", "app.js"),
      "utf8"
    );
    expect(appSource).toContain('id="portfolio-privacy-toggle"');
    expect(appSource).toContain("side=sell&outcome=");
    expect(appSource).not.toContain("localStorage");
    expect(appSource).not.toContain("sessionStorage");
  });

  it("enables the admin close submit after selecting an open market", async () => {
    const functions = await readAppFunctions();
    const renderAdminClose = functions.get("renderAdminClose");
    expect(renderAdminClose).toBeTruthy();

    const program = `
      class FakeElement {
        constructor(tag, className = "", text = "") {
          this.tagName = tag.toUpperCase();
          this.className = className;
          this.textContent = text;
          this.children = [];
          this.listeners = {};
          this.disabled = false;
          this.value = "";
          this.type = "";
        }
        append(...nodes) {
          this.children.push(...nodes);
        }
        addEventListener(type, handler) {
          (this.listeners[type] ??= []).push(handler);
        }
        querySelector(selector) {
          for (const child of this.children) {
            if (
              selector === 'button[type="submit"]' &&
              child.tagName === "BUTTON" &&
              child.type === "submit"
            ) {
              return child;
            }
            const nested = child.querySelector(selector);
            if (nested) return nested;
          }
          return null;
        }
      }
      function findByTag(node, tag) {
        if (node.tagName === tag) return node;
        for (const child of node.children) {
          const found = findByTag(child, tag);
          if (found) return found;
        }
        return null;
      }
      function adminSection() {
        return new FakeElement("section");
      }
      function adminNode(tag, className, text) {
        return new FakeElement(tag, className, text);
      }
      function adminSelect(name, _options, selected) {
        const select = new FakeElement("select");
        select.name = name;
        if (selected) select.value = selected;
        return select;
      }
      function adminField(_label, control) {
        const field = new FakeElement("label");
        field.append(control);
        return field;
      }
      function renderAdminContent() {}
      function submitAdminClose() {}
      const adminState = {
        markets: [
          {
            marketId: "market-1",
            symbol: "MKT_ONE",
            question: "Open market one?",
            status: "open",
          },
        ],
        closeMarketId: "",
        closeAttempt: null,
      };
      ${renderAdminClose}
      const container = new FakeElement("div");
      renderAdminClose(container);
      const select = findByTag(container, "SELECT");
      const submit = findByTag(container, "BUTTON");
      const initialDisabled = submit.disabled;
      select.value = "market-1";
      select.listeners.change[0]();
      const afterSelectDisabled = submit.disabled;
      select.value = "";
      select.listeners.change[0]();
      const afterClearDisabled = submit.disabled;
      JSON.stringify({ initialDisabled, afterSelectDisabled, afterClearDisabled });
    `;

    expect(JSON.parse(vm.runInNewContext(program, {}))).toEqual({
      initialDisabled: true,
      afterSelectDisabled: false,
      afterClearDisabled: true,
    });
  });

  it("uses each M6 page's own logout button id", async () => {
    const functions = await readAppFunctions();
    const logout = functions.get("logout");
    expect(logout).toBeTruthy();

    const pageLogoutIds = [
      "logout",
      "detail-logout",
      "portfolio-logout",
      "kyc-logout",
      "admin-logout",
      "public-log-logout",
      "help-logout",
    ];
    const program = `
      const csrfCookieName = "__Host-praxis_csrf";
      function readCookie(name) {
        return name === csrfCookieName ? "csrf-token" : "";
      }
      const requests = [];
      async function requestJson(url, options) {
        requests.push({ url, options });
        return { revoked: true };
      }
      const replacements = [];
      const window = {
        location: { replace: (target) => replacements.push(target) },
      };
      const document = {
        querySelector(selector) {
          const ids = selector.split(",").map((part) => part.trim());
          return ids.includes("#" + globalThis.currentLogoutId)
            ? globalThis.currentButton
            : null;
        },
        createElement() {
          throw new Error("unexpected error path");
        },
      };
      ${logout}
      async function runCases(ids) {
        const outcomes = [];
        for (const id of ids) {
          globalThis.currentLogoutId = id;
          globalThis.currentButton = {
            disabled: false,
            textContent: "Log out",
            parentElement: { append() {} },
          };
          replacements.length = 0;
          const before = requests.length;
          await logout();
          outcomes.push({
            id,
            disabled: globalThis.currentButton.disabled,
            textContent: globalThis.currentButton.textContent,
            replacements: [...replacements],
            requests: requests.slice(before).map(({ url, options }) => ({
              url,
              method: options.method,
              csrf: options.headers["x-csrf-token"],
            })),
          });
        }
        return outcomes;
      }
      runCases(${JSON.stringify(pageLogoutIds)});
    `;

    const outcomes = await vm.runInNewContext(program, {});
    expect(outcomes).toEqual(
      pageLogoutIds.map((id) => ({
        id,
        disabled: true,
        textContent: "Logging out…",
        replacements: ["/login"],
        requests: [
          {
            url: "/v1/auth/revoke",
            method: "POST",
            csrf: "csrf-token",
          },
        ],
      }))
    );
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
