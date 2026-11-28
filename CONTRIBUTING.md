# Contributing

Thanks for your interest in Kerno. Issues and pull requests are welcome, in English or French.

## Before you open a pull request

- `pnpm typecheck && pnpm lint && pnpm test` must pass (see the README for the local database).
- Keep changes focused; add or update tests for any behaviour change.
- Code comments and identifiers follow the existing style of the file you touch.

## License of contributions

Kerno is distributed under the GNU AGPL-3.0 (see `LICENSE` and `NOTICE`). By submitting a
contribution, you certify that you wrote it or have the right to submit it, and you agree that:

1. your contribution is licensed to everyone under the AGPL-3.0, like the rest of the project; and
2. you also grant Etienne Lescot, the copyright holder of Kerno, a perpetual, worldwide,
   non-exclusive, royalty-free license to use, modify and distribute your contribution under other
   terms, including those of the hosted service at kerno.md.

Point 2 lets the maintainer keep operating the hosted service, whose billing and hosting code is
not part of this repository. Sign your commits with `git commit -s` to confirm these terms.

## How this repository is maintained

This repository is published from the maintainer's private hosting repository, which also holds
billing, analytics, the marketing site and the infrastructure. Accepted pull requests are applied
there and come back here with the next sync, credited to you with a `Co-authored-by` line.
