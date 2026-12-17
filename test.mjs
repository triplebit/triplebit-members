// Runs the app against a stand-in for Stripe's API: node --test
import assert from "node:assert/strict";
import http from "node:http";
import { after, test } from "node:test";

const calls = [];
const mine = { id: "sub_mine", customer: "cus_1", status: "active", cancel_at: null, current_period_end: 1800000000,
  metadata: { nickname: "<b>x" }, items: { data: [{ price: { id: "price_exit", unit_amount: 1500 } }] } };
const routes = {
  "GET /v1/customers/search": () => ({ data: [] }),
  "POST /v1/customers": () => ({ id: "cus_1" }),
  "POST /v1/checkout/sessions": () => ({ url: "https://checkout.example/pay" }),
  "POST /v1/billing_portal/sessions": () => ({ url: "https://billing.example/portal" }),
  "GET /v1/subscriptions": () => ({ data: [mine, { ...mine, id: "sub_old", status: "canceled" }] }),
  "GET /v1/subscriptions/sub_mine": () => mine,
  "GET /v1/subscriptions/sub_other": () => ({ ...mine, id: "sub_other", customer: "cus_2" }),
  "POST /v1/subscriptions/sub_mine": () => mine,
};
const fakeStripe = http.createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const url = new URL(req.url, "http://stripe");
  const name = `${req.method} ${url.pathname}`;
  calls.push({ name, params: Object.fromEntries(new URLSearchParams(body || url.search)), key: req.headers["idempotency-key"] });
  const reply = routes[name]?.();
  res.writeHead(reply ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify(reply ?? { error: { code: "resource_missing" } }));
}).listen(0);

Object.assign(process.env, {
  PORT: "0", DB_PATH: ":memory:", BASE_URL: "https://members.example", STRIPE_SECRET_KEY: "sk_test_x",
  STRIPE_API: `http://localhost:${fakeStripe.address().port}`,
  STRIPE_PRICE_BRIDGE: "price_bridge", STRIPE_PRICE_RELAY: "price_relay", STRIPE_PRICE_EXIT: "price_exit",
});
const { server } = await import("./server.mjs");
const app = `http://localhost:${server.address().port}`;
after(() => { server.close(); fakeStripe.close(); });

const signedIn = { "x-forwarded-user": "0b6c7c1e-sub", "x-forwarded-preferred-username": "ada", "x-forwarded-email": "ada@example.org" };
const get = (path, headers = signedIn) => fetch(app + path, { headers });
const post = (path, form, headers = { ...signedIn, origin: "https://members.example" }) =>
  fetch(app + path, { method: "POST", headers, body: new URLSearchParams(form), redirect: "manual" });
const named = (name) => calls.filter((call) => call.name === name);

test("nobody gets in without the proxy's header", async () => {
  assert.equal((await get("/", {})).status, 401);
  assert.equal((await get("/", { "x-forwarded-user": "a' OR metadata['sub']:'b" })).status, 401);
});

test("the page offers the three tiers and makes no customer for a visit", async () => {
  const page = await (await get("/")).text();
  for (const text of ["<h1>Memberships</h1>", "Sponsor a Tor Relay", "Sponsor a bridge", "Sponsor a relay", "Sponsor an exit"]) assert.match(page, new RegExp(text));
  assert.equal(named("POST /v1/customers").length, 0);
});

test("a form from another site is refused", async () => {
  const res = await post("/checkout", { tier: "bridge" }, { ...signedIn, origin: "https://evil.example" });
  assert.equal(res.status, 403);
  // Under no-referrer a browser sends "Origin: null" with the page's own forms, and they would be refused too.
  assert.equal((await get("/")).headers.get("referrer-policy"), "same-origin");
});

test("a nickname Tor would not take is refused before Stripe is asked", async () => {
  for (const nickname of ["has space", "x".repeat(20), "émile"]) {
    assert.equal((await post("/checkout", { tier: "bridge", nickname })).status, 400);
  }
  assert.equal((await post("/checkout", { tier: "yacht" })).status, 400);
  assert.equal(named("POST /v1/checkout/sessions").length, 0);
});

test("checkout makes one customer per account and sends the tier's price and the nickname", async () => {
  const res = await post("/checkout", { tier: "relay", nickname: "AdaRelay01" });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), "https://checkout.example/pay");
  await post("/checkout", { tier: "bridge" });
  const [customer, second] = named("POST /v1/customers");
  assert.equal(customer.params["metadata[sub]"], "0b6c7c1e-sub");
  assert.equal(customer.params.email, "ada@example.org");
  assert.equal(customer.key, "members-customer-0b6c7c1e-sub");
  assert.equal(second, undefined);
  const [relay, bridge] = named("POST /v1/checkout/sessions").map((call) => call.params);
  assert.equal(relay.customer, "cus_1");
  assert.equal(relay["line_items[0][price]"], "price_relay");
  assert.equal(relay["payment_method_options[card][request_three_d_secure]"], "any");
  assert.equal(relay["subscription_data[metadata][nickname]"], "AdaRelay01");
  assert.equal(relay["subscription_data[metadata][username]"], "ada");
  assert.equal(bridge["line_items[0][price]"], "price_bridge");
  assert.equal("subscription_data[metadata][nickname]" in bridge, false);
});

test("the page lists live memberships, with what Stripe holds escaped", async () => {
  const page = await (await get("/?thanks")).text();
  assert.match(page, /Your Memberships/);
  assert.match(page, /<strong>Exit<\/strong> · \$15 per month/);
  assert.match(page, /Renews Jan 15, 2027/);
  assert.match(page, /value="&#60;b&#62;x"/);
  assert.doesNotMatch(page, /sub_old/);
  assert.match(page, /Thank you/);
});

test("a nickname is saved only on the donor's own membership", async () => {
  assert.equal((await post("/nickname", { subscription: "sub_other", nickname: "Mine" })).status, 404);
  assert.equal((await post("/nickname", { subscription: "sub_gone", nickname: "Mine" })).status, 404);
  assert.equal((await post("/nickname", { subscription: "../customers/cus_2", nickname: "Mine" })).status, 404);
  assert.equal(calls.filter((call) => call.name.startsWith("POST /v1/subscriptions")).length, 0);
  const res = await post("/nickname", { subscription: "sub_mine", nickname: "NewName" });
  assert.equal(res.status, 303);
  assert.equal(named("POST /v1/subscriptions/sub_mine")[0].params["metadata[nickname]"], "NewName");
});

test("billing goes to Stripe's portal for the donor's customer", async () => {
  const res = await post("/billing", {});
  assert.equal(res.headers.get("location"), "https://billing.example/portal");
  assert.equal(named("POST /v1/billing_portal/sessions")[0].params.customer, "cus_1");
});

test("static files are served, and nothing outside static/", async () => {
  assert.equal((await get("/assets/site.css", {})).headers.get("content-type"), "text/css; charset=utf-8");
  assert.equal((await get("/assets/fonts/montserrat-latin-700-normal.woff2", {})).status, 200);
  assert.equal((await fetch(`${app}/assets/%2e%2e/%2e%2e/server.mjs`, { headers: signedIn })).status, 404);
});
