# What an organization paid for arrives signed, and read-only is a date

Status: accepted, January 2027.

## Context

An organization in the cloud can pay for the Team plan. Payments are taken by a separate, private service. This repository is public,
and its API must learn the result in a way that nobody else can imitate. An organization that stops paying keeps its data, but after
some days it can only read. A self-hosted server must need none of this.

## Decision

- **The billing service states, the API checks.** A statement is a compact JWS, signed with Ed25519, about one organization: plan, paid
  seats, dates, and a number that grows with each change (`revision`). The API has only the public keys. Only a checked statement
  starts, changes or ends a paid plan; no route, setting or script of this repository does, and a test names any new writer.
- **The check is strict and small.** One algorithm, one type, only keys that are configured, every claim present and in range, the
  addresses of both sides, and a short life for the transport. It uses `node:crypto` and adds no package.
- **The newest statement wins**, whatever the order in which they arrive: first the generation of the key, which counts from the
  settings of the API and not from the statement, then the revision. So a new key also ends what was signed with a stolen one.
- **The API asks with a key of its own**, which can ask and never state: no request carries a plan, a price or "paid".
- **While a request for fewer seats has no answer, the lower number counts.** By itself the API is only ever stricter than the
  statement. Time alone never brings the higher number back; a statement that was signed after the request ended does.
- **Read-only is a date on the organization, compared with the clock on each write.** A state that was read too long before that date
  makes nobody read-only, because the customer may have paid while the billing service was away.
- **A write is refused unless it is on a list.** Every write route is on exactly one list of
  `apps/api/src/access/permissions/read-only-routes.ts`: allowed (leave, pay, export, stay safe, read by POST), refused, or decided
  elsewhere with a reason. A test compares the lists with the routes of the API.

## What follows

- When the billing service is away, every organization keeps its plan and seats, and only buying and changing wait.
- Nothing of this runs on a self-hosted server, whatever is configured.
- A new write route needs an entry in the lists. Until then a read-only organization cannot use it.
- The check costs one read by primary key for a write, and none for a read.
- The settings, the change of keys and the way back are in the [deploy runbook](../runbooks/deploy.md#team-billing).

## Other ways that we looked at

- **Ask the billing service at each check:** always fresh, but an outage there would stop Allye.
- **Let the billing service write into the database of the API:** no contract needed, but it would hold a key to all customer data.
- **A nightly job that makes organizations read-only:** it can fail or run late, and the date must be stored anyway.
- **One shared secret instead of a key pair:** whoever reads the settings of the API could then make a statement.
