// Triplebit memberships: the panel for every monthly Stripe subscription a person has with Triplebit. The first program
// in it is "Sponsor a Tor Relay": a subscription that pays for a Tor bridge, relay or exit and can give it a nickname.
// The app has no sign-in of its own. oauth2-proxy stands in front of it and names the person in X-Forwarded-User,
// with their username and address beside it (README.md), so nothing but that proxy may reach this port.
import http from "node:http";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

function env(name, fallback) {
  const value = process.env[name] ?? fallback;
  if (value === undefined) throw new Error(`set ${name}`);
  return value;
}

const BASE_URL = env("BASE_URL").replace(/\/$/, "");
const STRIPE_KEY = env("STRIPE_SECRET_KEY");
const STRIPE_API = env("STRIPE_API", "https://api.stripe.com");
const SITE = "https://www.triplebit.org";
// `price` is the monthly subscription's price in Stripe, `year` the one-time price for 12 months paid at once.
const TIERS = [
  { id: "bridge", name: "Bridge", usd: 5, price: env("STRIPE_PRICE_BRIDGE"), year: env("STRIPE_PRICE_BRIDGE_YEAR"),
    blurb: "An unlisted way into Tor for people whose networks block it." },
  { id: "relay", name: "Relay", usd: 10, price: env("STRIPE_PRICE_RELAY"), year: env("STRIPE_PRICE_RELAY_YEAR"),
    blurb: "A guard or middle relay that carries encrypted traffic inside the Tor network." },
  { id: "exit", name: "Exit", usd: 15, price: env("STRIPE_PRICE_EXIT"), year: env("STRIPE_PRICE_EXIT_YEAR"),
    blurb: "The last hop to the open internet, and the costliest kind of relay to run." },
];
// What Tor accepts as a relay's nickname.
const NICKNAME = /^[A-Za-z0-9]{1,19}$/;

// Which Stripe customer a Pocket ID account is. Stripe holds the same in each customer's metadata.sub, so this
// table can be lost; it exists because Stripe's search runs about a minute behind its writes.
const db = new DatabaseSync(env("DB_PATH", "members.db"));
db.exec("CREATE TABLE IF NOT EXISTS customers (sub TEXT PRIMARY KEY, customer TEXT NOT NULL) STRICT");

// A response that is the visitor's doing, shown to them as it is.
class Refusal extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function stripe(method, path, params, idempotencyKey) {
  const body = params && new URLSearchParams(params);
  const get = method === "GET";
  const res = await fetch(`${STRIPE_API}/v1/${path}${get && body ? `?${body}` : ""}`, {
    method,
    headers: { authorization: `Bearer ${STRIPE_KEY}`, ...(idempotencyKey && { "idempotency-key": idempotencyKey }) },
    body: get ? undefined : body,
    signal: AbortSignal.timeout(20_000),
  });
  const json = await res.json();
  if (!res.ok) {
    throw Object.assign(new Error(`Stripe ${method} ${path}: ${res.status} ${json.error?.message}`), { code: json.error?.code });
  }
  return json;
}

// For a customer or subscription Stripe no longer has: null in place of the error.
function orMissing(error) {
  if (error.code === "resource_missing") return null;
  throw error;
}

async function customerOf(user, create) {
  const row = db.prepare("SELECT customer FROM customers WHERE sub = ?").get(user.sub);
  if (row) return row.customer;
  const found = await stripe("GET", "customers/search", { query: `metadata['sub']:'${user.sub}'`, limit: 1 });
  let id = found.data[0]?.id;
  // The key makes two first checkouts at once, or one right after the table was lost, get the same customer.
  // With the account's address on the customer, Checkout shows it filled in and asks for none.
  if (!id && create) {
    id = (await stripe("POST", "customers", { "metadata[sub]": user.sub, ...(user.email && { email: user.email }) }, `members-customer-${user.sub}`)).id;
  }
  if (id) db.prepare("INSERT OR REPLACE INTO customers VALUES (?, ?)").run(user.sub, id);
  return id;
}

async function membershipsOf(user) {
  const customer = await customerOf(user);
  if (!customer) return [];
  // shortcut: one page of 100 of each, so a donor's 101st membership is not listed; page through if anyone gets there.
  const [list, payments] = await Promise.all([
    stripe("GET", "subscriptions", { customer, limit: 100 }).catch(orMissing),
    stripe("GET", "payment_intents", { customer, limit: 100 }).catch(orMissing),
  ]);
  // A customer deleted in Stripe, or one of test mode after the move to live keys.
  if (!list) db.prepare("DELETE FROM customers WHERE sub = ?").run(user.sub);
  const day = (seconds) => new Date(seconds * 1000).toLocaleDateString("en-US", { dateStyle: "medium", timeZone: "UTC" });
  const monthly = (list?.data ?? []).filter((s) => s.status !== "canceled" && s.status !== "incomplete_expired").map((s) => {
    const price = s.items.data[0].price;
    const end = s.cancel_at ?? s.current_period_end ?? s.items.data[0].current_period_end;
    return {
      id: s.id, nickname: s.metadata.nickname,
      tier: TIERS.find((t) => t.price === price.id)?.name ?? "Membership",
      price: `$${price.unit_amount / 100} per month`,
      standing: s.cancel_at ? `Ends ${day(end)}` : s.status === "active" || s.status === "trialing" ? `Renews ${day(end)}` : "Payment needed: open Manage billing",
    };
  });
  // shortcut: a refunded payment stays listed until its 12 months are over; take `tier` out of its metadata in Stripe
  // to drop it, or read the charge's refunds here if that happens often.
  const yearly = (payments?.data ?? []).filter((p) => p.status === "succeeded" && p.metadata.tier && yearEnd(p) > Date.now() / 1000).map((p) => ({
    id: p.id, nickname: p.metadata.nickname,
    tier: TIERS.find((t) => t.id === p.metadata.tier)?.name ?? "Membership",
    price: `$${p.amount / 100} for 12 months`,
    standing: `Ends ${day(yearEnd(p))}`,
  }));
  return [...monthly, ...yearly];
}

// When a payment for 12 months runs out: the same day of the month, a year on.
function yearEnd(payment) {
  const end = new Date(payment.created * 1000);
  end.setUTCFullYear(end.getUTCFullYear() + 1);
  return end / 1000;
}

function userOf(req) {
  const sub = req.headers["x-forwarded-user"] ?? process.env.DEV_USER ?? "";
  // The sub goes into a Stripe search query and an idempotency key.
  if (!/^[\w-]{1,128}$/.test(sub)) throw new Refusal(401, "Sign in to continue.");
  return { sub, name: req.headers["x-forwarded-preferred-username"] ?? sub, email: req.headers["x-forwarded-email"] };
}

function nicknameOf(form) {
  const nickname = (form.get("nickname") ?? "").trim();
  if (nickname && !NICKNAME.test(nickname)) throw new Refusal(400, "A nickname is 1 to 19 letters and digits, with no spaces or symbols.");
  return nickname;
}

const esc = (value) => String(value).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const MARK = `<g transform="translate(10 10) scale(.0859375)"><g transform="matrix(0.496018,0,-0.0914032,0.403727,-118.796,-82.1196)"><rect x="393.826" y="203.404" width="641.427" height="634.09" fill="#0ff"/></g><g transform="matrix(0.496018,0,-0.0911934,0.403727,17.0446,173.88)"><rect x="393.826" y="203.404" width="641.427" height="634.09" fill="#f00"/></g><g transform="matrix(0.496018,0,-0.0914032,0.403727,-50.8209,45.8802)"><rect x="393.826" y="203.404" width="641.427" height="634.09" class="CLASS"/></g></g>`;

// The header band, title band and footer of triplebit.org's docs/_includes/base.njk, without its section nav. Kept in
// step with it by hand, like static/assets/site.css.
function layout(title, subtitle, main) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · Triplebit</title>
<meta name="theme-color" content="#000000">
<link rel="icon" href="/public/triplebit-logo-square.svg" type="image/svg+xml">
<link rel="stylesheet" href="/assets/site.css">
<link rel="stylesheet" href="/assets/members.css">
</head>
<body>
<header class="band">
  <nav class="wrap nav" aria-label="Main">
    <a class="lockup" href="${SITE}/"><span><svg viewBox="10 0 44 64" aria-hidden="true">${MARK.replace("CLASS", "tb-band")}</svg></span><span>Triplebit</span></a>
    <a class="hide" href="${SITE}/relays/">Our Relays</a>
    <a class="hide" href="${SITE}/donate/">Other Ways to Give</a>
    <a class="button light" href="/oauth2/sign_out?rd=${encodeURIComponent(SITE + "/")}">Sign out</a>
  </nav>
  <div class="wrap title">
    <h1>${esc(title)}</h1>
    <p class="date">${esc(subtitle)}</p>
  </div>
</header>
<main class="wrap prose">
${main}
</main>
<footer>
  <div class="wrap">
    <div class="brand">
      <div class="lockup"><a href="${SITE}/" aria-label="Triplebit"><svg viewBox="0 0 64 64" aria-hidden="true"><rect class="tb-back" width="64" height="64" rx="15"/>${MARK.replace("CLASS", "tb-front")}</svg></a><span><a href="${SITE}/">Triplebit Corporation</a></span></div>
      <p>A Delaware <span class="nobreak">501(c)(3)</span> public charity <span class="nobreak">(EIN 42-3053859)</span></p>
    </div>
    <nav aria-label="Footer">
      <div>
        <h2><a href="${SITE}/">Triplebit</a></h2>
        <ul>
          <li><a href="${SITE}/relays/">Tor Relays</a></li>
          <li><a href="${SITE}/bridges/">Tor Bridges</a></li>
          <li><a href="${SITE}/donate/">Donate</a></li>
          <li><a href="${SITE}/privacy/">Privacy Notice</a></li>
          <li><a href="https://github.com/triplebit/triplebit-members">Source Code</a></li>
        </ul>
      </div>
    </nav>
  </div>
</footer>
</body>
</html>
`;
}

// One of membershipsOf's: a monthly subscription or a payment for 12 months.
function membershipRow(m) {
  return `  <li>
    <p><strong>${esc(m.tier)}</strong> · ${esc(m.price)}<br><span class="note">${esc(m.standing)}</span></p>
    <form method="post" action="/nickname">
      <input type="hidden" name="membership" value="${esc(m.id)}">
      <div><label for="nick-${esc(m.id)}">Nickname</label>
      <input type="text" id="nick-${esc(m.id)}" name="nickname" value="${esc(m.nickname ?? "")}" maxlength="19" pattern="[A-Za-z0-9]{1,19}" autocomplete="off" spellcheck="false"></div>
      <button class="button outline">Save</button>
    </form>
  </li>`;
}

const NOTICES = {
  thanks: ["Thank you", "Your sponsorship is active. We set nodes up by hand, so yours can take a few days to appear on Relay Search."],
  saved: ["Nickname saved", "We rename nodes by hand, so the change can take a few days to appear on Relay Search."],
};

function home(user, memberships, query) {
  const notice = NOTICES[[...query.keys()][0]];
  return layout("Memberships", `Signed in as ${user.name}`, `${notice ? `<blockquote class="alert" role="status">
  <p class="alert-title">${notice[0]}</p>
  <p>${notice[1]}</p>
</blockquote>` : ""}
${memberships.length ? `<h2 id="yours">Your Memberships</h2>
<ul class="memberships">
${memberships.map(membershipRow).join("\n")}
</ul>
<form method="post" action="/billing">
  <p><button class="button">Manage billing</button></p>
</form>
<p class="note">Cancel a recurring donation, change your payment method, or get your receipts on Stripe's billing page.</p>` : ""}
<h2 id="tor">Sponsor a Tor Relay</h2>
<p>A monthly donation pays for a Tor node that Triplebit runs. You can give yours a nickname, which we set on the node so that it shows on Tor's <a href="https://metrics.torproject.org/rs.html">Relay Search</a>.</p>
<div class="tiers">
${TIERS.map((t) => `  <form method="post" action="/checkout">
    <input type="hidden" name="tier" value="${t.id}">
    <h3>${t.name}</h3>
    <p><strong class="price">$${t.usd}</strong> per month</p>
    <p>${t.blurb}</p>
    <label for="nick-${t.id}">Nickname <span>(optional)</span></label>
    <input type="text" id="nick-${t.id}" name="nickname" maxlength="19" pattern="[A-Za-z0-9]{1,19}" autocomplete="off" spellcheck="false">
    <button class="button">Sponsor ${t.id === "exit" ? "an" : "a"} ${t.name.toLowerCase()}</button>
  </form>`).join("\n")}
</div>
<h2 id="year">12 Month (Non-Recurring)</h2>
<p>Sponsor a Tor node for 12 months with a one-time payment, which also includes most cryptocurrencies.</p>
<p>Payment with Monero is not yet supported on this portal, but we hope we can add it soon. In the meantime, if you would like to support our work with Monero and nickname a Tor node please email <a href="mailto:info@triplebit.org">info@triplebit.org</a> with which sponsorship option you would like, and we will send you an invoice link. If you would like to donate any amount without interaction we also have a public Monero address at <a href="https://www.triplebit.org/donate/">triplebit.org/donate</a>.</p>
<div class="tiers year">
${TIERS.map((t) => `  <form method="post" action="/checkout">
    <input type="hidden" name="tier" value="${t.id}">
    <input type="hidden" name="term" value="year">
    <h3>${t.name}</h3>
    <p><strong class="price">$${t.usd * 12}</strong> for 12 months</p>
    <label for="nick-year-${t.id}">Nickname <span>(optional)</span></label>
    <input type="text" id="nick-year-${t.id}" name="nickname" maxlength="19" pattern="[A-Za-z0-9]{1,19}" autocomplete="off" spellcheck="false">
    <button class="button" aria-label="Sponsor ${t.id === "exit" ? "an" : "a"} ${t.name.toLowerCase()} for 12 months">Sponsor ${t.id === "exit" ? "an" : "a"} ${t.name.toLowerCase()}</button>
  </form>`).join("\n")}
</div>
<p class="note">A nickname is 1 to 19 letters and digits. It is public, and we may decline one. You pay on Stripe's checkout page. A monthly sponsorship can be cancelled at any time.</p>
<p class="note">Triplebit Corporation is a 501(c)(3) public charity based in Delaware. Your donation may qualify for a tax deduction.</p>`);
}

const TYPES = { css: "text/css; charset=utf-8", svg: "image/svg+xml", woff2: "font/woff2" };
const STATIC = new Map(readdirSync(new URL("static/", import.meta.url), { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => {
    const file = `${entry.parentPath}/${entry.name}`;
    return [file.slice(file.indexOf("/static/") + 7), { type: TYPES[entry.name.split(".").pop()], body: readFileSync(file) }];
  }));

function html(res, status, text) {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy": "default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'",
    // Not no-referrer: under it a browser sends "Origin: null" with this site's own forms, which handle() refuses.
    "referrer-policy": "same-origin",
    "x-content-type-options": "nosniff",
  }).end(text);
}

const redirect = (res, location) => res.writeHead(303, { location, "cache-control": "no-store" }).end();

async function formOf(req) {
  let text = "";
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 4096) throw new Refusal(413, "That form is too large.");
  }
  return new URLSearchParams(text);
}

async function handle(req, res) {
  const url = new URL(req.url, BASE_URL);
  const file = req.method === "GET" && STATIC.get(url.pathname);
  if (file) return res.writeHead(200, { "content-type": file.type, "cache-control": "public, max-age=3600" }).end(file.body);

  const user = userOf(req);
  if (req.method === "GET" && url.pathname === "/") return html(res, 200, home(user, await membershipsOf(user), url.searchParams));
  if (req.method !== "POST") throw new Refusal(404, "There is no such page.");
  // The session cookie is oauth2-proxy's and SameSite=Lax; this also refuses a form that another site sent.
  if (req.headers.origin !== BASE_URL) throw new Refusal(403, "That form did not come from this site.");
  const form = await formOf(req);

  if (url.pathname === "/checkout") {
    const tier = TIERS.find((t) => t.id === form.get("tier"));
    if (!tier) throw new Refusal(400, "There is no such membership.");
    const nickname = nicknameOf(form);
    // 12 months paid at once are a single payment, which cannot renew, and not a subscription.
    const year = form.get("term") === "year";
    // What whoever sets the node up reads in Stripe's dashboard: on the subscription, or on the payment.
    const metadata = `${year ? "payment_intent_data" : "subscription_data"}[metadata]`;
    const session = await stripe("POST", "checkout/sessions", {
      mode: year ? "payment" : "subscription",
      customer: await customerOf(user, true),
      "line_items[0][price]": year ? tier.year : tier.price,
      "line_items[0][quantity]": 1,
      [`${metadata}[tier]`]: tier.id,
      [`${metadata}[username]`]: user.name,
      ...(nickname && { [`${metadata}[nickname]`]: nickname }),
      // Ask the card's bank to check the donor whenever the card can do 3D Secure, not only when the bank demands it.
      "payment_method_options[card][request_three_d_secure]": "any",
      success_url: `${BASE_URL}/?thanks`,
      cancel_url: `${BASE_URL}/`,
    });
    return redirect(res, session.url);
  }

  if (url.pathname === "/billing") {
    const customer = await customerOf(user);
    if (!customer) throw new Refusal(404, "You have no memberships yet.");
    const session = await stripe("POST", "billing_portal/sessions", { customer, return_url: `${BASE_URL}/` });
    return redirect(res, session.url);
  }

  if (url.pathname === "/nickname") {
    const nickname = nicknameOf(form);
    const id = form.get("membership") ?? "";
    // A subscription's id, or the id of a payment for 12 months.
    const path = /^sub_\w+$/.test(id) ? `subscriptions/${id}` : /^pi_\w+$/.test(id) ? `payment_intents/${id}` : "";
    const customer = await customerOf(user);
    const membership = customer && path && await stripe("GET", path).catch(orMissing);
    // Only the donor's own: the id comes from the form.
    if (!membership || membership.customer !== customer || membership.status === "canceled") {
      throw new Refusal(404, "There is no such membership.");
    }
    // Stripe takes an empty value as "remove this key".
    await stripe("POST", path, { "metadata[nickname]": nickname });
    return redirect(res, "/?saved");
  }

  throw new Refusal(404, "There is no such page.");
}

export const server = http.createServer((req, res) => {
  handle(req, res).catch((error) => {
    if (!(error instanceof Refusal)) console.error(error);
    if (res.headersSent) return res.end();
    const [status, message] = error instanceof Refusal ? [error.status, error.message] : [502, "Something went wrong on our side. Nothing was charged; please try again in a minute."];
    html(res, status, layout("Sorry", `Error ${status}`, `<p>${esc(message)}</p>\n<p><a class="button" href="/">Back to memberships</a></p>`));
  });
}).listen(env("PORT", "3000"));
