// SPDX-License-Identifier: Apache-2.0
// Runs a relay or a relay client in its own process so tests can observe whether it survives.
import { startLocalRelay, WebSocketRelayClient } from '../packages/relay/src/index.js';
import { generateKeyPair, signEnvelope } from '../packages/core/src/index.js';

const [mode, target = '', operation] = process.argv.slice(2);
const report = (line: string) => process.stdout.write(line + '\n');

if (mode === 'relay') {
  try {
    const relay = await startLocalRelay({ port: Number(target) });
    report(relay.url);
  } catch (error) {
    report('rejected ' + (error as NodeJS.ErrnoException).code);
  }
} else {
  const key = generateKeyPair();
  const client = new WebSocketRelayClient(target, key, { allowPrivateRelay: true });
  try {
    await client.ready();
    if (operation === 'request')
      await client.send(
        signEnvelope(
          { taskId: 't', recipientDid: key.did, seq: 0, eventType: 'PROPOSE', payload: {} },
          key,
        ),
      );
    if (operation === 'subscribe') await client.subscribe(key.did).next();
  } catch (error) {
    report('rejected ' + (error as Error).message);
  }
  // Outlive the refused frame, then report that the process is still here.
  setTimeout(() => {
    report('alive');
    process.exit(0);
  }, 500);
}
