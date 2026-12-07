# 0.10.4 release - 2026-12-07

The paired `sealbridge` and generated `sealbridge-local` distributions were published on 2026-12-07. See the [GitHub Release](https://github.com/sealbridge/sealbridge/releases/tag/v0.10.4) and [changelog](../CHANGELOG.md#0104---2026-12-07).

This release fixes a low-severity issue in which text from a connected peer could mislead people reviewing terminal approval prompts. The fix also covers integrations that use the SDK's interactive terminal approval provider. MCP hosts continue to receive approval requests as JSON. See the public [GHSA-c264-639j-8qhx advisory](https://github.com/sealbridge/sealbridge/security/advisories/GHSA-c264-639j-8qhx).

Upgrade both packages to 0.10.4 if you approve tasks or results in a terminal. Until you upgrade, base approval decisions on the full task content and returned result, and approve results only from peers you trust.

- npm marks `sealbridge` 0.1.0–0.10.3 and `sealbridge-local` 0.7.0–0.10.3 as deprecated.
- Both packages still require Node.js 22 or newer and use protocol 0.2.0.

## Publication record

- npm published [`sealbridge@0.10.4`](https://www.npmjs.com/package/sealbridge/v/0.10.4) at 2026-12-07T02:20:02.546Z and [`sealbridge-local@0.10.4`](https://www.npmjs.com/package/sealbridge-local/v/0.10.4) at 2026-12-07T02:17:32.078Z, as recorded by the [sealbridge registry metadata](https://registry.npmjs.org/sealbridge) and [sealbridge-local registry metadata](https://registry.npmjs.org/sealbridge-local).
- Tag [`v0.10.4`](https://github.com/sealbridge/sealbridge/tree/v0.10.4) and the [GitHub Release](https://github.com/sealbridge/sealbridge/releases/tag/v0.10.4) are public. The release was published at 2026-12-07T03:58:52Z.
- [GHSA-c264-639j-8qhx](https://github.com/sealbridge/sealbridge/security/advisories/GHSA-c264-639j-8qhx) was published at 2026-12-07T03:49:27Z.
- Hosted installers continue using their deployed pins until a separate deployment.
