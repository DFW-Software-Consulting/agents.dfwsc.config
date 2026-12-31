import { createRequire } from "node:module";

// The runtime's SQLite schema bootstrap (initializeSqliteSchema) only works on Bun >= 1.4.4; older
// Bun (e.g. 1.3.x) fails with `no such table: main.cache` and turns node:test into "test() inside
// another test()" errors. Fail loudly instead of reporting dozens of misleading failures.
{
  const [major, minor, patch] = (globalThis.Bun?.version ?? "0.0.0").split(".").map((part) => Number.parseInt(part, 10) || 0);
  if ([major, minor, patch].join(".") !== "0.0.0" && (major < 1 || (major === 1 && (minor < 4 || (minor === 4 && patch < 4))))) {
    throw new Error(
      `omp runtime tests need Bun >= 1.4.4 (running ${Bun.version}); use node_modules/@oven/bun-*/bin/bun from the bootstrapped runtime`,
    );
  }
}

const globalKey = "__dfwscNetworkGuard";
if (globalThis[globalKey] === undefined) {
  const require = createRequire(import.meta.url);
  const state = {
    denials: [],
    blocked: 0,
    patched: [],
    allowedLoopback: 0,
  };
  const isLoopback = (value) => {
    if (value === undefined || value === null) return true;
    let host = String(value).trim().toLowerCase();
    if (host.startsWith("[")) {
      const end = host.indexOf("]");
      if (end > 0) host = host.slice(1, end);
    } else {
      const colon = host.lastIndexOf(":");
      if (colon > 0 && /^\d+$/.test(host.slice(colon + 1))) host = host.slice(0, colon);
    }
    host = host.replace(/\.$/, "");
    return host === "localhost" || host.endsWith(".localhost") || host === "::1" || host === "0:0:0:0:0:0:0:1" || /^127(?:\.\d{1,3}){3}$/.test(host);
  };
  const deny = (api, target) => {
    state.blocked += 1;
    state.denials.push({ api, target: String(target) });
    throw new Error(`[dfwsc-network-guard] denied outbound ${api} to ${String(target)} before connect`);
  };
  const checkHost = (api, host) => {
    if (!isLoopback(host)) deny(api, host);
    state.allowedLoopback += 1;
  };
  const hostFromUrl = (value) => {
    if (typeof value !== "string" && !(value instanceof URL)) return undefined;
    try {
      return new URL(String(value)).hostname;
    } catch {
      return undefined;
    }
  };
  const hostFromNetArgs = (args) => {
    const first = args[0];
    if (Array.isArray(first)) return hostFromNetArgs(first);
    if (first && typeof first === "object") {
      if (first.socketPath !== undefined || first.path !== undefined) return "localhost";
      if (first.hostname !== undefined) return first.hostname;
      if (first.host !== undefined) return first.host;
      return first.port !== undefined ? "localhost" : undefined;
    }
    if (typeof first === "number") return typeof args[1] === "string" ? args[1] : "localhost";
    if (typeof first === "string") return hostFromUrl(first) ?? "localhost";
    return undefined;
  };
  const hostFromRequestArgs = (args) => {
    const first = args[0];
    if (typeof first === "string" || first instanceof URL) return hostFromUrl(first);
    if (first && typeof first === "object") {
      if (first.socketPath !== undefined) return "localhost";
      if (first.hostname !== undefined) return first.hostname;
      if (first.host !== undefined) return first.host;
      return "localhost";
    }
    const second = args[1];
    if (second && typeof second === "object") {
      if (second.socketPath !== undefined) return "localhost";
      if (second.hostname !== undefined) return second.hostname;
      if (second.host !== undefined) return second.host;
    }
    return "localhost";
  };
  Object.defineProperty(globalThis, globalKey, { value: state, enumerable: false, configurable: false, writable: false });

  // Fetch
  const originalFetch = globalThis.fetch;
  if (typeof originalFetch === "function") {
    globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url;
      const host = hostFromUrl(url);
      if (!isLoopback(host)) deny("fetch", url);
      return originalFetch(input, init);
    };
    state.patched.push("fetch");
  }

  // WebSocket
  const OriginalWebSocket = globalThis.WebSocket;
  if (typeof OriginalWebSocket === "function") {
    class GuardedWebSocket extends OriginalWebSocket {
      constructor(url, protocols) {
        const host = hostFromUrl(String(url));
        if (!isLoopback(host)) deny("WebSocket", url);
        if (protocols === undefined) super(url);
        else super(url, protocols);
      }
    }
    globalThis.WebSocket = GuardedWebSocket;
    state.patched.push("WebSocket");
  }

  // net
  const net = require("node:net");
  const originalNetConnect = net.connect;
  const originalCreateConnection = net.createConnection;
  const originalSocketConnect = net.Socket?.prototype?.connect;
  const guardedNetConnect = (...args) => {
    checkHost("net.connect", hostFromNetArgs(args));
    return originalNetConnect(...args);
  };
  net.connect = guardedNetConnect;
  net.createConnection = (...args) => {
    checkHost("net.createConnection", hostFromNetArgs(args));
    return originalCreateConnection(...args);
  };
  state.patched.push("net.connect", "net.createConnection");
  if (typeof originalSocketConnect === "function") {
    net.Socket.prototype.connect = function guardedSocketConnect(...args) {
      checkHost("net.Socket.connect", hostFromNetArgs(args));
      return originalSocketConnect.apply(this, args);
    };
    state.patched.push("net.Socket.connect");
  }

  // tls
  const tls = require("node:tls");
  const originalTlsConnect = tls.connect;
  tls.connect = (...args) => {
    checkHost("tls.connect", hostFromNetArgs(args));
    return originalTlsConnect(...args);
  };
  state.patched.push("tls.connect");

  // http and https
  for (const name of ["node:http", "node:https"]) {
    const mod = require(name);
    const api = name.slice(5);
    const originalRequest = mod.request;
    const originalGet = mod.get;
    mod.request = (...args) => {
      checkHost(`${api}.request`, hostFromRequestArgs(args));
      return originalRequest(...args);
    };
    mod.get = (...args) => {
      checkHost(`${api}.get`, hostFromRequestArgs(args));
      return originalGet(...args);
    };
    state.patched.push(`${api}.request`, `${api}.get`);
  }

  // http2
  try {
    const http2 = require("node:http2");
    const originalHttp2Connect = http2.connect;
    if (typeof originalHttp2Connect === "function") {
      http2.connect = (authority, ...rest) => {
        checkHost("http2.connect", hostFromUrl(authority) ?? String(authority));
        return originalHttp2Connect(authority, ...rest);
      };
      state.patched.push("http2.connect");
    }
  } catch {
    // http2 is optional.
  }

  // DNS
  const guardDnsFn = (api, fn) => (...args) => {
    const host = args[0];
    if (!isLoopback(host)) deny(api, host);
    return fn(...args);
  };
  const dns = require("node:dns");
  for (const name of ["lookup", "lookupService", "resolve", "resolve4", "resolve6", "resolveAny", "resolveCaa", "resolveCname", "resolveMx", "resolveNs", "resolvePtr", "resolveSoa", "resolveSrv", "resolveTxt", "reverse"]) {
    if (typeof dns[name] === "function") {
      dns[name] = guardDnsFn(`dns.${name}`, dns[name]);
      state.patched.push(`dns.${name}`);
    }
  }
  const dnsPromises = dns.promises;
  if (dnsPromises) {
    for (const name of ["lookup", "lookupService", "resolve", "resolve4", "resolve6", "resolveAny", "resolveCaa", "resolveCname", "resolveMx", "resolveNs", "resolvePtr", "resolveSoa", "resolveSrv", "resolveTxt", "reverse"]) {
      if (typeof dnsPromises[name] === "function") {
        const original = dnsPromises[name];
        dnsPromises[name] = async (...args) => {
          const host = args[0];
          if (!isLoopback(host)) deny(`dns.promises.${name}`, host);
          return original(...args);
        };
        state.patched.push(`dns.promises.${name}`);
      }
    }
  }
}
