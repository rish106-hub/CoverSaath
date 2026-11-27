// Offline-run guard: preload with `node --require ./tests/helpers/no-network.cjs ...` so any network use in an offline harness run throws
// instead of reaching a provider. It exists because the V08 offline harness must prove it spends nothing and talks to nothing.
'use strict';
const net = require('node:net');
const http = require('node:http');
const https = require('node:https');

const blocked = () => { throw new Error('network blocked in offline run'); };

globalThis.fetch = blocked;
net.connect = blocked;
net.createConnection = blocked;
http.request = blocked;
https.request = blocked;
