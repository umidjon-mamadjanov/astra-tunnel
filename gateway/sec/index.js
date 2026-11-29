const MAX_BODY = 1024 * 1024;

function json(data, status = 200) {
  return Response.json(data, { status });
}

function validName(name) {
  return /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(name);
}

function encodeBase64(bytes) {
  let binary = "";
  const chunk = 8192;

  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(
      ...bytes.subarray(i, i + chunk)
    );
  }

  return btoa(binary);
}

function decodeBase64(value) {
  const binary = atob(value || "");
  const bytes = new Uint8Array(binary.length);

  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }

  return bytes;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const host = url.hostname.toLowerCase();

    // Gateway health check
    if (host === "gateway.astrahost.bond") {
      if (url.pathname === "/health") {
        return json({
          service: "astra-tunnel",
          status: "online",
          version: "0.1.0"
        });
      }

      if (url.pathname !== "/connect") {
        return new Response("Not found", { status: 404 });
      }

      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("WebSocket required", { status: 426 });
      }

      const name = url.searchParams.get("name");

      if (!name || !validName(name)) {
        return json({ error: "Invalid tunnel name" }, 400);
      }

      if (
        request.headers.get("Authorization") !==
        `Bearer ${env.TUNNEL_TOKEN}`
      ) {
        return json({ error: "Unauthorized" }, 401);
      }

      const id = env.TUNNELS.idFromName(name);
      const stub = env.TUNNELS.get(id);

      return stub.fetch(request);
    }

    // Public tunnel routing
    const suffix = ".tunnel.astrahost.bond";

    if (!host.endsWith(suffix)) {
      return new Response("Unknown host", { status: 404 });
    }

    const name = host.slice(0, -suffix.length);

    if (!validName(name)) {
      return new Response("Invalid tunnel", { status: 404 });
    }

    const id = env.TUNNELS.idFromName(name);
    const stub = env.TUNNELS.get(id);

    return stub.fetch(request);
  }
};

export class TunnelDO {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.pending = new Map();
  }

  async fetch(request) {
    const url = new URL(request.url);

    // Client WebSocket connection
    if (
      url.hostname === "gateway.astrahost.bond" &&
      url.pathname === "/connect"
    ) {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);

      // One active client per tunnel
      for (const ws of this.ctx.getWebSockets()) {
        ws.close(1012, "Replaced by new connection");
      }

      this.ctx.acceptWebSocket(server);

      server.serializeAttachment({
        role: "agent",
        connectedAt: Date.now()
      });

      return new Response(null, {
        status: 101,
        webSocket: client
      });
    }

    // Find active tunnel client
    const agent = this.ctx.getWebSockets().find(ws => {
      try {
        return ws.deserializeAttachment()?.role === "agent";
      } catch {
        return false;
      }
    });

    if (!agent) {
      return new Response("Tunnel offline", { status: 502 });
    }

    const body = await request.arrayBuffer();

    if (body.byteLength > MAX_BODY) {
      return new Response("Request too large", { status: 413 });
    }

    const id = crypto.randomUUID();

    const headers = {};

    request.headers.forEach((value, key) => {
      if (![
        "host",
        "connection",
        "content-length",
        "transfer-encoding",
        "upgrade"
      ].includes(key.toLowerCase())) {
        headers[key] = value;
      }
    });

    const frame = {
      type: "request",
      id,
      method: request.method,
      path: url.pathname + url.search,
      headers,
      body: encodeBase64(new Uint8Array(body))
    };

    let result;

    try {
      result = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error("Timeout"));
        }, 25000);

        this.pending.set(id, {
          resolve,
          reject,
          timer
        });

        try {
          agent.send(JSON.stringify(frame));
        } catch (error) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(error);
        }
      });
    } catch {
      return new Response("Tunnel request timeout", {
        status: 504
      });
    }

    return new Response(
      decodeBase64(result.body),
      {
        status: result.status || 502,
        headers: result.headers || {}
      }
    );
  }

  async webSocketMessage(ws, message) {
    let frame;

    try {
      frame = JSON.parse(
        typeof message === "string"
          ? message
          : new TextDecoder().decode(message)
      );
    } catch {
      return;
    }

    if (frame.type !== "response") return;

    const pending = this.pending.get(frame.id);

    if (!pending) return;

    clearTimeout(pending.timer);
    this.pending.delete(frame.id);

    pending.resolve(frame);
  }

  async webSocketClose(ws, code, reason) {
    this.failPending("Tunnel disconnected");
  }

  async webSocketError(ws, error) {
    this.failPending("Tunnel connection error");
  }

  failPending(message) {
    for (const [id, item] of this.pending) {
      clearTimeout(item.timer);
      item.reject(new Error(message));
      this.pending.delete(id);
    }
  }
                        }
      
