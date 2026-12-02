# 0.10.3 release - 2026-12-02

The paired `sealbridge` and generated `sealbridge-local` distributions were published on 2026-12-02. See the [GitHub Release](https://github.com/sealbridge/sealbridge/releases/tag/v0.10.3) and [changelog](../CHANGELOG.md#0103---2026-12-02).

This release fixes a security issue in the default sandbox (`subprocess_restricted`). Upgrade both packages to 0.10.3; see the public [GHSA-57rj-xjxh-2p9p advisory](https://github.com/sealbridge/sealbridge/security/advisories/GHSA-57rj-xjxh-2p9p) for affected deployments and guidance. The default subprocess does not provide OS-level network isolation.

- All versioned workspace manifests, MCP/A2A metadata and fixtures, installer pins, README package pins and site expectations target 0.10.3. The generated local distribution and both nested `dist/package.json` files inherit the root version; sites tooling remains unversioned.
- Internal dependencies remain `workspace:*`. Node >=22, protocol 0.2.0 and `dependencies.ws: ^8.23.0` are unchanged. The lockfile has no workspace version pins to update.
- Intake reads tolerate a bounded number of atomic replacements, distinguish `INTAKE_STORE_BUSY` from `INTAKE_STORE_INVALID`, and retain exact BigInt device/inode comparisons for large Windows file identities. (#358)
- The release also includes unified sandbox VM evaluation with a configurable default 1-second limit (#353, #344), preservation of split multibyte OCI output and byte-based enforcement of the 1 MiB limit (#349, #345), connection-state guidance and expired-request recovery (#350, #348), and explicit withdrawal of expired outgoing connection requests before reconnecting with fresh consent (#355, #354).
- The existing 0.10.2 startup and cleanup guidance still applies. Historical release records are unchanged.

## Known limitations

- Other key/shared-file readers, requester pending state and application settings can still occasionally report invalid/unwritable errors during concurrent updates. Windows application-setting writes are particularly affected by transient file-access failures. These errors do not by themselves establish data corruption; the follow-up is planned after 0.10.3. (#357)
- Rootless Podman can fail to find its image store or start a container depending on the host CLI environment, including isolated HOME/config state. Without `--userns=keep-id`, the guest can be unable to write the mounted `/work` directory. Verify image visibility and UID mapping for the launcher environment; this release does not change runtime arguments or forward the host HOME.

## Publication record

- npm published [`sealbridge@0.10.3`](https://www.npmjs.com/package/sealbridge/v/0.10.3) at 2026-12-02T13:48:47.579Z and [`sealbridge-local@0.10.3`](https://www.npmjs.com/package/sealbridge-local/v/0.10.3) at 2026-12-02T13:49:23.483Z, as recorded by the [sealbridge registry metadata](https://registry.npmjs.org/sealbridge) and [sealbridge-local registry metadata](https://registry.npmjs.org/sealbridge-local).
- Tag [`v0.10.3`](https://github.com/sealbridge/sealbridge/tree/v0.10.3) and the [GitHub Release](https://github.com/sealbridge/sealbridge/releases/tag/v0.10.3) are public; the release was published at 2026-12-02T14:08:34Z.
- [GHSA-57rj-xjxh-2p9p](https://github.com/sealbridge/sealbridge/security/advisories/GHSA-57rj-xjxh-2p9p) was published at 2026-12-02T14:05:14Z.
- This record confirms those publications only; it does not certify every item in the former preparation checklist. Image pushes and relay/site/installer deployments are separate operations. Hosted installers continue using their deployed pins until a separately authorized deployment.
