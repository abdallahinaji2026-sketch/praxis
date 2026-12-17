import { mkdir, stat, writeFile } from "node:fs/promises";

const ROOT = "docs/design/m7";
const BEFORE = "shots-before";
const AFTER = "shots";
const OUT = `${ROOT}/before-after.html`;

const screens = [
  {
    id: "login",
    title: "Login",
    desc: "Anonymous sign-in page.",
  },
  {
    id: "signup",
    title: "Sign up",
    desc: "Account creation with the 1,000 PLAY practice grant note.",
  },
  {
    id: "market-list-anon",
    title: "Market list — anonymous",
    desc: "What an anonymous visitor sees at /.",
    beforeNote:
      "On main, / redirects anonymous visitors to /login. M7 keeps the market catalogue behind sign-in (help and the public market log are public), so both sides show the login page here.",
  },
  {
    id: "help-anonymous",
    title: "Help — anonymous",
    badge: "New in M7",
    desc: "Public help and glossary page.",
    beforeNote: "Not present on main — /help was added in M7.",
  },
  {
    id: "public-log-anonymous",
    title: "Public log — anonymous",
    badge: "New in M7",
    desc: "Global market lifecycle log without login, with chain verification.",
    beforeNote: "Not present on main — the market log required login and is now public.",
  },
  {
    id: "market-list",
    title: "Market list — signed in",
    desc: "Signed-in catalogue with header PLAY wallet, filters, and market cards.",
  },
  {
    id: "market-detail",
    title: "Market detail",
    desc: "Market overview, pricing, order book, rules, resolution timeline, and order ticket.",
  },
  {
    id: "order-ticket",
    title: "Order ticket",
    desc: "Ticket after choosing Buy YES (mobile opens it as a dialog; desktop shows it in the side column).",
    beforeNotes: {
      390: "Not captured on main — main had no mobile order-ticket dock; the ticket was inline in the page.",
    },
  },
  {
    id: "public-log",
    title: "Public log — signed in",
    desc: "Market lifecycle log with chain verification.",
  },
  {
    id: "portfolio",
    title: "Portfolio",
    desc: "Balances, positions, open orders, and PLAY activity.",
  },
  {
    id: "empty-portfolio",
    title: "Portfolio — empty (fresh account)",
    desc: "New account with only the signup PLAY grant.",
  },
  {
    id: "error-portfolio",
    title: "Portfolio — error state",
    desc: "Positions request fails while balances, open orders, and activity still render.",
  },
  {
    id: "kyc",
    title: "KYC — verified",
    desc: "Verified seeded account with residency progress stepper.",
  },
  {
    id: "kyc-pending",
    title: "KYC — pending",
    desc: "Fresh account after submitting country and region.",
  },
  {
    id: "kyc-rejected",
    title: "KYC — rejected",
    desc: "Fresh account after compliance rejects the submission; the form stays editable for resubmission.",
  },
  {
    id: "admin",
    title: "Admin",
    desc: "Signed-in non-admin account sees the role boundary.",
  },
  {
    id: "help",
    title: "Help — signed in",
    badge: "New in M7",
    desc: "Help and glossary with signed-in navigation, wallet, and portfolio links.",
    beforeNote: "Not present on main — /help was added in M7.",
  },
  {
    id: "loading-market-list",
    title: "Market list — loading",
    desc: "Market list while /v1/markets is pending (skeleton cards).",
  },
  {
    id: "empty-market-list",
    title: "Market list — empty search",
    desc: "Market list with a search that matches no markets.",
  },
  {
    id: "error-market-list",
    title: "Market list — error",
    desc: "Market list when /v1/markets returns 500, with a retry action.",
  },
];

const widths = [
  { value: 390, label: "390px", note: "mobile · 390×844" },
  { value: 1440, label: "1440px", note: "desktop · 1440×900" },
];

async function exists(path) {
  try {
    const info = await stat(path);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function figure({ side, label, file, note, alt }) {
  if (file) {
    return `<figure class="shot ${side}">
        <figcaption><span class="side">${label}</span><a href="${file}" target="_blank" rel="noopener">open full PNG ↗</a></figcaption>
        <a class="frame" href="${file}" target="_blank" rel="noopener"><img src="${file}" alt="${escapeHtml(alt)}" loading="lazy"></a>
      </figure>`;
  }
  return `<figure class="shot ${side} is-missing">
      <figcaption><span class="side">${label}</span></figcaption>
      <div class="missing"><strong>Not available on main</strong><span>${escapeHtml(note ?? "No screenshot for this state.")}</span></div>
    </figure>`;
}

let beforeCount = 0;
let afterCount = 0;
const nav = [];
const sections = [];

for (const [index, screen] of screens.entries()) {
  const num = String(index + 1).padStart(2, "0");
  nav.push(`<a href="#screen-${screen.id}"><span>${num}</span>${escapeHtml(screen.title)}</a>`);

  const blocks = [];
  for (const width of widths) {
    const name = `${screen.id}-${width.value}`;
    const beforeFile = `${BEFORE}/${name}.png`;
    const afterFile = `${AFTER}/${name}.png`;
    const hasBefore = await exists(`${ROOT}/${beforeFile}`);
    const hasAfter = await exists(`${ROOT}/${afterFile}`);
    if (hasBefore) beforeCount += 1;
    if (hasAfter) afterCount += 1;

    const beforeNote = screen.beforeNotes?.[width.value] ?? screen.beforeNote;
    blocks.push(`<div class="width-block" id="screen-${screen.id}-${width.value}">
      <div class="width-heading"><h3>${width.label}</h3><span>${width.note}</span></div>
      <div class="compare${width.value === 390 ? " is-mobile" : ""}">
        ${figure({
          side: "before",
          label: "Before · main",
          file: hasBefore ? beforeFile : null,
          note: beforeNote,
          alt: `${screen.title} before (main) at ${width.value}px`,
        })}
        ${figure({
          side: "after",
          label: "After · m7-design",
          file: hasAfter ? afterFile : null,
          note: "No screenshot captured for this state on m7-design.",
          alt: `${screen.title} after (m7-design) at ${width.value}px`,
        })}
      </div>
    </div>`);
  }

  sections.push(`<section class="screen" id="screen-${screen.id}">
    <div class="screen-head">
      <p class="eyebrow">Screen ${num}</p>
      <h2>${escapeHtml(screen.title)}${screen.badge ? ` <span class="badge">${escapeHtml(screen.badge)}</span>` : ""}</h2>
      <p class="desc">${escapeHtml(screen.desc)}</p>
    </div>
    ${blocks.join("\n")}
  </section>`);
}

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>PRAXIS M7 design — before / after</title>
<style>
  :root {
    color-scheme: dark;
    --bg: #090a0c;
    --surface: #101216;
    --surface-2: #15181d;
    --border: #23272f;
    --border-strong: #343a45;
    --text: #f3f0e8;
    --muted: #a5abb7;
    --subtle: #7d8490;
    --accent: #66e3b4;
    --accent-soft: rgba(102, 227, 180, 0.12);
    --warn: #f2c56b;
    --font: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  }
  * { box-sizing: border-box; }
  html { scroll-behavior: smooth; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font-family: var(--font);
    line-height: 1.5;
    -webkit-font-smoothing: antialiased;
  }
  a { color: var(--accent); }
  .topbar {
    position: sticky;
    top: 0;
    z-index: 20;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.6rem 1.25rem;
    padding: 0.85rem clamp(1rem, 3vw, 2.25rem);
    border-bottom: 1px solid var(--border);
    background: rgba(9, 10, 12, 0.94);
    backdrop-filter: blur(8px);
  }
  .brand {
    display: flex;
    align-items: baseline;
    gap: 0.55rem;
    font-weight: 750;
    letter-spacing: 0.04em;
  }
  .brand span {
    color: var(--muted);
    font-size: 0.78rem;
    font-weight: 550;
    letter-spacing: 0.02em;
  }
  .legend {
    display: flex;
    flex-wrap: wrap;
    gap: 0.4rem 0.9rem;
    color: var(--muted);
    font-size: 0.78rem;
  }
  .legend b { color: var(--text); font-weight: 600; }
  .hero {
    max-width: 1200px;
    margin: 0 auto;
    padding: clamp(1.5rem, 4vw, 3rem) clamp(1rem, 3vw, 2.25rem) 1.25rem;
  }
  .hero h1 {
    margin: 0 0 0.5rem;
    font-size: clamp(1.7rem, 4vw, 2.5rem);
    line-height: 1.1;
    letter-spacing: -0.02em;
  }
  .hero p { margin: 0.4rem 0; color: var(--muted); max-width: 78ch; }
  .hero code {
    padding: 0.08em 0.35em;
    border-radius: 4px;
    background: var(--surface-2);
    color: var(--text);
    font-size: 0.9em;
  }
  .stats {
    display: flex;
    flex-wrap: wrap;
    gap: 0.6rem;
    margin-top: 1rem;
  }
  .stat {
    padding: 0.45rem 0.75rem;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--surface);
    font-size: 0.78rem;
    color: var(--muted);
  }
  .stat b { color: var(--text); }
  .nav {
    max-width: 1200px;
    margin: 0 auto;
    padding: 0.25rem clamp(1rem, 3vw, 2.25rem) 1.5rem;
    display: flex;
    flex-wrap: wrap;
    gap: 0.4rem;
  }
  .nav a {
    display: inline-flex;
    gap: 0.4rem;
    align-items: baseline;
    padding: 0.35rem 0.65rem;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--surface);
    color: var(--muted);
    font-size: 0.76rem;
    text-decoration: none;
  }
  .nav a:hover, .nav a:focus-visible {
    border-color: var(--accent);
    color: var(--text);
  }
  .nav a span { color: var(--subtle); font-variant-numeric: tabular-nums; }
  main {
    max-width: 1200px;
    margin: 0 auto;
    padding: 0 clamp(1rem, 3vw, 2.25rem) 4rem;
  }
  .screen {
    padding: 2rem 0 2.5rem;
    border-top: 1px solid var(--border);
    scroll-margin-top: 4.5rem;
  }
  .screen-head { margin-bottom: 1rem; }
  .eyebrow {
    margin: 0 0 0.25rem;
    color: var(--accent);
    font-size: 0.7rem;
    font-weight: 650;
    letter-spacing: 0.12em;
    text-transform: uppercase;
  }
  .screen h2 {
    margin: 0;
    font-size: clamp(1.25rem, 2.4vw, 1.6rem);
    letter-spacing: -0.01em;
  }
  .badge {
    display: inline-block;
    vertical-align: middle;
    margin-left: 0.4rem;
    padding: 0.12rem 0.5rem;
    border: 1px solid rgba(102, 227, 180, 0.35);
    border-radius: 999px;
    background: var(--accent-soft);
    color: var(--accent);
    font-size: 0.66rem;
    font-weight: 650;
    letter-spacing: 0.04em;
    text-transform: uppercase;
  }
  .desc { margin: 0.35rem 0 0; color: var(--muted); max-width: 80ch; }
  .width-block { margin-top: 1.25rem; }
  .width-heading {
    display: flex;
    align-items: baseline;
    gap: 0.6rem;
    margin-bottom: 0.55rem;
  }
  .width-heading h3 {
    margin: 0;
    font-size: 0.86rem;
    letter-spacing: 0.02em;
  }
  .width-heading span { color: var(--subtle); font-size: 0.72rem; }
  .compare {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 1rem;
    align-items: start;
  }
  .compare.is-mobile {
    grid-template-columns: repeat(2, minmax(0, 390px));
    justify-content: start;
  }
  @media (max-width: 860px) {
    .compare, .compare.is-mobile { grid-template-columns: minmax(0, 1fr); }
  }
  .shot {
    margin: 0;
    min-width: 0;
    border: 1px solid var(--border);
    border-radius: 10px;
    background: var(--surface);
    overflow: hidden;
  }
  .shot figcaption {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.5rem 0.7rem;
    border-bottom: 1px solid var(--border);
    background: var(--surface-2);
    font-size: 0.74rem;
  }
  .shot .side { font-weight: 650; color: var(--text); }
  .shot.before .side { color: var(--muted); }
  .shot.after .side { color: var(--accent); }
  .shot figcaption a { color: var(--muted); text-decoration: none; font-size: 0.7rem; white-space: nowrap; }
  .shot figcaption a:hover, .shot figcaption a:focus-visible { color: var(--accent); text-decoration: underline; }
  .frame { display: block; background: #050607; }
  .frame img {
    display: block;
    width: 100%;
    height: auto;
    border: 0;
  }
  .is-mobile .frame img {
    width: auto;
    max-width: 100%;
    margin: 0 auto;
  }
  .is-missing { border-style: dashed; }
  .missing {
    display: grid;
    gap: 0.3rem;
    place-content: center;
    min-height: 220px;
    padding: 1.25rem;
    color: var(--muted);
    text-align: center;
    font-size: 0.8rem;
  }
  .missing strong { color: var(--warn); font-size: 0.82rem; }
  footer {
    max-width: 1200px;
    margin: 0 auto;
    padding: 1.25rem clamp(1rem, 3vw, 2.25rem) 3rem;
    border-top: 1px solid var(--border);
    color: var(--subtle);
    font-size: 0.76rem;
  }
  @media (prefers-reduced-motion: reduce) {
    html { scroll-behavior: auto; }
  }
</style>
</head>
<body>
<header class="topbar">
  <div class="brand">PRAXIS <span>M7 design · before / after</span></div>
  <div class="legend">
    <span><b>Before</b> = main (b541eea)</span>
    <span><b>After</b> = m7-design</span>
    <span>Play money only</span>
  </div>
</header>
<div class="hero">
  <h1>Every screen, before and after</h1>
  <p>Side-by-side screenshots of <code>main</code> (before) and <code>m7-design</code> (after) at 390px and 1440px, including loading, empty, error, and KYC pending/rejected states. Each screenshot is a full-page capture unless noted; click any image or “open full PNG” to view it at native size.</p>
  <div class="stats">
    <span class="stat"><b>${screens.length}</b> screens</span>
    <span class="stat"><b>${beforeCount}</b> before shots</span>
    <span class="stat"><b>${afterCount}</b> after shots</span>
    <span class="stat"><b>390px</b> &amp; <b>1440px</b></span>
  </div>
</div>
<nav class="nav" aria-label="Screens">
  ${nav.join("\n  ")}
</nav>
<main>
${sections.join("\n")}
</main>
<footer>
  Captured from the disposable M6 demo database (PLAY money, no cash value). Before shots: main @ b541eea in a separate worktree; after shots: m7-design working tree. Loading/error shots use Playwright route interception; KYC rejected uses the real compliance admin flow. Order ticket at 390px is a viewport screenshot (dialog overlay); all others are full page.
</footer>
</body>
</html>
`;

await mkdir(ROOT, { recursive: true });
await writeFile(OUT, html, "utf8");
console.log(
  `Wrote ${OUT}: ${screens.length} screens, ${beforeCount} before shots, ${afterCount} after shots`
);
