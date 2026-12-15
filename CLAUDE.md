# startpage

Self-hosted browser start page: Go (stdlib `net/http`, `pgx/v5`), Postgres, a plain JS frontend
embedded in the binary. README.md has the features, API, configuration and design notes.

## Commands

```sh
make test-db            # throwaway Postgres in Docker on 127.0.0.1:55432; needed by everything below but `make test` and `make lint`
make run                # http://localhost:8080, password: correct-horse
make run-demo           # read-only demo mode, in its own database
make test               # unit tests with -race; Postgres tests skip
make test-integration   # everything, Postgres included
make e2e                # Playwright against the real server (port 8095)
make lint               # go vet + golangci-lint

cd e2e && npx playwright test session --repeat-each=10   # one spec, after `make e2e` has installed things
```

Deploy: a push to `main` that passes CI publishes the image and rolls it out to the server.
Server layout and setup: `deploy/README.md`.

## Layout

- `cmd/startpage`: wiring. `internal/httpapi`: routes, auth, handlers.
- `internal/store`: domain types and errors. Store interfaces live in the packages that use them;
  `store/postgres` implements them and embeds `migrations/`.
- One package per upstream: `weather`, `rates`, `markets`, `calendar`, `suggest`, `art`, `telegram`.
- `internal/live`: the hub behind `GET /api/events`.
- `web/static`: `index.html`, `style.css`, `app.js`. No framework, no build step.
- `extension`: the new-tab extension. `e2e`: browser tests.

## Rules

- New endpoints go into `routes()` in `internal/httpapi/server.go`: tests walk that list and
  check that each needs a session and that the demo refuses writes.
- The browser talks only to our own API; upstreams are called by the server. The one exception is
  the bookmark icons, which come from Google.
- Markets (crypto and MOEX) stay off in demo mode: MOEX's terms don't allow showing its data
  publicly without a contract.
- Schema changes are a new numbered file in `migrations/`; never edit one that has shipped.
- Private data that `app.js` keeps in `localStorage` must be wiped by `showLogin()`. Removing
  the kept settings there is also what tells the other tabs to close.
- Scope CSS colour classes to their widget; bare names like `.up` and `.down` collide.
- A new endpoint, setting or feature is also described in README.md.
- `/api/events` carries signals, never data: the page refetches through the normal endpoints. A
  handler that streams must set its own write deadlines and end on shutdown.

## Tests

- e2e tests share one server, one database and the session from `global-setup.ts`. Log in
  separately only in tests that log out, or they end the session for the rest.
- e2e must not depend on third parties: stub the API answer with `page.route`.
- No retries: fix a flaky test. Check that a regression test fails without its fix.

## CI

- `test`, `lint`, `docker` and `e2e` are required on `main`. `govulncheck` is deliberately not:
  it also fails on advisories in the Go standard library that no change here caused.
- Run `govulncheck` locally with the newest Go patch release (`GOTOOLCHAIN=go1.27.x`, a real
  number for `x`), or it reports what that release has already fixed.
- PRs go straight to `main`, never stacked or draft.
