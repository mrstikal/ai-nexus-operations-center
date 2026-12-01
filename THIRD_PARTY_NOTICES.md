# Third-Party Notices

This file covers the direct third-party dependencies and pinned infrastructure
components of the NEXUS workspace. It does not relicense third-party software. Full
license texts are installed with each package under `node_modules` and must be preserved
in any distribution.

Original project source is licensed under the MIT License in `LICENSE`.

## Runtime dependencies

| Package | Version | License |
|---|---|---|
| `@nestjs/common` | 12.6.2 | MIT |
| `@nestjs/core` | 12.6.2 | MIT |
| `@nestjs/platform-express` | 12.6.2 | MIT |
| `@napi-rs/canvas` | 1.2.1 | MIT |
| `drizzle-orm` | 0.45.4 | Apache-2.0 |
| `mailparser` | 3.15.0 | MIT |
| `next` | 16.4.6 | MIT |
| `pdfjs-dist` | 6.5.438 | Apache-2.0 |
| `pg` | 8.23.1 | MIT |
| `react` | 19.3.1 | MIT |
| `react-dom` | 19.3.1 | MIT |
| `reflect-metadata` | 0.2.2 | Apache-2.0 |
| `rxjs` | 7.8.2 | Apache-2.0 |
| `sharp` | 0.35.5 | Apache-2.0 |
| `zod` | 4.6.7 | MIT |

## Development dependencies

| Package | Version | License |
|---|---|---|
| `@asteasolutions/zod-to-openapi` | 9.1.0 | MIT |
| `@axe-core/playwright` | 4.14.1 | MPL-2.0 |
| `@eslint/js` | 10.0.1 | MIT |
| `@nestjs/cli` | 12.0.15 | MIT |
| `@playwright/test` | 1.65.1 | Apache-2.0 |
| `@types/express` | 5.0.3 | MIT |
| `@types/node` | 26.6.11 | MIT |
| `@types/pg` | 8.23.1 | MIT |
| `@types/redis-errors` | 1.2.3 | MIT |
| `@types/react` | 19.3.3 | MIT |
| `@types/react-dom` | 19.3.0 | MIT |
| `amqplib` | 2.4.2 | MIT |
| `eslint` | 10.15.0 | MIT |
| `ioredis` | 6.1.0 | MIT |
| `pdf-lib` | 1.17.1 | MIT |
| `pg` | 8.23.1 | MIT |
| `typescript` | 6.0.3 | Apache-2.0 |
| `typescript-eslint` | 8.74.0 | MIT |
| `vite` | 8.3.8 | MIT |
| `vitest` | 5.1.2 | MIT |

## Transitive dependencies

Transitive package versions are resolved by `pnpm-lock.yaml`. `pnpm licenses:check`
inventories the installed package graph and rejects unknown or unapproved license
expressions. It also parses the direct-dependency rows above and verifies the exact
recorded version and license against the installed direct dependency and the installed
graph.

Notable transitive binary dependencies installed through Next.js image support:

| Package | Version | License |
|---|---|---|
| `@img/sharp-linux-x64` | 0.35.5 | Apache-2.0 |
| `@img/sharp-libvips-linux-x64` | 1.3.4 | LGPL-3.0-or-later |
| `axe-core` | 4.14.1 | MPL-2.0 |

The libvips shared library and its notices are installed in the package tree. The installed
`@img/sharp-libvips-linux-x64` package metadata declares LGPL-3.0-or-later; upstream libvips is
offered under LGPL-2.1-or-later (or later). Any distribution must preserve the license text and the
relinking/replacement rights required by the LGPL. This project does not relicense those binaries.

The F26 extractor image adds `@napi-rs/canvas` (MIT source; native Skia third-party
notices), `sharp` (Apache-2.0; bundled libvips LGPL) and the Tesseract OCR stack.
Tesseract CLI 5.5.4 and the English `tessdata_fast` model are Apache-2.0; the source
archive and model are hash-pinned in `infra/tessdata-manifest.json`. Tesseract's
Leptonica image-processing dependency (`libleptonica-dev` in the build stage and
`liblept5` at runtime) is BSD-2-Clause. The extractor image is not wholly MIT/Apache,
and `pnpm licenses:check` inventories the installed JavaScript graph.

`axe-core` and `@axe-core/playwright` (MPL-2.0) were added by F65 for the accessibility test suite.
MPL-2.0 is a file-level copyleft: the unmodified upstream packages and their notices must travel
with any distribution, and MPL-covered source must remain available. F64 recorded the planned
obligation before the package was installed.

A license expression such as `MIT OR EUPL-1.1+` is accepted when one offered
alternative is on the allowlist; the project selects the allowed alternative. An
`AND` expression requires every part to be allowed.

## Container images

Pinned by tag plus digest in `infra/versions.json`; PostgreSQL and pgvector are built
from pinned sources.

| Component | Version | License | Pin |
|---|---|---|---|
| `postgres:18.7-bookworm` | 18.7 | PostgreSQL | sha256:e742a2668255221388004f3a42b6150a2103f5054ab3a4a93ae9e4f01e551c35 |
| pgvector | 0.8.7 | PostgreSQL | sha256:cac0b10c360f05b2d521200105ba3697e773d4cd3731f5a915a7e37ebe0bea85 |
| `rabbitmq:4.4.1-management` | 4.4.1 | MPL-2.0 | sha256:1c70aa901955dff9c3c86975cf77a9498a6e3448336a2e049dde888b44f9b977 |
| `valkey/valkey:9.2.0` | 9.2.0 | BSD-3-Clause | sha256:1c2b25b09f354c66fe994733acdf12fcfd4bdf6f3bd92b88a93a70378d884056 |
| `node:26.13.1-bookworm-slim` | 26.13.1 | MIT | sha256:0042e17d232a87a2cd485be1da7900fca4d10a4ad11b29e9285da1d2e54798c9 |
| `jaegertracing/jaeger:2.23.0` | 2.23.0 | Apache-2.0 | sha256:3823829974ccfc2485d2e48b165579091f32295022ae80ca49704e2f4834116e |
| `otel/opentelemetry-collector-contrib:0.166.0` | 0.166.0 | Apache-2.0 | sha256:3e18fe04181de50bdd72e23ad4a4d6214b54351e63d496f1c58127cc4541ad7f |

The Node.js runtime itself is MIT. Its Debian bookworm slim base contains operating-system
packages under their own licenses; the base OS package inventory is summarised in
`docs/checkpoints/F64.md` and is not relicensed by this project. Jaeger and the OTel collector are
optional local telemetry images (Apache-2.0).

The base distribution also contains operating-system libraries and notices. The full
container and binary inventory, including their distribution obligations, is recorded in
[docs/checkpoints/F64.md](docs/checkpoints/F64.md) and [ADR 012](docs/adr/012-license-and-distribution.md).
