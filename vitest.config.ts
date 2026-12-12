import { defineConfig } from 'vitest/config';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
// Installer checks run before build. Resolve CLI helper dependencies
// from source when their compiled entries are absent; built-suite mocks retain
// their existing workspace module paths.
const unbuiltHelpers = [
  ['@acp/runtime/application-config', 'packages/runtime', 'application-config'],
  ['@acp/runtime/worker-trust-store', 'packages/runtime', 'worker-trust-store'],
  ['@acp/runtime/local-identity', 'packages/runtime', 'local-identity'],
  ['@acp/runtime/key-store', 'packages/runtime', 'key-store'],
  ['@acp/runtime/relay-selection', 'packages/runtime', 'relay-selection'],
  ['@acp/core/edge', 'packages/core', 'edge'],
  ['@acp/core', 'packages/core', 'index'],
  ['@acp/relay', 'packages/relay', 'index'],
  ...['key-store', 'secret-store', 'local-identity'].map((entry) => [
    '@acp/runtime-local/' + entry,
    'packages/runtime-local',
    entry,
  ]),
].flatMap(([find, directory, entry]) =>
  existsSync(new URL(`./${directory}/dist/${entry}.js`, import.meta.url))
    ? []
    : [
        {
          find,
          replacement: fileURLToPath(new URL(`./${directory}/src/${entry}.ts`, import.meta.url)),
        },
      ],
);
export default defineConfig({
  resolve: { alias: unbuiltHelpers },
  test: {
    include: ['conformance/**/*.test.ts'],
    setupFiles: ['conformance/application-test-env.ts'],
    testTimeout: 20000,
    // Keep controlling-terminal installer tests isolated from other test files.
    fileParallelism: false,
  },
});
