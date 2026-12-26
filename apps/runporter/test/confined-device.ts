// Spawned in a temporary network sandbox. All endpoints and credentials are
// disposable. Do not put a device token on the command line or in the environment.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { serviceDialer } from '../src/connection.ts';
import { connectDevice } from '../src/transport.ts';

const { config, device, network } = JSON.parse(readFileSync(0, 'utf8'));
assert.equal(new URL(config.url).hostname, '127.0.0.1');
// Positive control for confinement: the WSS server is listening but the OS
// must refuse a direct TCP connection, even before authentication.
await assert.rejects(serviceDialer(config, {})(), { code: 'EPERM' });
const dial = () => connectDevice({ ...config, network }, device, {});
const link = await dial();
const disconnected = once(link.signal, 'abort');
process.stdout.write('verified');
await disconnected;
// The parent drops the proxy connection. A fallback would return EPERM.
await assert.rejects(dial(), { code: 'ECONNRESET' });
