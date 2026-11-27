// Offline-run guard: preload with `node --require ./tests/helpers/no-network.cjs ...` so any network use in an offline harness run throws
// instead of reaching a provider. It exists because the V08 offline harness must prove it spends nothing and talks to nothing.
'use strict';
const net = require('node:net');
const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const dns = require('node:dns');

const blocked = () => { throw new Error('network blocked in offline run'); };

globalThis.fetch = blocked;
net.connect = blocked;
net.createConnection = blocked;
net.Socket.prototype.connect = blocked;
http.request = blocked;
http.get = blocked;
https.request = blocked;
https.get = blocked;
tls.connect = blocked;
// Both the callback API and the promises API reach the resolver; block each so no name lookup leaves the machine.
for (const name of ['lookup', 'resolve', 'resolve4', 'resolve6']) {
  dns[name] = blocked;
  dns.promises[name] = blocked;
}
