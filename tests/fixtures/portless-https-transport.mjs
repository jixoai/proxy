import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import https from "node:https";
import path from "node:path";
import tls from "node:tls";
import { createProxyServer } from "portless";

const [mode, directory] = process.argv.slice(2);
const hostname = "transport.localhost";
const keyPath = path.join(directory, "key.pem");
const certPath = path.join(directory, "cert.pem");
execFileSync(
  "openssl",
  [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    keyPath,
    "-out",
    certPath,
    "-subj",
    `/CN=${hostname}`,
    "-addext",
    `subjectAltName=DNS:${hostname}`,
    "-days",
    "1",
  ],
  { stdio: "ignore" },
);
const certificate = { key: readFileSync(keyPath), cert: readFileSync(certPath) };
const errors = [];
const sockets = new Set();
const upstream = http.createServer((request, response) => {
  response.setHeader("content-type", "text/html");
  response.end("<!doctype html><title>control</title>");
});
upstream.on("connection", (socket) => {
  sockets.add(socket);
  socket.on("close", () => sockets.delete(socket));
});
upstream.on("upgrade", (request, socket, head) => {
  const accept = createHash("sha1")
    .update(request.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
    .digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\n" +
      `Upgrade: websocket\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  if (head.length) socket.write(head);
  socket.on("data", (data) => socket.write(data));
  socket.on("error", () => socket.destroy());
});
await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
const edge = createProxyServer({
  getRoutes: () => [{ hostname, port: upstream.address().port }],
  proxyPort: 0,
  tls: certificate,
  onError: (message) => errors.push(message),
});
edge.on("connection", (socket) => {
  sockets.add(socket);
  socket.on("close", () => sockets.delete(socket));
});
await new Promise((resolve) => edge.listen(0, "127.0.0.1", resolve));
const port = edge.address().port;
const options = { host: "127.0.0.1", port, servername: hostname, ca: certificate.cert };
const probe = tls.connect({ ...options, ALPNProtocols: ["h2", "http/1.1"] });
let session;
let webSocket;
const agent = new https.Agent({ keepAlive: true });

try {
  await once(probe, "secureConnect");
  const protocol = probe.alpnProtocol;
  assert.equal(protocol, mode === "http1" ? "http/1.1" : "h2");
  probe.destroy();

  if (mode === "default") {
    session = http2.connect(`https://127.0.0.1:${port}`, options);
    await once(session, "remoteSettings");
    assert.equal(session.remoteSettings.enableConnectProtocol, true);
    webSocket = session.request({
      ":method": "CONNECT",
      ":protocol": "websocket",
      ":scheme": "https",
      ":authority": hostname,
      ":path": "/stats",
      "sec-websocket-version": "13",
    });
    const [headers] = await once(webSocket, "response");
    assert.equal(headers[":status"], 200);
  } else {
    const request = https.request({
      ...options,
      method: "GET",
      path: "/stats",
      agent,
      ALPNProtocols: ["h2", "http/1.1"],
      headers: {
        host: hostname,
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      },
    });
    const upgraded = once(request, "upgrade");
    request.end();
    const [response, socket] = await upgraded;
    assert.equal(response.statusCode, 101);
    assert.equal(socket.alpnProtocol, "http/1.1");
    webSocket = socket;
  }
  const frame = Buffer.from([0x81, 0x82, 1, 2, 3, 4, 0x69, 0x6b]);
  const echo = once(webSocket, "data");
  webSocket.write(frame);
  const [echoed] = await echo;
  assert.deepEqual(echoed, frame);

  const loadPage = () =>
    new Promise((resolve, reject) => {
      if (session) {
        const request = session.request({ ":path": "/control", ":authority": hostname });
        request.on("error", reject);
        request.on("response", (headers) => assert.equal(headers[":status"], 200));
        let body = "";
        request.setEncoding("utf8");
        request.on("data", (data) => {
          body += data;
        });
        request.on("end", () => {
          assert.ok(body.includes("control"));
          resolve();
        });
        request.end();
      } else {
        const request = https.get(
          {
            ...options,
            path: "/control",
            headers: { host: hostname },
            agent,
            ALPNProtocols: ["h2", "http/1.1"],
          },
          (response) => {
            assert.equal(response.statusCode, 200);
            assert.equal(response.socket.alpnProtocol, "http/1.1");
            response.on("error", reject);
            let body = "";
            response.setEncoding("utf8");
            response.on("data", (data) => {
              body += data;
            });
            response.on("end", () => {
              assert.ok(body.includes("control"));
              resolve();
            });
          },
        );
        request.on("error", reject);
      }
    });
  for (let index = 0; index < 50; index++) await loadPage();
  webSocket.destroy();
  await loadPage();
  const requestErrors = errors.splice(0);
  if (session) {
    const invalid = tls.connect({ ...options, ALPNProtocols: ["h2"] });
    sockets.add(invalid);
    await once(invalid, "secureConnect");
    const closed = once(invalid, "close");
    invalid.resume();
    invalid.write(Buffer.alloc(24));
    await closed;
  }
  console.log(
    JSON.stringify({
      protocol,
      webSocketEcho: true,
      pages: 50,
      errors: requestErrors,
      sessionErrors: errors,
    }),
  );
} finally {
  probe.destroy();
  webSocket?.destroy();
  session?.destroy();
  agent.destroy();
  for (const socket of sockets) socket.destroy();
  edge.close();
  upstream.close();
}
