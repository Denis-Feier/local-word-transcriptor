// Loaded into a Node process by test/private.ts (NODE_OPTIONS=--require): writes every network address the process
// tries to reach, "host:port" a line, to the file named by CONNECTIONS_FILE. It changes nothing about the connection.
const fs = require('node:fs');
const net = require('node:net');

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  // net.connect() hands over its arguments already gathered in an array; tls and older code pass them as they came.
  const list = Array.isArray(args[0]) ? args[0] : args;
  const first = list[0];
  const to = first && typeof first === 'object' ? first : { port: first, host: typeof list[1] === 'string' ? list[1] : undefined };
  if (!to.path && Number(to.port)) fs.appendFileSync(process.env.CONNECTIONS_FILE, `${to.host ?? 'localhost'}:${to.port}\n`);
  return connect.apply(this, args);
};
