#!/usr/bin/env node
import { HostServer } from './server.ts';

const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
if (major < 20 || (major === 20 && minor < 3)) {
  process.stderr.write(
    `[viddock-host] Node.js ${process.versions.node} is unsupported; VidDock requires Node.js >= 20.3.0.\n`,
  );
  process.exit(1);
}

// Chrome launches this process with the extension origin as argv[2]; the stdio channel is the protocol.
const server = new HostServer(process.stdin, process.stdout);
process.on('SIGTERM', () => void server.close().then(() => process.exit(0)));
process.on('SIGINT', () => void server.close().then(() => process.exit(0)));
void server.start().then(() => process.exit(server.isFatal ? 1 : 0));
