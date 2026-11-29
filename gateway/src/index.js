
const MAX_BODY = 1024 * 1024;
const DOMAIN = "astrahost.bond";

const RESERVED_NAMES = new Set([
  "gateway",
  "www",
  "api",
  "admin",
  "mail",
  "smtp",
  "imap",
  "pop",
  "ftp",
  "webmail",
  "cpanel",
  "autodiscover",
  "autoconfig",
  "ns1",
  "ns2",
  "status",
  "docs",
  "dashboard",
  "assets",
  "cdn",
  "static",
  "support",
  "blog",
  "dev",
  "staging",
  "test",
  "portal",
  "app",
  "auth",
  "login",
  "register",
  "billing",
  "astra-worker",
  "astra-email"
]);

function json(data, status = 200) {
  return Response.json(data, { status });
}

function validName(name) {
  return /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(name);
}

function isReserved(name) {
  return RESERVED_NAMES.has(name);
}

function encodeBase64(bytes) {
  let binary = "";
  const chunkSize = 8192;

  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(
      ...bytes.subarray(i, i + chunkSize)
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

    // =====================================
    // CENTRAL GATEWAY
    // gateway.astrahost.bond
    // =====================================

    if (host === `gateway.${DOMAIN}`) {

      if (url.pathname === "/health") {
        return json({
          service: "astra-tunnel",
          status: "online",
          version: "0.2.0"
        });
      }

      if (url.pathname !== "/connect") {
        return new Response("Not found", {
          status: 404
        });
      }

      if (
        request.headers.get("Upgrade")?.toLowerCase()
        !== "websocket"
      ) {
        return new Response("WebSocket required", {
          status: 426
        });
      }

      const name = url.searchParams.get("name");

      if (
        !name ||
        !validName(name) ||
        isReserved(name)
      ) {
        return json({
          error: "Invalid or reserved tunnel name"
        }, 400);
      }

      if (
        !env.TUNNEL_TOKEN ||
        request.headers.get("Authorization") !==
        `Bearer ${env.TUNNEL_TOKEN}`
      ) {
        return json({
          error: "Unauthorized"
        }, 401);
      }

      const id = env.TUNNELS.idFromName(name);
      const stub = env.TUNNELS.get(id);

      return stub.fetch(request);
    }

    // =====================================
    // PUBLIC TUNNEL ROUTING
    // demo.astrahost.bond
    // =====================================

    const suffix = `.${DOMAIN}`;

    if (!host.endsWith(suffix)) {
      return new Response("Unknown host", {
        status: 404
      });
    }

    const name = host.slice(0, -suffix.length);

    // Only one-level subdomains
    if (
      !name ||
      name.includes(".") ||
      !validName(name)
    ) {
      return new Response("Invalid subdomain", {
        status: 404
      });
    }

    // Existing AstraHost services
    // Never allocate these names to tunnels.
    if (isReserved(name)) {
      return new Response(
        "This subdomain is reserved for AstraHost services.",
        {
          status: 404,
          headers: {
            "Content-Type": "text/plain; charset=utf-8"
          }
        }
      );
    }

    const id = env.TUNNELS.idFromName(name);
    const stub = env.TUNNELS.get(id);

    return stub.fetch(request);
  }
};

// =====================================
// DURABLE OBJECT
// =====================================

export class TunnelDO {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.pending = new Map();
  }

  async fetch(request) {
    const url = new URL(request.url);

    // ===================================
    // WEBSOCKET AGENT CONNECTION
    // ===================================

    if (
      url.hostname === `gateway.${DOMAIN}` &&
      url.pathname === "/connect"
    ) {
      const pair = new WebSocketPair();

      const client = pair[0];
      const server = pair[1];

      // Replace previous agent
      for (const ws of this.ctx.getWebSockets()) {
        try {
          ws.close(1012, "Replaced by new connection");
        } catch {}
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

    // ===================================
    // FIND ACTIVE AGENT
    // ===================================

    const agent = this.ctx.getWebSockets().find(ws => {
      try {
        return ws.deserializeAttachment()?.role === "agent";
      } catch {
        return false;
      }
    });

    if (!agent) {
      return new Response("Tunnel offline", {
        status: 502
      });
    }

    // ===================================
    // READ HTTP REQUEST
    // ===================================

    const body = await request.arrayBuffer();

    if (body.byteLength > MAX_BODY) {
      return new Response("Request too large", {
        status: 413
      });
    }

    const id = crypto.randomUUID();
    const headers = {};

    request.headers.forEach((value, key) => {
      const lower = key.toLowerCase();

      if ([
        "host",
        "connection",
        "content-length",
        "transfer-encoding",
        "upgrade",
        "keep-alive",
        "trailer"
      ].includes(lower)) {
        return;
      }

      headers[key] = value;
    });

    const frame = {
      type: "request",
      id,
      method: request.method,
      path: url.pathname + url.search,
      headers,
      body: encodeBase64(new Uint8Array(body))
    };

    // ===================================
    // SEND REQUEST TO GO CLIENT
    // ===================================

    let result;

    try {
      result = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error("Request timeout"));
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

    // ===================================
    // BUILD HTTP RESPONSE
    // ===================================

    const status = result.status || 502;

    if (
      !Number.isInteger(status) ||
      status < 200 ||
      status > 599
    ) {
      return new Response("Invalid agent response", {
        status: 502
      });
    }

    let responseBody;

    try {
      responseBody = decodeBase64(result.body);
    } catch {
      return new Response("Invalid response body", {
        status: 502
      });
    }

    if (responseBody.byteLength > MAX_BODY) {
      return new Response("Response too large", {
        status: 502
      });
    }

    const safeHeaders = new Headers();

    for (const [key, value] of Object.entries(
      result.headers || {}
    )) {
      const lower = key.toLowerCase();

      if ([
        "connection",
        "content-length",
        "transfer-encoding",
        "upgrade",
        "keep-alive",
        "trailer"
      ].includes(lower)) {
        continue;
      }

      safeHeaders.set(key, value);
    }

    const emptyBodyStatuses = [204, 205, 304];

    return new Response(
      emptyBodyStatuses.includes(status)
        ? null
        : responseBody,
      {
        status,
        headers: safeHeaders
      }
    );
  }

  // =====================================
  // WEBSOCKET MESSAGE HANDLER
  // =====================================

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

    if (frame.type !== "response") {
      return;
    }

    const pending = this.pending.get(frame.id);

    if (!pending) {
      return;
    }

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
