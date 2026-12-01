# Architecture Decision Record 012: Original-Source MIT and Third-Party Distribution Obligations

## Status

Accepted as the fixed license decision of the implementation plan (ADR summary 012). F64 records the
actual installed and container inventory. This ADR does not authorize publishing, publishing a
container registry namespace, or any public distribution.

## Context

NEXUS is original project source distributed with third-party JavaScript packages, native addons,
container images and operating-system libraries. A single repository-level license file cannot
relicense dependencies. Several installed components carry obligations that are stricter than MIT:
RabbitMQ is MPL-2.0, the libvips binary behind `sharp` is LGPL, and the container base images contain
Debian packages under their own licenses. The project also chooses Tesseract, PostgreSQL, Valkey and
optional telemetry images whose licenses differ from the wrapper package licenses.

## Decision

- Original source created in this repository is licensed under MIT (`LICENSE`). This grant applies
  only to original project source and does not relicense third-party packages, binaries, models or
  images.
- Keep the exact direct dependency inventory, license expressions and pins in
  `THIRD_PARTY_NOTICES.md` and `infra/versions.json`. `pnpm licenses:check` rejects an installed
  license expression outside the reviewed allowlist, a missing direct-dependency notice row, a
  license mismatch, or a container pin that is absent from the infrastructure files.
- Preserve installed third-party license texts. The pnpm store and installed package trees retain
  them; any future distribution artifact must copy the applicable texts and notices with the
  artifact. Do not strip them while packaging.
- Treat MPL-2.0 components (RabbitMQ; the `lightningcss` build toolchain; `@axe-core/playwright`/`axe-core`)
  as file-level copyleft: publish or make available the MPL-covered source with modifications, and
  keep notices. The current deployment consumes unmodified upstream images/packages.
- Treat LGPL components (libvips behind `sharp`/`@img/sharp-libvips-linux-x64`) as dynamically linked
  libraries with relinking/replacement rights. Do not statically absorb them into a proprietary
  binary or block replacement; preserve license texts and notices.
- Treat container base OS packages (Debian bookworm in the Node/PostgreSQL images) as separate
  third-party components under their own licenses. The project does not claim the base images are
  MIT/Apache-licensed, and it does not claim a complete per-package OS license enumeration.
- PostgreSQL, pgvector, Valkey, Leptonica, Tesseract, tessdata, Jaeger and the OpenTelemetry
  collector remain under their respective licenses recorded in the notices. No AGPL-only component
  is knowingly introduced; a new AGPL or unknown-license dependency blocks acceptance pending review.
- Image references are pinned by tag plus digest in `infra/versions.json` and checked by
  `tools/scan-images.mjs`. The scan is an inventory/secret-exposure check, not a vulnerability
  database and not proof of zero CVEs.

## Consequences

- A contribution that adds or upgrades a dependency must update the notices and, for images, the
  version pins in the same change; otherwise the F64-style checks fail.
- Distribution artifacts must carry the third-party license texts and notices. A minimal image that
  omits them is not distributable even though the original source is MIT.
- License metadata is advisory evidence, not legal advice. Counsel review remains necessary before a
  real public distribution.
- The project may continue local, internal demonstration under the recorded obligations without
  publishing images or claiming a combined MIT/Apache license for the whole stack.
