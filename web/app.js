import {
  formatAveragePriceCents,
  parsePlayAmountCents,
  parseWholeShares,
  ticketErrorMessage,
} from "./order-ticket.js";
import { verifyPublicLogChain } from "./public-log-verifier.js";

const app = document.querySelector("#app");
const csrfCookieName = "__Host-praxis_csrf";
let loginCsrfToken = "";
const playWalletState = {
  wallet: null,
  error: "",
  loading: false,
  postingGrant: false,
  grantMessage: "",
  blockedUntil: null,
  pollTimer: null,
};
const marketState = {
  user: null,
  markets: [],
  categories: [],
  search: "",
  category: "",
  sort: "recent",
  marketStatusFilter: "all",
  nextCursor: null,
  loading: true,
  loadingMore: false,
  error: "",
  moreError: "",
  categoryError: "",
  requestId: 0,
  marketsController: null,
  popstateHandler: null,
};
const marketSortOptions = new Set([
  "recent",
  "closing_soon",
  "volume_24h",
  "symbol",
]);
const marketDetailState = {
  marketId: "",
  user: null,
  range: "7D",
  resources: {
    detail: { data: null, error: null, updatedAt: null },
    lifecycle: { data: null, error: null, updatedAt: null },
    book: { data: null, error: null, updatedAt: null },
    trades: { data: null, error: null, updatedAt: null },
    history: { data: null, error: null, updatedAt: null },
    wallet: { data: null, error: null, updatedAt: null },
    openOrders: { data: null, error: null, updatedAt: null },
    positions: { data: null, error: null, updatedAt: null },
  },
  ticket: {
    side: "buy",
    outcome: "YES",
    priceCents: "",
    budgetPlay: "",
    quantity: "",
    quote: null,
    quoteInput: null,
    quoteError: "",
    quoteNotice: "",
    quoteLoading: false,
    submitError: "",
    submission: null,
    submitLoading: false,
    cancelAttempts: new Map(),
    cancelingOrderId: null,
    quoteRequestId: 0,
  },
  inFlight: false,
  refreshAgain: false,
  queryPrefill: null,
  timer: null,
  controller: null,
  visibilityHandler: null,
  pageHideHandler: null,
  dispute: {
    reason: "",
    submission: null,
    loading: false,
    error: "",
    notice: "",
  },
  disputeDeadlineTimer: null,
};
const portfolioState = {
  user: null,
  wallet: null,
  walletError: "",
  positions: null,
  positionsError: "",
  orders: null,
  ordersError: "",
  activity: null,
  activityError: "",
  notice: "",
  loading: true,
  cancelingOrderId: null,
  loadingMoreOrders: false,
  cancelAttempts: new Map(),
  balancesHidden: false,
};
const publicLogState = {
  user: null,
  marketId: "",
  summary: null,
  entries: [],
  nextSequence: null,
  loading: true,
  verifying: false,
};
const kycState = {
  user: null,
  profile: null,
  draft: null,
  submitting: false,
  error: "",
  notice: "",
};
const adminState = {
  user: null,
  roles: null,
  markets: [],
  queue: [],
  disputes: [],
  kycQueue: [],
  kycQueueNextCursor: null,
  finalizationQueue: [],
  finalizationQueueNextCursor: null,
  notice: "",
  loading: true,
  roleError: "",
  marketsError: "",
  queueError: "",
  disputesError: "",
  kycQueueError: "",
  finalizationQueueError: "",
  kycDecisionAttempts: new Map(),
  closeAttempt: null,
  closeMarketId: "",
  proposalAttempt: null,
  decisionAttempts: new Map(),
  activeDecisionId: null,
  activeKycUserId: null,
  activeFinalizationId: null,
  finalizationAttempts: new Map(),
  voidAttempt: null,
  voidMarketId: "",
  voidConfirmed: false,
  voidLoading: false,
};

class ApiError extends Error {
  constructor(status, code, message, retryAfterMs = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

function retryAfterMilliseconds(value) {
  if (!value) {
    return null;
  }
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds * 1_000;
  }
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - Date.now());
}

async function requestJson(url, options = {}) {
  const response = await fetch(url, {
    credentials: "same-origin",
    cache: "no-store",
    ...options,
  });
  let body = {};
  try {
    body = await response.json();
  } catch {
    body = {};
  }
  if (!response.ok) {
    throw new ApiError(
      response.status,
      body.error,
      typeof body.message === "string" ? body.message : "The request could not be completed.",
      retryAfterMilliseconds(response.headers.get("retry-after"))
    );
  }
  return body;
}

function safeNextPath() {
  const candidate = new URLSearchParams(window.location.search).get("next");
  if (!candidate) {
    return "/";
  }
  try {
    const target = new URL(candidate, window.location.origin);
    if (
      target.origin !== window.location.origin ||
      target.search !== "" ||
      target.hash !== ""
    ) {
      return "/";
    }
    if (
      target.pathname === "/" ||
      target.pathname === "/portfolio" ||
      target.pathname === "/kyc" ||
      target.pathname === "/log" ||
      target.pathname === "/help" ||
      target.pathname === "/admin" ||
      /^\/markets\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/log$/i.test(
        target.pathname
      ) ||
      /^\/markets\/[A-Za-z0-9_-]+$/.test(target.pathname)
    ) {
      return target.pathname;
    }
  } catch {
    return "/";
  }
  return "/";
}

function setFormMessage(message) {
  const error = document.querySelector("#form-error");
  if (!error) {
    return;
  }
  error.textContent = message;
  error.hidden = message === "";
}

function setFormBusy(busy, buttonLabel) {
  const button = document.querySelector("#auth-submit");
  const status = document.querySelector("#auth-status");
  if (button) {
    button.disabled = busy;
    button.textContent = buttonLabel;
  }
  if (status) {
    status.textContent = busy ? "Checking your session…" : "";
  }
}

function friendlyAuthError(error) {
  if (error.code === "invalid_credentials") {
    return "That handle or password does not match.";
  }
  if (error.code === "browser_auth_unavailable") {
    return "Cookie sign-in is not enabled. Start the server with its browser origin configured.";
  }
  return error.message || "Something went wrong. Please try again.";
}

function renderAuth(mode, { ready = false, message = "" } = {}) {
  const signup = mode === "signup";
  const nextPath = safeNextPath();
  const query = nextPath === "/" ? "" : `?next=${encodeURIComponent(nextPath)}`;
  const title = signup ? "Create your account" : "Welcome back";
  const description = signup
    ? "Join the demo and explore questions with play money."
    : "Sign in to continue to your PRAXIS account.";
  const switchText = signup
    ? `Already have an account? <a href="/login${query}">Log in</a>`
    : `New to PRAXIS? <a href="/signup${query}">Create an account</a>`;

  app.innerHTML = `
    <div class="auth-page">
      <header class="auth-topbar">
        <a class="wordmark" href="/login" aria-label="PRAXIS home">
          <span class="brand-mark" aria-hidden="true">P</span>
          <span>PRAXIS</span>
        </a>
        <p class="play-label">PLAY MONEY — no cash value</p>
      </header>
      <main id="main-content" tabindex="-1" class="auth-layout">
        <section class="auth-intro" aria-labelledby="intro-title">
          <p class="eyebrow">A place to think in probabilities</p>
          <h1 id="intro-title">Practice markets with PLAY.</h1>
          <p>Explore clear questions and see how a practice market reflects what people think.</p>
          <div class="example-market" aria-label="Example market card">
            <div class="example-market-top">
              <span class="example-badge">Example</span>
              <span class="example-market-note">Illustrative prices</span>
            </div>
            <h2>Will the next month have 31 days?</h2>
            <div class="example-market-bottom">
              <div class="example-probability">
                <strong>64%</strong>
                <span>Market estimate</span>
              </div>
              <div class="example-prices" aria-label="Example prices">
                <span class="yes-text">YES <strong>64¢</strong></span>
                <span class="no-text">NO <strong>36¢</strong></span>
              </div>
            </div>
          </div>
        </section>
        <section class="auth-card" aria-labelledby="form-title">
          <p class="eyebrow">${signup ? "Get started" : "Your account"}</p>
          <h2 id="form-title">${title}</h2>
          <p class="card-description">${description}</p>
          ${signup ? '<p class="grant-note">Start with <strong>1,000 PLAY</strong> for practice. No real funds are used.</p>' : ""}
          <form id="auth-form">
            <div class="form-fields">
              <div class="field">
                <label for="handle">Handle</label>
                <input id="handle" name="handle" type="text" autocomplete="username" autocapitalize="none" spellcheck="false" required aria-required="true">
              </div>
              <div class="field">
                <label for="password">Password</label>
                <input id="password" name="password" type="password" autocomplete="${signup ? "new-password" : "current-password"}" ${signup ? 'minlength="12" aria-describedby="password-hint"' : ""} required aria-required="true">
                ${signup ? '<p class="field-hint" id="password-hint">Use at least 12 characters.</p>' : ""}
              </div>
              <p id="form-error" class="form-error" role="alert" hidden></p>
            </div>
            <button id="auth-submit" class="primary-button" type="submit" ${ready ? "" : "disabled"}>${signup ? "Create account" : "Log in"}</button>
            <p id="auth-status" class="field-hint" role="status" aria-live="polite"></p>
          </form>
          <p class="auth-switch">${switchText}</p>
        </section>
      </main>
      <footer class="auth-footer">For practice only · <a href="/help">Help and glossary</a></footer>
    </div>`;

  const form = document.querySelector("#auth-form");
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void submitAuthForm(mode);
  });
  setFormMessage(message);
}

function publicHeaderMarkup({ activePath = "", nextPath = "/", id = "" } = {}) {
  const nextQuery = nextPath === "/" ? "" : `?next=${encodeURIComponent(nextPath)}`;
  const headerId = id ? ` id="${id}"` : "";
  return `
    <header${headerId} class="market-header detail-header public-header">
      <div class="detail-header-main">
        <a class="wordmark" href="/" aria-label="PRAXIS markets">
          <span class="brand-mark" aria-hidden="true">P</span>
          <span>PRAXIS</span>
        </a>
        <nav class="app-nav" aria-label="Main navigation">
          <a href="/">Markets</a>
          <a href="/help"${activePath === "/help" ? ' aria-current="page"' : ""}>Help</a>
        </nav>
      </div>
      <div class="market-header-actions">
        <p class="play-label">PLAY MONEY — no cash value</p>
        <span class="public-header-auth">
          <a class="secondary-button" href="/login${nextQuery}">Log in</a>
          <a class="primary-button" href="/signup${nextQuery}">Create account</a>
        </span>
      </div>
    </header>`;
}

function renderHelpPage() {
  const terms = [
    [
      "Markets and prices",
      [
        [
          "Market",
          "A yes-or-no question with clear rules, sources, and a close time. A market can be open, closed, proposed for resolution, resolved, or voided.",
        ],
        [
          "Outcome",
          "Every market has two outcomes, YES and NO. Their prices sit on the same 0–100¢ scale and add up to about 100¢.",
        ],
        [
          "Market estimate",
          "A probability implied by the order book midpoint or the last executed trade. It is an estimate, not a promise.",
        ],
        [
          "Order book",
          "The open limit orders for an outcome. Bids are prices buyers offer; asks are prices sellers request.",
        ],
        [
          "Best bid and best ask",
          "The highest bid and the lowest ask in the book. The spread is the gap between them.",
        ],
        [
          "Price history",
          "Executed prices over time. A single trade is shown as one point because a trend needs more trades.",
        ],
      ],
    ],
    [
      "Orders and quotes",
      [
        [
          "Limit order",
          "An order to buy or sell shares at a price you choose, from 1¢ to 99¢. Orders can fill immediately, rest in the book, or do both.",
        ],
        [
          "Buy order",
          "Choose a limit price and a PLAY budget. The budget caps the PLAY reserved, including a fee buffer at your limit.",
        ],
        [
          "Sell order",
          "Choose a limit price and a whole number of shares. You cannot sell more shares than you hold.",
        ],
        [
          "Quote",
          "A preview of expected immediate fills, resting shares, fees, and reserved funds or shares for your current inputs. Review it before placing.",
        ],
        [
          "Stale quote",
          "If the order book changes after your quote, the quote is marked stale and must be refreshed before you place the order.",
        ],
        [
          "Fees",
          "A taker fee can apply to immediate fills. Quotes and the portfolio show estimated and paid fees in PLAY.",
        ],
        [
          "Self-trade prevention",
          "If your order would match your own resting order, the crossing order is cancelled instead.",
        ],
      ],
    ],
    [
      "Positions, PnL, and settlement",
      [
        [
          "Position",
          "The shares you hold in one outcome of a market, shown on your portfolio with its cost basis and PnL.",
        ],
        [
          "Cost basis",
          "What your held shares cost in PLAY, including fees already paid.",
        ],
        [
          "Mark",
          "A reference price per share used for valuation. It is not a guaranteed exit price.",
        ],
        [
          "Realized PnL",
          "Profit or loss already locked in from closed trades and settled markets.",
        ],
        [
          "Unrealized PnL estimate",
          "Estimated profit or loss on shares you still hold, including the estimated taker fee to exit. It is not guaranteed proceeds.",
        ],
        [
          "Balance privacy toggle",
          "On the portfolio, Hide balances masks PLAY-denominated values on screen. The setting lives only in memory for this page view, and CSV export still includes your full figures.",
        ],
        [
          "Resolution and settlement",
          "When a market resolves, winning shares settle at 1.00 PLAY each and losing shares settle at 0. Voided markets follow the cancellation rule in the market rules.",
        ],
        [
          "Dispute",
          "A challenge to a proposed resolution during the dispute window. Trading is unavailable while a dispute is open.",
        ],
      ],
    ],
    [
      "Identity and public records",
      [
        [
          "Residency verification (KYC)",
          "Submit your country and region for compliance review on the Identity page. A rejected submission can be corrected and submitted again.",
        ],
        [
          "Public log",
          "A market's lifecycle record, with entries chained by hashes so changes are detectable. Global market logs can be viewed and verified without logging in.",
        ],
        [
          "Chain verification",
          "The browser verifier checks that the entries you received are internally consistent with the head reported by the server. It cannot prove the operator never rewrote the database.",
        ],
      ],
    ],
  ];
  const sections = terms
    .map(
      ([title, entries], index) => `
        <section class="help-section" aria-labelledby="help-section-${index}">
          <h2 id="help-section-${index}">${title}</h2>
          <dl class="help-glossary">
            ${entries
              .map(
                ([term, description]) =>
                  `<div class="help-term"><dt>${term}</dt><dd>${description}</dd></div>`
              )
              .join("")}
          </dl>
        </section>`
    )
    .join("");
  app.innerHTML = `
    <div class="market-page help-page">
      ${publicHeaderMarkup({ activePath: "/help", nextPath: "/help", id: "help-header" })}
      <main id="main-content" tabindex="-1" class="market-main help-main">
        <p class="eyebrow">Help and glossary</p>
        <h1>How PRAXIS works</h1>
        <p class="market-intro-copy">PRAXIS is a practice prediction market. Everything here uses PLAY, a play-money unit with no cash value. No real funds are deposited, wagered, or paid out.</p>
        <aside class="help-callout">
          <strong>PLAY only.</strong> Prices are shown in cents of PLAY: 1¢ equals 0.01 PLAY. A winning share settles at 1.00 PLAY and a losing share settles at 0. Orders use limit prices, and any fees are shown in PLAY before you confirm.
        </aside>
        ${sections}
        <section class="help-section" aria-labelledby="help-next-title">
          <h2 id="help-next-title">Next steps</h2>
          <p id="help-next-copy" class="help-copy">Log in to browse markets, review your portfolio, or check the public log of a global market.</p>
          <div id="help-next-actions" class="help-actions">
            <a class="primary-button" href="/login">Log in</a>
            <a class="secondary-button" href="/signup">Create an account</a>
          </div>
        </section>
      </main>
      <footer class="help-footer">For practice only · PLAY MONEY has no cash value.</footer>
    </div>`;
  void hydrateHelpHeader();
}

async function hydrateHelpHeader() {
  let me;
  try {
    me = await requestJson("/v1/me");
  } catch {
    return;
  }
  const header = document.querySelector("#help-header");
  if (!header) {
    return;
  }
  header.outerHTML = `
    <header id="help-header" class="market-header detail-header">
      <div class="detail-header-main">
        <a class="wordmark" href="/" aria-label="PRAXIS markets">
          <span class="brand-mark" aria-hidden="true">P</span>
          <span>PRAXIS</span>
        </a>
        <nav class="app-nav" aria-label="Main navigation">
          <a href="/">Markets</a>
          <a href="/portfolio">Portfolio</a>
          <a href="/kyc">Identity</a>
          <a href="/admin">Admin</a>
          <a href="/help" aria-current="page">Help</a>
        </nav>
      </div>
      <div class="market-header-actions">
        <p class="play-label">PLAY MONEY — no cash value</p>
        <span id="help-account-handle" class="account-handle"></span>
        <button id="help-logout" class="secondary-button" type="button">Log out</button>
      </div>
    </header>`;
  document.querySelector("#help-account-handle").textContent = me.user.handle;
  const nextCopy = document.querySelector("#help-next-copy");
  const nextActions = document.querySelector("#help-next-actions");
  if (nextCopy && nextActions) {
    nextCopy.textContent =
      "Browse markets, review your portfolio, or open a market's public log from its detail page.";
    nextActions.innerHTML = `
      <a class="primary-button" href="/">Browse markets</a>
      <a class="secondary-button" href="/portfolio">Open portfolio</a>`;
  }
  installPlayWalletHeader();
  document
    .querySelector("#help-logout")
    .addEventListener("click", () => void logout());
}

async function submitAuthForm(mode) {
  const form = document.querySelector("#auth-form");
  const button = document.querySelector("#auth-submit");
  const values = new FormData(form);
  setFormMessage("");
  button.disabled = true;
  button.textContent = mode === "signup" ? "Creating account…" : "Signing in…";

  try {
    if (!loginCsrfToken) {
      const csrf = await requestJson("/v1/auth/csrf");
      loginCsrfToken = csrf.csrfToken;
    }
    const endpoint = mode === "signup" ? "/v1/auth/signup" : "/v1/auth/login";
    const result = await requestJson(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-auth-transport": "cookie",
        "x-csrf-token": loginCsrfToken,
      },
      body: JSON.stringify({
        handle: values.get("handle"),
        password: values.get("password"),
      }),
    });
    if (mode === "signup") {
      const grantAmount =
        typeof result.playGrant?.amountCents === "string" &&
        /^\d+$/.test(result.playGrant.amountCents)
          ? formatPlayCents(result.playGrant.amountCents)
          : null;
      const fields = form.querySelector(".form-fields");
      const status = document.querySelector("#auth-status");
      fields.hidden = true;
      status.className = "play-grant-notice";
      status.textContent = grantAmount
        ? `Account created — ${grantAmount} was added to your practice balance.`
        : "Account created. Continue to your account to check your PLAY balance.";
      document.querySelector(".auth-switch").hidden = true;
      button.disabled = false;
      button.type = "button";
      button.textContent = "Continue to PRAXIS";
      button.addEventListener(
        "click",
        () => window.location.assign(safeNextPath()),
        { once: true }
      );
      return;
    }
    window.location.assign(safeNextPath());
  } catch (error) {
    setFormMessage(friendlyAuthError(error));
    button.disabled = false;
    button.textContent = mode === "signup" ? "Create account" : "Log in";
  }
}

function readCookie(name) {
  const prefix = `${name}=`;
  for (const part of document.cookie.split(";")) {
    const cookie = part.trim();
    if (cookie.startsWith(prefix)) {
      return cookie.slice(prefix.length);
    }
  }
  return "";
}

function renderPlaceholderShell(user, path) {
  const marketPage = path.startsWith("/markets/");
  app.innerHTML = `
    <div class="app-page">
      <header class="app-header">
        <div class="app-header-main">
          <a class="wordmark" href="/" aria-label="PRAXIS markets">
            <span class="brand-mark" aria-hidden="true">P</span>
            <span>PRAXIS</span>
          </a>
          <nav class="app-nav" aria-label="Main navigation">
            <a href="/">Markets</a>
            <a href="/portfolio">Portfolio</a>
            <a href="/admin">Admin</a>
            <a href="/help">Help</a>
          </nav>
          <p class="play-label">PLAY MONEY — no cash value</p>
        </div>
        <div class="app-header-actions">
          <span id="account-handle" class="account-handle"></span>
          <button id="logout" class="secondary-button" type="button">Log out</button>
        </div>
      </header>
      <main id="main-content" tabindex="-1" class="app-content">
        <section class="welcome-card" aria-labelledby="welcome-title">
          <p class="eyebrow">${marketPage ? "Market" : "Practice account"}</p>
          <h1 id="welcome-title">${marketPage ? "Market details are a placeholder." : "Your account is ready."}</h1>
          <p>${marketPage ? "This page does not display market information yet." : "This page is not available in the demo yet."}</p>
        </section>
      </main>
    </div>`;
  document.querySelector("#account-handle").textContent = user.handle;
  document.querySelector("#logout").addEventListener("click", () => void logout());
  installPlayWalletHeader();
}

function formatPlayCents(value) {
  const cents = BigInt(value);
  const sign = cents < 0n ? "-" : "";
  const absolute = cents < 0n ? -cents : cents;
  const whole = (absolute / 100n)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const fraction = (absolute % 100n).toString().padStart(2, "0");
  return `${sign}${whole}.${fraction} PLAY`;
}

function formatCloseTime(value) {
  if (!value) {
    return "Close time unavailable";
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "Close time unavailable";
  }
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(date);
}

function createTextElement(tagName, className, text) {
  const element = document.createElement(tagName);
  if (className) {
    element.className = className;
  }
  element.textContent = text;
  return element;
}

function playWalletHeaderMarkup() {
  return `
    <div class="play-wallet-header" aria-label="PLAY wallet">
      <div class="play-wallet-balances">
        <div class="header-balance">
          <span class="header-balance-label">Available</span>
          <strong data-play-wallet-available>Loading…</strong>
        </div>
        <div class="header-balance">
          <span class="header-balance-label">Reserved</span>
          <strong data-play-wallet-reserved>Loading…</strong>
        </div>
      </div>
      <div class="play-wallet-funding">
        <button class="secondary-button" type="button" data-get-more-play aria-describedby="play-faucet-status">Get more PLAY</button>
        <span id="play-faucet-status" class="play-faucet-status" role="status" aria-live="polite">Checking grant availability…</span>
      </div>
    </div>`;
}

function formatFundingTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "the next UTC day";
  }
  return `${new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "UTC",
  }).format(date)} UTC`;
}

function renderPlayWalletHeader() {
  const header = document.querySelector(".play-wallet-header");
  if (!header) {
    return;
  }
  const available = header.querySelector("[data-play-wallet-available]");
  const reserved = header.querySelector("[data-play-wallet-reserved]");
  const button = header.querySelector("[data-get-more-play]");
  const status = header.querySelector("#play-faucet-status");
  const wallet = playWalletState.wallet;
  const balancesHidden =
    window.location.pathname === "/portfolio" &&
    portfolioState.balancesHidden;

  if (playWalletState.error) {
    available.textContent = "Unavailable";
    reserved.textContent = "Unavailable";
  } else if (wallet?.can_view_wallet) {
    available.textContent = balancesHidden
      ? "Hidden"
      : formatPlayCents(wallet.availableCents);
    reserved.textContent = balancesHidden
      ? "Hidden"
      : formatPlayCents(wallet.reservedCents);
  } else {
    available.textContent = "Loading…";
    reserved.textContent = "Loading…";
  }

  const faucet = wallet?.faucet;
  let explanation = "PLAY grant availability is unavailable.";
  if (playWalletState.grantMessage) {
    explanation = playWalletState.grantMessage;
  } else if (
    playWalletState.blockedUntil !== null &&
    playWalletState.blockedUntil > Date.now()
  ) {
    explanation = `Try again at ${formatFundingTime(
      playWalletState.blockedUntil
    )}.`;
  } else if (faucet?.canRequest) {
    explanation = `One ${formatPlayCents(faucet.grantAmountCents)} grant per UTC day while total balance is below ${formatPlayCents(faucet.balanceLimitCents)}.`;
  } else if (faucet?.unavailableReason) {
    explanation = faucet.unavailableReason;
    if (faucet.availableAt) {
      explanation += ` Available again ${formatFundingTime(faucet.availableAt)}.`;
    }
  } else if (playWalletState.error) {
    explanation = "Could not check PLAY grant availability.";
  }

  button.disabled =
    playWalletState.loading ||
    playWalletState.postingGrant ||
    (playWalletState.blockedUntil !== null &&
      playWalletState.blockedUntil > Date.now()) ||
    !faucet?.canRequest ||
    Boolean(playWalletState.error);
  button.textContent = playWalletState.postingGrant
    ? "Requesting…"
    : "Get more PLAY";
  status.textContent = explanation;
}

async function refreshPlayWalletHeader() {
  if (!document.querySelector(".play-wallet-header") || playWalletState.loading) {
    return;
  }
  playWalletState.loading = true;
  renderPlayWalletHeader();
  try {
    playWalletState.wallet = await requestJson("/v1/me/wallet");
    playWalletState.error = "";
    playWalletState.grantMessage = "";
    if (
      playWalletState.blockedUntil !== null &&
      playWalletState.blockedUntil <= Date.now()
    ) {
      playWalletState.blockedUntil = null;
    }
  } catch (error) {
    playWalletState.wallet = null;
    playWalletState.error = "Wallet unavailable";
    if (error?.status === 401) {
      window.location.replace(
        `/login?next=${encodeURIComponent(window.location.pathname)}`
      );
    }
  } finally {
    playWalletState.loading = false;
    renderPlayWalletHeader();
  }
}

function installPlayWalletHeader() {
  const actions = document.querySelector(
    ".market-header-actions, .app-header-actions"
  );
  if (!actions) {
    return;
  }
  if (!actions.querySelector(".play-wallet-header")) {
    actions.insertAdjacentHTML("afterbegin", playWalletHeaderMarkup());
    actions
      .querySelector("[data-get-more-play]")
      .addEventListener("click", () => void requestMorePlay());
  }
  renderPlayWalletHeader();
  void refreshPlayWalletHeader();
  if (playWalletState.pollTimer !== null) {
    clearInterval(playWalletState.pollTimer);
  }
  playWalletState.pollTimer = setInterval(() => {
    if (!document.hidden) {
      void refreshPlayWalletHeader();
    }
  }, 15_000);
}

async function requestMorePlay() {
  const faucet = playWalletState.wallet?.faucet;
  if (!faucet?.canRequest || playWalletState.postingGrant) {
    return;
  }
  playWalletState.postingGrant = true;
  playWalletState.grantMessage = "";
  renderPlayWalletHeader();
  try {
    await requestJson("/v1/ledger/faucet-grants", {
      method: "POST",
      headers: cookieMutationHeaders(crypto.randomUUID()),
      body: JSON.stringify({ amountCents: faucet.grantAmountCents }),
    });
    await refreshPlayWalletHeader();
    if (window.location.pathname === "/portfolio") {
      await loadPortfolio();
    }
  } catch (error) {
    if (error?.status === 401) {
      window.location.replace(
        `/login?next=${encodeURIComponent(window.location.pathname)}`
      );
      return;
    }
    playWalletState.grantMessage = error.message || "Could not request a PLAY grant.";
    playWalletState.blockedUntil =
      error.retryAfterMs !== null && error.retryAfterMs !== undefined
        ? Date.now() + error.retryAfterMs
        : null;
    if (playWalletState.blockedUntil !== null) {
      playWalletState.grantMessage = "";
    }
    await refreshPlayWalletHeader();
  } finally {
    playWalletState.postingGrant = false;
    renderPlayWalletHeader();
  }
}

function renderCategoryFilters() {
  const filters = document.querySelector("#category-filters");
  if (!filters) {
    return;
  }
  filters.replaceChildren();
  const choices = [
    { slug: "", name: "All markets" },
    ...marketState.categories.map((category) => ({
      slug: category.slug,
      name: category.name,
    })),
  ];
  for (const choice of choices) {
    const button = createTextElement(
      "button",
      `filter-chip${marketState.category === choice.slug ? " is-active" : ""}`,
      choice.name
    );
    button.type = "button";
    button.dataset.category = choice.slug;
    button.setAttribute(
      "aria-pressed",
      String(marketState.category === choice.slug)
    );
    filters.append(button);
  }
  const categoryError = document.querySelector("#category-error");
  categoryError.textContent = marketState.categoryError;
  categoryError.hidden = marketState.categoryError === "";
}

function renderMarketCard(market) {
  const link = document.createElement("a");
  link.className = "market-card";
  link.href = `/markets/${encodeURIComponent(market.marketId)}`;
  link.setAttribute("aria-label", `${market.question || market.symbol}. Open market details`);

  const top = document.createElement("div");
  top.className = "market-card-top";
  top.append(
    createTextElement(
      "span",
      `market-status status-${market.status}`,
      market.status
    )
  );
  if (market.categories.length > 0) {
    top.append(
      createTextElement(
        "span",
        "market-category-name",
        market.categories.map((category) => category.name).join(" · ")
      )
    );
  }

  const title = createTextElement(
    "h2",
    "market-question",
    market.question || market.symbol
  );

  const probability = document.createElement("div");
  probability.className = "market-card-probability";
  const basisPoints = market.pricing?.impliedProbabilityBps;
  const hasPrice = Number.isInteger(basisPoints) && basisPoints >= 0 && basisPoints <= 10_000;
  probability.append(
    createTextElement(
      "span",
      "probability-label",
      "Market estimate"
    ),
    createTextElement(
      "strong",
      "probability-value",
      hasPrice
        ? `${new Intl.NumberFormat(undefined, {
            maximumFractionDigits: 1,
          }).format(basisPoints / 100)}%`
        : "—"
    )
  );
  if (hasPrice) {
    const probabilityTrack = document.createElement("span");
    probabilityTrack.className = "market-card-probability-track";
    probabilityTrack.setAttribute("role", "meter");
    probabilityTrack.setAttribute("aria-label", "Market estimate");
    probabilityTrack.setAttribute("aria-valuemin", "0");
    probabilityTrack.setAttribute("aria-valuemax", "100");
    probabilityTrack.setAttribute("aria-valuenow", String(basisPoints / 100));
    const probabilityFill = document.createElement("span");
    probabilityFill.style.width = `${basisPoints / 100}%`;
    probabilityTrack.append(probabilityFill);
    probability.append(probabilityTrack);
  }

  const prices = document.createElement("div");
  prices.className = `market-card-prices${hasPrice ? "" : " has-no-price"}`;
  let accessiblePrices = "No reliable market estimate.";
  if (hasPrice) {
    const yesCents = Math.round(basisPoints / 100);
    accessiblePrices = `Market estimate ${new Intl.NumberFormat(undefined, {
      maximumFractionDigits: 1,
    }).format(basisPoints / 100)}%. YES ${yesCents} cents, NO ${100 - yesCents} cents.`;
    const yes = createTextElement("span", "yes-price");
    yes.append(
      createTextElement("span", "card-price-label", "YES"),
      createTextElement("strong", "", `${yesCents}¢`)
    );
    const no = createTextElement("span", "no-price");
    no.append(
      createTextElement("span", "card-price-label", "NO"),
      createTextElement("strong", "", `${100 - yesCents}¢`)
    );
    prices.append(yes, no);
  } else {
    prices.append(createTextElement("span", "no-price-message", "No price yet"));
  }

  const meta = document.createElement("div");
  meta.className = "market-meta";
  const volume = market.pricing?.volume24hCents;
  const bestBidCents = market.pricing?.bestBidCents;
  const bestAskCents = market.pricing?.bestAskCents;
  const spreadCents = market.pricing?.spreadCents;
  let accessibleBook = "";
  if (Number.isInteger(bestBidCents) || Number.isInteger(bestAskCents)) {
    const bookContext = createTextElement("span", "market-card-book");
    const bidLabel = Number.isInteger(bestBidCents)
      ? `bid ${formatCents(bestBidCents)}`
      : "bid unavailable";
    const askLabel = Number.isInteger(bestAskCents)
      ? `ask ${formatCents(bestAskCents)}`
      : "ask unavailable";
    bookContext.textContent = `YES book · ${bidLabel} · ${askLabel}${Number.isInteger(spreadCents) ? ` · spread ${formatCents(spreadCents)}` : ""}`;
    accessibleBook = `${bidLabel}, ${askLabel}${Number.isInteger(spreadCents) ? `, spread ${formatCents(spreadCents)}` : ""}.`;
    meta.append(bookContext);
  }
  const change24hBps = market.pricing?.change24hBps;
  if (Number.isInteger(change24hBps)) {
    const changePoints = change24hBps / 100;
    const sign = changePoints > 0 ? "+" : changePoints < 0 ? "−" : "";
    const change = createTextElement(
      "span",
      `market-card-change${changePoints > 0 ? " is-positive" : changePoints < 0 ? " is-negative" : ""}`,
      `24h ${sign}${Math.abs(changePoints).toFixed(1)} pp`
    );
    probability.append(change);
  }
  meta.append(
    createTextElement(
      "span",
      "market-close",
      `Closes ${formatCloseTime(market.closeTime)}`
    ),
    createTextElement(
      "span",
      "market-volume",
      volume === null || volume === undefined
        ? "24h volume unavailable"
        : `24h volume ${formatPlayCents(volume)}`
    ),
    createTextElement("span", "market-card-link-hint", "View market →")
  );

  link.append(top, title, probability, prices, meta);
  link.setAttribute(
    "aria-label",
    `${market.question || market.symbol}. ${accessiblePrices} ${accessibleBook} Open market details.`
  );
  return link;
}

function renderMarketResults() {
  const grid = document.querySelector("#market-grid");
  const status = document.querySelector("#market-status");
  const pagination = document.querySelector("#market-pagination");
  if (!grid || !status || !pagination) {
    return;
  }
  grid.replaceChildren();
  pagination.replaceChildren();
  status.removeAttribute("role");
  status.className = "market-status-message";

  if (marketState.loading && marketState.markets.length === 0) {
    status.textContent = "Loading markets…";
    status.setAttribute("role", "status");
    grid.setAttribute("aria-busy", "true");
    for (let index = 0; index < 5; index += 1) {
      const skeleton = document.createElement("div");
      skeleton.className = "market-skeleton";
      skeleton.setAttribute("aria-hidden", "true");
      grid.append(skeleton);
    }
    return;
  }
  grid.setAttribute("aria-busy", "false");

  if (marketState.error && marketState.markets.length === 0) {
    status.textContent = marketState.error;
    status.classList.add("is-error");
    status.setAttribute("role", "alert");
    const retry = createTextElement("button", "secondary-button retry-button", "Try again");
    retry.type = "button";
    retry.addEventListener("click", () => void loadMarkets());
    pagination.append(retry);
    return;
  }
  if (marketState.markets.length === 0) {
    status.textContent = "No visible markets match your search and filters.";
    status.classList.add("is-empty");
    status.setAttribute("role", "status");
    return;
  }

  status.textContent = `Showing ${marketState.markets.length} visible ${
    marketState.markets.length === 1 ? "market" : "markets"
  }`;
  if (marketState.error || marketState.moreError) {
    const error = createTextElement(
      "p",
      "inline-error",
      marketState.error || marketState.moreError
    );
    error.setAttribute("role", "alert");
    status.append(error);
  }
  for (const market of marketState.markets) {
    grid.append(renderMarketCard(market));
  }

  if (marketState.nextCursor) {
    const more = createTextElement(
      "button",
      "secondary-button load-more-button",
      marketState.loadingMore ? "Loading…" : "Load more markets"
    );
    more.type = "button";
    more.disabled = marketState.loadingMore;
    more.addEventListener("click", () => void loadMarkets({ append: true }));
    pagination.append(more);
  }
}

async function loadMarkets({ append = false } = {}) {
  if (append && (marketState.loading || marketState.loadingMore || !marketState.nextCursor)) {
    return;
  }
  if (!append) {
    marketState.marketsController?.abort();
  }
  const controller = new AbortController();
  marketState.marketsController = controller;
  const requestId = ++marketState.requestId;
  marketState.loading = !append;
  marketState.loadingMore = append;
  marketState.error = "";
  marketState.moreError = "";
  if (!append) {
    marketState.markets = [];
    marketState.nextCursor = null;
  }
  renderMarketResults();

  const query = new URLSearchParams({
    limit: "25",
    sort: marketState.sort,
  });
  if (marketState.search) {
    query.set("search", marketState.search);
  }
  if (marketState.category) {
    query.set("category", marketState.category);
  }
  if (marketState.marketStatusFilter === "open") {
    query.set("status", "open");
  } else if (marketState.marketStatusFilter === "history") {
    query.set("status", "resolved,voided");
  }
  if (append && marketState.nextCursor) {
    query.set("cursor", marketState.nextCursor);
  }

  try {
    const result = await requestJson(`/v1/markets?${query.toString()}`, {
      signal: controller.signal,
    });
    if (requestId !== marketState.requestId) {
      return;
    }
    marketState.markets = append
      ? [...marketState.markets, ...result.markets]
      : result.markets;
    marketState.nextCursor = result.nextCursor;
  } catch (error) {
    if (error.name === "AbortError" || requestId !== marketState.requestId) {
      return;
    }
    if (append) {
      marketState.moreError = "Could not load more markets. Try again.";
    } else {
      marketState.error = "Could not load markets. Check your connection and try again.";
    }
  } finally {
    if (requestId === marketState.requestId) {
      marketState.loading = false;
      marketState.loadingMore = false;
      renderMarketResults();
    }
  }
}

async function loadMarketCategories() {
  try {
    const result = await requestJson("/v1/categories");
    marketState.categories = result.categories;
    marketState.categoryError = "";
  } catch {
    marketState.categoryError = "Categories are unavailable. You can still search all markets.";
  }
  renderCategoryFilters();
}

function readMarketFiltersFromUrl() {
  const params = new URLSearchParams(window.location.search);
  const rawCategory = (params.get("category") ?? "").trim().toLowerCase();
  const category = /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(rawCategory)
    ? rawCategory
    : "";
  const requestedSort = params.get("sort") === "volume"
    ? "volume_24h"
    : params.get("sort") ?? "";
  const requestedStatus = params.get("status") ?? "";
  return {
    search: (params.get("q") ?? "").trim().slice(0, 100),
    category,
    sort: marketSortOptions.has(requestedSort) ? requestedSort : "recent",
    marketStatusFilter:
      requestedStatus === "open" || requestedStatus === "history"
        ? requestedStatus
        : "all",
  };
}

function syncMarketFiltersToUrl(mode = "replace") {
  const url = new URL(window.location.href);
  if (marketState.search) {
    url.searchParams.set("q", marketState.search);
  } else {
    url.searchParams.delete("q");
  }
  if (marketState.category) {
    url.searchParams.set("category", marketState.category);
  } else {
    url.searchParams.delete("category");
  }
  if (marketState.sort !== "recent") {
    url.searchParams.set("sort", marketState.sort);
  } else {
    url.searchParams.delete("sort");
  }
  if (marketState.marketStatusFilter !== "all") {
    url.searchParams.set("status", marketState.marketStatusFilter);
  } else {
    url.searchParams.delete("status");
  }
  const relativeUrl = `${url.pathname}${url.search}${url.hash}`;
  if (mode === "push") {
    window.history.pushState(null, "", relativeUrl);
  } else {
    window.history.replaceState(null, "", relativeUrl);
  }
}

function applyMarketFiltersFromUrl() {
  Object.assign(marketState, readMarketFiltersFromUrl());
  for (const selector of ["#market-search-input", "#market-search-mobile-input"]) {
    const input = document.querySelector(selector);
    if (input) {
      input.value = marketState.search;
    }
  }
  const sort = document.querySelector("#market-sort");
  if (sort) {
    sort.value = marketState.sort;
  }
  const statusFilter = document.querySelector("#market-status-filter");
  if (statusFilter) {
    statusFilter.value = marketState.marketStatusFilter;
  }
  renderCategoryFilters();
  void loadMarkets();
}

function setMarketSearch(value, historyMode = "replace") {
  marketState.search = value.trim().slice(0, 100);
  for (const selector of ["#market-search-input", "#market-search-mobile-input"]) {
    const input = document.querySelector(selector);
    if (input && input.value !== marketState.search) {
      input.value = marketState.search;
    }
  }
  syncMarketFiltersToUrl(historyMode);
  void loadMarkets();
}

function renderMarketList(user) {
  marketState.user = user;
  marketState.markets = [];
  marketState.categories = [];
  Object.assign(marketState, readMarketFiltersFromUrl());
  marketState.nextCursor = null;
  marketState.error = "";
  marketState.moreError = "";
  marketState.categoryError = "";
  app.innerHTML = `
    <div class="market-page">
      <header class="market-header">
        <div class="market-header-main">
          <a class="wordmark" href="/" aria-label="PRAXIS markets">
            <span class="brand-mark" aria-hidden="true">P</span>
            <span>PRAXIS</span>
          </a>
          <form id="market-search" class="market-search market-search-header" role="search">
            <label class="sr-only" for="market-search-input">Search markets</label>
            <input id="market-search-input" type="search" placeholder="Search markets" autocomplete="off">
            <button type="submit" class="search-button">Search</button>
          </form>
          <nav class="app-nav" aria-label="Main navigation">
            <a href="/" aria-current="page">Markets</a>
            <a href="/portfolio">Portfolio</a>
            <a href="/kyc">Identity</a>
            <a href="/admin">Admin</a>
            <a href="/help">Help</a>
          </nav>
        </div>
        <div class="market-header-actions">
          <p class="play-label">PLAY MONEY — no cash value</p>
          <span id="account-handle" class="account-handle"></span>
          <button id="logout" class="secondary-button" type="button">Log out</button>
        </div>
      </header>
      <main id="main-content" tabindex="-1" class="market-main">
        <div class="market-heading-row">
          <div>
            <p class="eyebrow">Explore</p>
            <h1>All markets</h1>
            <p class="market-intro-copy">Questions, prices, and close times from the market catalogue.</p>
          </div>
          <form id="market-search-mobile" class="market-search market-search-mobile" role="search">
            <label class="sr-only" for="market-search-mobile-input">Search markets</label>
            <input id="market-search-mobile-input" type="search" placeholder="Search markets" autocomplete="off">
            <button type="submit" class="search-button">Search</button>
          </form>
          <label class="sort-control" for="market-sort">
            <span>Sort by</span>
            <select id="market-sort">
              <option value="recent">Most recent</option>
              <option value="closing_soon">Closing soon</option>
              <option value="volume_24h">24h volume</option>
              <option value="symbol">Alphabetical</option>
            </select>
          </label>
          <label class="sort-control" for="market-status-filter">
            <span>Markets</span>
            <select id="market-status-filter">
              <option value="all">All markets</option>
              <option value="open">Open markets</option>
              <option value="history">Resolved &amp; voided</option>
            </select>
          </label>
        </div>
        <div id="category-filters" class="category-filters" role="group" aria-label="Filter by category"></div>
        <p id="category-error" class="category-error" role="status" hidden></p>
        <p id="market-status" class="market-status-message" aria-live="polite"></p>
        <section id="market-grid" class="market-grid" aria-label="Markets" aria-busy="true"></section>
        <div id="market-pagination" class="market-pagination"></div>
      </main>
    </div>`;

  document.querySelector("#account-handle").textContent = user.handle;
  document.querySelector("#logout").addEventListener("click", () => void logout());
  installPlayWalletHeader();
  if (marketState.popstateHandler) {
    window.removeEventListener("popstate", marketState.popstateHandler);
  }
  marketState.popstateHandler = applyMarketFiltersFromUrl;
  window.addEventListener("popstate", marketState.popstateHandler);
  document.querySelector("#market-search-input").value = marketState.search;
  document.querySelector("#market-search-mobile-input").value = marketState.search;
  document.querySelector("#market-sort").value = marketState.sort;
  document.querySelector("#market-status-filter").value =
    marketState.marketStatusFilter;
  let searchTimer;
  for (const [formSelector, inputSelector] of [
    ["#market-search", "#market-search-input"],
    ["#market-search-mobile", "#market-search-mobile-input"],
  ]) {
    const form = document.querySelector(formSelector);
    const input = document.querySelector(inputSelector);
    if (!form || !input) {
      continue;
    }
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      clearTimeout(searchTimer);
      setMarketSearch(input.value, "push");
    });
    input.addEventListener("input", () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => setMarketSearch(input.value), 250);
    });
  }
  document.querySelector("#category-filters").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-category]");
    if (!button) {
      return;
    }
    marketState.category = button.dataset.category;
    syncMarketFiltersToUrl("push");
    renderCategoryFilters();
    void loadMarkets();
  });
  document.querySelector("#market-sort").addEventListener("change", (event) => {
    marketState.sort = event.currentTarget.value;
    syncMarketFiltersToUrl("push");
    void loadMarkets();
  });
  document
    .querySelector("#market-status-filter")
    .addEventListener("change", (event) => {
      marketState.marketStatusFilter = event.currentTarget.value;
      syncMarketFiltersToUrl("push");
      void loadMarkets();
    });
  renderCategoryFilters();
  renderMarketResults();
  void loadMarketCategories();
  void loadMarkets();
}

function formatInteger(value) {
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "bigint") {
    return "—";
  }
  try {
    return BigInt(value).toLocaleString();
  } catch {
    return "—";
  }
}

function formatCents(value) {
  return Number.isInteger(value) ? `${value}¢` : "—";
}

function formatExactPlayCents(value) {
  const numerator = BigInt(value.numerator);
  const denominator = BigInt(value.denominator);
  if (denominator <= 0n) {
    return "Unavailable";
  }
  const sign = numerator < 0n ? "-" : "";
  const magnitude = numerator < 0n ? -numerator : numerator;
  const rounded = (magnitude * 2n + denominator) / (denominator * 2n);
  const whole = (rounded / 100n)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const fraction = (rounded % 100n).toString().padStart(2, "0");
  return `${sign}${whole}.${fraction} PLAY`;
}

function portfolioMetric(list, label, value, tone = "") {
  const item = document.createElement("div");
  item.className = "portfolio-metric";
  if (tone) {
    item.dataset.tone = tone;
  }
  item.append(
    createTextElement("dt", "", label),
    createTextElement("dd", "detail-mono", value)
  );
  list.append(item);
}

function portfolioPnlMetric(list, label, cents) {
  const formatted = formatExactPlayCents(cents);
  if (portfolioState.balancesHidden && formatted !== "Unavailable") {
    portfolioMetric(list, label, "Hidden", "neutral");
    return;
  }
  const numerator = BigInt(cents.numerator);
  const tone =
    formatted === "Unavailable"
      ? "unavailable"
      : numerator < 0n
        ? "negative"
        : numerator > 0n
          ? "positive"
          : "neutral";
  portfolioMetric(
    list,
    label,
    tone === "positive" ? `+${formatted}` : formatted,
    tone
  );
}

function renderPortfolioPage(user) {
  portfolioState.user = user;
  portfolioState.wallet = null;
  portfolioState.walletError = "";
  portfolioState.positions = null;
  portfolioState.positionsError = "";
  portfolioState.orders = null;
  portfolioState.ordersError = "";
  portfolioState.notice = "";
  portfolioState.loading = true;
  portfolioState.cancelingOrderId = null;
  portfolioState.loadingMoreOrders = false;
  portfolioState.cancelAttempts = new Map();
  portfolioState.balancesHidden = false;

  app.innerHTML = `
    <div class="market-page portfolio-page">
      <header class="market-header detail-header">
        <div class="detail-header-main">
          <a class="wordmark" href="/" aria-label="PRAXIS markets">
            <span class="brand-mark" aria-hidden="true">P</span>
            <span>PRAXIS</span>
          </a>
          <nav class="app-nav" aria-label="Main navigation">
            <a href="/">Markets</a>
            <a href="/portfolio" aria-current="page">Portfolio</a>
            <a href="/kyc">Identity</a>
            <a href="/admin">Admin</a>
            <a href="/help">Help</a>
          </nav>
        </div>
        <div class="market-header-actions">
          <p class="play-label">PLAY MONEY — no cash value</p>
          <span id="portfolio-account-handle" class="account-handle"></span>
          <button id="portfolio-logout" class="secondary-button" type="button">Log out</button>
        </div>
      </header>
      <main id="main-content" tabindex="-1" class="market-main portfolio-main">
        <div class="market-heading-row">
          <div>
            <p class="eyebrow">Practice account</p>
            <h1>Portfolio</h1>
            <p class="market-intro-copy">Positions and PnL are calculated from your own fills. PnL is shown in PLAY and has no cash value.</p>
          </div>
          <div class="portfolio-heading-actions">
            <button id="portfolio-privacy-toggle" class="secondary-button" type="button" aria-pressed="false" aria-controls="portfolio-summary portfolio-positions portfolio-orders">Hide balances</button>
            <button id="portfolio-export" class="secondary-button" type="button" disabled>Download CSV</button>
            <button id="portfolio-refresh" class="secondary-button" type="button">Refresh</button>
          </div>
        </div>
        <p id="portfolio-notice" class="portfolio-notice" role="status" aria-live="polite"></p>
        <p id="portfolio-privacy-note" class="portfolio-privacy-note" hidden>Balances hidden on screen. CSV export still includes your full figures.</p>
        <p id="portfolio-privacy-status" class="sr-only" role="status" aria-live="polite"></p>
        <section class="portfolio-summary-grid" id="portfolio-summary" aria-label="Portfolio balances and performance"></section>
        <section class="portfolio-section" aria-labelledby="portfolio-positions-title">
          <h2 id="portfolio-positions-title">Positions and PnL</h2>
          <div id="portfolio-positions" class="portfolio-card-grid" aria-live="polite" aria-busy="true"></div>
        </section>
        <section class="portfolio-section" aria-labelledby="portfolio-orders-title">
          <h2 id="portfolio-orders-title">Open limit orders</h2>
          <div id="portfolio-orders" class="portfolio-card-grid" aria-live="polite" aria-busy="true"></div>
        </section>
        <section class="portfolio-section" aria-labelledby="portfolio-activity-title">
          <h2 id="portfolio-activity-title">PLAY activity</h2>
          <ol id="portfolio-activity" class="play-activity-list" aria-live="polite" aria-busy="true"></ol>
        </section>
      </main>
    </div>`;
  document.querySelector("#portfolio-account-handle").textContent = user.handle;
  portfolioState.activity = null;
  portfolioState.activityError = "";
  installPlayWalletHeader();
  document
    .querySelector("#portfolio-logout")
    .addEventListener("click", () => void logout());
  document
    .querySelector("#portfolio-refresh")
    .addEventListener("click", () => {
      portfolioState.notice = "";
      void loadPortfolio();
    });
  document
    .querySelector("#portfolio-privacy-toggle")
    .addEventListener("click", togglePortfolioPrivacy);
  document
    .querySelector("#portfolio-export")
    .addEventListener("click", downloadPortfolioCsv);
  updatePortfolioPrivacyUi();
  void loadPortfolio();
}

function togglePortfolioPrivacy() {
  portfolioState.balancesHidden = !portfolioState.balancesHidden;
  const status = document.querySelector("#portfolio-privacy-status");
  if (status) {
    status.textContent = portfolioState.balancesHidden
      ? "Balances hidden on screen. CSV export still includes full figures."
      : "Balances shown on screen.";
  }
  renderPlayWalletHeader();
  renderPortfolio();
}

function updatePortfolioPrivacyUi() {
  const hidden = portfolioState.balancesHidden;
  const button = document.querySelector("#portfolio-privacy-toggle");
  if (button) {
    button.setAttribute("aria-pressed", String(hidden));
    button.textContent = hidden ? "Show balances" : "Hide balances";
  }
  const note = document.querySelector("#portfolio-privacy-note");
  if (note) {
    note.hidden = !hidden;
  }
}

function privatePortfolioValue(value) {
  if (!portfolioState.balancesHidden) {
    return value;
  }
  return value === "Unavailable" || value === "Unavailable — no reliable mark"
    ? value
    : "Hidden";
}

function renderKycPage(user, profile) {
  kycState.user = user;
  kycState.profile = profile;
  kycState.draft = null;
  kycState.submitting = false;
  kycState.error = "";
  kycState.notice = "";
  app.innerHTML = `
    <div class="market-page kyc-page">
      <header class="market-header detail-header">
        <div class="detail-header-main">
          <a class="wordmark" href="/" aria-label="PRAXIS markets">
            <span class="brand-mark" aria-hidden="true">P</span>
            <span>PRAXIS</span>
          </a>
          <nav class="app-nav" aria-label="Main navigation">
            <a href="/">Markets</a>
            <a href="/portfolio">Portfolio</a>
            <a href="/kyc" aria-current="page">Identity</a>
            <a href="/admin">Admin</a>
            <a href="/help">Help</a>
          </nav>
        </div>
        <div class="market-header-actions">
          <p class="play-label">PLAY MONEY — no cash value</p>
          <span id="kyc-account-handle" class="account-handle"></span>
          <button id="kyc-logout" class="secondary-button" type="button">Log out</button>
        </div>
      </header>
      <main id="main-content" tabindex="-1" class="market-main kyc-main">
        <p class="eyebrow">Residency verification</p>
        <h1>Identity status</h1>
        <p class="market-intro-copy">Submit your country and region for compliance review. This demo does not request identity documents or uploads.</p>
        <div id="kyc-content"></div>
      </main>
    </div>`;
  document.querySelector("#kyc-account-handle").textContent = user.handle;
  installPlayWalletHeader();
  document
    .querySelector("#kyc-logout")
    .addEventListener("click", () => void logout());
  renderKycContent();
}

function renderKycContent() {
  const container = document.querySelector("#kyc-content");
  if (!container) {
    return;
  }
  container.replaceChildren();
  const status = kycState.profile.kycStatus;
  const statusLabels = {
    unverified: "Not submitted",
    pending: "Pending compliance review",
    verified: "Verified",
    rejected: "Rejected",
  };
  const progress = document.createElement("ol");
  progress.className = "kyc-steps";
  progress.setAttribute("aria-label", "Residency verification progress");
  const steps = [
    {
      label: "Details",
      complete:
        status === "pending" || status === "verified" || status === "rejected",
      current: status === "unverified",
    },
    {
      label: "Review",
      complete: status === "verified",
      current: status === "pending",
      error: status === "rejected",
    },
    {
      label: "Verified",
      complete: status === "verified",
      current: status === "verified",
    },
  ];
  for (const stepData of steps) {
    const step = createTextElement("li", "kyc-step", stepData.label);
    if (stepData.complete) {
      step.classList.add("is-complete");
    }
    if (stepData.current) {
      step.classList.add("is-current");
      step.setAttribute("aria-current", "step");
    }
    if (stepData.error) {
      step.classList.add("is-error");
      step.setAttribute("aria-current", "step");
    }
    progress.append(step);
  }
  container.append(progress);

  const statusCard = document.createElement("section");
  statusCard.className = "kyc-status-card";
  statusCard.dataset.status = status;
  statusCard.setAttribute("aria-labelledby", "kyc-status-title");
  statusCard.append(
    createTextElement("h2", "", "Your KYC status"),
    createTextElement(
      "p",
      "kyc-status-value",
      statusLabels[status] ?? "Unavailable"
    )
  );
  const refresh = createTextElement(
    "button",
    "secondary-button",
    "Refresh status"
  );
  refresh.type = "button";
  refresh.addEventListener("click", () => void refreshKycStatus());
  statusCard.append(refresh);
  container.append(statusCard);

  const notice = createTextElement("p", "kyc-notice", kycState.notice);
  notice.setAttribute("role", "status");
  notice.setAttribute("aria-live", "polite");
  notice.hidden = !kycState.notice;
  container.append(notice);
  if (kycState.error) {
    const error = createTextElement("p", "kyc-error", kycState.error);
    error.setAttribute("role", "alert");
    container.append(error);
  }

  if (status === "pending") {
    container.append(
      createTextElement(
        "p",
        "kyc-explanation",
        "Your residency submission is with compliance. It cannot be edited while review is pending."
      )
    );
    return;
  }
  if (status === "verified") {
    container.append(
      createTextElement(
        "p",
        "kyc-explanation",
        "Your residency has been verified. A residency change will require a new review."
      )
    );
    return;
  }

  const draft = kycState.draft ?? {
    residencyCountry: kycState.profile.residencyCountry,
    residencyRegion: kycState.profile.residencyRegion ?? "",
  };
  const form = document.createElement("form");
  form.className = "kyc-form";
  const countryLabel = createTextElement("label", "kyc-field", "Country code");
  const country = document.createElement("input");
  country.className = "admin-control";
  country.type = "text";
  country.name = "residencyCountry";
  country.required = true;
  country.minLength = 2;
  country.maxLength = 2;
  country.pattern = "[A-Za-z]{2}";
  country.autocomplete = "country";
  country.value = draft.residencyCountry;
  country.setAttribute("aria-describedby", "kyc-country-help");
  countryLabel.append(country);
  const countryHelp = createTextElement(
    "span",
    "field-hint",
    "Use the two-letter ISO country code, for example US."
  );
  countryHelp.id = "kyc-country-help";
  countryLabel.append(countryHelp);

  const regionLabel = createTextElement(
    "label",
    "kyc-field",
    "Region or state (if applicable)"
  );
  const region = document.createElement("input");
  region.className = "admin-control";
  region.type = "text";
  region.name = "residencyRegion";
  region.maxLength = 20;
  region.autocomplete = "address-level1";
  region.value = draft.residencyRegion;
  regionLabel.append(region);

  country.addEventListener("input", () => {
    kycState.draft = {
      residencyCountry: country.value,
      residencyRegion: region.value,
    };
  });
  region.addEventListener("input", () => {
    kycState.draft = {
      residencyCountry: country.value,
      residencyRegion: region.value,
    };
  });
  form.append(countryLabel, regionLabel);
  if (status === "rejected") {
    form.append(
      createTextElement(
        "p",
        "kyc-explanation",
        "Your previous submission was rejected. You may correct your residency details and submit again."
      )
    );
  }
  const submit = createTextElement(
    "button",
    "primary-button",
    kycState.submitting ? "Submitting…" : "Submit for review"
  );
  submit.type = "submit";
  submit.disabled = kycState.submitting;
  form.append(submit);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void submitKycForm(country.value, region.value);
  });
  container.append(form);
}

async function submitKycForm(residencyCountry, residencyRegion) {
  if (kycState.submitting) {
    return;
  }
  kycState.draft = { residencyCountry, residencyRegion };
  kycState.submitting = true;
  kycState.error = "";
  kycState.notice = "";
  renderKycContent();
  try {
    const profile = await requestJson("/v1/me/kyc", {
      method: "PATCH",
      headers: cookieMutationHeaders(),
      body: JSON.stringify({
        residencyCountry,
        residencyRegion: residencyRegion.trim() || null,
      }),
    });
    kycState.profile = profile;
    kycState.draft = null;
    kycState.notice = "Residency submitted. Your status is pending compliance review.";
  } catch (error) {
    if (error?.status === 401) {
      window.location.replace(`/login?next=${encodeURIComponent("/kyc")}`);
      return;
    }
    kycState.error =
      error?.status === 409
        ? "A submission is already pending or your residency is verified. Refresh the status before trying again."
        : error?.status === 400
          ? error.message
          : "Could not submit residency. Refresh the status and try again.";
  } finally {
    kycState.submitting = false;
    renderKycContent();
  }
}

async function refreshKycStatus() {
  const refresh = document.querySelector("#kyc-content .secondary-button");
  if (refresh) {
    refresh.disabled = true;
  }
  kycState.error = "";
  try {
    const me = await requestJson("/v1/me");
    kycState.profile = me.profile;
    kycState.notice = "";
    renderKycContent();
  } catch (error) {
    if (error?.status === 401) {
      window.location.replace(`/login?next=${encodeURIComponent("/kyc")}`);
      return;
    }
    kycState.error = "Could not refresh KYC status. Try again.";
    renderKycContent();
  } finally {
    const button = document.querySelector("#kyc-content .secondary-button");
    if (button) {
      button.disabled = false;
    }
  }
}

function renderPortfolioSummary() {
  const container = document.querySelector("#portfolio-summary");
  container.replaceChildren();
  const wallet = portfolioState.wallet;
  const balances = [
    [
      "Available PLAY",
      privatePortfolioValue(
        wallet ? formatPlayCents(wallet.availableCents) : "Unavailable"
      ),
      "Free to allocate to new orders.",
    ],
    [
      "Reserved PLAY",
      privatePortfolioValue(
        wallet ? formatPlayCents(wallet.reservedCents) : "Unavailable"
      ),
      "Held against your open orders.",
    ],
  ];
  for (const [label, value, note] of balances) {
    const card = document.createElement("article");
    card.className = "portfolio-summary-card";
    card.append(
      createTextElement("p", "eyebrow", label),
      createTextElement("strong", "detail-mono", value),
      createTextElement("p", "portfolio-summary-note", note)
    );
    container.append(card);
  }
  const positions = portfolioState.positions;
  const openPositionCount = positions
    ? positions.filter((position) => BigInt(position.shares) > 0n).length
    : null;
  const stats = [
    [
      "Open positions",
      openPositionCount === null ? "Unavailable" : String(openPositionCount),
      "Markets with shares currently held.",
    ],
    [
      "Realized PnL",
      privatePortfolioValue(
        positions
          ? formatExactPlayCents(sumRealizedPnl(positions))
          : "Unavailable"
      ),
      "Settled proceeds and closed trades, in PLAY.",
    ],
  ];
  for (const [label, value, note] of stats) {
    const card = document.createElement("article");
    card.className = "portfolio-summary-card";
    card.append(
      createTextElement("p", "eyebrow", label),
      createTextElement("strong", "detail-mono", value),
      createTextElement("p", "portfolio-summary-note", note)
    );
    container.append(card);
  }
  if (portfolioState.walletError) {
    const error = createTextElement(
      "p",
      "portfolio-inline-error",
      portfolioState.walletError
    );
    error.setAttribute("role", "status");
    container.append(error);
  }
}

function greatestCommonDivisor(left, right) {
  let a = left < 0n ? -left : left;
  let b = right < 0n ? -right : right;
  while (b !== 0n) {
    [a, b] = [b, a % b];
  }
  return a === 0n ? 1n : a;
}

function sumRealizedPnl(positions) {
  let numerator = 0n;
  let denominator = 1n;
  for (const position of positions) {
    const value = position.realizedPnlCents;
    const nextDenominator = BigInt(value.denominator);
    if (nextDenominator <= 0n) {
      return { numerator: "0", denominator: "0" };
    }
    const nextNumerator =
      numerator * nextDenominator +
      BigInt(value.numerator) * denominator;
    const combinedDenominator = denominator * nextDenominator;
    const divisor = greatestCommonDivisor(
      nextNumerator,
      combinedDenominator
    );
    numerator = nextNumerator / divisor;
    denominator = combinedDenominator / divisor;
  }
  return {
    numerator: numerator.toString(),
    denominator: denominator.toString(),
  };
}

function csvCell(value, spreadsheetText = false) {
  let text = value === null || value === undefined ? "" : String(value);
  if (
    spreadsheetText &&
    /^[\u0000-\u0020\uFEFF]*[=+\-@]/.test(text)
  ) {
    text = `'${text}`;
  }
  return `"${text.replace(/"/g, '""')}"`;
}

function downloadPortfolioCsv() {
  if (
    portfolioState.loading ||
    !portfolioState.wallet ||
    !portfolioState.positions ||
    !portfolioState.orders
  ) {
    return;
  }
  const columns = [
    "record_type",
    "market_id",
    "symbol",
    "question",
    "status",
    "outcome",
    "shares",
    "cost_basis_numerator",
    "cost_basis_denominator",
    "realized_pnl_numerator",
    "realized_pnl_denominator",
    "unrealized_pnl_numerator",
    "unrealized_pnl_denominator",
    "fees_paid_cents",
    "side",
    "price_cents",
    "remaining_quantity",
    "reserved_cents",
    "reserved_shares",
    "available_cents",
    "reserved_wallet_cents",
  ];
  const rows = [
    columns,
    [
      "balance",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      portfolioState.wallet.availableCents,
      portfolioState.wallet.reservedCents,
    ],
    ...portfolioState.positions.map((position) => [
      "position",
      position.marketId,
      position.symbol,
      position.question,
      position.status,
      position.outcome,
      position.shares,
      position.costBasisCents.numerator,
      position.costBasisCents.denominator,
      position.realizedPnlCents.numerator,
      position.realizedPnlCents.denominator,
      position.unrealizedPnlCents?.numerator,
      position.unrealizedPnlCents?.denominator,
      position.feesPaidCents,
      "",
      "",
      "",
      "",
      "",
      "",
      "",
    ]),
    ...portfolioState.orders.orders.map((order) => [
      "open_order",
      order.marketId,
      "",
      "",
      order.status,
      order.outcome,
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      order.side,
      order.priceCents,
      order.remainingQuantity,
      order.reservedCents,
      order.reservedShares,
      "",
      "",
    ]),
  ];
  const csv = rows
    .map((row, rowIndex) =>
      columns
        .map((_, columnIndex) =>
          csvCell(
            row[columnIndex],
            rowIndex > 0 && (columnIndex === 2 || columnIndex === 3)
          )
        )
        .join(",")
    )
    .join("\r\n");
  const url = URL.createObjectURL(
    new Blob([csv], { type: "text/csv;charset=utf-8" })
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = `praxis-portfolio-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
  portfolioState.notice = "Portfolio CSV downloaded.";
  document.querySelector("#portfolio-notice").textContent =
    portfolioState.notice;
}

function renderPortfolioPositions() {
  const container = document.querySelector("#portfolio-positions");
  container.replaceChildren();
  container.setAttribute("aria-busy", String(portfolioState.loading));
  if (portfolioState.loading) {
    container.append(createTextElement("p", "detail-page-status", "Loading positions…"));
    return;
  }
  if (portfolioState.positionsError) {
    const message = createTextElement(
      "p",
      "detail-resource-error",
      portfolioState.positionsError
    );
    message.setAttribute("role", "alert");
    container.append(message);
    return;
  }
  if (portfolioState.positions?.length === 0) {
    const emptyState = document.createElement("div");
    emptyState.className = "detail-empty-state portfolio-empty-state";
    emptyState.append(
      createTextElement(
        "p",
        "",
        "No filled positions yet. Open orders are listed separately and do not count as filled positions."
      )
    );
    const browse = createTextElement(
      "a",
      "secondary-button",
      "Explore markets"
    );
    browse.href = "/";
    emptyState.append(browse);
    container.append(emptyState);
    return;
  }
  for (const position of portfolioState.positions ?? []) {
    const card = document.createElement("article");
    card.className = "portfolio-position-card";
    const heading = document.createElement("div");
    heading.className = "portfolio-card-heading";
    const title = createTextElement(
      "h3",
      "",
      `${position.symbol} · ${position.outcome}`
    );
    const actions = document.createElement("div");
    actions.className = "portfolio-card-actions";
    if (position.status === "open" && BigInt(position.shares) > 0n) {
      const sellLink = createTextElement(
        "a",
        "portfolio-sell-link",
        "Sell at best bid"
      );
      sellLink.href = `/markets/${encodeURIComponent(position.marketId)}?side=sell&outcome=${encodeURIComponent(position.outcome)}`;
      sellLink.setAttribute(
        "aria-label",
        `Sell ${position.outcome} for ${position.symbol} at best bid`
      );
      actions.append(sellLink);
    }
    const link = createTextElement("a", "portfolio-market-link", "Market details");
    link.href = `/markets/${encodeURIComponent(position.marketId)}`;
    actions.append(link);
    heading.append(title, actions);
    card.append(
      heading,
      createTextElement("p", "portfolio-question", position.question ?? "Market question unavailable")
    );
    const metrics = document.createElement("dl");
    metrics.className = "portfolio-metrics";
    portfolioMetric(metrics, "Shares", formatInteger(position.shares));
    portfolioMetric(
      metrics,
      "Cost basis",
      privatePortfolioValue(formatExactPlayCents(position.costBasisCents))
    );
    portfolioMetric(
      metrics,
      "Mark",
      position.markPriceBps === null
        ? "Unavailable"
        : `${(position.markPriceBps / 100).toFixed(position.markPriceBps % 100 === 0 ? 0 : 2)}¢`
    );
    portfolioPnlMetric(metrics, "Realized PnL", position.realizedPnlCents);
    if (position.unrealizedPnlCents === null) {
      portfolioMetric(
        metrics,
        "Unrealized PnL · estimate",
        privatePortfolioValue("Unavailable — no reliable mark"),
        "unavailable"
      );
    } else {
      portfolioPnlMetric(
        metrics,
        "Unrealized PnL · estimate",
        position.unrealizedPnlCents
      );
    }
    portfolioMetric(
      metrics,
      "Estimated taker fee to exit",
      privatePortfolioValue(
        position.estimatedExitFeeCents === null
          ? "Unavailable"
          : formatPlayCents(position.estimatedExitFeeCents)
      )
    );
    portfolioMetric(
      metrics,
      "Fees paid",
      privatePortfolioValue(formatPlayCents(position.feesPaidCents))
    );
    card.append(metrics);
    card.append(
      createTextElement(
        "p",
        "portfolio-estimate-note",
        position.shares === "0"
          ? `Market status: ${position.status}. Settled proceeds are included in realized PnL.`
          : "Unrealized PnL includes the estimated taker fee and is not guaranteed proceeds."
      )
    );
    container.append(card);
  }
}

function renderPortfolioOrders() {
  const container = document.querySelector("#portfolio-orders");
  container.replaceChildren();
  container.setAttribute("aria-busy", String(portfolioState.loading));
  if (portfolioState.loading) {
    container.append(createTextElement("p", "detail-page-status", "Loading open orders…"));
    return;
  }
  if (portfolioState.ordersError) {
    const message = createTextElement(
      "p",
      "detail-resource-error",
      portfolioState.ordersError
    );
    message.setAttribute("role", "alert");
    container.append(message);
    return;
  }
  const orders = portfolioState.orders?.orders ?? [];
  if (orders.length === 0) {
    container.append(
      createTextElement("p", "detail-empty-state", "You have no open limit orders.")
    );
    return;
  }
  for (const order of orders) {
    const card = document.createElement("article");
    card.className = "portfolio-order-card";
    const market = createTextElement(
      "a",
      "portfolio-market-link",
      `Market ${order.marketId.slice(0, 8)} · ${order.outcome}`
    );
    market.href = `/markets/${encodeURIComponent(order.marketId)}`;
    const summary = createTextElement(
      "p",
      "",
      `${order.side === "buy" ? "Buy" : "Sell"} ${formatInteger(order.remainingQuantity)} shares at ${formatCents(order.priceCents)} · ${order.status.replace("_", " ")}`
    );
    const reserve = createTextElement(
      "p",
      "portfolio-order-reserve",
      order.side === "buy"
        ? portfolioState.balancesHidden
          ? "Reserved PLAY hidden"
          : `Reserved ${formatPlayCents(order.reservedCents)}`
        : `Reserved ${formatInteger(order.reservedShares)} shares`
    );
    card.append(market, summary, reserve);
    const attempt = portfolioState.cancelAttempts.get(order.id);
    if (attempt?.error) {
      const error = createTextElement("p", "detail-resource-error", attempt.error);
      error.setAttribute("role", "alert");
      card.append(error);
    }
    const cancel = createTextElement(
      "button",
      "secondary-button",
      attempt ? "Retry cancel safely" : "Cancel order"
    );
    cancel.type = "button";
    cancel.disabled = portfolioState.cancelingOrderId !== null;
    cancel.addEventListener("click", () => void cancelPortfolioOrder(order.id));
    card.append(cancel);
    container.append(card);
  }
  if (portfolioState.orders?.nextCursor) {
    const more = createTextElement(
      "button",
      "secondary-button portfolio-load-more",
      portfolioState.loadingMoreOrders ? "Loading orders…" : "Load more orders"
    );
    more.type = "button";
    more.disabled = portfolioState.loadingMoreOrders;
    more.addEventListener("click", () => void loadMorePortfolioOrders());
    container.append(more);
  }
}

function renderPortfolioActivity() {
  const list = document.querySelector("#portfolio-activity");
  if (!list) {
    return;
  }
  list.replaceChildren();
  list.setAttribute("aria-busy", String(portfolioState.activity === null));
  if (portfolioState.activityError) {
    list.append(
      createTextElement("li", "play-activity-empty", portfolioState.activityError)
    );
    return;
  }
  if (portfolioState.activity === null) {
    list.append(createTextElement("li", "play-activity-empty", "Loading PLAY activity…"));
    return;
  }
  if (portfolioState.activity.length === 0) {
    list.append(
      createTextElement("li", "play-activity-empty", "No PLAY activity yet.")
    );
    return;
  }
  for (const item of portfolioState.activity) {
    const row = document.createElement("li");
    row.className = "play-activity-row";
    const heading = document.createElement("div");
    heading.className = "play-activity-heading";
    heading.append(
      createTextElement("strong", "", item.label),
      createTextElement(
        "span",
        "play-activity-market",
        item.marketSymbol ?? "Account"
      )
    );
    const details = [];
    if (item.quantity !== null) {
      details.push(`${formatInteger(item.quantity)} shares`);
    }
    if (item.priceCents !== null) {
      details.push(`${formatCents(item.priceCents)}`);
    }
    if (item.kind === "grant" && item.amountCents !== null) {
      details.push(`+${formatPlayCents(item.amountCents)}`);
    } else if (item.kind === "settlement" && item.amountCents !== null) {
      details.push(`Payout ${formatPlayCents(item.amountCents)}`);
    } else if (item.kind === "fill" && item.amountCents !== null) {
      details.push(`Cash ${formatPlayCents(item.amountCents)}`);
    }
    const date = new Date(item.createdAt);
    details.push(
      Number.isNaN(date.getTime())
        ? "Time unavailable"
        : new Intl.DateTimeFormat(undefined, {
            dateStyle: "medium",
            timeStyle: "short",
          }).format(date)
    );
    row.append(
      heading,
      createTextElement("span", "play-activity-details", details.join(" · "))
    );
    list.append(row);
  }
}

function renderPortfolio() {
  document.querySelector("#portfolio-notice").textContent = portfolioState.notice;
  document.querySelector("#portfolio-export").disabled =
    portfolioState.loading ||
    portfolioState.wallet === null ||
    portfolioState.positions === null ||
    portfolioState.orders === null;
  updatePortfolioPrivacyUi();
  renderPortfolioSummary();
  renderPortfolioPositions();
  renderPortfolioOrders();
  renderPortfolioActivity();
}

async function loadPortfolio() {
  portfolioState.loading = true;
  renderPortfolio();
  const [wallet, positions, orders, activity] = await Promise.allSettled([
    requestJson("/v1/me/wallet"),
    requestJson("/v1/me/portfolio"),
    requestJson("/v1/me/open-orders?limit=500"),
    requestJson("/v1/me/activity"),
  ]);
  const results = [wallet, positions, orders, activity];
  if (results.some((result) => result.status === "rejected" && result.reason?.status === 401)) {
    window.location.replace(
      `/login?next=${encodeURIComponent(window.location.pathname)}`
    );
    return;
  }
  if (wallet.status === "fulfilled") {
    portfolioState.wallet = wallet.value;
    portfolioState.walletError = "";
    playWalletState.wallet = wallet.value;
    playWalletState.error = "";
  } else {
    portfolioState.wallet = null;
    portfolioState.walletError = "PLAY balance is unavailable for this account.";
    playWalletState.wallet = null;
    playWalletState.error = "Wallet unavailable";
  }
  if (positions.status === "fulfilled") {
    portfolioState.positions = positions.value.positions;
    portfolioState.positionsError = "";
  } else {
    portfolioState.positions = null;
    portfolioState.positionsError =
      "Could not load your positions. Refresh to try again.";
  }
  if (orders.status === "fulfilled") {
    portfolioState.orders = orders.value;
    portfolioState.ordersError = "";
  } else {
    portfolioState.orders = null;
    portfolioState.ordersError =
      "Could not load your open orders. Refresh to try again.";
  }
  if (activity.status === "fulfilled") {
    portfolioState.activity = activity.value.items;
    portfolioState.activityError = "";
  } else {
    portfolioState.activity = null;
    portfolioState.activityError = "Could not load PLAY activity. Refresh to try again.";
  }
  portfolioState.loading = false;
  renderPlayWalletHeader();
  renderPortfolio();
}

async function loadMorePortfolioOrders() {
  const cursor = portfolioState.orders?.nextCursor;
  if (!cursor || portfolioState.loadingMoreOrders) {
    return;
  }
  portfolioState.loadingMoreOrders = true;
  renderPortfolioOrders();
  try {
    const page = await requestJson(
      `/v1/me/open-orders?limit=500&cursor=${encodeURIComponent(cursor)}`
    );
    portfolioState.orders = {
      orders: [...portfolioState.orders.orders, ...page.orders],
      nextCursor: page.nextCursor,
    };
  } catch (error) {
    if (error.status === 401) {
      window.location.replace(
        `/login?next=${encodeURIComponent(window.location.pathname)}`
      );
      return;
    }
    portfolioState.notice = "Could not load older open orders. Try again.";
  } finally {
    portfolioState.loadingMoreOrders = false;
    renderPortfolio();
  }
}

async function cancelPortfolioOrder(orderId) {
  if (portfolioState.cancelingOrderId !== null) {
    return;
  }
  const attempt =
    portfolioState.cancelAttempts.get(orderId) ??
    { idempotencyKey: crypto.randomUUID(), error: "" };
  portfolioState.cancelAttempts.set(orderId, attempt);
  portfolioState.cancelingOrderId = orderId;
  renderPortfolioOrders();
  try {
    const result = await requestJson(
      `/v1/orders/${encodeURIComponent(orderId)}/cancel`,
      {
        method: "POST",
        headers: cookieMutationHeaders(attempt.idempotencyKey, false),
      }
    );
    portfolioState.cancelAttempts.delete(orderId);
    portfolioState.notice = result.cancelled
      ? "Order cancelled. Your balance or shares are being refreshed."
      : "This order was already cancelled.";
    await loadPortfolio();
  } catch (error) {
    if (error?.status === 401) {
      window.location.replace(
        `/login?next=${encodeURIComponent(window.location.pathname)}`
      );
      return;
    }
    attempt.error = ticketErrorMessage(error);
    if (
      Number.isInteger(error?.status) &&
      error.status >= 400 &&
      error.status < 500 &&
      error.code !== "rate_limited" &&
      error.code !== "transaction_retry" &&
      error.code !== "idempotency_in_progress"
    ) {
      portfolioState.cancelAttempts.delete(orderId);
    }
  } finally {
    portfolioState.cancelingOrderId = null;
    renderPortfolio();
  }
}

function renderPublicLogPage(user, marketId) {
  publicLogState.user = user;
  publicLogState.marketId = marketId;
  publicLogState.summary = null;
  publicLogState.entries = [];
  publicLogState.nextSequence = null;
  publicLogState.loading = true;
  publicLogState.verifying = false;
  const header = user
    ? `<header class="market-header detail-header">
        <div class="detail-header-main">
          <a class="wordmark" href="/" aria-label="PRAXIS markets">
            <span class="brand-mark" aria-hidden="true">P</span>
            <span>PRAXIS</span>
          </a>
          <nav class="app-nav" aria-label="Main navigation">
            <a href="/">Markets</a>
            <a href="/portfolio">Portfolio</a>
            <a href="/kyc">Identity</a>
            <a href="/admin">Admin</a>
            <a href="/help">Help</a>
          </nav>
        </div>
        <div class="market-header-actions">
          <p class="play-label">PLAY MONEY — no cash value</p>
          <span id="public-log-account-handle" class="account-handle"></span>
          <button id="public-log-logout" class="secondary-button" type="button">Log out</button>
        </div>
      </header>`
    : publicHeaderMarkup({ nextPath: `/markets/${marketId}/log` });
  const backLink = user
    ? `<a class="detail-back-link" href="/markets/${encodeURIComponent(marketId)}">← Market details</a>`
    : '<a class="detail-back-link" href="/">← Markets</a>';
  app.innerHTML = `
    <div class="market-page public-log-page">
      ${header}
      <main id="main-content" tabindex="-1" class="market-main public-log-main">
        ${backLink}
        <p class="eyebrow">Public lifecycle record</p>
        <h1 id="public-log-title">Market log</h1>
        <p id="public-log-question" class="market-intro-copy"></p>
        <aside class="public-log-caveat">
          Verification checks the consistency of the entries received. It cannot prove that the operator never rewrote the database; stronger tamper evidence requires publishing log heads outside the operator’s control.
        </aside>
        <div class="public-log-controls">
          <button id="public-log-verify" class="primary-button" type="button" disabled>Verify chain consistency</button>
          <button id="public-log-refresh" class="secondary-button" type="button">Refresh log</button>
          <p id="public-log-status" role="status" aria-live="polite">Loading public log…</p>
        </div>
        <p id="public-log-gate" class="public-log-gate" hidden></p>
        <ol id="public-log-entries" class="public-log-entry-list" aria-busy="true"></ol>
      </main>
    </div>`;
  if (user) {
    document.querySelector("#public-log-account-handle").textContent = user.handle;
    installPlayWalletHeader();
    document
      .querySelector("#public-log-logout")
      .addEventListener("click", () => void logout());
  }
  document
    .querySelector("#public-log-refresh")
    .addEventListener("click", () => void loadPublicLog());
  document
    .querySelector("#public-log-verify")
    .addEventListener("click", () => void verifyDisplayedPublicLog());
  void loadPublicLog();
}

function renderPublicLogEntries() {
  const container = document.querySelector("#public-log-entries");
  if (!container) {
    return;
  }
  container.replaceChildren();
  container.setAttribute("aria-busy", String(publicLogState.loading));
  for (const entry of publicLogState.entries) {
    const item = document.createElement("li");
    item.className = "public-log-entry";
    const heading = document.createElement("div");
    heading.className = "public-log-entry-heading";
    heading.append(
      createTextElement("span", "public-log-sequence", `#${entry.sequence}`),
      createTextElement("h2", "", entry.event_type),
      createTextElement("span", "public-log-actor", entry.actor_kind)
    );
    const actor =
      entry.actor_kind === "participant"
        ? "market participant"
        : [entry.actor_id, entry.actor_role].filter(Boolean).join(" · ") || entry.actor_kind;
    const actorLine = createTextElement("p", "", `Actor: ${actor}`);
    const time = createTextElement("time", "public-log-time", entry.created_at);
    time.dateTime = entry.created_at;
    const payloadDetails = document.createElement("details");
    payloadDetails.className = "public-log-payload-details";
    payloadDetails.append(createTextElement("summary", "", "Event payload"));
    const payload = createTextElement(
      "pre",
      "public-log-payload",
      JSON.stringify(entry.payload, null, 2)
    );
    payload.dataset.field = "payload";
    payloadDetails.append(payload);
    const hashDetails = document.createElement("details");
    hashDetails.className = "public-log-hash-details";
    hashDetails.append(createTextElement("summary", "", "Hash fields"));
    for (const [label, value, field] of [
      ["Market", entry.market_id, "marketId"],
      ["Sequence", entry.sequence, "sequence"],
      ["Event", entry.event_type, "eventType"],
      ["Actor kind", entry.actor_kind, "actorKind"],
      ["Actor ID", entry.actor_id ?? "Redacted", "actorId"],
      ["Actor role", entry.actor_role ?? "Redacted", "actorRole"],
      ["Created at", entry.created_at, "createdAt"],
      ["Previous hash", entry.previous_hash, "previousHash"],
      ["Entry hash", entry.entry_hash, "entryHash"],
    ]) {
      const row = document.createElement("div");
      row.className = "public-log-hash-row";
      row.append(
        createTextElement("span", "public-log-hash-label", label),
        createTextElement("code", "detail-mono", value)
      );
      row.dataset.field = field;
      hashDetails.append(row);
    }
    const inputDetails = document.createElement("details");
    inputDetails.className = "public-log-hash-details";
    inputDetails.append(createTextElement("summary", "", "Canonical hash input"));
    const hashInput = createTextElement("pre", "public-log-hash-input", entry.hashInput);
    hashInput.dataset.field = "hashInput";
    inputDetails.append(hashInput);
    item.append(
      heading,
      actorLine,
      time,
      payloadDetails,
      hashDetails,
      inputDetails
    );
    container.append(item);
  }
}

async function loadPublicLog() {
  publicLogState.loading = true;
  const status = document.querySelector("#public-log-status");
  const verify = document.querySelector("#public-log-verify");
  const gate = document.querySelector("#public-log-gate");
  if (status) {
    status.textContent = "Loading public log…";
  }
  if (verify) {
    verify.disabled = true;
  }
  if (gate) {
    gate.hidden = true;
    gate.replaceChildren();
  }
  renderPublicLogEntries();
  try {
    const marketId = encodeURIComponent(publicLogState.marketId);
    const [summary, page] = await Promise.all([
      requestJson(`/v1/markets/${marketId}/log/summary`),
      requestJson(`/v1/markets/${marketId}/log?limit=500`),
    ]);
    publicLogState.summary = summary;
    publicLogState.entries = page.entries;
    publicLogState.nextSequence = page.nextSequence;
    document.querySelector("#public-log-title").textContent =
      `${summary.symbol} public log`;
    document.querySelector("#public-log-question").textContent =
      summary.question ?? "Market question unavailable";
    if (page.nextSequence) {
      document.querySelector("#public-log-status").textContent =
        `Loaded ${page.entries.length} entries. More entries will be loaded before verification.`;
    } else {
      document.querySelector("#public-log-status").textContent =
        `${page.entries.length} public ${page.entries.length === 1 ? "entry" : "entries"} loaded.`;
    }
    verify.disabled = false;
  } catch (error) {
    if (error.status === 401 && publicLogState.user) {
      window.location.replace(
        `/login?next=${encodeURIComponent(window.location.pathname)}`
      );
      return;
    }
    if (error.status === 401) {
      document.querySelector("#public-log-status").textContent =
        "This market log is not public. Log in to check whether your account can view it.";
      if (gate) {
        const link = createTextElement("a", "primary-button", "Log in to view this log");
        link.href = `/login?next=${encodeURIComponent(
          `/markets/${publicLogState.marketId}/log`
        )}`;
        gate.append(link);
        gate.hidden = false;
      }
      return;
    }
    document.querySelector("#public-log-status").textContent =
      error.status === 403 || error.status === 404
        ? "This market log is not available to your account."
        : "Could not load this market log. Refresh to try again.";
  } finally {
    publicLogState.loading = false;
    renderPublicLogEntries();
  }
}

function displayedLogEntries() {
  return Array.from(document.querySelectorAll(".public-log-entry")).map((item) => {
    const field = (name) =>
      item.querySelector(`[data-field="${name}"] .detail-mono`)?.textContent ?? "";
    const payloadText = item.querySelector('[data-field="payload"]')?.textContent ?? "";
    const hashInput = item.querySelector('[data-field="hashInput"]')?.textContent ?? "";
    let payload;
    try {
      payload = JSON.parse(payloadText);
    } catch {
      throw new Error("displayed_payload_invalid");
    }
    const actorKind = field("actorKind");
    if (actorKind !== "admin" && actorKind !== "participant" && actorKind !== "system") {
      throw new Error("displayed_actor_invalid");
    }
    const actorId = field("actorId");
    const actorRole = field("actorRole");
    return {
      market_id: field("marketId"),
      sequence: field("sequence"),
      event_type: field("eventType"),
      actor_kind: actorKind,
      actor_id: actorId === "Redacted" ? null : actorId || null,
      actor_role: actorRole === "Redacted" ? null : actorRole || null,
      payload,
      previous_hash: field("previousHash"),
      entry_hash: field("entryHash"),
      created_at: field("createdAt"),
      hashInput,
    };
  });
}

async function verifyDisplayedPublicLog() {
  const button = document.querySelector("#public-log-verify");
  const status = document.querySelector("#public-log-status");
  if (publicLogState.verifying || !publicLogState.summary) {
    return;
  }
  publicLogState.verifying = true;
  button.disabled = true;
  status.textContent = "Loading all entries and verifying the chain…";
  try {
    let afterSequence = publicLogState.nextSequence;
    while (afterSequence) {
      if (publicLogState.entries.length >= 10_000) {
        throw new Error("browser_log_limit");
      }
      const page = await requestJson(
        `/v1/markets/${encodeURIComponent(publicLogState.marketId)}/log?limit=500&afterSequence=${encodeURIComponent(afterSequence)}`
      );
      publicLogState.entries.push(...page.entries);
      afterSequence = page.nextSequence;
      renderPublicLogEntries();
    }
    const expectedHead =
      publicLogState.summary.publicLog?.headSequence &&
      publicLogState.summary.publicLog?.headHash
        ? {
            sequence: publicLogState.summary.publicLog.headSequence,
            hash: publicLogState.summary.publicLog.headHash,
          }
        : undefined;
    const result = await verifyPublicLogChain(displayedLogEntries(), { expectedHead });
    status.textContent = result.ok
      ? `Verified ${result.entriesChecked} entries. The received chain is internally consistent with the current server-reported head; this is not an external anchor.`
      : `Verification failed at ${result.firstBrokenSequence ?? "the chain head"} (${result.reason ?? "unknown reason"}).`;
  } catch (error) {
    if (error.status === 401) {
      window.location.replace(
        `/login?next=${encodeURIComponent(window.location.pathname)}`
      );
      return;
    }
    status.textContent =
      error.message === "browser_log_limit"
        ? "This log exceeds the 10,000-entry browser verification limit; no full-chain result is claimed."
        : "Could not load or verify the complete log. Refresh and try again.";
  } finally {
    publicLogState.verifying = false;
    button.disabled = false;
  }
}

function adminNode(tag, className = "", text = "") {
  const node = document.createElement(tag);
  if (className) {
    node.className = className;
  }
  if (text) {
    node.textContent = text;
  }
  return node;
}

function adminField(labelText, control) {
  const label = adminNode("label", "admin-field", labelText);
  label.append(control);
  return label;
}

function adminSection(title, description = "") {
  const section = adminNode("section", "admin-card");
  section.append(adminNode("h2", "", title));
  if (description) {
    section.append(adminNode("p", "admin-description", description));
  }
  return section;
}

function adminTextArea(name, value = "") {
  const control = adminNode("textarea", "admin-control");
  control.name = name;
  control.value = value;
  control.required = true;
  control.rows = 3;
  return control;
}

function adminSelect(name, options, selected = "") {
  const control = adminNode("select", "admin-control");
  control.name = name;
  control.required = true;
  for (const [value, label] of options) {
    const option = adminNode("option", "", label);
    option.value = value;
    control.append(option);
  }
  if (selected) {
    control.value = selected;
  }
  return control;
}

function adminSafeError(error) {
  if (error.status === 401) {
    return "Your session expired. Sign in again to continue.";
  }
  if (error.status === 403) {
    return "Your current role does not permit this action.";
  }
  if (error.status === 409) {
    return "The market or request state changed. Refresh the console and review it before trying again.";
  }
  if (error.status === 429) {
    return "Too many requests. Wait briefly, then retry the same request.";
  }
  return "The request did not complete. Retry the same request or refresh the console.";
}

function adminRequestOptions(body, key) {
  return {
    method: "POST",
    headers: cookieMutationHeaders(key),
    body: JSON.stringify(body),
  };
}

function newAdminIdempotencyKey() {
  return crypto.randomUUID();
}

function renderAdminPage(user) {
  adminState.user = user;
  adminState.loading = true;
  adminState.roles = null;
  adminState.roleError = "";
  adminState.marketsError = "";
  adminState.queueError = "";
  adminState.disputesError = "";
  app.innerHTML = `
    <div class="market-page admin-page">
      <header class="market-header detail-header">
        <div class="detail-header-main">
          <a class="wordmark" href="/" aria-label="PRAXIS markets">
            <span class="brand-mark" aria-hidden="true">P</span>
            <span>PRAXIS</span>
          </a>
          <nav class="app-nav" aria-label="Main navigation">
            <a href="/">Markets</a>
            <a href="/portfolio">Portfolio</a>
            <a href="/kyc">Identity</a>
            <a href="/admin" aria-current="page">Admin</a>
            <a href="/help">Help</a>
          </nav>
        </div>
        <div class="market-header-actions">
          <p class="play-label">PLAY MONEY — no cash value</p>
          <span id="admin-account-handle" class="account-handle"></span>
          <button id="admin-logout" class="secondary-button" type="button">Log out</button>
        </div>
      </header>
      <main id="main-content" tabindex="-1" class="market-main admin-main">
        <p class="eyebrow">Existing lifecycle controls</p>
        <h1>Admin console</h1>
        <p class="admin-page-intro">Actions use the existing server-authorized lifecycle APIs. Review each market and its evidence before submitting.</p>
        <p id="admin-page-status" class="admin-page-status" role="status" aria-live="polite">Checking your assigned role…</p>
        <div id="admin-global-notice" class="admin-notice" role="status" aria-live="polite" hidden></div>
        <div id="admin-content" class="admin-content" aria-busy="true"></div>
        <button id="admin-refresh" class="secondary-button" type="button">Refresh console</button>
      </main>
    </div>`;
  document.querySelector("#admin-account-handle").textContent = user.handle;
  installPlayWalletHeader();
  document.querySelector("#admin-logout").addEventListener("click", () => void logout());
  document.querySelector("#admin-refresh").addEventListener("click", () => {
    adminState.kycDecisionAttempts.clear();
    void loadAdminData();
  });
  void loadAdminData();
}

async function loadAdminData() {
  adminState.loading = true;
  adminState.roleError = "";
  adminState.marketsError = "";
  adminState.queueError = "";
  adminState.disputesError = "";
  adminState.kycQueueError = "";
  adminState.finalizationQueueError = "";
  adminState.kycQueueNextCursor = null;
  adminState.finalizationQueueNextCursor = null;
  const status = document.querySelector("#admin-page-status");
  if (status) {
    status.textContent = "Checking your assigned role…";
  }
  renderAdminContent();
  try {
    const roleResult = await requestJson("/v1/me/admin-roles");
    adminState.roles = Array.isArray(roleResult.roles) ? roleResult.roles : [];
    if (adminState.roles.length === 0) {
      adminState.markets = [];
      adminState.queue = [];
      adminState.disputes = [];
      adminState.kycQueue = [];
      adminState.finalizationQueue = [];
      adminState.loading = false;
      renderAdminContent();
      return;
    }

    const canReadMarkets = adminState.roles.some((role) =>
      ["market_creator", "resolver", "dispute_reviewer", "compliance", "system"].includes(role)
    );
    const canReadQueue = adminState.roles.some((role) =>
      ["resolver", "dispute_reviewer", "system"].includes(role)
    );
    const canReadDisputes = adminState.roles.some((role) =>
      ["dispute_reviewer", "system"].includes(role)
    );
    const canReadKycQueue = adminState.roles.includes("compliance");
    const canReadFinalizationQueue = adminState.roles.length > 0;
    const requests = await Promise.allSettled([
      canReadMarkets
        ? requestJson("/v1/admin/markets?status=open,closed,proposed&limit=100")
        : Promise.resolve({ items: [] }),
      canReadQueue
        ? requestJson("/v1/admin/resolution-queue?limit=100")
        : Promise.resolve({ items: [] }),
      canReadDisputes
        ? requestJson("/v1/admin/disputes?limit=100")
        : Promise.resolve({ items: [] }),
      canReadKycQueue
        ? requestJson("/v1/admin/kyc-queue?limit=100")
        : Promise.resolve({ items: [], nextCursor: null }),
      canReadFinalizationQueue
        ? requestJson("/v1/admin/finalization-queue?limit=100")
        : Promise.resolve({ items: [], nextCursor: null }),
    ]);
    const [
      marketsResult,
      queueResult,
      disputesResult,
      kycQueueResult,
      finalizationQueueResult,
    ] = requests;
    for (const result of requests) {
      if (result.status === "rejected" && result.reason.status === 401) {
        window.location.replace(`/login?next=${encodeURIComponent("/admin")}`);
        return;
      }
    }
    adminState.markets = marketsResult.status === "fulfilled" && Array.isArray(marketsResult.value.items)
      ? marketsResult.value.items
      : [];
    adminState.queue = queueResult.status === "fulfilled" && Array.isArray(queueResult.value.items)
      ? queueResult.value.items
      : [];
    adminState.disputes = disputesResult.status === "fulfilled" && Array.isArray(disputesResult.value.items)
      ? disputesResult.value.items
      : [];
    adminState.kycQueue =
      kycQueueResult.status === "fulfilled" &&
      Array.isArray(kycQueueResult.value.items)
        ? kycQueueResult.value.items
        : [];
    adminState.kycQueueNextCursor =
      kycQueueResult.status === "fulfilled"
        ? kycQueueResult.value.nextCursor ?? null
        : null;
    adminState.finalizationQueue =
      finalizationQueueResult.status === "fulfilled" &&
      Array.isArray(finalizationQueueResult.value.items)
        ? finalizationQueueResult.value.items
        : [];
    adminState.finalizationQueueNextCursor =
      finalizationQueueResult.status === "fulfilled"
        ? finalizationQueueResult.value.nextCursor ?? null
        : null;
    if (marketsResult.status === "rejected") {
      adminState.marketsError = adminSafeError(marketsResult.reason);
    }
    if (queueResult.status === "rejected") {
      adminState.queueError = adminSafeError(queueResult.reason);
    }
    if (disputesResult.status === "rejected") {
      adminState.disputesError = adminSafeError(disputesResult.reason);
    }
    if (kycQueueResult.status === "rejected") {
      adminState.kycQueueError = adminSafeError(kycQueueResult.reason);
    }
    if (finalizationQueueResult.status === "rejected") {
      adminState.finalizationQueueError = adminSafeError(
        finalizationQueueResult.reason
      );
    }
  } catch (error) {
    if (error.status === 401) {
      window.location.replace(`/login?next=${encodeURIComponent("/admin")}`);
      return;
    }
    if (adminState.roles === null) {
      adminState.roleError = adminSafeError(error);
    }
  } finally {
    adminState.loading = false;
    if (status && !adminState.roleError) {
      status.textContent = "";
    }
    renderAdminContent();
  }
}

function renderAdminContent() {
  const container = document.querySelector("#admin-content");
  if (!container) {
    return;
  }
  container.replaceChildren();
  container.setAttribute("aria-busy", String(adminState.loading));
  const status = document.querySelector("#admin-page-status");
  const notice = document.querySelector("#admin-global-notice");
  if (notice) {
    notice.hidden = !adminState.notice;
    notice.textContent = adminState.notice;
  }
  if (adminState.loading) {
    if (status && !adminState.roleError) {
      status.textContent = "Loading role-authorized lifecycle data…";
    }
    return;
  }
  if (adminState.roleError) {
    if (status) {
      status.textContent = adminState.roleError;
      status.setAttribute("role", "alert");
    }
    return;
  }
  if (!adminState.roles?.length) {
    if (status) {
      status.textContent = "This account has no assigned admin role. Admin access is provisioned separately for the local demo.";
    }
    return;
  }
  if (status) {
    status.textContent = `Assigned roles: ${adminState.roles.join(", ")}.`;
    status.removeAttribute("role");
  }
  if (adminState.marketsError) {
    const error = adminNode("p", "admin-error", adminState.marketsError);
    error.setAttribute("role", "alert");
    container.append(error);
  }
  if (adminState.roles.some((role) => ["resolver", "system"].includes(role))) {
    renderAdminProposal(container);
  }
  if (adminState.roles.some((role) => ["market_creator", "system"].includes(role))) {
    renderAdminClose(container);
  }
  if (adminState.roles.some((role) => ["dispute_reviewer", "system"].includes(role))) {
    renderAdminDisputes(container);
    renderAdminEmergencyVoid(container);
  }
  if (adminState.roles.includes("compliance")) {
    renderAdminKycQueue(container);
  }
  if (adminState.roles.length > 0) {
    renderAdminFinalizationQueue(container);
  }
  if (adminState.roles.some((role) => ["resolver", "dispute_reviewer", "system"].includes(role))) {
    renderAdminQueue(container);
  }
}

function renderAdminClose(container) {
  const section = adminSection(
    "Close a market",
    "Closing stops trading and cancels all resting orders under the existing market-close rules."
  );
  const openMarkets = adminState.markets.filter((market) => market.status === "open");
  const attempt = adminState.closeAttempt;
  const form = adminNode("form", "admin-form");
  const market = adminSelect(
    "marketId",
    [["", "Choose an open market"], ...openMarkets.map((item) => [
      item.marketId,
      `${item.symbol} — ${item.question ?? "Question unavailable"}`,
    ])],
    attempt?.marketId ?? adminState.closeMarketId
  );
  market.addEventListener("change", () => {
    adminState.closeMarketId = market.value;
    if (attempt && market.value !== attempt.marketId) {
      adminState.closeAttempt = null;
      renderAdminContent();
      return;
    }
    if (!attempt) {
      const submit = form.querySelector('button[type="submit"]');
      if (submit) {
        submit.disabled = openMarkets.length === 0 || !market.value;
      }
    }
  });
  form.append(adminField("Market", market));
  if (attempt?.error) {
    const error = adminNode("p", "admin-error", attempt.error);
    error.setAttribute("role", "alert");
    form.append(error);
  }
  const actions = adminNode("div", "admin-form-actions");
  const submit = adminNode(
    "button",
    "primary-button",
    attempt ? "Retry same close request" : "Close market"
  );
  submit.type = "submit";
  submit.disabled =
    Boolean(attempt?.loading) || openMarkets.length === 0 || !market.value;
  actions.append(submit);
  if (attempt) {
    const reset = adminNode("button", "secondary-button", "Choose another market");
    reset.type = "button";
    reset.addEventListener("click", () => {
      adminState.closeAttempt = null;
      renderAdminContent();
    });
    actions.append(reset);
    market.disabled = true;
    reset.disabled = false;
  }
  form.append(actions);
  if (openMarkets.length === 0) {
    section.append(adminNode("p", "admin-muted", "No open markets are currently available to close."));
  }
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!adminState.closeAttempt) {
      adminState.closeAttempt = {
        marketId: market.value,
        idempotencyKey: newAdminIdempotencyKey(),
        loading: false,
        error: "",
      };
    }
    void submitAdminClose();
  });
  section.append(form);
  container.append(section);
}

async function submitAdminClose() {
  const attempt = adminState.closeAttempt;
  if (!attempt || attempt.loading) {
    return;
  }
  attempt.loading = true;
  attempt.error = "";
  renderAdminContent();
  try {
    await requestJson(
      `/v1/markets/${encodeURIComponent(attempt.marketId)}/close`,
      adminRequestOptions({}, attempt.idempotencyKey)
    );
    adminState.closeAttempt = null;
    adminState.notice =
      "Market closed. Resting orders were canceled under the existing close rules.";
    await loadAdminData();
  } catch (error) {
    if (error?.status === 401) {
      window.location.replace(`/login?next=${encodeURIComponent("/admin")}`);
      return;
    }
    attempt.loading = false;
    attempt.error = adminSafeError(error);
    renderAdminContent();
  }
}

function renderAdminProposal(container) {
  const section = adminSection(
    "Propose a resolution",
    "Choose a closed market and submit the outcome, source evidence URL, and notes. Proposals are subject to the existing dispute window."
  );
  const attempt = adminState.proposalAttempt;
  const form = adminNode("form", "admin-form");
  const marketOptions = adminState.markets
    .filter((market) => market.status === "closed")
    .map((market) => [market.marketId, `${market.symbol} — ${market.question ?? "Question unavailable"}`]);
  const market = adminSelect("marketId", [["", "Choose a closed market"], ...marketOptions], attempt?.marketId ?? "");
  const outcome = adminSelect("outcome", [["YES", "YES"], ["NO", "NO"], ["VOID", "VOID"]], attempt?.outcome ?? "YES");
  const evidence = adminNode("input", "admin-control");
  evidence.name = "evidenceUrl";
  evidence.type = "url";
  evidence.required = true;
  evidence.value = attempt?.evidenceUrl ?? "";
  const notes = adminTextArea("notes", attempt?.notes ?? "");
  form.append(
    adminField("Market", market),
    adminField("Outcome", outcome),
    adminField("Evidence URL", evidence),
    adminField("Notes", notes)
  );
  const voidNote = adminNode(
    "p",
    "admin-warning",
    "For VOID, the server derives settlement value from this market’s configured cancellation policy; this console does not accept a custom price."
  );
  voidNote.hidden = outcome.value !== "VOID";
  outcome.addEventListener("change", () => {
    voidNote.hidden = outcome.value !== "VOID";
  });
  form.append(voidNote);
  if (attempt?.error) {
    const error = adminNode("p", "admin-error", attempt.error);
    error.setAttribute("role", "alert");
    form.append(error);
  }
  const actions = adminNode("div", "admin-form-actions");
  const submit = adminNode("button", "primary-button", attempt ? "Retry same proposal" : "Submit proposal");
  submit.type = "submit";
  submit.disabled = Boolean(attempt?.loading) || marketOptions.length === 0;
  if (marketOptions.length === 0) {
    section.append(adminNode("p", "admin-muted", "No closed markets are currently available to propose."));
  }
  actions.append(submit);
  if (attempt) {
    const reset = adminNode("button", "secondary-button", "Edit proposal");
    reset.type = "button";
    reset.addEventListener("click", () => {
      adminState.proposalAttempt = null;
      renderAdminContent();
    });
    actions.append(reset);
    for (const control of form.elements) {
      control.disabled = true;
    }
    reset.disabled = false;
    submit.disabled = Boolean(attempt.loading);
  }
  form.append(actions);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!adminState.proposalAttempt) {
      adminState.proposalAttempt = {
        marketId: market.value,
        outcome: outcome.value,
        evidenceUrl: evidence.value,
        notes: notes.value,
        idempotencyKey: newAdminIdempotencyKey(),
        loading: false,
        error: "",
      };
    }
    void submitAdminProposal();
  });
  section.append(form);
  container.append(section);
}

async function submitAdminProposal() {
  const attempt = adminState.proposalAttempt;
  if (!attempt || attempt.loading) {
    return;
  }
  attempt.loading = true;
  attempt.error = "";
  renderAdminContent();
  try {
    await requestJson(
      `/v1/markets/${encodeURIComponent(attempt.marketId)}/proposals`,
      adminRequestOptions(
        { outcome: attempt.outcome, evidenceUrl: attempt.evidenceUrl, notes: attempt.notes },
        attempt.idempotencyKey
      )
    );
    adminState.proposalAttempt = null;
    adminState.notice = "Resolution proposal submitted. The market now follows its configured dispute-window rules.";
    await loadAdminData();
  } catch (error) {
    if (error.status === 401) {
      window.location.replace(`/login?next=${encodeURIComponent("/admin")}`);
      return;
    }
    attempt.loading = false;
    attempt.error = adminSafeError(error);
    renderAdminContent();
  }
}

function renderAdminDisputes(container) {
  const section = adminSection(
    "Open disputes",
    "Review the filed reason and proposal evidence. An upheld dispute requires a replacement outcome; a rejected dispute keeps the proposed outcome."
  );
  if (adminState.disputesError) {
    section.append(adminNode("p", "admin-error", adminState.disputesError));
  }
  if (adminState.disputes.length === 0) {
    section.append(adminNode("p", "admin-muted", "There are no open disputes."));
  }
  for (const dispute of adminState.disputes) {
    const card = adminNode("article", "admin-dispute-card");
    card.append(
      adminNode("h3", "", `${dispute.symbol} — open dispute`),
      adminNode("p", "admin-market-id", `Market ${dispute.marketId}`),
      adminNode("p", "admin-dispute-reason", `Reason: ${dispute.reason}`),
      adminNode("p", "admin-muted", `Current proposal: ${dispute.proposalOutcome} · Decision deadline: ${new Date(dispute.decisionDeadlineAt).toLocaleString()}`)
    );
    const evidence = adminNode("a", "admin-evidence-link", "Open proposal evidence");
    evidence.href = dispute.evidenceUrl;
    evidence.target = "_blank";
    evidence.rel = "noopener noreferrer";
    card.append(evidence);
    card.append(renderAdminDecisionForm(dispute));
    section.append(card);
  }
  container.append(section);
}

function renderAdminDecisionForm(dispute) {
  const attempt = adminState.decisionAttempts.get(dispute.marketId);
  const form = adminNode("form", "admin-form admin-decision-form");
  const decision = adminSelect(
    "decision",
    [["rejected", "Reject dispute"], ["upheld", "Uphold dispute"]],
    attempt?.decision ?? "rejected"
  );
  const outcome = adminSelect(
    "outcome",
    [["YES", "YES"], ["NO", "NO"], ["VOID", "VOID"]],
    attempt?.outcome ?? dispute.proposalOutcome
  );
  const outcomeField = adminField("Replacement outcome (when upheld)", outcome);
  outcomeField.hidden = decision.value !== "upheld";
  decision.addEventListener("change", () => {
    outcomeField.hidden = decision.value !== "upheld";
  });
  const reasoning = adminTextArea("reasoning", attempt?.reasoning ?? "");
  form.append(adminField("Decision", decision), outcomeField, adminField("Reasoning", reasoning));
  if (attempt?.error) {
    const error = adminNode("p", "admin-error", attempt.error);
    error.setAttribute("role", "alert");
    form.append(error);
  }
  const actions = adminNode("div", "admin-form-actions");
  const submit = adminNode("button", "primary-button", attempt ? "Retry same decision" : "Record decision");
  submit.type = "submit";
  submit.disabled =
    Boolean(attempt?.loading) ||
    Boolean(adminState.activeDecisionId && adminState.activeDecisionId !== dispute.marketId);
  actions.append(submit);
  if (attempt) {
    const reset = adminNode("button", "secondary-button", "Edit decision");
    reset.type = "button";
    reset.addEventListener("click", () => {
      adminState.decisionAttempts.delete(dispute.marketId);
      renderAdminContent();
    });
    actions.append(reset);
    for (const control of form.elements) {
      control.disabled = true;
    }
    reset.disabled = false;
    submit.disabled = Boolean(attempt.loading);
  }
  form.append(actions);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (adminState.activeDecisionId) {
      return;
    }
    if (!adminState.decisionAttempts.has(dispute.marketId)) {
      adminState.decisionAttempts.set(dispute.marketId, {
        decision: decision.value,
        outcome: decision.value === "upheld" ? outcome.value : undefined,
        reasoning: reasoning.value,
        idempotencyKey: newAdminIdempotencyKey(),
        loading: false,
        error: "",
      });
    }
    void submitAdminDecision(dispute.marketId);
  });
  return form;
}

async function submitAdminDecision(marketId) {
  const attempt = adminState.decisionAttempts.get(marketId);
  if (!attempt || attempt.loading || adminState.activeDecisionId) {
    return;
  }
  attempt.loading = true;
  adminState.activeDecisionId = marketId;
  renderAdminContent();
  try {
    await requestJson(
      `/v1/markets/${encodeURIComponent(marketId)}/disputes/decision`,
      adminRequestOptions(
        {
          decision: attempt.decision,
          ...(attempt.decision === "upheld" ? { outcome: attempt.outcome } : {}),
          reasoning: attempt.reasoning,
        },
        attempt.idempotencyKey
      )
    );
    adminState.decisionAttempts.delete(marketId);
    adminState.notice = "Dispute decision recorded. Settlement remains governed by the existing lifecycle rules.";
    await loadAdminData();
  } catch (error) {
    if (error.status === 401) {
      window.location.replace(`/login?next=${encodeURIComponent("/admin")}`);
      return;
    }
    attempt.loading = false;
    attempt.error = adminSafeError(error);
    renderAdminContent();
  } finally {
    adminState.activeDecisionId = null;
  }
}

function emergencyVoidMarkets(markets) {
  return markets.filter((market) =>
    ["open", "closed"].includes(market.status)
  );
}

function renderAdminEmergencyVoid(container) {
  const section = adminSection(
    "Emergency VOID",
    "This immediately voids and settles an open or closed market. Settlement value is derived by the server from the market’s configured cancellation policy."
  );
  const activeMarkets = emergencyVoidMarkets(adminState.markets);
  const attempt = adminState.voidAttempt;
  const form = adminNode("form", "admin-form");
  const selectedMarket = adminSelect(
    "marketId",
    [["", "Choose an active market"], ...activeMarkets.map((market) => [
      market.marketId,
      `${market.symbol} · ${market.status} — ${market.question ?? "Question unavailable"}`,
    ])],
    attempt?.marketId ?? adminState.voidMarketId
  );
  selectedMarket.addEventListener("change", () => {
    adminState.voidMarketId = selectedMarket.value;
    if (attempt && selectedMarket.value !== attempt.marketId) {
      adminState.voidAttempt = null;
      renderAdminContent();
    }
  });
  const reason = adminTextArea("reason", attempt?.reason ?? "");
  form.append(
    adminField("Market", selectedMarket),
    adminField("Reason recorded in the lifecycle log", reason)
  );
  const confirmationLabel = adminNode("label", "admin-confirmation");
  const confirmation = adminNode("input");
  confirmation.type = "checkbox";
  confirmation.checked = adminState.voidConfirmed;
  confirmation.disabled = Boolean(attempt || adminState.voidLoading);
  confirmation.addEventListener("change", () => {
    adminState.voidConfirmed = confirmation.checked;
    const button = form.querySelector('button[type="submit"]');
    if (button && !attempt) {
      button.disabled = !confirmation.checked || !selectedMarket.value;
    }
  });
  confirmationLabel.append(
    confirmation,
    document.createTextNode(" I understand this action immediately settles the market as VOID and cannot be undone.")
  );
  form.append(confirmationLabel);
  if (attempt?.error) {
    const error = adminNode("p", "admin-error", attempt.error);
    error.setAttribute("role", "alert");
    form.append(error);
  }
  if (activeMarkets.length === 0) {
    section.append(adminNode("p", "admin-muted", "No open, closed, or proposed markets are available."));
  }
  const actions = adminNode("div", "admin-form-actions");
  const submit = adminNode("button", "danger-button", attempt ? "Retry same VOID request" : "Emergency VOID market");
  submit.type = "submit";
  submit.disabled =
    Boolean(attempt?.loading || adminState.voidLoading) ||
    (!attempt && (!adminState.voidConfirmed || !selectedMarket.value || activeMarkets.length === 0));
  actions.append(submit);
  if (attempt) {
    const reset = adminNode("button", "secondary-button", "Start a new VOID request");
    reset.type = "button";
    reset.addEventListener("click", () => {
      adminState.voidAttempt = null;
      adminState.voidConfirmed = false;
      renderAdminContent();
    });
    actions.append(reset);
    selectedMarket.disabled = true;
    reason.disabled = true;
    reset.disabled = false;
  }
  form.append(actions);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!adminState.voidConfirmed) {
      return;
    }
    if (!adminState.voidAttempt) {
      adminState.voidAttempt = {
        marketId: selectedMarket.value,
        reason: reason.value,
        idempotencyKey: newAdminIdempotencyKey(),
        loading: false,
        error: "",
      };
    }
    void submitAdminEmergencyVoid();
  });
  section.append(form);
  container.append(section);
}

async function submitAdminEmergencyVoid() {
  const attempt = adminState.voidAttempt;
  if (!attempt || attempt.loading) {
    return;
  }
  attempt.loading = true;
  adminState.voidLoading = true;
  renderAdminContent();
  try {
    const result = await requestJson(
      `/v1/markets/${encodeURIComponent(attempt.marketId)}/void`,
      adminRequestOptions({ reason: attempt.reason }, attempt.idempotencyKey)
    );
    const price = result.settlement?.settlementPriceCents;
    adminState.notice =
      typeof price === "number"
        ? `Market voided and settled at ${formatCents(price)} per YES share under the configured cancellation policy.`
        : "Market voided and settled under the configured cancellation policy.";
    adminState.voidAttempt = null;
    adminState.voidConfirmed = false;
    await loadAdminData();
  } catch (error) {
    if (error.status === 401) {
      window.location.replace(`/login?next=${encodeURIComponent("/admin")}`);
      return;
    }
    attempt.loading = false;
    attempt.error = adminSafeError(error);
    renderAdminContent();
  } finally {
    adminState.voidLoading = false;
    renderAdminContent();
  }
}

function renderAdminKycQueue(container) {
  const section = adminSection(
    "Residency verification queue",
    "Review only the residency country and region submitted by each applicant. No identity documents or uploads are collected."
  );
  if (adminState.kycQueueError) {
    const error = adminNode("p", "admin-error", adminState.kycQueueError);
    error.setAttribute("role", "alert");
    section.append(error);
  }
  if (adminState.kycQueue.length === 0) {
    section.append(adminNode("p", "admin-muted", "There are no pending residency submissions."));
  }
  for (const application of adminState.kycQueue) {
    const card = adminNode("article", "admin-dispute-card kyc-review-card");
    card.append(
      adminNode("h3", "", "Pending residency review"),
      adminNode("p", "admin-market-id", `User ${application.userId}`),
      adminNode(
        "p",
        "admin-dispute-reason",
        `Country ${application.residencyCountry} · Region ${application.residencyRegion ?? "not provided"}`
      )
    );
    const uncertain = adminState.kycDecisionAttempts.has(application.userId);
    if (uncertain) {
      card.append(
        adminNode(
          "p",
          "admin-warning",
          "The last decision could not be confirmed. Refresh the console before deciding again."
        )
      );
    }
    const actions = adminNode("div", "admin-form-actions");
    for (const [status, label] of [
      ["verified", "Approve residency"],
      ["rejected", "Reject submission"],
    ]) {
      const button = adminNode(
        "button",
        status === "rejected" ? "secondary-button" : "primary-button",
        label
      );
      button.type = "button";
      button.disabled =
        adminState.activeKycUserId !== null ||
        uncertain ||
        adminState.loading;
      button.addEventListener("click", () => {
        void decideKycSubmission(application.userId, status);
      });
      actions.append(button);
    }
    card.append(actions);
    section.append(card);
  }
  if (adminState.kycQueueNextCursor) {
    const more = adminNode("button", "secondary-button", "Load more submissions");
    more.type = "button";
    more.disabled = adminState.loading;
    more.addEventListener("click", () => void loadMoreKycQueue());
    section.append(more);
  }
  container.append(section);
}

async function loadMoreKycQueue() {
  const cursor = adminState.kycQueueNextCursor;
  if (!cursor || adminState.loading) {
    return;
  }
  try {
    const page = await requestJson(
      `/v1/admin/kyc-queue?limit=100&cursor=${encodeURIComponent(cursor)}`
    );
    adminState.kycQueue.push(...page.items);
    adminState.kycQueueNextCursor = page.nextCursor ?? null;
    adminState.kycQueueError = "";
  } catch (error) {
    adminState.kycQueueError = adminSafeError(error);
  }
  renderAdminContent();
}

async function decideKycSubmission(userId, kycStatus) {
  if (adminState.activeKycUserId || adminState.kycDecisionAttempts.has(userId)) {
    return;
  }
  adminState.activeKycUserId = userId;
  adminState.kycQueueError = "";
  renderAdminContent();
  try {
    await requestJson(`/v1/admin/users/${encodeURIComponent(userId)}/kyc`, {
      method: "PATCH",
      headers: cookieMutationHeaders(),
      body: JSON.stringify({ kycStatus }),
    });
    adminState.notice =
      kycStatus === "verified"
        ? "Residency approved. The applicant can refresh their status."
        : "Residency submission rejected.";
    await loadAdminData();
  } catch (error) {
    if (error?.status === 401) {
      window.location.replace(`/login?next=${encodeURIComponent("/admin")}`);
      return;
    }
    adminState.kycDecisionAttempts.set(userId, true);
    adminState.kycQueueError = adminSafeError(error);
  } finally {
    adminState.activeKycUserId = null;
    renderAdminContent();
  }
}

function renderAdminFinalizationQueue(container) {
  const section = adminSection(
    "Waiting for finalization",
    "Finalize proposals only after their dispute window has closed or a dispute has been decided. Finalization settles the market immediately; this list does not run settlement automatically."
  );
  if (adminState.finalizationQueueError) {
    const error = adminNode(
      "p",
      "admin-error",
      adminState.finalizationQueueError
    );
    error.setAttribute("role", "alert");
    section.append(error);
  }
  if (adminState.finalizationQueue.length === 0) {
    section.append(
      adminNode("p", "admin-muted", "No proposals are currently waiting for finalization.")
    );
  }
  for (const item of adminState.finalizationQueue) {
    const card = adminNode("article", "admin-dispute-card");
    card.append(
      adminNode("h3", "", `${item.symbol} — ready to finalize`),
      adminNode("p", "admin-market-id", `Market ${item.marketId}`),
      adminNode(
        "p",
        "admin-dispute-reason",
        item.disputeStatus === "upheld"
          ? `Dispute upheld · final outcome ${item.disputeDecisionOutcome}`
          : item.disputeStatus === "rejected"
            ? `Dispute rejected · original proposal ${item.proposalOutcome} stands`
            : `Dispute window ended · proposal ${item.proposalOutcome}`
      )
    );
    if (item.proposalOutcome === "VOID" || item.disputeDecisionOutcome === "VOID") {
      card.append(
        adminNode(
          "p",
          "admin-warning",
          "A VOID settlement uses the market's existing cancellation policy."
        )
      );
    }
    const attempt = adminState.finalizationAttempts.get(item.marketId);
    if (attempt?.error) {
      const error = adminNode("p", "admin-error", attempt.error);
      error.setAttribute("role", "alert");
      card.append(error);
    }
    const button = adminNode(
      "button",
      "primary-button",
      attempt ? "Retry same finalization" : "Finalize and settle"
    );
    button.type = "button";
    button.disabled =
      Boolean(attempt?.loading) ||
      Boolean(
        adminState.activeFinalizationId &&
          adminState.activeFinalizationId !== item.marketId
      ) ||
      adminState.loading;
    button.addEventListener("click", () => {
      void finalizeAdminMarket(item.marketId);
    });
    card.append(button);
    section.append(card);
  }
  if (adminState.finalizationQueueNextCursor) {
    const more = adminNode("button", "secondary-button", "Load more finalizations");
    more.type = "button";
    more.disabled = adminState.loading;
    more.addEventListener("click", () => void loadMoreFinalizationQueue());
    section.append(more);
  }
  container.append(section);
}

async function loadMoreFinalizationQueue() {
  const cursor = adminState.finalizationQueueNextCursor;
  if (!cursor || adminState.loading) {
    return;
  }
  try {
    const page = await requestJson(
      `/v1/admin/finalization-queue?limit=100&cursor=${encodeURIComponent(cursor)}`
    );
    adminState.finalizationQueue.push(...page.items);
    adminState.finalizationQueueNextCursor = page.nextCursor ?? null;
    adminState.finalizationQueueError = "";
  } catch (error) {
    adminState.finalizationQueueError = adminSafeError(error);
  }
  renderAdminContent();
}

async function finalizeAdminMarket(marketId) {
  if (
    adminState.activeFinalizationId &&
    adminState.activeFinalizationId !== marketId
  ) {
    return;
  }
  const attempt =
    adminState.finalizationAttempts.get(marketId) ?? {
      idempotencyKey: newAdminIdempotencyKey(),
      loading: false,
      error: "",
    };
  if (attempt.loading) {
    return;
  }
  adminState.finalizationAttempts.set(marketId, attempt);
  attempt.loading = true;
  attempt.error = "";
  adminState.activeFinalizationId = marketId;
  renderAdminContent();
  try {
    const result = await requestJson(
      `/v1/markets/${encodeURIComponent(marketId)}/finalize`,
      adminRequestOptions({}, attempt.idempotencyKey)
    );
    adminState.finalizationAttempts.delete(marketId);
    adminState.notice =
      `Market finalized as ${result.resolution} and settled at ${formatCents(result.settlement.settlementPriceCents)} per YES share.`;
    await loadAdminData();
  } catch (error) {
    if (error?.status === 401) {
      window.location.replace(`/login?next=${encodeURIComponent("/admin")}`);
      return;
    }
    attempt.loading = false;
    attempt.error = adminSafeError(error);
  } finally {
    adminState.activeFinalizationId = null;
    renderAdminContent();
  }
}

function renderAdminQueue(container) {
  const section = adminSection("Resolution queue", "Markets currently waiting on a resolution proposal, dispute decision, or dispute window.");
  if (adminState.queueError) {
    section.append(adminNode("p", "admin-error", adminState.queueError));
  }
  if (adminState.queue.length === 0) {
    section.append(adminNode("p", "admin-muted", "The resolution queue is empty."));
  }
  const list = adminNode("ul", "admin-queue-list");
  for (const item of adminState.queue) {
    const row = adminNode("li", "admin-queue-item");
    const headline = `${item.symbol} · ${item.status}${item.disputeStatus === "open" ? " · disputed" : ""}`;
    row.append(
      adminNode("strong", "", headline),
      adminNode(
        "span",
        "admin-muted",
        item.proposalOutcome
          ? `Proposal ${item.proposalOutcome}${item.disputeStatus ? ` · dispute ${item.disputeStatus}` : ""}`
          : "Awaiting proposal"
      ),
      adminNode("time", "admin-muted", item.deadlineAt ? `Deadline ${new Date(item.deadlineAt).toLocaleString()}` : "No recorded deadline")
    );
    list.append(row);
  }
  section.append(list);
  container.append(section);
}

function detailResourceMessage(container, name) {
  const resource = marketDetailState.resources[name];
  if (resource.error && !resource.data) {
    container.setAttribute("aria-busy", "false");
    const message = createTextElement(
      "p",
      "detail-resource-error",
      resource.error === "not_found"
        ? "This market is unavailable or not visible to your account."
        : "Could not load this information. Try again."
    );
    message.setAttribute("role", "alert");
    container.append(message);
    const retry = createTextElement(
      "button",
      "secondary-button detail-retry-button",
      "Try again"
    );
    retry.type = "button";
    retry.addEventListener("click", () => void refreshMarketDetail());
    container.append(retry);
    return false;
  }
  if (!resource.data) {
    container.setAttribute("aria-busy", "true");
    const skeleton = document.createElement("div");
    skeleton.className = "detail-skeleton";
    skeleton.setAttribute("aria-hidden", "true");
    const loading = createTextElement("p", "sr-only", "Loading market data");
    loading.setAttribute("role", "status");
    container.append(skeleton, loading);
    return false;
  }
  container.setAttribute("aria-busy", "false");
  return true;
}

function renderDetailFrame(user) {
  app.innerHTML = `
    <div class="market-page detail-page">
      <header class="market-header detail-header">
        <div class="detail-header-main">
          <a class="wordmark" href="/" aria-label="PRAXIS markets">
            <span class="brand-mark" aria-hidden="true">P</span>
            <span>PRAXIS</span>
          </a>
          <nav class="app-nav" aria-label="Main navigation">
            <a href="/">Markets</a>
            <a href="/portfolio">Portfolio</a>
            <a href="/kyc">Identity</a>
            <a href="/admin">Admin</a>
            <a href="/help">Help</a>
          </nav>
        </div>
        <div class="market-header-actions">
          <p class="play-label">PLAY MONEY — no cash value</p>
          <span id="detail-account-handle" class="account-handle"></span>
          <button id="detail-logout" class="secondary-button" type="button">Log out</button>
        </div>
      </header>
      <main id="main-content" tabindex="-1" class="detail-main">
        <a class="detail-back-link" href="/">← All markets</a>
        <p id="detail-page-status" class="detail-page-status" role="status" aria-live="polite">Loading market…</p>
        <div id="detail-page-skeleton" class="detail-page-skeleton" aria-hidden="true"></div>
        <section id="detail-page-error" class="detail-page-error" aria-live="polite" hidden></section>
        <div id="detail-content" hidden>
          <p id="detail-stale-notice" class="detail-stale-warning" role="status" hidden></p>
          <section id="detail-overview" class="detail-overview" aria-labelledby="detail-question">
            <div class="detail-overview-copy">
              <p id="detail-eyebrow" class="eyebrow"></p>
              <h1 id="detail-question"></h1>
              <div id="detail-meta" class="detail-meta"></div>
            </div>
            <div class="detail-price-summary">
              <p id="detail-probability-label" class="probability-label">Market estimate</p>
              <strong id="detail-probability" class="detail-probability">—</strong>
              <p id="detail-probability-source" class="detail-probability-source"></p>
              <div id="detail-price-bar" class="detail-price-bar" role="img"></div>
              <div id="detail-price-shortcuts" class="detail-outcome-prices" role="group" aria-label="Prefill an order at the best available ask or market estimate">
                <button id="detail-yes-price" class="price-button price-button-yes" type="button" data-price-outcome="YES" hidden>
                  <span class="price-button-label">Buy YES</span>
                  <span class="price-button-value" data-price-value></span>
                  <span class="price-button-meta" data-price-source></span>
                </button>
                <button id="detail-no-price" class="price-button price-button-no" type="button" data-price-outcome="NO" hidden>
                  <span class="price-button-label">Buy NO</span>
                  <span class="price-button-value" data-price-value></span>
                  <span class="price-button-meta" data-price-source></span>
                </button>
              </div>
              <p id="detail-quick-pick-status" class="detail-price-hint" role="status" aria-live="polite">Pick an outcome to prefill the order ticket.</p>
              <p id="detail-no-price-message" class="detail-no-price-message" hidden></p>
            </div>
          </section>
          <section id="detail-status-strip" class="detail-status-strip" aria-label="Market status"></section>
          <div class="detail-data-grid">
            <div class="detail-data-column">
              <section class="detail-panel detail-chart-panel" aria-labelledby="detail-chart-title">
                <div class="detail-panel-heading">
                  <h2 id="detail-chart-title">YES price history</h2>
                  <div id="detail-history-ranges" class="detail-range-controls" role="group" aria-label="Chart range">
                    <button type="button" data-range="1D" aria-pressed="false">1D</button>
                    <button type="button" data-range="7D" aria-pressed="true">7D</button>
                    <button type="button" data-range="30D" aria-pressed="false">30D</button>
                    <button type="button" data-range="90D" aria-pressed="false">90D</button>
                  </div>
                </div>
                <div id="detail-history-content" class="detail-chart-content" aria-live="polite"></div>
              </section>
              <section class="detail-panel detail-book-panel" aria-labelledby="detail-book-title">
                <div class="detail-panel-heading">
                  <h2 id="detail-book-title">Order book</h2>
                  <span class="detail-panel-note">Open limit orders · PLAY market</span>
                </div>
                <div id="detail-book-content"></div>
              </section>
              <section class="detail-panel detail-trades-panel" aria-labelledby="detail-trades-title">
                <div class="detail-panel-heading">
                  <h2 id="detail-trades-title">Executed trades</h2>
                  <span class="detail-panel-note">Prices shown as YES probability</span>
                </div>
                <div id="detail-trades-content"></div>
              </section>
            </div>
            <aside class="detail-side-column">
              <dialog id="detail-ticket-dialog" class="detail-ticket-dialog" open aria-labelledby="detail-ticket-title">
                <section class="detail-panel order-ticket-panel" aria-labelledby="detail-ticket-title">
                  <div class="order-ticket-heading">
                    <div>
                      <p class="eyebrow order-ticket-eyebrow">Order ticket</p>
                      <h2 id="detail-ticket-title">Place a limit order</h2>
                    </div>
                    <button id="detail-ticket-close" class="secondary-button order-ticket-close" type="button">Close</button>
                  </div>
                <p class="order-ticket-intro">Review the quote before placing. Buys use a PLAY budget; sells use whole shares.</p>
                <div class="order-ticket-controls">
                  <div id="detail-ticket-side" class="order-ticket-toggle" role="group" aria-label="Order side">
                    <button type="button" data-side="buy" aria-pressed="true">Buy</button>
                    <button type="button" data-side="sell" aria-pressed="false">Sell</button>
                  </div>
                  <div id="detail-ticket-outcome" class="order-ticket-toggle" role="group" aria-label="Outcome">
                    <button type="button" data-outcome="YES" aria-pressed="true">YES</button>
                    <button type="button" data-outcome="NO" aria-pressed="false">NO</button>
                  </div>
                </div>
                <label class="order-ticket-field" for="detail-ticket-price">
                  <span>Limit price per share</span>
                  <span class="order-ticket-input-wrap">
                    <input id="detail-ticket-price" type="number" min="1" max="99" step="1" inputmode="numeric" placeholder="1–99" autocomplete="off">
                    <span>¢</span>
                  </span>
                </label>
                <div id="detail-ticket-buy-fields">
                  <label class="order-ticket-field" for="detail-ticket-budget">
                    <span>PLAY budget</span>
                    <span class="order-ticket-input-wrap">
                      <input id="detail-ticket-budget" type="text" inputmode="decimal" placeholder="For example 10.00" autocomplete="off">
                      <span>PLAY</span>
                    </span>
                  </label>
                  <div class="order-ticket-chips" aria-label="Quick PLAY budgets">
                    <button type="button" data-budget="10.00" aria-pressed="false">10 PLAY</button>
                    <button type="button" data-budget="50.00" aria-pressed="false">50 PLAY</button>
                    <button type="button" data-budget="100.00" aria-pressed="false">100 PLAY</button>
                    <button type="button" data-budget="500.00" aria-pressed="false">500 PLAY</button>
                  </div>
                  <p class="order-ticket-hint">The budget caps the cash reserved, including the fee buffer at your limit.</p>
                </div>
                <div id="detail-ticket-sell-fields" hidden>
                  <label class="order-ticket-field" for="detail-ticket-quantity">
                    <span>Whole shares</span>
                    <input id="detail-ticket-quantity" type="text" inputmode="numeric" placeholder="Share quantity" autocomplete="off">
                  </label>
                  <p class="order-ticket-hint">Shares are reserved when the order is placed. Your available shares are checked by the server.</p>
                </div>
                <button id="detail-get-quote" class="primary-button order-ticket-quote-button" type="button">Get quote</button>
                <p id="detail-ticket-status" class="order-ticket-status" role="status" aria-live="polite"></p>
                <section id="detail-quote-preview" class="order-ticket-preview" aria-labelledby="detail-quote-title" hidden>
                  <h3 id="detail-quote-title">Quote review</h3>
                  <dl id="detail-quote-details" class="order-ticket-summary"></dl>
                  <p id="detail-quote-stale" class="detail-stale-warning" hidden>The order book changed. Refresh and review a new quote before placing.</p>
                  <button id="detail-place-order" class="primary-button order-ticket-submit" type="button">Place limit order</button>
                </section>
                </section>
              </dialog>
              <section class="detail-panel detail-open-orders-panel" aria-labelledby="detail-open-orders-title">
                <div class="detail-panel-heading">
                  <h2 id="detail-open-orders-title">Your open orders</h2>
                </div>
                <div id="detail-open-orders-content"></div>
              </section>
              <section class="detail-panel detail-rules-panel" aria-labelledby="detail-rules-title">
                <h2 id="detail-rules-title">Rules and sources</h2>
                <div id="detail-rules-content"></div>
              </section>
              <section class="detail-panel detail-lifecycle-panel" aria-labelledby="detail-lifecycle-title">
                <h2 id="detail-lifecycle-title">Resolution timeline</h2>
                <div id="detail-lifecycle-content"></div>
              </section>
            </aside>
          </div>
          <div id="detail-mobile-ticket-dock" class="detail-mobile-ticket-dock" hidden>
            <span>Trade this market</span>
            <button id="detail-mobile-ticket-open" class="primary-button" type="button">Open order ticket</button>
          </div>
        </div>
      </main>
    </div>`;

  document.querySelector("#detail-account-handle").textContent = user.handle;
  installPlayWalletHeader();
  document
    .querySelector("#detail-logout")
    .addEventListener("click", () => void logout());
  document
    .querySelector("#detail-ticket-side")
    .addEventListener("click", handleTicketSideClick);
  document
    .querySelector("#detail-ticket-close")
    .addEventListener("click", () => {
      const dialog = document.querySelector("#detail-ticket-dialog");
      if (dialog.matches(":modal")) {
        dialog.close();
      }
    });
  document
    .querySelector("#detail-mobile-ticket-open")
    .addEventListener("click", () => openDetailTicketOnMobile(false));
  const mobileTicketLayout = window.matchMedia("(max-width: 760px)");
  mobileTicketLayout.addEventListener("change", syncDetailTicketLayout);
  syncDetailTicketLayout();
  document
    .querySelector("#detail-ticket-outcome")
    .addEventListener("click", handleTicketOutcomeClick);
  document
    .querySelector("#detail-price-shortcuts")
    .addEventListener("click", handleDetailPriceShortcut);
  document
    .querySelector("#detail-ticket-price")
    .addEventListener("input", invalidateTicketQuote);
  document
    .querySelector("#detail-ticket-budget")
    .addEventListener("input", invalidateTicketQuote);
  document
    .querySelector("#detail-ticket-quantity")
    .addEventListener("input", invalidateTicketQuote);
  document
    .querySelector(".order-ticket-chips")
    .addEventListener("click", handleTicketBudgetClick);
  document
    .querySelector("#detail-get-quote")
    .addEventListener("click", () => void getDetailOrderQuote());
  document
    .querySelector("#detail-place-order")
    .addEventListener("click", () => void confirmDetailOrder());
  document
    .querySelector("#detail-open-orders-content")
    .addEventListener("click", handleOpenOrderAction);
  document
    .querySelector("#detail-history-ranges")
    .addEventListener("click", (event) => {
      const button = event.target.closest("button[data-range]");
      if (!button || button.dataset.range === marketDetailState.range) {
        return;
      }
      marketDetailState.range = button.dataset.range;
      for (const rangeButton of document.querySelectorAll(
        "#detail-history-ranges button"
      )) {
        rangeButton.setAttribute(
          "aria-pressed",
          String(rangeButton === button)
        );
      }
      marketDetailState.resources.history.data = null;
      marketDetailState.resources.history.error = null;
      marketDetailState.resources.history.updatedAt = null;
      renderDetailHistory();
      void refreshMarketDetail();
    });
  renderDetailHeaderWallet();
}

function renderDetailHeaderWallet() {
  const wallet = marketDetailState.resources.wallet;
  if (wallet.data?.can_view_wallet) {
    playWalletState.wallet = wallet.data;
    playWalletState.error = "";
  } else if (wallet.error) {
    playWalletState.error = "Wallet unavailable";
  }
  renderPlayWalletHeader();
}

const HISTORY_RANGES = {
  "1D": { durationMs: 24 * 60 * 60 * 1_000, bucket: "15m" },
  "7D": { durationMs: 7 * 24 * 60 * 60 * 1_000, bucket: "1h" },
  "30D": { durationMs: 30 * 24 * 60 * 60 * 1_000, bucket: "6h" },
  "90D": { durationMs: 90 * 24 * 60 * 60 * 1_000, bucket: "1d" },
};

function marketDetailRequestUrls() {
  const marketId = encodeURIComponent(marketDetailState.marketId);
  const now = Date.now();
  const range = HISTORY_RANGES[marketDetailState.range];
  const historyQuery = new URLSearchParams({
    outcome: "YES",
    bucket: range.bucket,
    from: new Date(now - range.durationMs).toISOString(),
    to: new Date(now).toISOString(),
    limit: "200",
  });
  return {
    detail: `/v1/markets/${marketId}`,
    lifecycle: `/v1/markets/${marketId}/lifecycle`,
    book: `/v1/markets/${marketId}/book`,
    trades: `/v1/markets/${marketId}/trades?limit=100`,
    history: `/v1/markets/${marketId}/history?${historyQuery.toString()}`,
    wallet: "/v1/me/wallet",
    openOrders: "/v1/me/open-orders?limit=500",
    positions: `/v1/markets/${marketId}/positions`,
  };
}

function ticketInputSnapshot() {
  const ticket = marketDetailState.ticket;
  const priceValue = document.querySelector("#detail-ticket-price").value.trim();
  if (!/^[1-9]\d?$/.test(priceValue) || Number(priceValue) > 99) {
    throw new Error("Enter a whole-cent limit price from 1¢ to 99¢.");
  }
  const snapshot = {
    side: ticket.side,
    outcome: ticket.outcome,
    priceCents: Number(priceValue),
  };
  if (ticket.side === "buy") {
    const budgetCents = parsePlayAmountCents(
      document.querySelector("#detail-ticket-budget").value
    );
    if (budgetCents === null) {
      throw new Error("Enter a positive PLAY budget with no more than two decimal places.");
    }
    return { ...snapshot, budgetCents };
  }
  const quantity = parseWholeShares(
    document.querySelector("#detail-ticket-quantity").value
  );
  if (quantity === null) {
    throw new Error("Enter a positive whole-share quantity.");
  }
  return { ...snapshot, quantity };
}

function cookieMutationHeaders(idempotencyKey, hasJsonBody = true) {
  const csrfToken = readCookie(csrfCookieName);
  if (!csrfToken) {
    throw new Error("The security check is missing. Refresh the page and try again.");
  }
  return {
    ...(hasJsonBody ? { "content-type": "application/json" } : {}),
    "x-auth-transport": "cookie",
    "x-csrf-token": csrfToken,
    ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
  };
}

async function fetchDetailOrderQuote(snapshot) {
  return requestJson(
    `/v1/markets/${encodeURIComponent(marketDetailState.marketId)}/quote`,
    {
      method: "POST",
      headers: cookieMutationHeaders(),
      body: JSON.stringify(snapshot),
    }
  );
}

function formatSignedPlayCents(value) {
  const cents = BigInt(value);
  const sign = cents < 0n ? "−" : "";
  const absolute = cents < 0n ? -cents : cents;
  return `${sign}${formatPlayCents(absolute.toString())}`;
}

function invalidateTicketQuote() {
  const ticket = marketDetailState.ticket;
  if (ticket.submission) {
    return;
  }
  ticket.priceCents = document.querySelector("#detail-ticket-price").value;
  ticket.budgetPlay = document.querySelector("#detail-ticket-budget").value;
  ticket.quantity = document.querySelector("#detail-ticket-quantity").value;
  ticket.quote = null;
  ticket.quoteInput = null;
  ticket.quoteError = "";
  ticket.quoteNotice = "";
  renderDetailOrderTicket();
}

function handleTicketSideClick(event) {
  const button = event.target.closest("button[data-side]");
  if (!button || marketDetailState.ticket.submission) {
    return;
  }
  marketDetailState.ticket.side = button.dataset.side;
  invalidateTicketQuote();
  renderDetailOrderTicket();
}

function handleTicketOutcomeClick(event) {
  const button = event.target.closest("button[data-outcome]");
  if (!button || marketDetailState.ticket.submission) {
    return;
  }
  marketDetailState.ticket.outcome = button.dataset.outcome;
  invalidateTicketQuote();
  renderDetailOrderTicket();
}

function detailPricePrefill(outcome) {
  const detail = marketDetailState.resources.detail.data;
  const bookSide = detail?.pricing?.book?.[outcome.toLowerCase()];
  const bestAskCents = bookSide?.asks?.[0]?.priceCents;
  if (Number.isInteger(bestAskCents) && bestAskCents >= 1 && bestAskCents <= 99) {
    return { cents: bestAskCents, source: "Best ask" };
  }
  const bps = detail?.pricing?.impliedProbabilityBps;
  if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) {
    return null;
  }
  const yesCents = Math.round(bps / 100);
  return {
    cents: outcome === "YES" ? yesCents : 100 - yesCents,
    source: "Estimate",
  };
}

function consumeDetailSellPrefill() {
  const request = marketDetailState.queryPrefill;
  if (!request) {
    return null;
  }
  const detail = marketDetailState.resources.detail.data;
  if (!detail) {
    return null;
  }
  marketDetailState.queryPrefill = null;
  const ticket = marketDetailState.ticket;
  const outcome = request.outcome;
  ticket.side = "sell";
  ticket.outcome = outcome;
  ticket.priceCents = "";
  ticket.quantity = "";
  ticket.quote = null;
  ticket.quoteInput = null;
  ticket.quoteError = "";
  ticket.submitError = "";
  ticket.quoteNotice = "";
  if (detail.status !== "open") {
    const message = `This market is ${detail.status}, so a sell order cannot be placed. No price was prefilled.`;
    ticket.quoteNotice = message;
    return { message, openTicket: false };
  }
  const positionsResource = marketDetailState.resources.positions;
  const positions = positionsResource.data?.positions;
  const held = Array.isArray(positions)
    ? positions.find(
        (position) =>
          position.marketId === marketDetailState.marketId &&
          position.outcome === outcome &&
          typeof position.shares === "string" &&
          /^\d+$/.test(position.shares) &&
          BigInt(position.shares) > 0n
      )
    : null;
  if (held) {
    ticket.quantity = held.shares;
  }
  const bookSide = detail.pricing?.book?.[outcome.toLowerCase()];
  const bestBid = bookSide?.bids?.[0]?.priceCents;
  const hasBid =
    Number.isInteger(bestBid) && bestBid >= 1 && bestBid <= 99;
  if (hasBid) {
    ticket.priceCents = String(bestBid);
  }
  let message = hasBid
    ? `Sell ${outcome} prefilled at best bid ${bestBid}¢`
    : `No bid is available for ${outcome} right now. No price was prefilled — set a limit price or wait for a bid.`;
  if (held) {
    const shareWord = BigInt(held.shares) === 1n ? "share" : "shares";
    message += hasBid
      ? ` for ${formatInteger(held.shares)} ${shareWord} you hold. Review the quote before placing.`
      : ` You hold ${formatInteger(held.shares)} ${shareWord}.`;
  } else if (positionsResource.error) {
    message += hasBid
      ? " Your held shares could not be loaded; enter a quantity manually."
      : " Your held shares also could not be loaded.";
  } else if (Array.isArray(positions)) {
    message += hasBid
      ? ` No ${outcome} shares found to sell; enter a quantity manually.`
      : ` You have no ${outcome} shares to sell.`;
  }
  ticket.quoteNotice = message;
  return { message, openTicket: true };
}

function handleDetailPriceShortcut(event) {
  const button = event.target.closest("button[data-price-outcome]");
  if (!button || button.disabled) {
    return;
  }
  const ticket = marketDetailState.ticket;
  const detail = marketDetailState.resources.detail.data;
  if (
    !detail ||
    detail.status !== "open" ||
    ticket.submission ||
    ticket.quoteLoading ||
    ticket.submitLoading
  ) {
    return;
  }
  const outcome = button.dataset.priceOutcome;
  const prefill = detailPricePrefill(outcome);
  if ((outcome !== "YES" && outcome !== "NO") || !prefill) {
    return;
  }
  const { cents, source } = prefill;
  ticket.side = "buy";
  ticket.outcome = outcome;
  document.querySelector("#detail-ticket-price").value = String(cents);
  invalidateTicketQuote();
  const quickPickStatus = document.querySelector("#detail-quick-pick-status");
  if (quickPickStatus) {
    quickPickStatus.textContent = `Ticket set to Buy ${outcome} at ${cents}¢ (${source.toLowerCase()}). Add a budget, then get a quote to review.`;
  }
  openDetailTicketOnMobile(true);
}

function syncDetailTicketLayout() {
  const dialog = document.querySelector("#detail-ticket-dialog");
  const dock = document.querySelector("#detail-mobile-ticket-dock");
  if (!dialog || !dock) {
    return;
  }
  const mobile = window.matchMedia("(max-width: 760px)").matches;
  dock.hidden =
    !mobile || marketDetailState.resources.detail.data?.status !== "open";
  if (mobile) {
    if (dialog.open && !dialog.matches(":modal")) {
      dialog.close();
    }
    if (!dialog.matches(":modal")) {
      dialog.removeAttribute("open");
    }
  } else {
    if (dialog.matches(":modal")) {
      dialog.close();
    }
    if (!dialog.open) {
      dialog.setAttribute("open", "");
    }
  }
}

function openDetailTicketOnMobile(focusBudget) {
  if (!window.matchMedia("(max-width: 760px)").matches) {
    return;
  }
  const dialog = document.querySelector("#detail-ticket-dialog");
  if (!dialog.open) {
    dialog.showModal();
  }
  const focusTarget = focusBudget
    ? document.querySelector("#detail-ticket-budget")
    : document.querySelector("#detail-ticket-price");
  focusTarget?.focus({ preventScroll: true });
}

function handleTicketBudgetClick(event) {
  const button = event.target.closest("button[data-budget]");
  if (!button || marketDetailState.ticket.submission) {
    return;
  }
  const budget = document.querySelector("#detail-ticket-budget");
  budget.value = button.dataset.budget;
  marketDetailState.ticket.budgetPlay = budget.value;
  invalidateTicketQuote();
}

function appendTicketSummary(container, label, value, isTotal = false) {
  const row = document.createElement("div");
  row.className = "order-ticket-summary-row";
  if (isTotal) {
    row.classList.add("is-total");
  }
  row.append(
    createTextElement("dt", "", label),
    createTextElement("dd", "", value)
  );
  container.append(row);
}

function renderDetailOrderTicket() {
  const ticket = marketDetailState.ticket;
  const detail = marketDetailState.resources.detail.data;
  const open = detail?.status === "open";
  const editingLocked =
    ticket.quoteLoading || ticket.submitLoading || ticket.submission !== null;
  const price = document.querySelector("#detail-ticket-price");
  const budget = document.querySelector("#detail-ticket-budget");
  const quantity = document.querySelector("#detail-ticket-quantity");
  if (document.activeElement !== price) {
    price.value = ticket.priceCents;
  }
  if (document.activeElement !== budget) {
    budget.value = ticket.budgetPlay;
  }
  if (document.activeElement !== quantity) {
    quantity.value = ticket.quantity;
  }

  for (const button of document.querySelectorAll(
    "#detail-ticket-side button[data-side]"
  )) {
    button.setAttribute("aria-pressed", String(button.dataset.side === ticket.side));
    button.disabled = !open || editingLocked;
  }
  for (const button of document.querySelectorAll(
    "#detail-ticket-outcome button[data-outcome]"
  )) {
    button.setAttribute(
      "aria-pressed",
      String(button.dataset.outcome === ticket.outcome)
    );
    button.disabled = !open || editingLocked;
  }
  price.disabled = !open || editingLocked;
  budget.disabled = !open || editingLocked || ticket.side !== "buy";
  quantity.disabled = !open || editingLocked || ticket.side !== "sell";
  document.querySelector("#detail-ticket-buy-fields").hidden =
    ticket.side !== "buy";
  document.querySelector("#detail-ticket-sell-fields").hidden =
    ticket.side !== "sell";
  for (const button of document.querySelectorAll(
    ".order-ticket-chips button[data-budget]"
  )) {
    button.disabled = !open || editingLocked || ticket.side !== "buy";
    const selected =
      ticket.side === "buy" && ticket.budgetPlay === button.dataset.budget;
    button.classList.toggle(
      "is-selected",
      selected
    );
    button.setAttribute("aria-pressed", String(selected));
  }
  for (const button of document.querySelectorAll(
    "#detail-price-shortcuts button[data-price-outcome]"
  )) {
    const cents =
      detailPricePrefill(button.dataset.priceOutcome)?.cents ?? null;
    button.disabled = !open || editingLocked || cents === null;
    button.classList.toggle(
      "is-selected",
      cents !== null &&
        ticket.side === "buy" &&
        ticket.outcome === button.dataset.priceOutcome &&
        ticket.priceCents === String(cents)
    );
  }

  const quoteButton = document.querySelector("#detail-get-quote");
  quoteButton.disabled =
    !open || editingLocked || ticket.submission !== null;
  quoteButton.textContent = ticket.quoteLoading
    ? "Getting quote…"
    : ticket.quote
      ? "Refresh quote"
      : "Get quote";
  quoteButton.classList.toggle(
    "is-refresh",
    Boolean(ticket.quote) && !ticket.quoteLoading
  );

  const status = document.querySelector("#detail-ticket-status");
  status.textContent =
    ticket.quoteError || ticket.submitError || ticket.quoteNotice ||
    (open ? "" : "New orders are available only while this market is open.");
  status.classList.toggle(
    "is-error",
    Boolean(ticket.quoteError || ticket.submitError)
  );

  const preview = document.querySelector("#detail-quote-preview");
  const submit = document.querySelector("#detail-place-order");
  preview.hidden = ticket.quote === null;
  if (ticket.quote === null) {
    return;
  }
  const quote = ticket.quote;
  const stale =
    detail?.pricing?.bookVersion !== undefined &&
    quote.bookVersion !== detail.pricing.bookVersion;
  document.querySelector("#detail-quote-stale").hidden =
    !stale || ticket.submission !== null;
  const rows = document.querySelector("#detail-quote-details");
  rows.replaceChildren();

  const filled = BigInt(quote.totals.filledQuantity);
  const unfilled = BigInt(quote.totals.unfilledQuantity);
  const principal = BigInt(quote.totals.takerPrincipalCents);
  const netCash = BigInt(quote.totals.netCashCents);
  appendTicketSummary(rows, "Requested shares", formatInteger(quote.quantity));
  appendTicketSummary(
    rows,
    "Expected immediate fill",
    `${formatInteger(quote.totals.filledQuantity)} shares`
  );
  appendTicketSummary(
    rows,
    "Expected to rest",
    `${formatInteger(quote.totals.unfilledQuantity)} shares`
  );
  appendTicketSummary(
    rows,
    "Average fill price",
    filled > 0n
      ? formatAveragePriceCents(
          principal.toString(),
          quote.totals.filledQuantity
        )
      : "No immediate fills"
  );
  appendTicketSummary(
    rows,
    "Fill breakdown",
    quote.fills.length > 0
      ? quote.fills
          .map(
            (fill) =>
              `${formatInteger(fill.quantity)} at ${formatCents(fill.priceCents)}`
          )
          .join(" · ")
      : "No immediate trades"
  );
  appendTicketSummary(
    rows,
    "Fees on immediate fills",
    formatPlayCents(quote.totals.takerFeeCents)
  );
  appendTicketSummary(
    rows,
    quote.side === "buy" ? "Estimated immediate cost" : "Estimated immediate proceeds",
    quote.side === "buy"
      ? formatPlayCents((-netCash).toString())
      : formatSignedPlayCents(netCash.toString()),
    true
  );
  if (quote.side === "buy") {
    appendTicketSummary(
      rows,
      "Cash reserved at your limit, including fee buffer",
      formatPlayCents(quote.totals.requiredAvailableCents),
      true
    );
    appendTicketSummary(
      rows,
      "Gross payout if all shares win",
      formatPlayCents((BigInt(quote.quantity) * 100n).toString())
    );
    appendTicketSummary(
      rows,
      "Cash reserved for resting shares",
      formatPlayCents(quote.resting.reservedCents)
    );
  } else {
    appendTicketSummary(
      rows,
      "Shares reserved",
      formatInteger(quote.totals.requiredFreeShares)
    );
  }
  appendTicketSummary(
    rows,
    "Quote time",
    formatCloseTime(quote.asOf)
  );
  if (quote.selfTradeCancellations.length > 0) {
    appendTicketSummary(
      rows,
      "Self-trade prevention",
      `${quote.selfTradeCancellations.length} of your crossing orders would be cancelled.`
    );
  }

  submit.disabled =
    ticket.quoteLoading ||
    ticket.submitLoading ||
    (!ticket.submission && (!open || stale));
  submit.textContent = ticket.submitLoading
    ? "Placing order…"
    : ticket.submission
      ? "Retry same order safely"
      : "Place limit order";
}

function renderDetailOpenOrders() {
  const container = document.querySelector("#detail-open-orders-content");
  container.replaceChildren();
  if (!detailResourceMessage(container, "openOrders")) {
    return;
  }
  renderResourceErrorNotice(container, "openOrders");
  const page = marketDetailState.resources.openOrders.data;
  const orders = page.orders.filter(
    (order) => order.marketId === marketDetailState.marketId
  );
  if (orders.length === 0) {
    container.append(
      createTextElement(
        "p",
        "detail-empty-state",
        "You have no open orders in this market."
      )
    );
  } else {
    const list = document.createElement("ul");
    list.className = "detail-user-order-list";
    for (const order of orders) {
      const item = document.createElement("li");
      item.className = "detail-user-order";
      const copy = document.createElement("div");
      copy.className = "detail-user-order-copy";
      copy.append(
        createTextElement(
          "strong",
          "",
          `${order.side === "buy" ? "Buy" : "Sell"} ${order.outcome} · ${formatCents(order.priceCents)}`
        ),
        createTextElement(
          "span",
          "",
          `${formatInteger(order.remainingQuantity)} shares remaining · ${formatInteger(order.filledQuantity)} filled`
        ),
        createTextElement(
          "span",
          "detail-mono",
          order.side === "buy"
            ? `Reserved ${formatPlayCents(order.reservedCents)}`
            : `Reserved ${formatInteger(order.reservedShares)} shares`
        )
      );
      const attempt = marketDetailState.ticket.cancelAttempts.get(order.id);
      const cancel = createTextElement(
        "button",
        "secondary-button detail-cancel-order",
        marketDetailState.ticket.cancelingOrderId === order.id
          ? "Cancelling…"
          : attempt
            ? "Retry cancel safely"
            : "Cancel order"
      );
      cancel.type = "button";
      cancel.dataset.cancelOrder = order.id;
      cancel.setAttribute(
        "aria-label",
        `Cancel ${order.side} ${order.outcome} order at ${formatCents(order.priceCents)}`
      );
      cancel.disabled =
        marketDetailState.ticket.cancelingOrderId !== null ||
        marketDetailState.ticket.submitLoading;
      item.append(copy, cancel);
      if (attempt?.error) {
        item.append(
          createTextElement("p", "order-ticket-status is-error", attempt.error)
        );
      }
      list.append(item);
    }
    container.append(list);
  }
  if (page.nextCursor) {
    container.append(
      createTextElement(
        "p",
        "detail-empty-state",
        "Only the 500 newest open orders are shown."
      )
    );
  }
}

function handleOpenOrderAction(event) {
  const button = event.target.closest("button[data-cancel-order]");
  if (button) {
    void cancelDetailOrder(button.dataset.cancelOrder);
  }
}

async function getDetailOrderQuote(snapshot = null) {
  const ticket = marketDetailState.ticket;
  if (ticket.quoteLoading || ticket.submitLoading || ticket.submission) {
    return;
  }
  try {
    snapshot = snapshot ?? ticketInputSnapshot();
  } catch (error) {
    ticket.quoteError = ticketErrorMessage(error);
    ticket.quoteNotice = "";
    renderDetailOrderTicket();
    return;
  }
  ticket.quoteLoading = true;
  ticket.quoteError = "";
  ticket.quoteNotice = "";
  renderDetailOrderTicket();
  try {
    const quote = await fetchDetailOrderQuote(snapshot);
    ticket.quote = quote;
    ticket.quoteInput = snapshot;
  } catch (error) {
    if (error?.status === 401) {
      window.location.replace(
        `/login?next=${encodeURIComponent(window.location.pathname)}`
      );
      return;
    }
    ticket.quoteError = ticketErrorMessage(error);
    ticket.quote = null;
    ticket.quoteInput = null;
  } finally {
    ticket.quoteLoading = false;
    renderDetailOrderTicket();
  }
}

function sameOrderQuote(left, right) {
  return JSON.stringify({ ...left, asOf: undefined }) ===
    JSON.stringify({ ...right, asOf: undefined });
}

async function confirmDetailOrder() {
  const ticket = marketDetailState.ticket;
  if (ticket.submission) {
    await sendDetailOrder();
    return;
  }
  if (
    !ticket.quote ||
    !ticket.quoteInput ||
    ticket.quoteLoading ||
    ticket.submitLoading
  ) {
    return;
  }
  const displayedQuote = ticket.quote;
  const snapshot = ticket.quoteInput;
  ticket.quoteLoading = true;
  ticket.quoteError = "";
  ticket.quoteNotice = "Checking the latest order book…";
  renderDetailOrderTicket();
  try {
    const freshQuote = await fetchDetailOrderQuote(snapshot);
    if (!sameOrderQuote(displayedQuote, freshQuote)) {
      ticket.quote = freshQuote;
      ticket.quoteInput = snapshot;
      ticket.quoteNotice =
        "The order book changed. Review the updated quote before placing.";
      return;
    }
    ticket.quote = freshQuote;
    ticket.submission = {
      idempotencyKey: crypto.randomUUID(),
      payload: {
        marketId: marketDetailState.marketId,
        side: snapshot.side,
        outcome: snapshot.outcome,
        priceCents: snapshot.priceCents,
        quantity: freshQuote.quantity,
        expectedBookVersion: freshQuote.bookVersion,
      },
    };
  } catch (error) {
    if (error?.status === 401) {
      window.location.replace(
        `/login?next=${encodeURIComponent(window.location.pathname)}`
      );
      return;
    }
    ticket.quoteError = ticketErrorMessage(error);
    ticket.quoteNotice = "";
  } finally {
    ticket.quoteLoading = false;
    renderDetailOrderTicket();
  }
  if (ticket.submission) {
    await sendDetailOrder();
  }
}

async function sendDetailOrder() {
  const ticket = marketDetailState.ticket;
  if (!ticket.submission || ticket.submitLoading) {
    return;
  }
  const submission = ticket.submission;
  ticket.submitLoading = true;
  ticket.submitError = "";
  renderDetailOrderTicket();
  try {
    const result = await requestJson("/v1/orders", {
      method: "POST",
      headers: cookieMutationHeaders(submission.idempotencyKey),
      body: JSON.stringify(submission.payload),
    });
    const filled = BigInt(result.order.filledQuantity);
    const remaining = BigInt(result.order.remainingQuantity);
    ticket.submission = null;
    ticket.quote = null;
    ticket.quoteInput = null;
    ticket.quoteNotice =
      `Order accepted: ${formatInteger(filled.toString())} shares filled and ${formatInteger(remaining.toString())} resting.`;
    if (result.selfTradeCancellations.length > 0) {
      ticket.quoteNotice +=
        " Your crossing orders were cancelled to prevent self-trading.";
    }
    await refreshMarketDetail();
  } catch (error) {
    if (error?.status === 401) {
      window.location.replace(
        `/login?next=${encodeURIComponent(window.location.pathname)}`
      );
      return;
    }
    ticket.submitError = ticketErrorMessage(error);
    ticket.quoteNotice = "";
    if (error?.code === "quote_stale") {
      ticket.submission = null;
      ticket.quote = null;
      ticket.quoteInput = null;
      ticket.quoteError = ticketErrorMessage(error);
      ticket.submitError = "";
      void refreshMarketDetail();
    } else if (
      Number.isInteger(error?.status) &&
      error.status >= 400 &&
      error.status < 500 &&
      error.code !== "rate_limited" &&
      error.code !== "transaction_retry" &&
      error.code !== "idempotency_in_progress"
    ) {
      ticket.submission = null;
    }
  } finally {
    ticket.submitLoading = false;
    renderDetailOrderTicket();
    renderDetailOpenOrders();
  }
}

async function cancelDetailOrder(orderId) {
  const ticket = marketDetailState.ticket;
  if (ticket.cancelingOrderId !== null) {
    return;
  }
  const attempt =
    ticket.cancelAttempts.get(orderId) ??
    { idempotencyKey: crypto.randomUUID(), error: "" };
  ticket.cancelAttempts.set(orderId, attempt);
  ticket.cancelingOrderId = orderId;
  renderDetailOpenOrders();
  try {
    const result = await requestJson(
      `/v1/orders/${encodeURIComponent(orderId)}/cancel`,
      {
        method: "POST",
        headers: cookieMutationHeaders(attempt.idempotencyKey, false),
      }
    );
    ticket.cancelAttempts.delete(orderId);
    ticket.quoteNotice = result.cancelled
      ? "Order cancelled. Reserved funds or shares are being refreshed."
      : "This order was already cancelled.";
    await refreshMarketDetail();
  } catch (error) {
    if (error?.status === 401) {
      window.location.replace(
        `/login?next=${encodeURIComponent(window.location.pathname)}`
      );
      return;
    }
    attempt.error = ticketErrorMessage(error);
    if (
      Number.isInteger(error?.status) &&
      error.status >= 400 &&
      error.status < 500 &&
      error.code !== "rate_limited" &&
      error.code !== "transaction_retry" &&
      error.code !== "idempotency_in_progress"
    ) {
      ticket.cancelAttempts.delete(orderId);
    }
    ticket.quoteError = attempt.error;
  } finally {
    ticket.cancelingOrderId = null;
    renderDetailOpenOrders();
    renderDetailOrderTicket();
  }
}

function renderDetailPageError(message) {
  const status = document.querySelector("#detail-page-status");
  const error = document.querySelector("#detail-page-error");
  const content = document.querySelector("#detail-content");
  const skeleton = document.querySelector("#detail-page-skeleton");
  status.hidden = true;
  skeleton.hidden = true;
  error.hidden = false;
  content.hidden = true;
  error.replaceChildren();
  const heading = createTextElement("h1", "", "Market unavailable");
  const description = createTextElement("p", "", message);
  const retry = createTextElement(
    "button",
    "secondary-button detail-retry-button",
    "Try again"
  );
  retry.type = "button";
  retry.addEventListener("click", () => void refreshMarketDetail());
  error.append(heading, description, retry);
}

function renderDetailLoading() {
  const status = document.querySelector("#detail-page-status");
  const error = document.querySelector("#detail-page-error");
  const content = document.querySelector("#detail-content");
  const skeleton = document.querySelector("#detail-page-skeleton");
  if (!marketDetailState.resources.detail.data) {
    if (marketDetailState.resources.detail.error) {
      skeleton.hidden = true;
      renderDetailPageError(
        marketDetailState.resources.detail.error === "not_found"
          ? "This market is unavailable or not visible to your account."
          : "We could not load this market. Check your connection and try again."
      );
      return;
    }
    status.hidden = false;
    status.textContent = "Loading market details…";
    skeleton.hidden = false;
    error.hidden = true;
    content.hidden = true;
    return;
  }
  status.hidden = true;
  skeleton.hidden = true;
  error.hidden = true;
  content.hidden = false;
}

function renderDetailOverview() {
  const detail = marketDetailState.resources.detail.data;
  if (!detail) {
    return;
  }
  const question = detail.question || detail.symbol;
  document.querySelector("#detail-eyebrow").textContent = [
    detail.symbol,
    ...((detail.categories ?? []).map((category) => category.name)),
  ].join(" · ");
  document.querySelector("#detail-question").textContent = question;

  const meta = document.querySelector("#detail-meta");
  meta.replaceChildren();
  const closeTime = detail.closeTime
    ? `Closes ${formatCloseTime(detail.closeTime)}`
    : "Close time unavailable";
  const volume = formatPlayCents(detail.pricing.volume24hCents);
  const spread =
    detail.pricing.spreadCents === null
      ? "Spread unavailable"
      : `Spread ${formatCents(detail.pricing.spreadCents)}`;
  for (const value of [closeTime, `24h volume ${volume}`, spread]) {
    meta.append(createTextElement("span", "", value));
  }

  const bps = detail.pricing.impliedProbabilityBps;
  const hasPrice =
    Number.isInteger(bps) && bps >= 0 && bps <= 10_000;
  const probability = document.querySelector("#detail-probability");
  const source = document.querySelector("#detail-probability-source");
  const priceBar = document.querySelector("#detail-price-bar");
  const yesPrice = document.querySelector("#detail-yes-price");
  const noPrice = document.querySelector("#detail-no-price");
  const quickPickStatus = document.querySelector("#detail-quick-pick-status");
  const noPriceMessage = document.querySelector("#detail-no-price-message");
  probability.textContent = hasPrice
    ? `${new Intl.NumberFormat(undefined, {
        maximumFractionDigits: 1,
      }).format(bps / 100)}%`
    : "—";
  source.textContent = hasPrice
    ? detail.pricing.impliedProbabilitySource === "book_midpoint"
      ? "Order book midpoint"
      : "Last executed trade"
    : "No reliable market price";
  priceBar.hidden = !hasPrice;
  if (hasPrice) {
    const yesCents = Math.round(bps / 100);
    const noCents = 100 - yesCents;
    priceBar.replaceChildren();
    const yesSegment = document.createElement("span");
    yesSegment.className = "detail-price-bar-yes";
    yesSegment.style.width = `${bps / 100}%`;
    yesSegment.setAttribute("aria-hidden", "true");
    const noSegment = document.createElement("span");
    noSegment.className = "detail-price-bar-no";
    noSegment.style.width = `${100 - bps / 100}%`;
    noSegment.setAttribute("aria-hidden", "true");
    priceBar.append(yesSegment, noSegment);
    priceBar.setAttribute(
      "aria-label",
      `YES ${yesCents} cents, NO ${noCents} cents`
    );
    const yesPrefill = detailPricePrefill("YES");
    const noPrefill = detailPricePrefill("NO");
    const yesPrefillCents = yesPrefill?.cents ?? yesCents;
    const noPrefillCents = noPrefill?.cents ?? noCents;
    yesPrice.querySelector("[data-price-value]").textContent = `${yesPrefillCents}¢`;
    noPrice.querySelector("[data-price-value]").textContent = `${noPrefillCents}¢`;
    yesPrice.querySelector("[data-price-source]").textContent =
      `${yesPrefill?.source ?? "Estimate"} · prefill`;
    noPrice.querySelector("[data-price-source]").textContent =
      `${noPrefill?.source ?? "Estimate"} · prefill`;
    yesPrice.setAttribute(
      "aria-label",
      `Prefill Buy YES at ${yesPrefillCents} cents using the ${yesPrefill?.source?.toLowerCase() ?? "market estimate"}`
    );
    noPrice.setAttribute(
      "aria-label",
      `Prefill Buy NO at ${noPrefillCents} cents using the ${noPrefill?.source?.toLowerCase() ?? "market estimate"}`
    );
    yesPrice.dataset.priceCents = String(yesPrefillCents);
    noPrice.dataset.priceCents = String(noPrefillCents);
    yesPrice.hidden = false;
    noPrice.hidden = false;
    noPriceMessage.hidden = true;
    if (quickPickStatus && quickPickStatus.dataset.emptyPrice === "true") {
      quickPickStatus.dataset.emptyPrice = "false";
      quickPickStatus.textContent = "Pick an outcome to prefill the order ticket.";
    }
  } else {
    priceBar.replaceChildren();
    priceBar.removeAttribute("aria-label");
    yesPrice.hidden = true;
    noPrice.hidden = true;
    delete yesPrice.dataset.priceCents;
    delete noPrice.dataset.priceCents;
    noPriceMessage.textContent = "No price yet";
    noPriceMessage.hidden = false;
    if (quickPickStatus) {
      quickPickStatus.dataset.emptyPrice = "true";
      quickPickStatus.textContent = "No reliable price to prefill the order ticket.";
    }
  }
}

function renderDetailStatus() {
  const detail = marketDetailState.resources.detail.data;
  const lifecycle = marketDetailState.resources.lifecycle.data;
  const strip = document.querySelector("#detail-status-strip");
  strip.replaceChildren();
  if (!detail) {
    delete strip.dataset.status;
    delete strip.dataset.dispute;
    return;
  }
  const dispute = lifecycle?.dispute;
  strip.dataset.status = detail.status;
  if (dispute?.status === "open") {
    strip.dataset.dispute = "open";
  } else {
    delete strip.dataset.dispute;
  }
  const voided = detail.status === "voided" || detail.resolution === "VOID";
  const statusLabel = voided
    ? "VOID / Voided"
    : detail.status.charAt(0).toUpperCase() + detail.status.slice(1);
  const statusBadge = createTextElement(
    "span",
    `market-status status-${detail.status}`,
    statusLabel
  );
  strip.append(statusBadge);

  if (dispute) {
    const disputeLabel =
      dispute.status === "open" ? "Disputed" : `Dispute ${dispute.status}`;
    strip.append(
      createTextElement(
        "span",
        `detail-dispute-badge${dispute.status === "open" ? " is-open" : ""}`,
        disputeLabel
      )
    );
  }

  let summary = "Market is open. Its order book and price history are shown below.";
  if (voided) {
    summary = "This market was voided; neither YES nor NO is a winning outcome.";
  } else if (detail.status === "closed") {
    summary = "Trading is closed. The rules, price history, and lifecycle remain available.";
  } else if (detail.status === "proposed") {
    const proposal = lifecycle?.proposal;
    summary = proposal
      ? `Resolution proposed as ${proposal.outcome}.`
      : "A resolution proposal is pending.";
    if (dispute?.status === "open") {
      summary += " Trading is unavailable while the dispute is open.";
    } else if (proposal?.disputeWindowEndsAt) {
      summary += ` Dispute window ends ${formatCloseTime(proposal.disputeWindowEndsAt)}.`;
    }
  } else if (detail.status === "resolved") {
    summary = `Resolved ${detail.resolution ?? ""}${detail.resolvedAt ? ` at ${formatCloseTime(detail.resolvedAt)}` : ""}.`;
  } else if (detail.status === "voided") {
    summary = "This market is voided; settlement uses the recorded VOID price.";
  }
  strip.append(createTextElement("p", "detail-status-summary", summary));
  const facts = document.createElement("div");
  facts.className = "detail-status-facts";
  appendDetailStatusFact(
    facts,
    "Close time",
    detail.closeTime ? formatCloseTime(detail.closeTime) : "Unavailable"
  );
  const sourceFact = document.createElement("div");
  appendExternalSource(
    sourceFact,
    "Resolution source",
    detail.sources?.primary?.name,
    detail.sources?.primary?.url
  );
  if (sourceFact.firstElementChild) {
    sourceFact.firstElementChild.classList.add("detail-status-source");
    facts.append(sourceFact.firstElementChild);
  } else {
    appendDetailStatusFact(facts, "Resolution source", "Not specified in market rules");
  }
  const proposal = lifecycle?.proposal;
  if (proposal?.disputeWindowEndsAt) {
    appendDetailStatusFact(
      facts,
      "Dispute deadline",
      formatCloseTime(proposal.disputeWindowEndsAt)
    );
  } else if (
    detail.status !== "resolved" &&
    detail.status !== "voided" &&
    Number.isInteger(detail.rules?.disputeWindowMinutes)
  ) {
    const minutes = detail.rules.disputeWindowMinutes;
    appendDetailStatusFact(
      facts,
      "Dispute window",
      `${minutes} minute${minutes === 1 ? "" : "s"} after proposal`
    );
  }
  strip.append(facts);
  const logLink = createTextElement(
    "a",
    "detail-public-log-link",
    "View public log and verify"
  );
  logLink.href = `/markets/${encodeURIComponent(detail.marketId)}/log`;
  strip.append(logLink);
}

function appendDetailStatusFact(container, label, value) {
  const fact = document.createElement("div");
  fact.className = "detail-status-fact";
  fact.append(
    createTextElement("span", "detail-status-fact-label", label),
    createTextElement("span", "detail-status-fact-value", value)
  );
  container.append(fact);
}

function renderResourceErrorNotice(container, name) {
  const resource = marketDetailState.resources[name];
  if (resource.error && resource.data) {
    const updated = resource.updatedAt
      ? ` Last successful update: ${formatCloseTime(resource.updatedAt)}.`
      : "";
    const warning = createTextElement(
      "p",
      "detail-stale-warning",
      `Could not refresh this information.${updated}`
    );
    warning.setAttribute("role", "status");
    container.append(warning);
  }
}

function renderDetailHistory() {
  const container = document.querySelector("#detail-history-content");
  container.replaceChildren();
  const resource = marketDetailState.resources.history;
  if (!detailResourceMessage(container, "history")) {
    return;
  }
  renderResourceErrorNotice(container, "history");
  const buckets = resource.data.buckets;
  if (buckets.length === 0) {
    const empty = createTextElement(
      "p",
      "detail-empty-state",
      "No executed trades in this range. The chart remains unavailable until there is price history."
    );
    container.append(empty);
    return;
  }

  if (buckets.length === 1) {
    const bucket = buckets[0];
    const singlePoint = document.createElement("div");
    singlePoint.className = "detail-chart-single";
    singlePoint.append(
      createTextElement(
        "span",
        "detail-chart-single-label",
        "Last observed YES price"
      ),
      createTextElement(
        "strong",
        "detail-chart-single-value",
        formatCents(bucket.lastPriceCents)
      )
    );
    const scale = document.createElement("div");
    scale.className = "detail-chart-single-scale";
    scale.setAttribute("role", "meter");
    scale.setAttribute("aria-label", "Last observed YES price");
    scale.setAttribute("aria-valuemin", "0");
    scale.setAttribute("aria-valuemax", "100");
    scale.setAttribute("aria-valuenow", String(bucket.lastPriceCents));
    const fill = document.createElement("span");
    fill.style.width = `${Math.max(0, Math.min(100, bucket.lastPriceCents))}%`;
    scale.append(fill);
    singlePoint.append(
      scale,
      createTextElement(
        "p",
        "detail-chart-single-note",
        "One executed price in this range; a trend needs more trades."
      )
    );
    container.append(singlePoint);
    const summary = createTextElement(
      "p",
      "detail-chart-summary",
      `1 price point · latest ${formatCents(bucket.lastPriceCents)}`
    );
    container.append(summary);
    return;
  }

  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 1000 300");
  svg.setAttribute("role", "img");
  svg.setAttribute(
    "aria-label",
    `YES price history for the selected ${marketDetailState.range} range`
  );
  const title = document.createElementNS("http://www.w3.org/2000/svg", "title");
  title.textContent = "Executed YES prices";
  svg.append(title);
  for (const y of [50, 100, 150, 200, 250]) {
    const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
    line.setAttribute("x1", "0");
    line.setAttribute("x2", "1000");
    line.setAttribute("y1", String(y));
    line.setAttribute("y2", String(y));
    line.setAttribute("class", "detail-chart-gridline");
    svg.append(line);
  }
  const points = buckets.map((bucket, index) => {
    const x = (index / (buckets.length - 1)) * 1_000;
    const y = 270 - (bucket.lastPriceCents / 100) * 240;
    return `${x},${y}`;
  });
  const line = document.createElementNS(
    "http://www.w3.org/2000/svg",
    "polyline"
  );
  line.setAttribute("points", points.join(" "));
  line.setAttribute("class", "detail-chart-line");
  svg.append(line);
  container.append(svg);
  const summary = createTextElement(
    "p",
    "detail-chart-summary",
    `${buckets.length} price ${buckets.length === 1 ? "point" : "points"} · first ${formatCents(buckets[0].lastPriceCents)} · latest ${formatCents(buckets[buckets.length - 1].lastPriceCents)}`
  );
  container.append(summary);
}

function renderOrderBookSide(outcome, bids, asks) {
  const side = document.createElement("section");
  side.className = "detail-book-outcome";
  const title = createTextElement("h3", "", `${outcome} book`);
  side.append(title);
  const table = document.createElement("table");
  table.className = "detail-data-table";
  const head = document.createElement("thead");
  const headRow = document.createElement("tr");
  for (const label of ["Side", "Price", "Shares", "Depth"]) {
    headRow.append(createTextElement("th", "", label));
  }
  head.append(headRow);
  table.append(head);
  const body = document.createElement("tbody");
  const rawEntries = [
    ...asks.map((level) => ({ ...level, label: "Ask" })),
    ...bids.map((level) => ({ ...level, label: "Bid" })),
  ];
  const cumulativeBySide = new Map([
    ["Ask", 0n],
    ["Bid", 0n],
  ]);
  let maxCumulative = 0n;
  const entries = rawEntries.map((entry) => {
    const cumulative =
      (cumulativeBySide.get(entry.label) ?? 0n) + BigInt(entry.quantity);
    cumulativeBySide.set(entry.label, cumulative);
    if (cumulative > maxCumulative) {
      maxCumulative = cumulative;
    }
    return { ...entry, cumulative };
  });
  if (entries.length === 0) {
    const row = document.createElement("tr");
    const cell = createTextElement("td", "detail-empty-cell", "No resting orders");
    cell.colSpan = 4;
    row.append(cell);
    body.append(row);
  } else {
    for (const entry of entries) {
      const row = document.createElement("tr");
      row.dataset.bookSide = entry.label.toLowerCase();
      row.append(
        createTextElement(
          "td",
          entry.label === "Bid" ? "book-bid" : "book-ask",
          entry.label
        ),
        createTextElement("td", "detail-mono", formatCents(entry.priceCents)),
        createTextElement("td", "detail-mono", formatInteger(entry.quantity))
      );
      const depthCell = document.createElement("td");
      depthCell.className = "detail-depth-cell";
      const depthBar = document.createElement("span");
      depthBar.className = `detail-depth-bar book-depth-${entry.label.toLowerCase()}`;
      depthBar.setAttribute("role", "img");
      depthBar.setAttribute(
        "aria-label",
        `${entry.label} cumulative depth: ${formatInteger(entry.cumulative.toString())} shares`
      );
      depthBar.dataset.cumulativeDepth = entry.cumulative.toString();
      const depthFill = document.createElement("span");
      depthFill.style.width =
        maxCumulative === 0n
          ? "0%"
          : `${Number((entry.cumulative * 100n) / maxCumulative)}%`;
      depthBar.append(depthFill);
      depthCell.append(
        createTextElement(
          "span",
          "detail-depth-value",
          formatInteger(entry.cumulative.toString())
        )
      );
      depthCell.append(depthBar);
      row.append(depthCell);
      body.append(row);
    }
  }
  table.append(body);
  side.append(table);
  return side;
}

function renderDetailBook() {
  const container = document.querySelector("#detail-book-content");
  container.replaceChildren();
  const resource = marketDetailState.resources.book;
  if (!detailResourceMessage(container, "book")) {
    return;
  }
  renderResourceErrorNotice(container, "book");
  const grid = document.createElement("div");
  grid.className = "detail-book-grid";
  for (const outcome of ["YES", "NO"]) {
    grid.append(
      renderOrderBookSide(
        outcome,
        resource.data.bids[outcome],
        resource.data.asks[outcome]
      )
    );
  }
  container.append(grid);
}

function tradeYesPrice(trade) {
  const yesLegs = trade.legs.filter((leg) => leg.outcome === "YES");
  const noLegs = trade.legs.filter((leg) => leg.outcome === "NO");
  if (yesLegs.length > 0) {
    const takerYes = yesLegs.find((leg) => leg.role === "taker");
    if (yesLegs.length === 2 && takerYes) {
      return takerYes.priceCents;
    }
    return Math.max(...yesLegs.map((leg) => leg.priceCents));
  }
  if (noLegs.length > 0) {
    const takerNo = noLegs.find((leg) => leg.role === "taker");
    const noPrice =
      noLegs.length === 2 && takerNo
        ? takerNo.priceCents
        : Math.max(...noLegs.map((leg) => leg.priceCents));
    return 100 - noPrice;
  }
  return null;
}

function renderDetailTrades() {
  const container = document.querySelector("#detail-trades-content");
  container.replaceChildren();
  const resource = marketDetailState.resources.trades;
  if (!detailResourceMessage(container, "trades")) {
    return;
  }
  renderResourceErrorNotice(container, "trades");
  const trades = resource.data.trades;
  if (trades.length === 0) {
    container.append(
      createTextElement(
        "p",
        "detail-empty-state",
        "No executed trades have been recorded for this market."
      )
    );
    return;
  }
  const table = document.createElement("table");
  table.className = "detail-data-table";
  const head = document.createElement("thead");
  const headRow = document.createElement("tr");
  for (const label of ["Time", "YES price", "Shares"]) {
    headRow.append(createTextElement("th", "", label));
  }
  head.append(headRow);
  table.append(head);
  const body = document.createElement("tbody");
  for (const trade of trades) {
    const row = document.createElement("tr");
    row.append(
      createTextElement("td", "", formatCloseTime(trade.createdAt)),
      createTextElement(
        "td",
        "detail-mono",
        formatCents(tradeYesPrice(trade))
      ),
      createTextElement("td", "detail-mono", formatInteger(trade.quantity))
    );
    body.append(row);
  }
  table.append(body);
  container.append(table);
  if (resource.data.nextCursor) {
    container.append(
      createTextElement(
        "p",
        "detail-panel-note",
        `Showing the first ${trades.length} trades in chronological order.`
      )
    );
  }
}

function appendExternalSource(container, label, name, url) {
  if (!name && !url) {
    return;
  }
  const item = document.createElement("div");
  item.className = "detail-source-item";
  item.append(createTextElement("span", "detail-source-label", label));
  let safeUrl = null;
  if (typeof url === "string") {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        safeUrl = parsed.href;
      }
    } catch {
      safeUrl = null;
    }
  }
  if (safeUrl) {
    const link = createTextElement("a", "", name || safeUrl);
    link.href = safeUrl;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    item.append(link);
  } else {
    item.append(createTextElement("span", "", name || "Source unavailable"));
  }
  container.append(item);
}

function appendRule(container, label, value) {
  if (value === null || value === undefined || value === "") {
    return;
  }
  const item = document.createElement("div");
  item.className = "detail-rule-item";
  item.append(
    createTextElement("dt", "", label),
    createTextElement("dd", "", String(value))
  );
  container.append(item);
}

function renderDetailRules() {
  const container = document.querySelector("#detail-rules-content");
  container.replaceChildren();
  const resource = marketDetailState.resources.detail;
  if (!detailResourceMessage(container, "detail")) {
    return;
  }
  const detail = resource.data;
  const sources = document.createElement("div");
  sources.className = "detail-sources";
  appendExternalSource(
    sources,
    "Primary source",
    detail.sources.primary.name,
    detail.sources.primary.url
  );
  appendExternalSource(
    sources,
    "Fallback source",
    detail.sources.fallback.name,
    detail.sources.fallback.url
  );
  if (sources.childElementCount > 0) {
    container.append(sources);
  }
  const rules = document.createElement("dl");
  rules.className = "detail-rules-list";
  appendRule(rules, "Resolution rule", detail.rules.tieBreakRule);
  appendRule(rules, "Postponement rule", detail.rules.postponementRule);
  appendRule(rules, "Cancellation rule", detail.rules.cancellationRule);
  if (detail.rules.cancellationVoidPriceCents !== null) {
    appendRule(
      rules,
      "Cancellation VOID price",
      formatCents(detail.rules.cancellationVoidPriceCents)
    );
  }
  if (detail.rules.lastTradeFallbackPriceCents !== null) {
    appendRule(
      rules,
      "Fallback price",
      formatCents(detail.rules.lastTradeFallbackPriceCents)
    );
  }
  if (detail.rules.disputeWindowMinutes !== null) {
    appendRule(
      rules,
      "Dispute window",
      `${detail.rules.disputeWindowMinutes} minute${detail.rules.disputeWindowMinutes === 1 ? "" : "s"}`
    );
  }
  if (rules.childElementCount > 0) {
    container.append(rules);
  }
  renderResourceErrorNotice(container, "detail");
}

function appendTimelineItem(container, label, value) {
  if (!value) {
    return;
  }
  const item = document.createElement("li");
  const timestamp = createTextElement(
    "time",
    "detail-mono",
    formatCloseTime(value)
  );
  timestamp.dateTime = value;
  item.append(
    createTextElement("span", "detail-timeline-label", label),
    timestamp
  );
  container.append(item);
}

function canOpenMarketDispute(detail, lifecycle) {
  const positionsResource = marketDetailState.resources.positions;
  const proposal = lifecycle?.proposal;
  const deadline = Date.parse(proposal?.disputeWindowEndsAt ?? "");
  const positions = positionsResource.data?.positions;
  return (
    !positionsResource.error &&
    Array.isArray(positions) &&
    detail?.status === "proposed" &&
    proposal?.status === "pending" &&
    lifecycle.dispute === null &&
    Number.isFinite(deadline) &&
    deadline > Date.now() &&
    positions.some(
      (position) =>
        position.marketId === marketDetailState.marketId &&
        typeof position.shares === "string" &&
        /^-?\d+$/.test(position.shares) &&
        BigInt(position.shares) !== 0n
    )
  );
}

function renderDisputeAction(container, detail, lifecycle) {
  if (marketDetailState.disputeDeadlineTimer !== null) {
    clearTimeout(marketDetailState.disputeDeadlineTimer);
    marketDetailState.disputeDeadlineTimer = null;
  }
  const state = marketDetailState.dispute;
  const positionsResource = marketDetailState.resources.positions;
  if (state.notice) {
    const notice = createTextElement("p", "detail-empty-state", state.notice);
    notice.setAttribute("role", "status");
    container.append(notice);
  }
  if (state.error) {
    const error = createTextElement("p", "detail-resource-error", state.error);
    error.setAttribute("role", "alert");
    container.append(error);
  }
  if (positionsResource.error) {
    const error = createTextElement(
      "p",
      "detail-resource-error",
      "Could not verify your current position. Try again before opening a dispute."
    );
    error.setAttribute("role", "alert");
    container.append(error);
    const retry = createTextElement(
      "button",
      "secondary-button detail-retry-button",
      "Check position again"
    );
    retry.type = "button";
    retry.addEventListener("click", () => void refreshMarketDetail());
    container.append(retry);
    return;
  }
  if (!canOpenMarketDispute(detail, lifecycle)) {
    return;
  }

  const deadline = Date.parse(lifecycle.proposal.disputeWindowEndsAt);
  marketDetailState.disputeDeadlineTimer = setTimeout(() => {
    marketDetailState.disputeDeadlineTimer = null;
    renderDetailLifecycle();
  }, Math.max(0, deadline - Date.now()));

  const section = document.createElement("section");
  section.className = "detail-lifecycle-record detail-dispute-action";
  section.append(
    createTextElement("h3", "", "Dispute this proposal"),
    createTextElement(
      "p",
      "",
      `The dispute window ends ${formatCloseTime(lifecycle.proposal.disputeWindowEndsAt)}. Your reason will be included in the public lifecycle log.`
    )
  );
  const form = document.createElement("form");
  const label = createTextElement(
    "label",
    "order-ticket-field",
    "Reason for the dispute"
  );
  label.htmlFor = "detail-dispute-reason";
  const reason = document.createElement("textarea");
  reason.id = "detail-dispute-reason";
  reason.name = "reason";
  reason.required = true;
  reason.rows = 4;
  reason.value = state.submission?.reason ?? state.reason;
  reason.disabled = state.loading || state.submission !== null;
  reason.addEventListener("input", () => {
    if (!state.submission) {
      state.reason = reason.value;
    }
  });
  label.append(reason);
  const submit = createTextElement(
    "button",
    "primary-button detail-dispute-submit",
    state.loading
      ? "Submitting dispute…"
      : state.submission
        ? "Retry dispute safely"
        : "Submit dispute"
  );
  submit.type = "submit";
  submit.disabled = state.loading;
  form.append(label, submit);
  form.addEventListener("submit", (event) => void submitMarketDispute(event));
  section.append(form);
  container.append(section);
}

async function submitMarketDispute(event) {
  event.preventDefault();
  const state = marketDetailState.dispute;
  if (state.loading) {
    return;
  }
  let submission = state.submission;
  if (!submission) {
    const reason = String(new FormData(event.currentTarget).get("reason") ?? "").trim();
    if (!reason) {
      state.error = "Enter a reason for the dispute.";
      renderDetailLifecycle();
      return;
    }
    if (
      !canOpenMarketDispute(
        marketDetailState.resources.detail.data,
        marketDetailState.resources.lifecycle.data
      )
    ) {
      state.error =
        "The dispute window is closed or you no longer have an eligible position.";
      renderDetailLifecycle();
      void refreshMarketDetail();
      return;
    }
    submission = { idempotencyKey: crypto.randomUUID(), reason };
    state.submission = submission;
    state.reason = reason;
  }

  state.loading = true;
  state.error = "";
  state.notice = "";
  renderDetailLifecycle();
  try {
    await requestJson(
      `/v1/markets/${encodeURIComponent(marketDetailState.marketId)}/disputes`,
      {
        method: "POST",
        headers: cookieMutationHeaders(submission.idempotencyKey),
        body: JSON.stringify({ reason: submission.reason }),
      }
    );
    state.submission = null;
    state.reason = "";
    state.notice =
      "Dispute submitted. Your reason is included in the public lifecycle log.";
    await refreshMarketDetail();
  } catch (error) {
    if (error?.status === 401) {
      window.location.replace(
        `/login?next=${encodeURIComponent(window.location.pathname)}`
      );
      return;
    }
    state.error =
      error instanceof Error ? error.message : "The dispute could not be submitted.";
    state.notice = "";
    if (
      Number.isInteger(error?.status) &&
      error.status >= 400 &&
      error.status < 500 &&
      !["rate_limited", "transaction_retry", "idempotency_in_progress"].includes(
        error.code
      )
    ) {
      state.submission = null;
    }
  } finally {
    state.loading = false;
    renderDetailLifecycle();
  }
}

function renderDetailLifecycle() {
  const container = document.querySelector("#detail-lifecycle-content");
  container.replaceChildren();
  const resource = marketDetailState.resources.lifecycle;
  if (!detailResourceMessage(container, "lifecycle")) {
    return;
  }
  renderResourceErrorNotice(container, "lifecycle");
  const detail = marketDetailState.resources.detail.data;
  const lifecycle = resource.data;
  renderDisputeAction(container, detail, lifecycle);
  const timeline = document.createElement("ol");
  timeline.className = "detail-timeline";
  appendTimelineItem(timeline, "Scheduled close", detail.closeTime);
  appendTimelineItem(timeline, "Market closed", lifecycle.closedAt);
  appendTimelineItem(
    timeline,
    "Resolution proposed",
    lifecycle.proposal?.proposedAt ?? lifecycle.proposedAt
  );
  appendTimelineItem(
    timeline,
    "Dispute deadline",
    lifecycle.proposal?.disputeWindowEndsAt
  );
  appendTimelineItem(timeline, "Dispute opened", lifecycle.dispute?.openedAt);
  appendTimelineItem(
    timeline,
    "Dispute decision deadline",
    lifecycle.dispute?.decisionDeadlineAt
  );
  appendTimelineItem(timeline, "Dispute decided", lifecycle.dispute?.decidedAt);
  if (detail.status === "resolved") {
    appendTimelineItem(
      timeline,
      "Resolved",
      lifecycle.resolvedAt ?? detail.resolvedAt
    );
  }
  appendTimelineItem(
    timeline,
    "VOID recorded",
    lifecycle.voidRecord?.createdAt ?? lifecycle.voidedAt ?? detail.voidedAt
  );
  if (timeline.childElementCount > 0) {
    container.append(timeline);
  }

  const proposal = lifecycle.proposal;
  if (proposal) {
    const section = document.createElement("section");
    section.className = "detail-lifecycle-record";
    section.append(
      createTextElement("h3", "", `Proposal: ${proposal.outcome}`),
      createTextElement("p", "", proposal.notes)
    );
    appendExternalSource(
      section,
      "Evidence",
      proposal.evidenceUrl,
      proposal.evidenceUrl
    );
    container.append(section);
  }
  const dispute = lifecycle.dispute;
  if (dispute) {
    const section = document.createElement("section");
    section.className = "detail-lifecycle-record";
    section.append(
      createTextElement("h3", "", `Dispute: ${dispute.status}`),
      createTextElement("p", "", dispute.reason)
    );
    if (dispute.reasoning) {
      section.append(
        createTextElement("p", "detail-resolution-reasoning", dispute.reasoning)
      );
    }
    if (dispute.decisionOutcome) {
      section.append(
        createTextElement(
          "p",
          "",
          `Decision outcome: ${dispute.decisionOutcome}`
        )
      );
    }
    container.append(section);
  }
  const voidRecord = lifecycle.voidRecord;
  if (voidRecord) {
    const section = document.createElement("section");
    section.className = "detail-lifecycle-record is-void";
    section.append(
      createTextElement("h3", "", "VOID / Voided"),
      createTextElement("p", "", `Source: ${voidRecord.source}`),
      createTextElement(
        "p",
        "",
        `VOID settlement price: ${formatCents(voidRecord.voidPriceCents)}`
      ),
      createTextElement("p", "", voidRecord.reason),
      createTextElement(
        "p",
        "detail-mono",
        `Recorded ${formatCloseTime(voidRecord.createdAt)}`
      )
    );
    container.append(section);
  } else if (detail.resolution === "VOID") {
    container.append(
      createTextElement(
        "p",
        "detail-empty-state",
        "The market is voided, but the VOID record is unavailable."
      )
    );
  }
  if (timeline.childElementCount === 0 && !proposal && !dispute && !voidRecord) {
    container.append(
      createTextElement(
        "p",
        "detail-empty-state",
        "No resolution or dispute events have been recorded."
      )
    );
  }
}

function renderMarketDetail() {
  renderDetailLoading();
  if (!marketDetailState.resources.detail.data) {
    return;
  }
  const sellPrefill = consumeDetailSellPrefill();
  const staleNotice = document.querySelector("#detail-stale-notice");
  const detailResource = marketDetailState.resources.detail;
  staleNotice.hidden = !detailResource.error;
  if (detailResource.error) {
    staleNotice.textContent = `Could not refresh market data. Showing the last successful update from ${formatCloseTime(detailResource.updatedAt)}.`;
  }
  renderDetailOverview();
  renderDetailStatus();
  renderDetailHistory();
  renderDetailBook();
  renderDetailTrades();
  renderDetailOrderTicket();
  if (sellPrefill) {
    const quickPickStatus = document.querySelector("#detail-quick-pick-status");
    if (quickPickStatus) {
      quickPickStatus.dataset.emptyPrice = "false";
      quickPickStatus.textContent = sellPrefill.message;
    }
  }
  renderDetailOpenOrders();
  renderDetailRules();
  renderDetailLifecycle();
  renderDetailHeaderWallet();
  syncDetailTicketLayout();
  if (sellPrefill?.openTicket) {
    openDetailTicketOnMobile(false);
  }
}

async function refreshMarketDetail() {
  if (marketDetailState.inFlight) {
    marketDetailState.refreshAgain = true;
    return;
  }
  if (!marketDetailState.marketId) {
    return;
  }
  if (marketDetailState.timer !== null) {
    clearTimeout(marketDetailState.timer);
    marketDetailState.timer = null;
  }
  marketDetailState.inFlight = true;
  const controller = new AbortController();
  marketDetailState.controller = controller;
  const rangeAtStart = marketDetailState.range;
  const urls = marketDetailRequestUrls();
  const names = Object.keys(urls);
  const results = await Promise.allSettled(
    names.map((name) =>
      requestJson(urls[name], { signal: controller.signal })
    )
  );
  let retryAfterMs = 0;
  let shouldRedirect = false;
  const updatedAt = new Date().toISOString();
  for (let index = 0; index < names.length; index += 1) {
    const name = names[index];
    const result = results[index];
    if (result.status === "fulfilled") {
      if (name === "history" && rangeAtStart !== marketDetailState.range) {
        marketDetailState.refreshAgain = true;
        continue;
      }
      const resource = marketDetailState.resources[name];
      resource.data = result.value;
      resource.error = null;
      resource.updatedAt = updatedAt;
      continue;
    }
    if (result.reason?.name === "AbortError") {
      continue;
    }
    if (result.reason?.status === 401) {
      shouldRedirect = true;
    }
    if (result.reason?.retryAfterMs !== null && result.reason?.retryAfterMs !== undefined) {
      retryAfterMs = Math.max(retryAfterMs, result.reason.retryAfterMs);
    }
    marketDetailState.resources[name].error =
      result.reason?.status === 403 || result.reason?.status === 404
        ? "not_found"
        : "unavailable";
  }
  marketDetailState.inFlight = false;
  marketDetailState.controller = null;
  if (shouldRedirect) {
    window.location.replace(
      `/login?next=${encodeURIComponent(window.location.pathname)}`
    );
    return;
  }
  renderMarketDetail();
  if (marketDetailState.refreshAgain && !document.hidden) {
    marketDetailState.refreshAgain = false;
    void refreshMarketDetail();
  } else if (!document.hidden) {
    marketDetailState.timer = setTimeout(
      () => void refreshMarketDetail(),
      Math.max(20_000, retryAfterMs)
    );
  }
}

function stopMarketDetailPolling() {
  if (marketDetailState.timer !== null) {
    clearTimeout(marketDetailState.timer);
    marketDetailState.timer = null;
  }
  marketDetailState.controller?.abort();
  if (marketDetailState.disputeDeadlineTimer !== null) {
    clearTimeout(marketDetailState.disputeDeadlineTimer);
    marketDetailState.disputeDeadlineTimer = null;
  }
  if (marketDetailState.visibilityHandler) {
    document.removeEventListener(
      "visibilitychange",
      marketDetailState.visibilityHandler
    );
  }
  if (marketDetailState.pageHideHandler) {
    window.removeEventListener("pagehide", marketDetailState.pageHideHandler);
  }
  marketDetailState.visibilityHandler = null;
  marketDetailState.pageHideHandler = null;
}

function startMarketDetail(user, marketId) {
  stopMarketDetailPolling();
  marketDetailState.marketId = marketId;
  marketDetailState.user = user;
  marketDetailState.range = "7D";
  const query = new URLSearchParams(window.location.search);
  const querySide = query.get("side");
  const queryOutcome = query.get("outcome");
  marketDetailState.queryPrefill =
    querySide === "sell" && (queryOutcome === "YES" || queryOutcome === "NO")
      ? { side: "sell", outcome: queryOutcome }
      : null;
  marketDetailState.resources = {
    detail: { data: null, error: null, updatedAt: null },
    lifecycle: { data: null, error: null, updatedAt: null },
    book: { data: null, error: null, updatedAt: null },
    trades: { data: null, error: null, updatedAt: null },
    history: { data: null, error: null, updatedAt: null },
    wallet: { data: null, error: null, updatedAt: null },
    openOrders: { data: null, error: null, updatedAt: null },
    positions: { data: null, error: null, updatedAt: null },
  };
  marketDetailState.ticket = {
    side: "buy",
    outcome: "YES",
    priceCents: "",
    budgetPlay: "",
    quantity: "",
    quote: null,
    quoteInput: null,
    quoteError: "",
    quoteNotice: "",
    quoteLoading: false,
    submitError: "",
    submission: null,
    submitLoading: false,
    cancelAttempts: new Map(),
    cancelingOrderId: null,
    quoteRequestId: 0,
  };
  marketDetailState.inFlight = false;
  marketDetailState.refreshAgain = false;
  marketDetailState.dispute = {
    reason: "",
    submission: null,
    loading: false,
    error: "",
    notice: "",
  };
  marketDetailState.disputeDeadlineTimer = null;
  renderDetailFrame(user);
  marketDetailState.visibilityHandler = () => {
    if (document.hidden) {
      if (marketDetailState.timer !== null) {
        clearTimeout(marketDetailState.timer);
        marketDetailState.timer = null;
      }
    } else {
      marketDetailState.refreshAgain = false;
      void refreshMarketDetail();
    }
  };
  marketDetailState.pageHideHandler = () => stopMarketDetailPolling();
  document.addEventListener(
    "visibilitychange",
    marketDetailState.visibilityHandler
  );
  window.addEventListener("pagehide", marketDetailState.pageHideHandler);
  void refreshMarketDetail();
}

async function logout() {
  const button = document.querySelector(
    "#logout, #detail-logout, #portfolio-logout, #kyc-logout, #admin-logout, #public-log-logout, #help-logout"
  );
  button.disabled = true;
  button.textContent = "Logging out…";
  try {
    const csrfToken = readCookie(csrfCookieName);
    if (!csrfToken) {
      throw new Error("The security check is missing. Refresh the page and try again.");
    }
    await requestJson("/v1/auth/revoke", {
      method: "POST",
      headers: {
        "x-auth-transport": "cookie",
        "x-csrf-token": csrfToken,
      },
    });
    window.location.replace("/login");
  } catch (error) {
    button.disabled = false;
    button.textContent = "Log out";
    const note = document.createElement("p");
    note.className = "form-error";
    note.setAttribute("role", "alert");
    note.textContent = error.message || "Could not log out. Please try again.";
    button.parentElement.append(note);
  }
}

function renderPageError(message) {
  app.innerHTML = `
    <main id="main-content" tabindex="-1" class="page-error" aria-labelledby="page-error-title">
      <p class="eyebrow">Connection problem</p>
      <h1 id="page-error-title">We could not load your account.</h1>
      <p id="page-error-message"></p>
      <button id="retry" class="secondary-button" type="button">Try again</button>
      <p><a href="/login">Go to login</a></p>
    </main>`;
  document.querySelector("#page-error-message").textContent = message;
  document.querySelector("#retry").addEventListener("click", () => void initializePage());
}

async function initializeAuthPage(mode) {
  renderAuth(mode);
  setFormBusy(true, mode === "signup" ? "Create account" : "Log in");
  try {
    await requestJson("/v1/me");
    window.location.replace(safeNextPath());
    return;
  } catch (error) {
    if (error.status !== 401) {
      setFormBusy(false, mode === "signup" ? "Create account" : "Log in");
      setFormMessage("We could not check your session. Refresh the page to try again.");
      return;
    }
  }

  try {
    const csrf = await requestJson("/v1/auth/csrf");
    loginCsrfToken = csrf.csrfToken;
    setFormBusy(false, mode === "signup" ? "Create account" : "Log in");
  } catch (error) {
    setFormBusy(false, mode === "signup" ? "Create account" : "Log in");
    setFormMessage(friendlyAuthError(error));
  }
}

async function initializePage() {
  if (window.location.pathname === "/login" || window.location.pathname === "/signup") {
    await initializeAuthPage(window.location.pathname === "/signup" ? "signup" : "login");
    return;
  }
  if (window.location.pathname === "/help") {
    renderHelpPage();
    return;
  }

  const logMatch = window.location.pathname.match(
    /^\/markets\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/log$/i
  );
  if (logMatch) {
    try {
      const me = await requestJson("/v1/me");
      renderPublicLogPage(me.user, logMatch[1]);
    } catch (error) {
      if (error.status === 401) {
        renderPublicLogPage(null, logMatch[1]);
      } else {
        renderPageError("Check your connection and try again.");
      }
    }
    return;
  }

  try {
    const me = await requestJson("/v1/me");
    if (window.location.pathname === "/") {
      renderMarketList(me.user);
    } else {
      if (window.location.pathname === "/portfolio") {
        renderPortfolioPage(me.user);
        return;
      }
      if (window.location.pathname === "/kyc") {
        renderKycPage(me.user, me.profile);
        return;
      }
      if (window.location.pathname === "/admin") {
        renderAdminPage(me.user);
        return;
      }
      const marketMatch = window.location.pathname.match(
        /^\/markets\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i
      );
      if (marketMatch) {
        startMarketDetail(me.user, marketMatch[1]);
      } else {
        renderPlaceholderShell(me.user, window.location.pathname);
      }
    }
  } catch (error) {
    if (error.status === 401) {
      const target = `${window.location.pathname}`;
      window.location.replace(`/login?next=${encodeURIComponent(target)}`);
      return;
    }
    renderPageError("Check your connection and try again.");
  }
}

void initializePage();
