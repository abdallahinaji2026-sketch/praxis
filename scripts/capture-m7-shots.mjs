import { randomUUID } from "node:crypto";
import { mkdir, readdir, unlink } from "node:fs/promises";
import { chromium } from "@playwright/test";

const BASE = (process.env.SHOT_BASE ?? "http://localhost:3211").replace(/\/$/, "");
const OUT = process.env.SHOT_OUT ?? "docs/design/m7/shots";
const HANDLE = process.env.SHOT_HANDLE ?? "m6demo_trader";
const PASSWORD = process.env.SHOT_PASSWORD;
const COMPLIANCE_HANDLE = process.env.SHOT_COMPLIANCE_HANDLE ?? "m6demo_compliance";
const COMPLIANCE_PASSWORD = process.env.SHOT_COMPLIANCE_PASSWORD;
const WIDTHS = [390, 1440];
const tagFor = (width) => (width === 390 ? "390" : "1440");

if (!PASSWORD) {
  throw new Error("SHOT_PASSWORD is required");
}

await mkdir(OUT, { recursive: true });
for (const entry of await readdir(OUT)) {
  if (entry.endsWith(".png")) {
    await unlink(`${OUT}/${entry}`);
  }
}

const captured = [];
const skipped = [];

async function shot(page, name, { fullPage = true } = {}) {
  await page.screenshot({ path: `${OUT}/${name}.png`, fullPage });
  captured.push(name);
  console.log(`captured ${name}`);
}

async function login(page, handle, password) {
  await page.goto(`${BASE}/login`);
  await page.getByLabel("Handle").fill(handle);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: /log in/i }).click();
  await page.waitForURL(`${BASE}/`, { timeout: 15000 });
}

async function firstMarketUrl(page) {
  await page.goto(`${BASE}/`);
  await page.waitForSelector("#market-grid .market-card", { timeout: 15000 });
  const href = await page.locator("#market-grid a.market-card").first().getAttribute("href");
  if (!href) {
    throw new Error("Could not read the first market link");
  }
  return new URL(href, BASE).toString();
}

async function waitForPortfolio(page) {
  await page.waitForSelector("#portfolio-summary .portfolio-summary-card", {
    timeout: 15000,
  });
  await page.waitForTimeout(700);
}

let browser;
try {
  browser = await chromium.launch();
  const context = await browser.newContext();
  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  await login(page, HANDLE, PASSWORD);

  const helpResponse = await context.request.get(`${BASE}/help`);
  const hasHelp = helpResponse.status() === 200;

  const marketUrl = await firstMarketUrl(page);
  const marketId = marketUrl.split("/markets/")[1]?.split("/")[0] ?? "";

  for (const width of WIDTHS) {
    const tag = tagFor(width);
    await page.setViewportSize({ width, height: 900 });

    // Market list (signed in).
    await page.goto(`${BASE}/`);
    await page.waitForSelector("#market-grid .market-card", { timeout: 15000 });
    await page.waitForTimeout(350);
    await shot(page, `market-list-${tag}`);

    // Market detail.
    await page.goto(marketUrl);
    await page.waitForSelector("#detail-question", { timeout: 15000 });
    await page.waitForSelector("#detail-content:not([hidden])", { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(650);
    await shot(page, `market-detail-${tag}`);

    // Order ticket state.
    if (width === 390) {
      const dock = page.locator("#detail-mobile-ticket-open");
      if ((await dock.count()) > 0) {
        await dock.click();
        await page.waitForSelector("#detail-ticket-dialog[open]", { timeout: 5000 });
        await page.waitForTimeout(250);
        await shot(page, `order-ticket-${tag}`, { fullPage: false });
        await page.keyboard.press("Escape");
      } else {
        skipped.push(`order-ticket-${tag}`);
      }
    } else {
      const yesPrice = page.locator("#detail-yes-price");
      if ((await yesPrice.count()) > 0 && (await yesPrice.isVisible())) {
        await yesPrice.click();
        await page.waitForTimeout(300);
        await shot(page, `order-ticket-${tag}`);
      } else {
        skipped.push(`order-ticket-${tag}`);
      }
    }

    // Authenticated public log.
    await page.goto(`${marketUrl}/log`);
    await page.waitForSelector("#public-log-title", { timeout: 15000 });
    await page.waitForSelector("#public-log-entries .public-log-entry", {
      timeout: 15000,
    }).catch(() => {});
    await page.waitForTimeout(500);
    await shot(page, `public-log-${tag}`);

    // Portfolio / wallet / PLAY activity.
    await page.goto(`${BASE}/portfolio`);
    await waitForPortfolio(page);
    await shot(page, `portfolio-${tag}`);

    // KYC (verified seed account).
    await page.goto(`${BASE}/kyc`);
    await page.waitForSelector(".kyc-status-value", { timeout: 15000 });
    await page.waitForTimeout(350);
    await shot(page, `kyc-${tag}`);

    // Admin (signed-in trader without an admin role).
    await page.goto(`${BASE}/admin`);
    await page.waitForSelector(".admin-page", { timeout: 15000 });
    await page.waitForTimeout(900);
    await shot(page, `admin-${tag}`);

    // Help (signed in), only present after the M7 help page landed.
    if (hasHelp) {
      await page.goto(`${BASE}/help`);
      await page.waitForSelector("#main-content h1", { timeout: 15000 });
      await page.waitForTimeout(700);
      await shot(page, `help-${tag}`);
    } else {
      skipped.push(`help-${tag}`);
    }

    // Loading market list.
    await page.route("**/v1/markets*", () => {});
    await page.goto(`${BASE}/`);
    await page.waitForSelector("#market-grid[aria-busy='true']", { timeout: 10000 });
    await page.waitForTimeout(200);
    await shot(page, `loading-market-list-${tag}`, { fullPage: false });
    await page.unroute("**/v1/markets*");

    // Empty market list.
    await page.goto(`${BASE}/`);
    await page.waitForSelector("#market-grid .market-card", { timeout: 15000 });
    const mobileSearch = page.locator("#market-search-mobile-input");
    const useMobileSearch =
      width === 390 && (await mobileSearch.count()) > 0 && (await mobileSearch.isVisible());
    const searchSelector = useMobileSearch
      ? "#market-search-mobile-input"
      : "#market-search-input";
    await page.fill(searchSelector, "zzzz-no-such-market-zzzz");
    await page.waitForSelector("#market-grid[aria-busy='false']", { timeout: 10000 });
    await page.waitForTimeout(550);
    await shot(page, `empty-market-list-${tag}`);

    // Error market list.
    await page.route("**/v1/markets*", (route) =>
      route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "server_error" }),
      })
    );
    await page.goto(`${BASE}/`);
    await page.waitForSelector("#market-grid[aria-busy='false']", {
      state: "attached",
      timeout: 10000,
    });
    await page.waitForTimeout(650);
    await shot(page, `error-market-list-${tag}`);
    await page.unroute("**/v1/markets*");

    // Error portfolio.
    await page.route("**/v1/me/portfolio*", (route) =>
      route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "server_error" }),
      })
    );
    await page.goto(`${BASE}/portfolio`);
    await page.waitForTimeout(1300);
    await shot(page, `error-portfolio-${tag}`);
    await page.unroute("**/v1/me/portfolio*");
  }

  // Anonymous screens.
  for (const width of WIDTHS) {
    const tag = tagFor(width);
    const anon = await browser.newContext({ viewport: { width, height: 900 } });
    const anonPage = await anon.newPage();
    await anonPage.goto(`${BASE}/login`);
    await anonPage.waitForTimeout(400);
    await shot(anonPage, `login-${tag}`);
    await anonPage.goto(`${BASE}/signup`);
    await anonPage.waitForTimeout(400);
    await shot(anonPage, `signup-${tag}`);
    await anonPage.goto(`${BASE}/`);
    await anonPage.waitForTimeout(600);
    await shot(anonPage, `market-list-anon-${tag}`);
    if (hasHelp) {
      await anonPage.goto(`${BASE}/help`);
      await anonPage.waitForSelector("#main-content h1", { timeout: 15000 });
      await anonPage.waitForTimeout(450);
      await shot(anonPage, `help-anonymous-${tag}`);
    } else {
      skipped.push(`help-anonymous-${tag}`);
    }
    if (marketId) {
      await anonPage.goto(`${BASE}/markets/${marketId}/log`);
      const hasAnonymousLog = await anonPage
        .waitForSelector("#public-log-title", { timeout: 5000 })
        .then(() => true)
        .catch(() => false);
      if (hasAnonymousLog) {
        await anonPage
          .waitForSelector("#public-log-entries .public-log-entry", {
            timeout: 15000,
          })
          .catch(() => {});
        await anonPage.waitForTimeout(450);
        await shot(anonPage, `public-log-anonymous-${tag}`);
      } else {
        skipped.push(`public-log-anonymous-${tag}`);
      }
    } else {
      skipped.push(`public-log-anonymous-${tag}`);
    }
    await anon.close();
  }

  // Fresh signup account: empty portfolio, pending KYC, rejected KYC.
  if (COMPLIANCE_PASSWORD) {
    const freshContext = await browser.newContext();
    const freshPage = await freshContext.newPage();
    const handle = `shot_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const password = `Shot-${randomUUID()}-safe`;

    await freshPage.goto(`${BASE}/signup`);
    await freshPage.getByLabel("Handle").fill(handle);
    await freshPage.getByLabel("Password").fill(password);
    await freshPage.getByRole("button", { name: "Create account" }).click();
    await freshPage.waitForFunction(
      () => {
        const button = document.querySelector("#auth-submit");
        return (
          window.location.pathname === "/" ||
          (button && /Continue to PRAXIS/i.test(button.textContent ?? ""))
        );
      },
      null,
      { timeout: 15000 }
    );
    const continueButton = freshPage.locator("#auth-submit");
    if (
      (await continueButton.count()) > 0 &&
      /Continue to PRAXIS/i.test((await continueButton.textContent()) ?? "")
    ) {
      await continueButton.click();
    }
    await freshPage.waitForURL(`${BASE}/`, { timeout: 15000 });

    for (const width of WIDTHS) {
      const tag = tagFor(width);
      await freshPage.setViewportSize({ width, height: 900 });
      await freshPage.goto(`${BASE}/portfolio`);
      await waitForPortfolio(freshPage);
      await freshPage.waitForTimeout(400);
      await shot(freshPage, `empty-portfolio-${tag}`);
    }

    // Submit KYC, capture pending state.
    await freshPage.setViewportSize({ width: 390, height: 900 });
    await freshPage.goto(`${BASE}/kyc`);
    await freshPage.waitForSelector(".kyc-status-value", { timeout: 15000 });
    await freshPage.getByLabel("Country code").fill("US");
    await freshPage.getByLabel("Region or state (if applicable)").fill("NV");
    await freshPage.getByRole("button", { name: /submit for review/i }).click();
    await freshPage.waitForFunction(
      () => /Pending/i.test(document.querySelector(".kyc-status-value")?.textContent ?? ""),
      null,
      { timeout: 15000 }
    );
    for (const width of WIDTHS) {
      const tag = tagFor(width);
      await freshPage.setViewportSize({ width, height: 900 });
      await freshPage.waitForTimeout(300);
      await shot(freshPage, `kyc-pending-${tag}`);
    }

    // Reject through the compliance account, then refresh the applicant view.
    const complianceContext = await browser.newContext();
    const compliancePage = await complianceContext.newPage();
    await login(compliancePage, COMPLIANCE_HANDLE, COMPLIANCE_PASSWORD);
    const userId = await freshPage.evaluate(async () => {
      const response = await fetch("/v1/me");
      const body = await response.json();
      return body.user.id;
    });
    const rejection = await compliancePage.evaluate(
      async ({ base, applicantId }) => {
        const csrf =
          document.cookie
            .split("; ")
            .find((part) => part.startsWith("__Host-praxis_csrf="))
            ?.split("=")[1] ?? "";
        const response = await fetch(`${base}/v1/admin/users/${applicantId}/kyc`, {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrf,
          },
          body: JSON.stringify({ kycStatus: "rejected" }),
        });
        return { status: response.status, body: await response.text() };
      },
      { base: BASE, applicantId: userId }
    );
    await complianceContext.close();
    if (rejection.status !== 200) {
      throw new Error(
        `Could not reject KYC for the screenshot account: ${rejection.status} ${rejection.body}`
      );
    }
    await freshPage.setViewportSize({ width: 390, height: 900 });
    await freshPage.getByRole("button", { name: /refresh status/i }).click();
    await freshPage.waitForFunction(
      () => /Rejected/i.test(document.querySelector(".kyc-status-value")?.textContent ?? ""),
      null,
      { timeout: 15000 }
    );
    for (const width of WIDTHS) {
      const tag = tagFor(width);
      await freshPage.setViewportSize({ width, height: 900 });
      await freshPage.waitForTimeout(350);
      await shot(freshPage, `kyc-rejected-${tag}`);
    }
    await freshContext.close();
  } else {
    skipped.push("empty-portfolio", "kyc-pending", "kyc-rejected");
  }

  console.log(`\nCaptured ${captured.length} screenshots into ${OUT}`);
  if (skipped.length > 0) {
    console.log(`Skipped (not present in this build): ${skipped.join(", ")}`);
  }
  if (pageErrors.length > 0) {
    console.log("PAGE ERRORS:", pageErrors);
  } else {
    console.log("no page errors");
  }
} finally {
  await browser?.close();
}
