# Triplebit Memberships

The panel where someone with a Triplebit ID takes out and manages their memberships, each a monthly donation. The first
program in it is "Sponsor a Tor Relay", which pays for a Tor node that Triplebit runs: a bridge for $5 a month, a relay
for $10 or an exit for $15. Other programs are to follow, and the panel's own words (its title, "Your Memberships") are
kept general for them. They can give the node a nickname, change it later, and cancel or change their card on Stripe's
billing page. Setting the node up is done by hand.

It is one file, `server.mjs`, for Node 24 with no dependencies.

## How it works

- **Sign-in** is not in the app. [oauth2-proxy](https://oauth2-proxy.github.io/oauth2-proxy/) stands in front of it,
  as `docs/signin.md` in triplebit-infra describes, and names the person in three headers: `X-Forwarded-User` (the
  `sub` claim), `X-Forwarded-Preferred-Username` and `X-Forwarded-Email`. The app believes those headers, so nothing
  but oauth2-proxy may reach its port.
- **Payments** are Stripe subscriptions, or for 12 months paid at once a single Stripe payment, which is no
  subscription and cannot renew. The panel lists such a payment for a year from its date; one that was refunded stays
  listed until `tier` is taken out of its metadata in Stripe. Checkout takes the payment, and Stripe's customer portal
  handles cancelling, cards and receipts. Each account gets one Stripe customer, with the account's `sub` in the customer's metadata and
  the account's address as its email, so Checkout asks for none. The address is set when the customer is made and
  does not follow a later change in Pocket ID.
- **What the app stores** is one SQLite table saying which Stripe customer an account is. Stripe has the same in the
  customer's metadata and the app looks there when the table has no row, so the table needs no backup.
- **Nicknames** live in each subscription's metadata in Stripe, beside `tier` and `username`, and for 12 months paid
  at once in the payment's metadata. That is where whoever sets up a node reads them: Stripe's dashboard,
  Subscriptions and Payments. Nothing tells you when a donor changes a nickname later, other than the event log there,
  and nothing in Stripe marks the day a payment's 12 months end: it is a year after the payment.

## Stripe, once

1. Three products, each with one recurring monthly price ($5, $10 and $15) and one one-time price for 12 months ($60,
   $120 and $180). Their price IDs go into the variables below.
2. Settings, Billing, Customer portal: turn it on, and allow cancelling and changing the payment method.
3. A restricted key with write access to Customers, Checkout Sessions, Subscriptions, Customer portal sessions and
   PaymentIntents.

## Settings

| Variable | What it is |
|---|---|
| `BASE_URL` | The address people open, such as `https://members.triplebit.org`. Forms sent from anywhere else are refused. |
| `STRIPE_SECRET_KEY` | The restricted key. |
| `STRIPE_PRICE_BRIDGE`, `STRIPE_PRICE_RELAY`, `STRIPE_PRICE_EXIT` | The three monthly price IDs. |
| `STRIPE_PRICE_BRIDGE_YEAR`, `STRIPE_PRICE_RELAY_YEAR`, `STRIPE_PRICE_EXIT_YEAR` | The three one-time price IDs for 12 months. |
| `DB_PATH` | The SQLite file. `members.db` here, `/data/members.db` in the image: put `/data` on a volume. |
| `PORT` | 3000 unless set. |
| `DEV_USER` | For running it on your own machine only: who to be when no proxy is in front. |

## Running it

```bash
npm test
```

```bash
DEV_USER=me BASE_URL=http://localhost:3000 node --env-file=.env server.mjs
```

with the Stripe key and the six price IDs in `.env`, which git ignores.

The tests run the app against a stand-in for Stripe's API. They do not show that Stripe itself accepts what the app
sends: check that once with test-mode keys and card `4242 4242 4242 4242`.

## Behind oauth2-proxy

The app is wholly behind the sign-in and publishes no port. In the project's `alpha.yaml`, next to the provider block
that every service shares:

```yaml
upstreamConfig:
  upstreams:
    - id: members
      path: /
      uri: http://members:3000
injectRequestHeaders:
  - name: X-Forwarded-User
    values:
      - claimSource:
          claim: user
  - name: X-Forwarded-Preferred-Username
    values:
      - claimSource:
          claim: preferred_username
  - name: X-Forwarded-Email
    values:
      - claimSource:
          claim: email
```

Three things differ from a service for staff:

- Anyone with a Triplebit ID may sign in, so the provider has no `allowedGroups`.
- The provider has no `userIDClaim: sub`. With that line oauth2-proxy's `email` is the `sub` and not the address.
  `user` is the `sub` either way.
- "Sign out" sends people to `https://www.triplebit.org/`, which oauth2-proxy allows only with
  `--whitelist-domain=www.triplebit.org`. Without it they land on this page again, signed in again.

## The design

`static/assets/site.css`, the fonts beside it and the logos in `static/public/` are copies from the website
(triplebit.org: `docs/assets/site.css`, `docs/public/`, and the Montserrat files its build writes to `assets/fonts/`).
The header and footer in `server.mjs` follow its `docs/_includes/base.njk`. Like the website and Larvatus, they are
kept in step by hand. The app's own styles are in `static/assets/members.css`.

## License

[AGPL-3.0](LICENSE). The copies from the website are under its MIT license, and Montserrat is under the SIL Open Font
License.
