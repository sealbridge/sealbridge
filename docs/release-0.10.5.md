# 0.10.5 release - 2026-12-26

The paired `sealbridge` and generated `sealbridge-local` distributions were published on 2026-12-26. See the [GitHub Release](https://github.com/sealbridge/sealbridge/releases/tag/v0.10.5) and [changelog](../CHANGELOG.md#0105---2026-12-26).

This release fixes a high-severity denial-of-service issue in the local Node relay. The issue could stop the relay before authentication and cause the loss of undelivered messages held in memory. The hosted relay is not affected. No information disclosure or tampering results from this issue. See the public [GHSA-2m4f-jh93-7c2h advisory](https://github.com/sealbridge/sealbridge/security/advisories/GHSA-2m4f-jh93-7c2h).

Upgrade both packages to 0.10.5 if you run a local relay. Until you upgrade, keep `--host` at its default of `127.0.0.1` and stop the local relay when you are not using it.

- npm marks `sealbridge` 0.1.0–0.10.4 and `sealbridge-local` 0.7.0–0.10.4 as deprecated.
- Both packages still require Node.js 22 or newer and use protocol 0.2.0.

## Publication record

- npm published [`sealbridge@0.10.5`](https://registry.npmjs.org/sealbridge/0.10.5) at 2026-12-26T02:38:34.054Z and [`sealbridge-local@0.10.5`](https://registry.npmjs.org/sealbridge-local/0.10.5) at 2026-12-26T02:38:39.161Z, as recorded by the [sealbridge registry metadata](https://registry.npmjs.org/sealbridge) and [sealbridge-local registry metadata](https://registry.npmjs.org/sealbridge-local).
- Tag [`v0.10.5`](https://github.com/sealbridge/sealbridge/tree/v0.10.5) and the [GitHub Release](https://github.com/sealbridge/sealbridge/releases/tag/v0.10.5) are public. The release was published at 2026-12-26T04:00:38Z.
- [GHSA-2m4f-jh93-7c2h](https://github.com/sealbridge/sealbridge/security/advisories/GHSA-2m4f-jh93-7c2h) was published at 2026-12-26T02:57:16Z.
- The hosted installers at sealbridge.dev were updated to 0.10.5 on 2026-12-26.
