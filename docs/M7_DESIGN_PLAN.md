# M7 Design Plan — Quiet Terminal

Branch: `m7-design` (from merged `main` at `b541eea`). This branch is not to be merged.
Scope: `web/` UI only (plain JS/CSS, no frameworks). Backend, money, auth, permissions, migrations, and settlement stay untouched.

## Library evaluation

**Approved implementation decisions:** adopt no UI or animation libraries; use plain JavaScript and CSS only. All listed component/gallery sites are visual references only, and their patterns are rebuilt in local CSS rather than copied. The listed animation, graphics, and video tools are evaluation-only and are not shipped.

| Item | What it is | Plain-JS fit | License | Size | Decision | Reason |
|---|---|---|---|---|---|---|
| `spell.sh` | React/Tailwind copy-paste component collection (`xxtomm/spell-ui`) | Low — React + Tailwind markup | MIT | n/a — component source, no standalone bundle | reference only | Good restraint on borders and dark surfaces; rebuild ideas in our own CSS, no React copy-paste. |
| `craftwork.design/components` | Marketplace of UI kits/assets (1,224 components, free + paid + Pro) | None — design assets, not runtime code | Proprietary commercial license (extended license for resale / >20 staff) | n/a — design assets | reference only | Paid marketplace with asset-use restrictions; visual reference only, copy no assets. |
| `ui.aceternity.com` | React/Next + Tailwind + Motion component blocks (118+ free, 200+ paid) | Low — React/Tailwind/Motion | Free for React/Next projects; All-Access from $169; no OSS license | n/a — requires React + Tailwind + Motion | reference only | Heavy motion-focused stack; borrow only subtle border/glow ideas, implement restrained CSS ourselves. |
| `cult-ui.com` | shadcn-style React/Tailwind/Motion components (154 listed) | Low — React/Tailwind | Site claims free/MIT (repo license file not independently verified) | n/a — component source | reference only | Useful menu/transition patterns, but React + unverified license source means no code reuse. |
| `smoothui.dev` | React/shadcn + Motion primitives, blocks, templates (`educlopez/smoothui`) | Low — React/Tailwind/Motion | MIT components (site also sells templates) | n/a — component source | reference only | Form/micro-interaction ideas only; Motion dependency conflicts with zero-runtime goal. |
| `magicui.design` | 150+ React/Tailwind/Motion animated components (`magicuidesign/magicui`) | Low — React/Tailwind/Motion | MIT (Pro templates separate) | n/a — component source | reference only | Marketing-style effects are too loud for trading UI; at most borrow faint grid/hairline treatments. |
| `github.com/flohoeller/affectui` | React/shadcn AI-agent chat components | Low — React/shadcn | MIT | npm unpacked 50 kB, entry 4.3 kB (React required) | skip | Agent/chat domain doesn't map to market, portfolio, or admin screens. |
| `motiondivision/motion` | Motion 15 vanilla/React animation library | High (vanilla API) | MIT | `dist/motion.js` 209.7 kB raw / 72.2 kB gzip; unpacked 1.13 MB | skip | One import would double our gzipped JS for micro-transitions CSS already handles. |
| `juliangarnier/anime` | anime.js 5 timeline/SVG animation engine | High | MIT | `anime.esm.min.js` 131.1 kB raw / 45.6 kB gzip; unpacked 2.46 MB | skip | No timeline/choreography requirement; weight unjustified. |
| `franciscop/ola` | ola 1.2 tiny value-interpolation tween helper | High | MIT | `ola.min.js` 2.0 kB raw / 0.75 kB gzip; unpacked 12.2 kB | skip | Tiny, but only interpolates numbers/objects; native CSS/WAAPI covers all motion without another file. |
| `jeremyckahn/shifty` | Shifty 3 tweening engine | High | MIT | `dist/shifty.js` 16.0 kB raw / 5.3 kB gzip; unpacked 889 kB | skip | Low-level tween engine we don't need; adds JS for no user-visible gain. |
| `airbnb/lottie-web` | Lottie JSON animation player | High for JSON animations | MIT | full 305.7 kB raw / 76.3 kB gzip; light 168.4 kB / 46.6 kB gzip; unpacked 25.4 MB | skip | Huge runtime + extra animation assets; violates restraint and weight goals. |
| `konvajs/konva` | 10.14 Canvas 2D scene-graph library | High | MIT (LICENSE file; GitHub API reports "Other") | `konva.min.js` 197.2 kB raw / 59.7 kB gzip; unpacked 1.96 MB | skip | Price history is a simple SVG polyline; canvas chart would add 60 kB gzip and lose simple accessibility. |
| `jonobr1/two.js` | Two.js 0.8 SVG/canvas/WebGL 2D renderer | High | MIT | `build/two.min.js` 210.3 kB raw / 54.2 kB gzip; unpacked 2.21 MB | skip | Same as Konva: unnecessary renderer for one line chart. |
| `lume/lume` | Lume 0.3 alpha scene/WebGL renderer for code-driven visuals | n/a — scene/video pipeline | MIT | 984 kB JS across 137 package files; unpacked 2.35 MB; no single browser bundle | skip (marketing check only) | Alpha-stage scene toolkit, not an app runtime; not needed for clips. |
| `mattdesl/gifenc` | Client/Node GIF encoder | n/a — offline clip encoding | MIT | `gifenc.esm.js` 9.1 kB raw / 3.9 kB gzip; unpacked 173 kB | skip (marketing check only) | Only relevant to offline marketing-GIF generation; never shipped to the app. |
| `motion-canvas/motion-canvas` | Programmatic video/editor toolkit (`@motion-canvas/core`, `2d`) | n/a — separate editor/render toolchain | MIT | core package JS 593.7 kB raw; core + 2d unpacked 2.6 MB | skip (marketing check only) | Separate authoring stack, no app runtime value. |
| `ManimCommunity/manim` | Python mathematical animation engine | None — Python/Cairo/LaTeX | MIT | n/a — Python package, not browser JS | skip (marketing check only) | Requires a Python video toolchain; out of scope for this repo. |
| `remotion-dev/skills` | Agent skill docs/scripts for Remotion video work | None — markdown skills/scripts | No detected license; Remotion itself uses custom individual/company terms | ~788 kB repo (docs/scripts) | skip (marketing check only) | Not app code; unlicensed skill repo + custom Remotion terms make it unsuitable to vendor. |

### Measured app asset sizes

Measured from the actual files with deterministic gzip compression (level 9, `mtime=0`). The JavaScript total is the sum of the three separately served modules (`app.js`, `order-ticket.js`, and `public-log-verifier.js`), each compressed independently.

| Revision | CSS raw | CSS gzip | JavaScript modules raw | JavaScript modules gzip |
|---|---:|---:|---:|---:|
| `main` at `b541eea` | 42,219 B | 7,568 B | 180,432 B | 36,903 B |
| Current working tree after the order-ticket, login/signup, KYC, portfolio, and public-log passes | 67,731 B | 10,839 B | 193,616 B | 38,608 B |

These are measured source-asset sizes, not a claim about transfer size after server or proxy compression.

## One-page design plan

**Direction.** Apple-like restraint applied to a prediction-market terminal: deep near-black canvas, fine hairline borders, generous whitespace, one typeface family, one accent colour. Prices and probabilities are the loudest elements; chrome stays quiet. No heavy gradients, glass-card excess, count-up numbers, or decorative motion.

**Tokens.** Canvas `#090a0c`, surface `#111316`, raised `#171a1e`, border `rgba(255,255,255,.08)` (strong `#2b3037`), text `#f4f5f7`, muted `#9ba1aa`, subtle `#7d858f`; accent mint `#66e3b4` (ink `#052319` on filled buttons); NO/neutral ivory `#ece7db`; red `#ff6b6b` reserved only for errors, destructive actions, and losses. Single system-sans stack (`-apple-system, "SF Pro Text", "Segoe UI", system-ui, sans-serif`) with `font-variant-numeric: tabular-nums` — no monospace family and no web-font download. 8-pt spacing rhythm, max width 1240 px, radii 10/14/18 px, borders carry structure instead of shadows. Focus ring: 2 px mint, 2 px offset, everywhere.

**Shell & responsive.** Sticky top bar collapses to two compact rows at ≤760 px: wordmark + balance/logout, then horizontally scrollable nav pills; all existing element IDs and logout IDs stay intact. Mobile-first checks at 390 px, desktop at 1440 px; no page-level horizontal overflow, wide tables scroll inside their own panel. The "PLAY MONEY — no cash value" badge becomes a compact quiet pill.

**Screens / order of work.**
1. **Market detail** (first): full-width probability hero with oversized percentage, question, category/meta, and large Yes / No price buttons that prefill the ticket (side + outcome + limit price, quote invalidated — still requires Get quote → review → confirm). Signature resolution status strip directly below hero: status dot/pill, dispute state, plain-language summary, public-log link, accent rail. Below: two-column data grid; left = price history, order book, trades; right sticky rail = order ticket, open orders, rules, timeline. On phone the ticket moves directly under the chart via CSS ordering.
2. **Market list**: editorial page header, search field, horizontal category filter rail, sort control, rich market cards (status, question, big estimate, YES/NO split price row, close metadata) in a responsive 1/2/3-column grid; skeletons and empty/error states restyled.
3. **Order ticket** (dedicated pass): segmented Buy/Sell and YES/NO controls, crisp amount inputs with unit affixes, quick-amount chips (10/50/100/500 PLAY), primary Get quote, receipt-style quote review, prominent stale-quote / book-changed warnings, full-width confirm button. Confirm-before-order and fresh-quote check remain exactly as implemented; states never hidden or delayed by animation.
4. **Login + signup**: split editorial layout on desktop (headline + example market card with probability bar), form card; single column on phone; grant note and password hint highlighted calmly.
5. **KYC**: narrow centered column, 3-step status rail (Not submitted → Pending → Verified), status card, clean form fields, visible notices/errors.
6. **Portfolio**: balance hero cards (available/reserved), position cards with tidy metric grids and PnL emphasis, open-order rows with safe cancel action, refresh/load-more.
7. **Public log**: ledger-style entries with sequence pill, event title, actor, payload disclosure blocks, hash canonical inputs; verification controls and honesty caveat prominent.
8. **Admin**: calm console layout with section cards, scroll-contained tables, consistent form controls and queues; mobile stacks cleanly.
9. **Error/loading states** across pages unified with the same tokens.

**Motion.** CSS transitions only: restrained press/hover feedback and skeleton treatment. No number tweening, blocking overlays, or delayed content. `prefers-reduced-motion: reduce` disables transitions/animations and smooth scroll while leaving all state changes instantaneous and readable.

**Accessibility & behavior invariants.** Semantic buttons for Yes/No prices, ≥44 px touch targets on phone, visible labels alongside colour, contrast ≥4.5:1 for body text, keyboard reachable controls, `aria-live`/alert regions preserved. Backend, money, auth, permissions, migrations, and settlement untouched. Confirm-before-order, quote refresh, stale-quote disable, idempotency, and error handling stay unchanged.

**Delivery & verification.** Branch `m7-design` (never merged). Commit plan/audit; then one commit per screen with 1440 px + 390 px screenshots under `docs/design/m7/`. Afterwards rerun `npm run typecheck`, `npm test`, `npm run test:fuzz`, `npm run test:scale`, and the full signup → KYC → deposit/order → settlement journey in isolated Playwright against a fresh disposable `praxis_test_*` DB. Final report lists passed / failed / not tested and before/after CSS + JS raw/gzip sizes. Demo passwords are never printed.
