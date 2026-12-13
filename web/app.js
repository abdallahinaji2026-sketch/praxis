const app = document.querySelector("#app");
const csrfCookieName = "__Host-praxis_csrf";
let loginCsrfToken = "";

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
          <h1 id="intro-title">Make a call. Learn from what happens.</h1>
          <p>Explore real questions in a practice market. No deposits, no withdrawals, and no cash value.</p>
          <div class="intro-note">
            <span class="brand-mark" aria-hidden="true">↗</span>
            <span><strong>Practice, not investing.</strong>Every balance and trade uses PLAY only.</span>
          </div>
        </section>
        <section class="auth-card" aria-labelledby="form-title">
          <p class="eyebrow">${signup ? "Get started" : "Your account"}</p>
          <h2 id="form-title">${title}</h2>
          <p class="card-description">${description}</p>
          ${signup ? '<p class="grant-note">Your new account receives <strong>1,000 PLAY</strong> to practice. PLAY has no cash value.</p>' : ""}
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
      <footer class="auth-footer">For practice only · PLAY MONEY — no cash value</footer>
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

function renderShell(user, path) {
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
            <a href="/" aria-current="page">Markets</a>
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
          <p class="eyebrow">${marketPage ? "Market" : "Your practice account"}</p>
          <h1 id="welcome-title">${marketPage ? "Market pages are coming next." : "Your account is ready."}</h1>
          <p>${marketPage ? "You are signed in. Market details will appear here in the next delivery step." : "You are signed in. The market list is the next delivery step."}</p>
          <span class="play-label">PLAY MONEY — no cash value</span>
          <div class="placeholder-note">This demo uses PLAY only. No cash deposits or withdrawals are available.</div>
        </section>
      </main>
    </div>`;
  document.querySelector("#account-handle").textContent = user.handle;
  document.querySelector("#logout").addEventListener("click", () => void logout());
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
    renderShell(me.user, window.location.pathname);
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
