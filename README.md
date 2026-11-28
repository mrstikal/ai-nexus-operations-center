# NEXUS AI Operations Center

Replay-first operations workbench for the fictional distributor Northstar Commerce. The repository
is a TypeScript monorepo with a Next.js web application, a NestJS API and worker, a private
enterprise simulator, PostgreSQL, Valkey and RabbitMQ.

The first complete supply-exception replay (scenario A) can be started from the browser without a
CLI, API key or model provider:

1. Follow [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) for the runtime prerequisites, `pnpm infra:up`,
   `pnpm demo:init` and `pnpm dev`.
2. Sign in with a seeded local account from `fixtures/users/roles.json`.
3. Open `/demo`, review the replay-only scenario catalog and its zero inference cost, then launch
   the supply replay. Progress continues in the ordinary case workbench and workflow journal.

See [docs/DEMO.md](docs/DEMO.md) for the full walkthrough, role-separated approvals and the safety
variants. Replay is the only enabled mode; possessing a model key is not consent to spend it.
