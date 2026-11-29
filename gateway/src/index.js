
const DOMAIN = "astrahost.bond";
const MAX_BODY = 1024 * 1024;
const REQUEST_TIMEOUT = 25000;
const MAX_PENDING = 100;

const RESERVED_NAMES = new Set([
  // AstraHost infrastructure
  "gateway",
  "www",
  "api",
  "admin",
  "edge",
  "tunnel",
  "astra-worker",
  "astra-email",

  // Email services
  "mail",
  "smtp",
  "imap",
  "pop",
  "webmail",
  "autodiscover",
  "autoconfig",

  // Infrastructure
  "ns1",
  "ns2",
  "ftp",
  "cpanel",

  // Other services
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
  "billing"
]);

const NAME_REGEX =
  /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

function json(data, status = 200) {
  return Response.json(data, { status });
}

function validName(name) {
  return typeof name === "string" &&
    NAME_REGEX.test(name);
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

// ==========================================
// MAIN WORKER
// ==========================================

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const host = url.hostname.toLowerCase();

    // --------------------------------------
    // CENTRAL GATEWAY
    // gateway.astrahost.bond
    // --------------------------------------

    if (host === `gateway.${DOMAIN}`) {
      if (url.pathname === "/health") {
        return json({
          service: "astra-tunnel",
          status: "online",
          version: "0.2.1"
        });
      }

      if (url.pathname !== "/connect") {
        return new Response("Not found", {
          status: 404
        });
      }

      if (request.method !== "GET") {
        return new Response("GET required", {
          status: 405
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

      // Authentication
      const token = env.TUNNEL_TOKEN;

      if (
        !token ||
        request.headers.get("Authorization") !==
        `Bearer ${token}`
      ) {
        return json({
          error: "Unauthorized"
        }, 401);
      }

      // Validate tunnel name
      const name = url.searchParams.get("name");

      if (
        !validName(name) ||
        isReserved(name)
      ) {
        return json({
          error: "Invalid or reserved tunnel name"
        }, 400);
      }

      // Connect to tunnel Durable Object
      const id = env.TUNNELS.idFromName(name);
      const stub = env.TUNNELS.get(id);

      return stub.fetch(request);
    }

    // --------------------------------------
    // PUBLIC DOMAIN ROUTING
    // demo.astrahost.bond
    // --------------------------------------

    const suffix = `.${DOMAIN}`;

    if (!host.endsWith(suffix)) {
      return new Response("Unknown host", {
        status: 404
      });
    }

    const name = host.slice(0, -suffix.length);

    // Preserve nested subdomains such as
    // service.tunnel.astrahost.bond.
    // They are not Astra Tunnel hostnames.
    if (name.includes(".")) {
      return fetch(request);
    }

    if (!validName(name)) {
      return new Response("Invalid subdomain", {
        status: 404
      });
    }

    // Existing AstraHost services:
    // Pass requests to their original origin.
    if (isReserved(name)) {
      return fetch(request);
    }

    // Forward to tunnel Durable Object
    const id = env.TUNNELS.idFromName(name);
    const stub = env.TUNNELS.get(id);

    return stub.fetch(request);
  }
};

// ==========================================
// DURABLE OBJECT
// ==========================================

export class TunnelDO {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;

    // Pending HTTP requests
    this.pending = new Map();
  }

  // ----------------------------------------
  // FETCH
  // ----------------------------------------

  async fetch(request) {
    const url = new URL(request.url);

    // --------------------------------------
    // AGENT WEBSOCKET CONNECTION
    // --------------------------------------

    if (
      url.hostname === `gateway.${DOMAIN}` &&
      url.pathname === "/connect"
    ) {
      if (
        request.method !== "GET" ||
        request.headers.get("Upgrade")?.toLowerCase()
          !== "websocket"
      ) {
        return new Response("WebSocket required", {
          status: 426
        });
      }

      // Replace previous connection
      for (const ws of this.ctx.getWebSockets()) {
        try {
          ws.close(1012, "New tunnel connection");
        } catch {}
      }

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);

      // Enable Durable Object WebSocket hibernation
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

    // --------------------------------------
    // FIND CONNECTED AGENT
    // --------------------------------------

    const agent = this.ctx.getWebSockets().find(ws => {
      try {
        return (
          ws.readyState === 1 &&
          ws.deserializeAttachment()?.role === "agent"
        );
      } catch {
        return false;
      }
    });

    if (!agent) {
      return new Response("Tunnel offline", {
        status: 502
      });
    }

    // --------------------------------------
    // REQUEST LIMITS
    // --------------------------------------

    const contentLength = Number(
      request.headers.get("Content-Length") || 0
    );

    if (contentLength > MAX_BODY) {
      return new Response("Request too large", {
        status: 413
      });
    }

    if (this.pending.size >= MAX_PENDING) {
      return new Response("Too many pending requests", {
        status: 503
      });
    }

    const body = await request.arrayBuffer();

    if (body.byteLength > MAX_BODY) {
      return new Response("Request too large", {
        status: 413
      });
    }

    // --------------------------------------
    // PREPARE REQUEST FRAME
    // --------------------------------------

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

    // --------------------------------------
    // SEND TO GO CLIENT
    // --------------------------------------

    let result;

    try {
      result = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error("Request timeout"));
        }, REQUEST_TIMEOUT);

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
    } catch (error) {
      return new Response("Tunnel request failed", {
        status: 504
      });
    }

    // --------------------------------------
    // VALIDATE RESPONSE
    // --------------------------------------

    const status = result.status;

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

    // --------------------------------------
    // BUILD RESPONSE HEADERS
    // --------------------------------------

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

    const emptyBodyStatuses = [
      204,
      205,
      304
    ];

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

  // ----------------------------------------
  // WEBSOCKET MESSAGE
  // ----------------------------------------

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

    if (
      frame.type !== "response" ||
      typeof frame.id !== "string"
    ) {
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

  // ----------------------------------------
  // WEBSOCKET CLOSE
  // ----------------------------------------

  async webSocketClose(ws, code, reason) {
    this.failPending("Tunnel disconnected");

    try {
      ws.close(code, reason);
    } catch {}
  }

  // ----------------------------------------
  // WEBSOCKET ERROR
  // ----------------------------------------

  async webSocketError(ws, error) {
    this.failPending("Tunnel connection error");

    try {
      ws.close(1011, "Internal error");
    } catch {}
  }

  // ----------------------------------------
  // FAIL PENDING REQUESTS
  // ----------------------------------------

  failPending(message) {
    for (const [id, item] of this.pending) {
      clearTimeout(item.timer);
      item.reject(new Error(message));
      this.pending.delete(id);
    }
  }
}
