# 0.10.3 release preparation

Prepare paired `sealbridge` and generated `sealbridge-local` distributions. No release date is assigned. This preparation does not perform a merge, tag, npm publication, GitHub Release, image push or deployment.

- All versioned workspace manifests, MCP/A2A metadata and fixtures, installer pins, README package pins and site expectations target 0.10.3. The generated local distribution and both nested `dist/package.json` files inherit the root version; sites tooling remains unversioned.
- Internal dependencies remain `workspace:*`. Node >=22, protocol 0.2.0 and `dependencies.ws: ^8.23.0` are unchanged. The lockfile has no workspace version pins to update.
- Intake reads tolerate a bounded number of atomic replacements, distinguish `INTAKE_STORE_BUSY` from `INTAKE_STORE_INVALID`, and retain exact BigInt device/inode comparisons for large Windows file identities. (#358)
- The release also includes unified sandbox VM evaluation with a configurable default 1-second limit (#353, #344), preservation of split multibyte OCI output and byte-based enforcement of the 1 MiB limit (#349, #345), connection-state guidance and expired-request recovery (#350, #348), and explicit withdrawal of expired outgoing connection requests before reconnecting with fresh consent (#355, #354).
- The existing 0.10.2 startup and cleanup guidance still applies. Historical release records are unchanged.

## Known limitations

- Other key/shared-file readers, requester pending state and application settings can still occasionally report invalid/unwritable errors during concurrent updates. Windows application-setting writes are particularly affected by transient file-access failures. These errors do not by themselves establish data corruption; the follow-up is planned after 0.10.3. (#357)
- Rootless Podman can fail to find its image store or start a container depending on the host CLI environment, including isolated HOME/config state. Without `--userns=keep-id`, the guest can be unable to write the mounted `/work` directory. Verify image visibility and UID mapping for the launcher environment; this preparation does not change runtime arguments or forward the host HOME.

## Publication checklist (not performed)

- [ ] Verify the reviewed source SHA, owner approval and all CI results; assign the release date only when publication is authorized.
- [ ] Run frozen installation, build, typecheck, lint, formatting, schema/protocol-release checks, conformance and installer checks on the supported platforms and Node 22/24.
- [ ] Build the paired packages and inspect the root and nested metadata for version 0.10.3, Node >=22 and `ws: ^8.23.0`. Inspect both local tarball inventories; local packing does not publish them.
- [ ] Obtain separate authorization for merge, tags, registry publication, GitHub Releases, image pushes and relay/site/installer deployment. Keep protocol versions unchanged.
- [ ] After authorized publication, verify both distributions. Hosted installers continue using their deployed pins until a separately authorized deployment.
