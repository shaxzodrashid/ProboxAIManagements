import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import { createServer as createSecureServer } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

// Both native providers have fixed endpoints. Only the test child
// trusts this temporary CA. No system settings, upstream proxy or real keys.
export async function geminiFixture(root: string, handler: RequestListener) {
  const host = "generativelanguage.googleapis.com";
  const claude = "api.anthropic.com";
  const gitOpenSSL = "C:/Program Files/Git/usr/bin/openssl.exe";
  const openssl =
    process.platform === "win32" && existsSync(gitOpenSSL)
      ? gitOpenSSL
      : "openssl";
  const run = (...args: string[]) =>
    execFileSync(openssl, args, {
      cwd: root,
      windowsHide: true,
      stdio: "pipe",
    });
  await writeFile(
    join(root, "config.cnf"),
    "[req]\ndistinguished_name=dn\n[dn]\n",
  );
  const request = [
    "req",
    "-config",
    "config.cnf",
    "-newkey",
    "rsa:2048",
    "-nodes",
  ];
  run(
    ...request,
    "-x509",
    "-keyout",
    "ca.key",
    "-out",
    "ca.pem",
    "-days",
    "1",
    "-subj",
    "/CN=ProboxAI Offline Fixture",
    "-addext",
    "basicConstraints=critical,CA:TRUE",
  );
  run(
    ...request,
    "-new",
    "-keyout",
    "leaf.key",
    "-out",
    "leaf.csr",
    "-subj",
    "/CN=" + host,
  );
  await writeFile(
    join(root, "leaf.ext"),
    "basicConstraints=CA:FALSE\nsubjectAltName=DNS:" +
      host +
      ",DNS:" +
      claude +
      "\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n",
  );
  run(
    "x509",
    "-req",
    "-in",
    "leaf.csr",
    "-CA",
    "ca.pem",
    "-CAkey",
    "ca.key",
    "-CAcreateserial",
    "-out",
    "leaf.pem",
    "-days",
    "1",
    "-extfile",
    "leaf.ext",
  );
  const api = createSecureServer(
    {
      cert: await readFile(join(root, "leaf.pem")),
      key: await readFile(join(root, "leaf.key")),
    },
    handler,
  );
  const server = createServer((_req, res) => res.writeHead(403).end());
  server.on("connect", (req, socket, head) => {
    if (req.url !== host + ":443" && req.url !== claude + ":443") {
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) socket.unshift(head);
    api.emit("connection", socket);
  });
  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", ok);
  });
  const proxy = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  return {
    env: {
      HTTPS_PROXY: proxy,
      HTTP_PROXY: proxy,
      NO_PROXY: "127.0.0.1,localhost",
      CODEX_CA_CERTIFICATE: join(root, "ca.pem"),
    },
    async close() {
      api.closeAllConnections();
      server.closeAllConnections();
      await new Promise<void>((ok) => server.close(() => ok()));
    },
  };
}
