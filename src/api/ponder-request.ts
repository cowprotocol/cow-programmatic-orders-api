import type { IncomingMessage } from "node:http";

export async function fetchPonder(
  env: unknown,
  path: "/ready" | "/status" | "/metrics",
): Promise<Response> {
  // The Node adapter supplies this from the listener socket.
  const port = (env as { incoming?: IncomingMessage } | undefined)?.incoming
    ?.socket.localPort;
  if (port === undefined) throw new Error("Ponder listener port is unavailable");
  return fetch(`http://127.0.0.1:${port}${path}`, { redirect: "error" });
}
