import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, request, test } from "@playwright/test";
import { Pool } from "pg";
import {
  closeMarket,
  placeOrder,
  type MarketSpecInput,
} from "../../src/market.js";
import {
  createOpenMarket,
  finalizeResolution,
  proposeResolution,
} from "../../src/lifecycle.js";
import { buildServer } from "../../src/server.js";
import { createFundedUsers } from "../m2-helpers.js";
import { afterDisputeWindow, grantRole } from "../m3-helpers.js";
import {
  cleanupTestDatabase,
  createUser,
  issueTestToken,
  resetAndMigrate,
} from "../helpers.js";

const BROWSER_ORIGIN_HOST = "http://localhost";
const MARKET_QUESTION = "Will the browser test event resolve YES?";
const SECOND_MARKET_QUESTION = "Will another browser test event resolve YES?";

let ownerPool: Pool | undefined;
let appPool: Pool | undefined;
let server: ReturnType<typeof buildServer> | undefined;
let origin = "";
let marketId = "";
let marketCreatorId = "";
let resolverId = "";
let complianceReviewerId = "";

test.describe.configure({ mode: "serial" });

async function findAvailablePort(): Promise<number> {
  const listener = createServer();
  await new Promise<void>((resolveListen, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", resolveListen);
  });
  const address = listener.address();
  if (!address || typeof address === "string") {
    throw new Error("Could not allocate a local browser-test port");
  }
  await new Promise<void>((resolveClose, reject) => {
    listener.close((error) => (error ? reject(error) : resolveClose()));
  });
  return address.port;
}

function marketSpec(question: string): Partial<MarketSpecInput> {
  const now = Date.now();
  return {
    productType: "event_contract",
    question,
    primarySourceName: "Browser test source",
    primarySourceUrl: "https://example.com/browser-test",
    fallbackSourceName: "Browser test fallback",
    fallbackSourceUrl: "https://example.com/browser-test-fallback",
    resolutionTimezone: "UTC",
    closeTime: new Date(now + 3_600_000).toISOString(),
    tieBreakRule: "Use the official result",
    postponementRule: "Wait for the official result",
    cancellationRule: "void_at_price",
    cancellationVoidPriceCents: 50,
    lastTradeFallbackPriceCents: 50,
    maxResolutionTime: new Date(now + 7_200_000).toISOString(),
    disputeWindowMinutes: 1,
    disputeDecisionDeadlineMinutes: 4320,
  };
}

async function captureScreenshot(
  page: import("@playwright/test").Page,
  name: string
): Promise<void> {
  if (process.env.UPDATE_M7_SCREENSHOTS !== "1") {
    return;
  }
  const directory = resolve("docs/design/m7");
  await mkdir(directory, { recursive: true });
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(50);
  const captureState = await page.evaluate(() => {
    const header = document.querySelector<HTMLElement>(".market-header");
    const dock = document.querySelector<HTMLElement>(
      "#detail-mobile-ticket-dock"
    );
    const state = {
      headerStyle: header?.getAttribute("style") ?? null,
      dockWasHidden: dock?.hasAttribute("hidden") ?? null,
    };
    header?.style.setProperty("position", "static", "important");
    dock?.setAttribute("hidden", "");
    return state;
  });
  try {
    await page.screenshot({
      path: resolve(directory, name),
      fullPage: true,
      animations: "disabled",
    });
  } finally {
    await page.evaluate((state) => {
      const header = document.querySelector<HTMLElement>(".market-header");
      const dock = document.querySelector<HTMLElement>(
        "#detail-mobile-ticket-dock"
      );
      if (header) {
        if (state.headerStyle === null) {
          header.removeAttribute("style");
        } else {
          header.setAttribute("style", state.headerStyle);
        }
      }
      if (dock && state.dockWasHidden === false) {
        dock.removeAttribute("hidden");
      }
    }, captureState);
  }
}

async function expectNoHorizontalOverflow(
  page: import("@playwright/test").Page
): Promise<void> {
  const hasOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth
  );
  expect(hasOverflow).toBe(false);
}

test.beforeAll(async () => {
  const databaseUrls = await resetAndMigrate();
  ownerPool = new Pool({ connectionString: databaseUrls.ownerDatabaseUrl });
  appPool = new Pool({ connectionString: databaseUrls.appDatabaseUrl });

  const marketCreator = await createUser(ownerPool);
  const resolver = await createUser(ownerPool);
  const complianceReviewer = await createUser(ownerPool);
  marketCreatorId = marketCreator.userId;
  resolverId = resolver.userId;
  complianceReviewerId = complianceReviewer.userId;
  await Promise.all([
    grantRole(ownerPool, marketCreatorId, "market_creator"),
    grantRole(ownerPool, resolverId, "resolver"),
    grantRole(ownerPool, complianceReviewerId, "compliance"),
  ]);

  const market = await createOpenMarket(appPool, {
    actorId: marketCreatorId,
    symbol: `BROWSER_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
    spec: marketSpec(MARKET_QUESTION),
  });
  marketId = market.marketId;
  await createOpenMarket(appPool, {
    actorId: marketCreatorId,
    symbol: `BROWSER_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
    spec: marketSpec(SECOND_MARKET_QUESTION),
  });

  const makers = await createFundedUsers(ownerPool, appPool, 3, 20_000n);
  const opposingMaker = makers[0];
  const depthMakerOne = makers[1];
  const depthMakerTwo = makers[2];
  if (!opposingMaker || !depthMakerOne || !depthMakerTwo) {
    throw new Error("Browser market makers were not created");
  }
  for (const [maker, outcome, priceCents, quantity] of [
    [opposingMaker, "NO", 50, 10n],
    [depthMakerOne, "YES", 40, 10n],
    [depthMakerTwo, "YES", 35, 8n],
  ] as const) {
    await placeOrder(appPool, {
      actorId: maker.userId,
      idempotencyKey: randomUUID(),
      marketId,
      side: "buy",
      outcome,
      priceCents,
      quantity,
    });
  }

  origin = `${BROWSER_ORIGIN_HOST}:${await findAvailablePort()}`;
  server = buildServer({
    pool: appPool,
    auth: {
      browserOrigin: origin,
      trustedCountryHeader: "x-praxis-country",
      trustedRegionHeader: "x-praxis-region",
      sessionTtlSeconds: 3600,
      passwordMinLength: 12,
      loginRateLimitPerMinute: 10_000,
      signupRateLimitPerHour: 10_000,
    },
    limits: {
      readRateLimitPerMinute: 10_000,
      quoteRateLimitPerMinute: 10_000,
      adminReadRateLimitPerMinute: 10_000,
    },
  });
  await server.listen({
    host: "127.0.0.1",
    port: Number(new URL(origin).port),
  });
});

test.afterAll(async () => {
  if (server) {
    await server.close();
  }
  await Promise.all([appPool?.end(), ownerPool?.end()]);
  await cleanupTestDatabase();
});

test("signup through a real browser, trade, portfolio export, and public verifier", async ({
  page,
  browser,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });

  const anonymousContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
  });
  try {
    const anonymousPage = await anonymousContext.newPage();
    await anonymousPage.goto(`${origin}/help`);
    await expect(
      anonymousPage.getByRole("heading", { name: "How PRAXIS works" })
    ).toBeVisible();
    await expect(
      anonymousPage.getByRole("heading", { name: "Orders and quotes" })
    ).toBeVisible();
    await expect(anonymousPage.locator(".help-glossary")).toHaveCount(4);
    await expect(anonymousPage.locator(".help-main")).toContainText(
      "Public log"
    );
    await expect(anonymousPage.locator(".public-header")).toContainText(
      "PLAY MONEY — no cash value"
    );
    await expect(
      anonymousPage.locator(".public-header").getByRole("link", { name: "Log in" })
    ).toBeVisible();
    await expectNoHorizontalOverflow(anonymousPage);
    await captureScreenshot(anonymousPage, "browser-help-anonymous-390.png");

    await anonymousPage.goto(`${origin}/markets/${marketId}/log`);
    await expect(
      anonymousPage.locator("#public-log-entries .public-log-entry").first()
    ).toBeVisible();
    await expect(anonymousPage.locator("#public-log-gate")).toBeHidden();
    await expect(anonymousPage.locator("#public-log-verify")).toBeEnabled();
    await anonymousPage.locator("#public-log-verify").click();
    await expect(anonymousPage.locator("#public-log-status")).toContainText(
      /^Verified \d+ entries/
    );
    await expect(anonymousPage.locator(".public-header")).toContainText(
      "PLAY MONEY — no cash value"
    );
    await expectNoHorizontalOverflow(anonymousPage);
    await captureScreenshot(anonymousPage, "browser-public-log-anonymous-390.png");
  } finally {
    await anonymousContext.close();
  }

  await page.goto(`${origin}/signup`);
  await expect(
    page.getByRole("heading", { name: "Create your account" })
  ).toBeVisible();
  await expect(page.locator("#auth-submit")).toBeEnabled();

  const handle = `browser_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const password = `Browser-${randomUUID()}-safe`;
  await page.getByLabel("Handle").fill(handle);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.locator("#auth-status")).toContainText(
    "1,000.00 PLAY was added"
  );
  await expect(page.locator("#auth-submit")).toHaveText("Continue to PRAXIS");
  await captureScreenshot(page, "browser-play-grant-confirmation-390.png");
  await page.locator("#auth-submit").click();
  await expect(page).toHaveURL(`${origin}/`);
  await expect(page.locator("#market-grid .market-card").first()).toBeVisible();
  await expect(page.locator("[data-play-wallet-available]")).toHaveText(
    "1,000.00 PLAY"
  );
  await expect(page.locator("[data-play-wallet-reserved]")).toHaveText(
    "0.00 PLAY"
  );
  await expect(page.locator("[data-get-more-play]")).toBeDisabled();
  await expect(page.locator("#play-faucet-status")).toContainText(
    /below 50\.00 PLAY/i
  );
  await captureScreenshot(page, "browser-play-wallet-signup-390.png");
  const meResponse = await page.request.get(`${origin}/v1/me`);
  expect(meResponse.status()).toBe(200);
  const signupBody = (await meResponse.json()) as { user: { id: string } };

  await page.goto(`${origin}/kyc`);
  await expect(
    page.getByRole("heading", { name: "Identity status" })
  ).toBeVisible();
  await expect(page.locator("[data-play-wallet-available]")).toHaveText(
    "1,000.00 PLAY"
  );
  await page.getByLabel("Country code").fill("US");
  await page.getByLabel("Region or state (if applicable)").fill("NV");
  await page.getByRole("button", { name: "Submit for review" }).click();
  await expect(page.locator(".kyc-status-value")).toHaveText(
    "Pending compliance review"
  );

  const reviewerToken = await issueTestToken(
    appPool!,
    complianceReviewerId
  );
  const reviewerRequest = await request.newContext();
  try {
    const rejection = await reviewerRequest.patch(
      `${origin}/v1/admin/users/${signupBody.user.id}/kyc`,
      {
        headers: { authorization: `Bearer ${reviewerToken}` },
        data: { kycStatus: "rejected" },
      }
    );
    expect(rejection.status(), await rejection.text()).toBe(200);
    await page.getByRole("button", { name: "Refresh status" }).click();
    await expect(page.locator(".kyc-status-value")).toHaveText("Rejected");
    await expect(page.locator(".kyc-status-card")).toHaveAttribute(
      "data-status",
      "rejected"
    );
    await expect(page.locator(".kyc-step.is-error")).toHaveAttribute(
      "aria-current",
      "step"
    );
    await expect(page.locator(".kyc-explanation")).toHaveText(
      "Your previous submission was rejected. You may correct your residency details and submit again."
    );
    await expect(page.getByLabel("Country code")).toHaveValue("US");
    await expect(page.getByLabel("Region or state (if applicable)")).toHaveValue(
      "NV"
    );
    await expect(
      page.getByRole("button", { name: "Submit for review" })
    ).toBeEnabled();
    await expectNoHorizontalOverflow(page);
    await captureScreenshot(page, "browser-kyc-rejected-390.png");

    await page.getByLabel("Region or state (if applicable)").fill("CA");
    await page.getByRole("button", { name: "Submit for review" }).click();
    await expect(page.locator(".kyc-status-value")).toHaveText(
      "Pending compliance review"
    );

    await page.setViewportSize({ width: 1440, height: 1000 });
    await expectNoHorizontalOverflow(page);
    await captureScreenshot(page, "browser-kyc-rejected-1440.png");
    await page.setViewportSize({ width: 390, height: 844 });

    const approval = await reviewerRequest.patch(
      `${origin}/v1/admin/users/${signupBody.user.id}/kyc`,
      {
        headers: { authorization: `Bearer ${reviewerToken}` },
        data: {
          kycStatus: "verified",
          residencyCountry: "US",
          residencyRegion: "CA",
        },
      }
    );
    expect(approval.status(), await approval.text()).toBe(200);
  } finally {
    await reviewerRequest.dispose();
  }
  await page.getByRole("button", { name: "Refresh status" }).click();
  await expect(page.locator(".kyc-status-value")).toHaveText("Verified");
  await expect(page.locator("[data-play-wallet-available]")).toHaveText(
    "1,000.00 PLAY"
  );

  await page.goto(`${origin}/help`);
  await expect(page.locator("#help-header .play-wallet-header")).toBeVisible();
  await expect(page.locator("[data-play-wallet-available]")).toHaveText(
    "1,000.00 PLAY"
  );
  await page.goto(`${origin}/admin`);
  await expect(page.locator(".admin-page .play-wallet-header")).toBeVisible();
  await expect(page.locator("[data-play-wallet-available]")).toHaveText(
    "1,000.00 PLAY"
  );

  await page.goto(`${origin}/`);
  const search = page.locator("#market-search-mobile-input");
  await search.fill(MARKET_QUESTION);
  await page.locator("#market-search-mobile button[type=submit]").click();
  const mainMarketCard = page
    .locator("#market-grid .market-card")
    .filter({ hasText: MARKET_QUESTION });
  await expect(mainMarketCard).toHaveCount(1);
  await expect(
    page.locator("#market-grid .market-card").filter({
      hasText: SECOND_MARKET_QUESTION,
    })
  ).toHaveCount(0);
  await page.locator("#market-status-filter").selectOption("open");
  await expect(mainMarketCard).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await expectNoHorizontalOverflow(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await mainMarketCard.click();

  await expect(page.locator("#detail-content")).toBeVisible();
  await expect(page.locator("#detail-question")).toHaveText(MARKET_QUESTION);
  await expect(
    page.locator("#detail-book-content .detail-depth-bar")
  ).toHaveCount(3);
  await expect(
    page.locator("#detail-book-content .detail-depth-bar").first()
  ).toHaveAttribute("aria-label", /cumulative depth/i);
  await expect(page.locator("#detail-mobile-ticket-open")).toBeVisible();

  await page.keyboard.press("Tab");
  const keyboardFocusStyle = await page.evaluate(() => {
    const active = document.activeElement;
    if (!active || active === document.body) {
      return null;
    }
    const style = getComputedStyle(active);
    return {
      visible: active.matches(":focus-visible"),
      outlineStyle: style.outlineStyle,
      outlineWidth: style.outlineWidth,
    };
  });
  expect(keyboardFocusStyle).toMatchObject({
    visible: true,
    outlineStyle: "solid",
    outlineWidth: "2px",
  });

  await page.locator("#detail-mobile-ticket-open").click();
  await page.locator("#detail-ticket-price").fill("50");
  await page.locator("#detail-ticket-budget").fill("10.00");
  await page.getByRole("button", { name: "Get quote" }).click();
  await expect(page.locator("#detail-quote-preview")).toBeVisible();
  await page.getByRole("button", { name: "Place limit order" }).click();
  await expect(page.locator("#detail-ticket-status")).toContainText(
    "Order accepted"
  );
  await expect(page.locator("[data-play-wallet-available]")).toContainText(
    "PLAY"
  );
  await expect(page.locator("[data-play-wallet-reserved]")).not.toHaveText(
    "0.00 PLAY"
  );

  const cancelOrder = page.locator(
    "#detail-open-orders-content button[data-cancel-order]"
  );
  await expect(cancelOrder).toHaveCount(1);
  await expect(cancelOrder).toHaveAccessibleName(/cancel.*YES.*order/i);
  await expect(
    page.locator("#detail-book-content .detail-depth-bar")
  ).toHaveCount(3);
  await page.locator("#detail-ticket-close").click();
  await expectNoHorizontalOverflow(page);
  await captureScreenshot(page, "browser-play-wallet-order-390.png");
  await captureScreenshot(page, "browser-order-book-open-orders-390.png");

  await page.setViewportSize({ width: 1440, height: 1000 });
  await expectNoHorizontalOverflow(page);
  await captureScreenshot(page, "browser-order-book-open-orders-1440.png");

  await page.setViewportSize({ width: 390, height: 844 });
  await cancelOrder.click();
  await expect(page.locator("#detail-open-orders-content")).toContainText(
    "You have no open orders in this market."
  );
  await expect(page.locator("[data-play-wallet-reserved]")).toHaveText(
    "0.00 PLAY"
  );
  const availableAfterCancel = await page
    .locator("[data-play-wallet-available]")
    .textContent();
  await page.getByRole("link", { name: "Portfolio" }).click();
  await expect(
    page.getByRole("heading", { name: "Portfolio" })
  ).toBeVisible();
  const mainPositionCard = page.locator(".portfolio-position-card").filter({
    hasText: MARKET_QUESTION,
  });
  await expect(mainPositionCard).toBeVisible();
  await expect(page.locator("#portfolio-export")).toBeEnabled();
  await expect(page.locator("#portfolio-positions")).toHaveAttribute(
    "aria-busy",
    "false"
  );
  await expect(page.locator("#portfolio-orders")).toHaveAttribute(
    "aria-busy",
    "false"
  );

  const availableBeforeHide = await page
    .locator("#portfolio-summary .portfolio-summary-card")
    .filter({ hasText: "Available PLAY" })
    .locator("strong")
    .textContent();
  expect(availableBeforeHide).toMatch(/\d/);
  const heldSharesText = await mainPositionCard
    .locator(".portfolio-metric")
    .filter({ hasText: "Shares" })
    .locator("dd")
    .textContent();
  expect(heldSharesText).toMatch(/^[1-9]/);
  const heldShares = (heldSharesText ?? "").replace(/,/g, "");

  await page.locator("#portfolio-privacy-toggle").click();
  await expect(page.locator("#portfolio-privacy-toggle")).toHaveText(
    "Show balances"
  );
  await expect(page.locator("#portfolio-privacy-toggle")).toHaveAttribute(
    "aria-pressed",
    "true"
  );
  await expect(page.locator("#portfolio-privacy-note")).toBeVisible();
  await expect(page.locator("[data-play-wallet-available]")).toHaveText(
    "Hidden"
  );
  await expect(page.locator("[data-play-wallet-reserved]")).toHaveText(
    "Hidden"
  );
  await expect(
    page
      .locator("#portfolio-summary .portfolio-summary-card")
      .filter({ hasText: "Available PLAY" })
      .locator("strong")
  ).toHaveText("Hidden");
  await expect(
    page
      .locator("#portfolio-summary .portfolio-summary-card")
      .filter({ hasText: "Reserved PLAY" })
      .locator("strong")
  ).toHaveText("Hidden");
  await expect(
    page
      .locator("#portfolio-summary .portfolio-summary-card")
      .filter({ hasText: "Realized PnL" })
      .locator("strong")
  ).toHaveText("Hidden");
  await expect(
    mainPositionCard
      .locator(".portfolio-metric")
      .filter({ hasText: "Shares" })
      .locator("dd")
  ).toHaveText(heldSharesText ?? "");
  await expect(
    mainPositionCard
      .locator(".portfolio-metric")
      .filter({ hasText: "Cost basis" })
      .locator("dd")
  ).toHaveText("Hidden");
  await expect(
    mainPositionCard
      .locator(".portfolio-metric")
      .filter({ hasText: "Estimated taker fee to exit" })
      .locator("dd")
  ).toHaveText("Hidden");
  await expect(
    mainPositionCard
      .locator(".portfolio-metric")
      .filter({ hasText: "Fees paid" })
      .locator("dd")
  ).toHaveText(/Hidden|Unavailable/);
  await expectNoHorizontalOverflow(page);
  await captureScreenshot(page, "browser-portfolio-hidden-390.png");

  await page.locator("#portfolio-refresh").click();
  await expect(page.locator("#portfolio-positions")).toHaveAttribute(
    "aria-busy",
    "false"
  );
  await expect(page.locator("#portfolio-orders")).toHaveAttribute(
    "aria-busy",
    "false"
  );
  await expect(page.locator("#portfolio-privacy-toggle")).toHaveText(
    "Show balances"
  );
  await expect(
    page
      .locator("#portfolio-summary .portfolio-summary-card")
      .filter({ hasText: "Available PLAY" })
      .locator("strong")
  ).toHaveText("Hidden");
  await expect(page.locator("#portfolio-privacy-note")).toBeVisible();

  await page.setViewportSize({ width: 1440, height: 1000 });
  await expectNoHorizontalOverflow(page);
  await captureScreenshot(page, "browser-portfolio-hidden-1440.png");
  const downloadPromise = page.waitForEvent("download");
  await page.locator("#portfolio-export").click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/^praxis-portfolio-.*\.csv$/);
  const downloadPath = await download.path();
  if (!downloadPath) {
    throw new Error("Playwright did not create the portfolio CSV download");
  }
  const csv = await readFile(downloadPath, "utf8");
  expect(csv).toContain(MARKET_QUESTION);
  expect(csv).toContain("position");
  expect(csv).not.toContain("Hidden");
  expect(csv).toContain(`"${heldShares}"`);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator("#portfolio-privacy-toggle").click();
  await expect(page.locator("#portfolio-privacy-toggle")).toHaveText(
    "Hide balances"
  );
  await expect(page.locator("#portfolio-privacy-toggle")).toHaveAttribute(
    "aria-pressed",
    "false"
  );
  await expect(page.locator("#portfolio-privacy-note")).toBeHidden();
  await expect(page.locator("[data-play-wallet-available]")).toHaveText(
    availableBeforeHide ?? ""
  );
  await expect(
    page
      .locator("#portfolio-summary .portfolio-summary-card")
      .filter({ hasText: "Available PLAY" })
      .locator("strong")
  ).toHaveText(availableBeforeHide ?? "");
  await expectNoHorizontalOverflow(page);
  await captureScreenshot(page, "browser-portfolio-export-390.png");

  await page.setViewportSize({ width: 1440, height: 1000 });
  await expectNoHorizontalOverflow(page);
  await captureScreenshot(page, "browser-portfolio-export-1440.png");
  await page.setViewportSize({ width: 390, height: 844 });

  const sellLink = mainPositionCard.locator(".portfolio-sell-link");
  await expect(sellLink).toHaveAttribute(
    "href",
    `/markets/${marketId}?side=sell&outcome=YES`
  );
  await sellLink.click();
  await expect(page).toHaveURL(
    `${origin}/markets/${marketId}?side=sell&outcome=YES`
  );
  await expect(page.locator("#detail-ticket-dialog")).toBeVisible();
  await expect(
    page.locator("#detail-ticket-side button[data-side=sell]")
  ).toHaveAttribute("aria-pressed", "true");
  await expect(
    page.locator("#detail-ticket-outcome button[data-outcome=YES]")
  ).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#detail-ticket-price")).toHaveValue("40");
  await expect(page.locator("#detail-ticket-quantity")).toHaveValue(heldShares);
  await expect(page.locator("#detail-quick-pick-status")).toContainText(
    "Sell YES prefilled at best bid 40¢"
  );
  await expect(page.locator("#detail-ticket-status")).toContainText(
    "Review the quote before placing"
  );
  await expect(page.locator("#detail-quote-preview")).toBeHidden();
  await expectNoHorizontalOverflow(page);
  await captureScreenshot(page, "browser-sell-prefill-390.png");
  await page.locator("#detail-get-quote").click();
  await expect(page.locator("#detail-quote-preview")).toBeVisible();
  await expect(page.locator("#detail-quote-preview")).toContainText(
    "Estimated immediate proceeds"
  );
  await expect(page.locator("#detail-place-order")).toBeVisible();
  await expect(page.locator("#detail-ticket-price")).toHaveValue("40");
  await expect(page.locator("#detail-ticket-quantity")).toHaveValue(heldShares);
  await page.locator("#detail-ticket-close").click();
  await expect(page.locator("#detail-ticket-dialog")).not.toBeVisible();
  await page.setViewportSize({ width: 1440, height: 1000 });
  await expectNoHorizontalOverflow(page);
  await captureScreenshot(page, "browser-sell-prefill-1440.png");
  await page.setViewportSize({ width: 390, height: 844 });

  await closeMarket(appPool!, {
    actorId: marketCreatorId,
    idempotencyKey: randomUUID(),
    marketId,
  });
  await proposeResolution(appPool!, {
    actorId: resolverId,
    idempotencyKey: randomUUID(),
    marketId,
    outcome: "YES",
    evidenceUrl: "https://example.com/browser-test-result",
    notes: "The browser journey fixture resolves YES.",
  });
  const finalized = await finalizeResolution(appPool!, {
    actorId: resolverId,
    idempotencyKey: randomUUID(),
    marketId,
    effectiveNow: afterDisputeWindow(2 * 60 * 1000),
  });
  expect(finalized.result.status).toBe("resolved");

  await page.goto(`${origin}/portfolio`);
  const settledPosition = page
    .locator(".portfolio-position-card")
    .filter({ hasText: MARKET_QUESTION });
  await expect(settledPosition).toBeVisible();
  await expect(
    settledPosition.locator(".portfolio-metric").filter({ hasText: "Shares" })
    .locator("dd")
  ).toHaveText("0");
  await expect(settledPosition).toContainText("Market status: resolved.");
  const availableAfterSettlement = await page
    .locator("[data-play-wallet-available]")
    .textContent();
  expect(BigInt((availableAfterSettlement ?? "").replace(/\D/g, ""))).toBeGreaterThan(
    BigInt((availableAfterCancel ?? "").replace(/\D/g, ""))
  );
  await expect(page.locator("#portfolio-activity")).toContainText("PLAY grant");
  await expect(page.locator("#portfolio-activity")).toContainText("Order placed");
  await expect(page.locator("#portfolio-activity")).toContainText("filled");
  await expect(page.locator("#portfolio-activity")).toContainText(
    "Market settled YES"
  );
  await captureScreenshot(page, "browser-play-wallet-settled-390.png");

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${origin}/markets/${marketId}/log`);
  await expect(page.locator("#public-log-entries .public-log-entry").first()).toBeVisible();
  await expect(page.locator("#public-log-verify")).toBeEnabled();
  await page.locator("#public-log-verify").click();
  await expect(page.locator("#public-log-status")).toContainText(
    /^Verified \d+ entries/
  );
  await expectNoHorizontalOverflow(page);
  await captureScreenshot(page, "browser-public-verifier-390.png");

  await page.setViewportSize({ width: 1440, height: 1000 });
  await expectNoHorizontalOverflow(page);
  await captureScreenshot(page, "browser-public-verifier-1440.png");
});
