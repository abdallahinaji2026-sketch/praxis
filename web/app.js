const app = document.querySelector("#app");
const csrfCookieName = "__Host-praxis_csrf";
let loginCsrfToken = "";
const marketState = {
  user: null,
  markets: [],
  categories: [],
  search: "",
  category: "",
  sort: "recent",
  nextCursor: null,
  loading: true,
  loadingMore: false,
  error: "",
  moreError: "",
  categoryError: "",
  availableCents: null,
  walletError: "",
  requestId: 0,
  marketsController: null,
};

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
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
      typeof body.message === "string" ? body.message : "The request could not be completed."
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
    if (target.pathname === "/" || /^\/markets\/[A-Za-z0-9_-]+$/.test(target.pathname)) {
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
      <main class="auth-layout">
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
      <footer class="auth-footer">For practice only</footer>
    </div>`;

  const form = document.querySelector("#auth-form");
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void submitAuthForm(mode);
  });
  setFormMessage(message);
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
    await requestJson(endpoint, {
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
          </nav>
          <p class="play-label">PLAY MONEY — no cash value</p>
        </div>
        <div class="app-header-actions">
          <span id="account-handle" class="account-handle"></span>
          <button id="logout" class="secondary-button" type="button">Log out</button>
        </div>
      </header>
      <main class="app-content">
        <section class="welcome-card" aria-labelledby="welcome-title">
          <p class="eyebrow">${marketPage ? "Market" : "Practice account"}</p>
          <h1 id="welcome-title">${marketPage ? "Market details are a placeholder." : "Your account is ready."}</h1>
          <p>${marketPage ? "This page does not display market information yet." : "This page is not available in the demo yet."}</p>
        </section>
      </main>
    </div>`;
  document.querySelector("#account-handle").textContent = user.handle;
  document.querySelector("#logout").addEventListener("click", () => void logout());
}

function formatPlayCents(value) {
  const cents = BigInt(value);
  const whole = (cents / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const fraction = (cents % 100n).toString().padStart(2, "0");
  return `${whole}.${fraction} PLAY`;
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

function renderWallet() {
  const balance = document.querySelector("#available-balance");
  const status = document.querySelector("#wallet-status");
  if (!balance || !status) {
    return;
  }
  if (marketState.walletError) {
    balance.textContent = "Unavailable";
    status.textContent = marketState.walletError;
    return;
  }
  if (marketState.availableCents === null) {
    balance.textContent = "Loading…";
    status.textContent = "";
    return;
  }
  balance.textContent = formatPlayCents(marketState.availableCents);
  status.textContent = "Available balance";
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

  const details = document.createElement("div");
  details.className = "market-card-details";
  const status = createTextElement(
    "span",
    `market-status status-${market.status}`,
    market.status
  );
  const title = createTextElement(
    "h2",
    "market-question",
    market.question || market.symbol
  );
  const meta = document.createElement("div");
  meta.className = "market-meta";
  meta.append(
    createTextElement("span", "market-close", `Closes ${formatCloseTime(market.closeTime)}`)
  );
  if (market.categories.length > 0) {
    meta.append(
      createTextElement(
        "span",
        "market-category-name",
        market.categories.map((category) => category.name).join(" · ")
      )
    );
  }
  details.append(status, title, meta);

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

  const prices = document.createElement("div");
  prices.className = `market-card-prices${hasPrice ? "" : " has-no-price"}`;
  if (hasPrice) {
    const yesCents = Math.round(basisPoints / 100);
    prices.append(
      createTextElement("span", "yes-price", `YES ${yesCents}¢`),
      createTextElement("span", "no-price", `NO ${100 - yesCents}¢`)
    );
  } else {
    prices.append(createTextElement("span", "no-price-message", "No price yet"));
  }

  link.append(details, probability, prices);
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

async function loadWallet() {
  try {
    const wallet = await requestJson("/v1/me/wallet");
    if (!wallet.can_view_wallet) {
      marketState.availableCents = null;
      marketState.walletError = "Balance unavailable";
    } else {
      marketState.availableCents = wallet.availableCents;
      marketState.walletError = "";
    }
  } catch {
    marketState.availableCents = null;
    marketState.walletError = "Balance unavailable";
  }
  renderWallet();
}

function setMarketSearch(value) {
  marketState.search = value.trim().slice(0, 100);
  document.querySelector("#market-search-input").value = marketState.search;
  void loadMarkets();
}

function renderMarketList(user) {
  marketState.user = user;
  marketState.markets = [];
  marketState.categories = [];
  marketState.search = "";
  marketState.category = "";
  marketState.sort = "recent";
  marketState.nextCursor = null;
  marketState.error = "";
  marketState.moreError = "";
  marketState.categoryError = "";
  marketState.availableCents = null;
  marketState.walletError = "";

  app.innerHTML = `
    <div class="market-page">
      <header class="market-header">
        <div class="market-header-main">
          <a class="wordmark" href="/" aria-label="PRAXIS markets">
            <span class="brand-mark" aria-hidden="true">P</span>
            <span>PRAXIS</span>
          </a>
          <form id="market-search" class="market-search" role="search">
            <label class="sr-only" for="market-search-input">Search markets</label>
            <input id="market-search-input" type="search" placeholder="Search markets" autocomplete="off">
            <button type="submit" class="search-button">Search</button>
          </form>
          <nav class="app-nav" aria-label="Main navigation">
            <a href="/" aria-current="page">Markets</a>
          </nav>
        </div>
        <div class="market-header-actions">
          <div class="header-balance">
            <span class="header-balance-label">Available</span>
            <strong id="available-balance">Loading…</strong>
            <span id="wallet-status" class="sr-only" role="status" aria-live="polite"></span>
          </div>
          <p class="play-label">PLAY MONEY — no cash value</p>
          <span id="account-handle" class="account-handle"></span>
          <button id="logout" class="secondary-button" type="button">Log out</button>
        </div>
      </header>
      <main class="market-main">
        <div class="market-heading-row">
          <div>
            <p class="eyebrow">Explore</p>
            <h1>All markets</h1>
            <p class="market-intro-copy">Questions, prices, and close times from the market catalogue.</p>
          </div>
          <label class="sort-control" for="market-sort">
            <span>Sort by</span>
            <select id="market-sort">
              <option value="recent">Most recent</option>
              <option value="closing_soon">Closing soon</option>
              <option value="volume_24h">24h volume</option>
              <option value="symbol">Alphabetical</option>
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
  document.querySelector("#market-search").addEventListener("submit", (event) => {
    event.preventDefault();
    setMarketSearch(document.querySelector("#market-search-input").value);
  });
  let searchTimer;
  document.querySelector("#market-search-input").addEventListener("input", (event) => {
    clearTimeout(searchTimer);
    const input = event.currentTarget;
    searchTimer = setTimeout(() => setMarketSearch(input.value), 250);
  });
  document.querySelector("#category-filters").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-category]");
    if (!button) {
      return;
    }
    marketState.category = button.dataset.category;
    renderCategoryFilters();
    void loadMarkets();
  });
  document.querySelector("#market-sort").addEventListener("change", (event) => {
    marketState.sort = event.currentTarget.value;
    void loadMarkets();
  });
  renderCategoryFilters();
  renderWallet();
  renderMarketResults();
  void loadMarketCategories();
  void loadWallet();
  void loadMarkets();
}

async function logout() {
  const button = document.querySelector("#logout");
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
    <main class="page-error" aria-labelledby="page-error-title">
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

  try {
    const me = await requestJson("/v1/me");
    if (window.location.pathname === "/") {
      renderMarketList(me.user);
    } else {
      renderPlaceholderShell(me.user, window.location.pathname);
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
