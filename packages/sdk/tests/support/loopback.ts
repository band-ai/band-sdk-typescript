import { once } from "node:events";
import { createServer, type AddressInfo, type Server } from "node:net";

/** Starts `server` on a free local port, and returns its origin. */
export async function listenOnLoopback(server: Server): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A port nothing listens on, for a server that must be known by its address before it starts. */
export async function freePort(): Promise<number> {
  const probe = createServer();
  const { port } = new URL(await listenOnLoopback(probe));
  probe.close();
  await once(probe, "close");
  return Number(port);
}
