import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { createServer as createNetServer, type Server as NetServer } from "node:net";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { isForbiddenAddress, normalizeAddress, pinEndpoint, pinHost, pinnedFetch, type PinnedHost } from "../../packages/identity/src/safe-fetch.js";
import { makeTestCert, TEST_HOSTNAME } from "./tls-fixture.js";

describe("address normalization and classification (N-4, AT-11)", () => {
  it.each([
    ["::ffff:127.0.0.1", "127.0.0.1"],
    ["::ffff:7f00:1", "127.0.0.1"],
    ["[::ffff:169.254.169.254]", "169.254.169.254"],
    ["::127.0.0.1", "127.0.0.1"],
    ["::a00:1", "10.0.0.1"],
    ["64:ff9b::7f00:1", "127.0.0.1"],
    ["64:ff9b::8.8.8.8", "8.8.8.8"],
    ["2002:7f00:1::1", "127.0.0.1"],
    ["0:0:0:0:0:ffff:c0a8:0101", "192.168.1.1"],
  ])("%s is classified as the embedded IPv4 address %s", (input, v4) => {
    const normalized = normalizeAddress(input);
    expect(normalized?.family).toBe(4);
    expect(normalized?.address).toBe(v4);
  });

  it.each([
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.0.1",
    "100.64.0.1",
    "100.100.100.200",
    "169.254.169.254",
    "0.0.0.0",
    "192.0.0.8",
    "198.18.0.1",
    "224.0.0.1",
    "240.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "[::1]",
    "fc00::1",
    "fd00:ec2::254",
    "fe80::1",
    "ff02::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:10.0.0.1",
    "::127.0.0.1",
    "64:ff9b::a9fe:a9fe",
    "2002:a9fe:a9fe::1",
    "2001:0:4136:e378::1",
    "fe80::1%lo0",
    "not-an-address",
  ])("%s is refused", (address) => {
    expect(isForbiddenAddress(address)).toBe(true);
  });

  it.each(["8.8.8.8", "93.184.216.34", "172.32.0.1", "100.128.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8", "64:ff9b::8.8.8.8"])("%s is allowed", (address) => {
    expect(isForbiddenAddress(address)).toBe(false);
  });
});

describe("pinning", () => {
  it("refuses a name when any of its addresses is forbidden, and pins the first of a clean answer", async () => {
    const mixed = await pinHost("worker.example", { resolve: async () => [{ address: "8.8.8.8", family: 4 }, { address: "::ffff:127.0.0.1", family: 6 }] });
    expect(mixed).toEqual({ ok: false, reason: "address_forbidden" });
    const clean = await pinHost("worker.example", { resolve: async () => [{ address: "93.184.216.34", family: 4 }, { address: "2606:4700::1", family: 6 }] });
    expect(clean).toEqual({ ok: true, pin: { hostname: "worker.example", address: "93.184.216.34", family: 4 } });
  });

  it("puts an IP-literal host through the same classifier, and refuses DNS failures and empty answers", async () => {
    expect(await pinEndpoint("https://[::ffff:127.0.0.1]/mcp")).toEqual({ ok: false, reason: "address_forbidden" });
    expect(await pinEndpoint("https://169.254.169.254/mcp")).toEqual({ ok: false, reason: "address_forbidden" });
    expect(await pinEndpoint("http://worker.example/mcp")).toEqual({ ok: false, reason: "host_invalid" });
    expect(await pinHost("worker.example", { resolve: async () => [] })).toEqual({ ok: false, reason: "dns_failed" });
    expect(await pinHost("worker.example", { resolve: async () => Promise.reject(new Error("nx")) })).toEqual({ ok: false, reason: "dns_failed" });
  });
});

describe("pinned transport: the socket destination is the checked address (AT-11)", () => {
  let tls: { key: string; cert: string };
  let pinnedServer: HttpsServer;
  let rebindServer: NetServer | undefined;
  let port = 0;
  const pinnedSockets: string[] = [];
  let rebindConnections = 0;
  let mode: "ok" | "redirect" | "large" | "status600" = "ok";

  beforeAll(async () => {
    tls = makeTestCert();
    pinnedServer = createHttpsServer({ key: tls.key, cert: tls.cert }, (request, response) => {
      pinnedSockets.push(`${request.socket.localAddress}|${request.headers.host}`);
      if (mode === "status600") {
        response.writeHead(600, "ÿ weird");
        response.end("{}");
      } else if (mode === "redirect") {
        response.writeHead(302, { location: "https://169.254.169.254/latest/meta-data/" });
        response.end();
      } else if (mode === "large") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(Buffer.alloc(300 * 1024, 0x61));
      } else {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: true, path: request.url }));
      }
    });
    await new Promise<void>((resolve) => pinnedServer.listen(0, "127.0.0.1", resolve));
    port = (pinnedServer.address() as AddressInfo).port;
    // The address a rebinding DNS answer would point to: the same port on the IPv6 loopback.
    const candidate = createNetServer((socket) => {
      rebindConnections += 1;
      socket.destroy();
    });
    await new Promise<void>((resolve) => {
      candidate.once("error", () => resolve());
      candidate.listen(port, "::1", () => {
        rebindServer = candidate;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => pinnedServer.close(() => resolve()));
    if (rebindServer !== undefined) await new Promise<void>((resolve) => rebindServer!.close(() => resolve()));
  });

  async function pinWithChangingDns(): Promise<{ pin: PinnedHost; lookups: () => number }> {
    let calls = 0;
    const resolve = async () => {
      calls += 1;
      // First answer (checked and pinned): the IPv4 loopback. Every later answer would rebind to the IPv6 loopback.
      return calls === 1 ? [{ address: "127.0.0.1", family: 4 }] : [{ address: "::1", family: 6 }];
    };
    // Tests only: let the loopback test server through the classifier.
    const pinned = await pinHost(TEST_HOSTNAME, { resolve, isForbidden: () => false });
    if (!pinned.ok) throw new Error("pin failed");
    return { pin: pinned.pin, lookups: () => calls };
  }

  it("connects every request (initial and later) to the pinned address, never re-resolving; SNI and Host are the hostname", async () => {
    mode = "ok";
    pinnedSockets.length = 0;
    rebindConnections = 0;
    const { pin, lookups } = await pinWithChangingDns();
    const observed: string[] = [];
    const fetcher = pinnedFetch(pin, { port, ca: tls.cert, onConnect: (remote) => observed.push(remote) });
    // The DNS answer changes after the check (a rebinding attempt).
    const first = await fetcher(`https://${TEST_HOSTNAME}:${port}/mcp`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
    const second = await fetcher(new URL(`https://${TEST_HOSTNAME}:${port}/mcp?x=1`), { method: "POST", body: "{}" });
    const third = await fetcher(`https://${TEST_HOSTNAME}:${port}/mcp`);
    expect([first.status, second.status, third.status]).toEqual([200, 200, 200]);
    expect(await second.json()).toEqual({ ok: true, path: "/mcp?x=1" });
    expect(lookups()).toBe(1);
    expect(observed).toEqual(["127.0.0.1", "127.0.0.1", "127.0.0.1"]);
    expect(pinnedSockets).toEqual([`127.0.0.1|${TEST_HOSTNAME}:${port}`, `127.0.0.1|${TEST_HOSTNAME}:${port}`, `127.0.0.1|${TEST_HOSTNAME}:${port}`]);
    expect(rebindConnections).toBe(0);
  });

  it("validates the certificate for the hostname (a pin under another name fails TLS)", async () => {
    mode = "ok";
    const fetcher = pinnedFetch({ hostname: "other.test", address: "127.0.0.1", family: 4 }, { port, ca: tls.cert });
    await expect(fetcher(`https://other.test:${port}/mcp`)).rejects.toThrow("safe_fetch_network");
  });

  it("refuses redirects, oversized bodies, other hosts, plain http and other ports", async () => {
    const { pin } = await pinWithChangingDns();
    const fetcher = pinnedFetch(pin, { port, ca: tls.cert });
    mode = "redirect";
    await expect(fetcher(`https://${TEST_HOSTNAME}:${port}/mcp`, { redirect: "follow" })).rejects.toThrow("safe_fetch_redirect_refused");
    // A status Fetch cannot represent is a rejection, not an uncaught exception in a socket callback.
    mode = "status600";
    await expect(fetcher(`https://${TEST_HOSTNAME}:${port}/mcp`)).rejects.toThrow("safe_fetch_bad_status");
    mode = "large";
    await expect(fetcher(`https://${TEST_HOSTNAME}:${port}/mcp`)).rejects.toThrow("safe_fetch_too_large");
    mode = "ok";
    await expect(fetcher(`https://evil.test:${port}/mcp`)).rejects.toThrow("safe_fetch_destination");
    await expect(fetcher(`http://${TEST_HOSTNAME}:${port}/mcp`)).rejects.toThrow("safe_fetch_destination");
    await expect(fetcher(`https://${TEST_HOSTNAME}:${port + 1}/mcp`)).rejects.toThrow("safe_fetch_destination");
    await expect(pinnedFetch(pin, { ca: tls.cert })(`https://${TEST_HOSTNAME}:${port}/mcp`)).rejects.toThrow("safe_fetch_destination");
  });

  it("refuses a 101 upgrade and a connection closed before a complete response, instead of hanging", async () => {
    const { createServer: createTlsServer } = await import("node:tls");
    let reply = "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: evil\r\n\r\n";
    const raw = createTlsServer({ key: tls.key, cert: tls.cert }, (socket) => {
      socket.once("data", () => {
        socket.write(reply);
        socket.end();
      });
      socket.on("error", () => undefined);
    });
    await new Promise<void>((resolve) => raw.listen(0, "127.0.0.1", resolve));
    const rawPort = (raw.address() as AddressInfo).port;
    const fetcher = pinnedFetch({ hostname: TEST_HOSTNAME, address: "127.0.0.1", family: 4 }, { port: rawPort, ca: tls.cert, timeoutMs: 5000 });
    const started = Date.now();
    await expect(fetcher(`https://${TEST_HOSTNAME}:${rawPort}/mcp`, { method: "POST", body: "{}" })).rejects.toThrow(/safe_fetch_(upgrade_refused|closed)/);
    reply = "HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{\"partial\":";
    await expect(fetcher(`https://${TEST_HOSTNAME}:${rawPort}/mcp`)).rejects.toThrow(/safe_fetch_(closed|network)/);
    expect(Date.now() - started).toBeLessThan(4000);
    await new Promise<void>((resolve) => raw.close(() => resolve()));
  });

  it("times out", async () => {
    const held: import("node:net").Socket[] = [];
    const silent = createNetServer((socket) => void held.push(socket));
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    const silentPort = (silent.address() as AddressInfo).port;
    const fetcher = pinnedFetch({ hostname: TEST_HOSTNAME, address: "127.0.0.1", family: 4 }, { port: silentPort, ca: tls.cert, timeoutMs: 200 });
    await expect(fetcher(`https://${TEST_HOSTNAME}:${silentPort}/mcp`)).rejects.toThrow("safe_fetch_timeout");
    for (const socket of held) socket.destroy();
    await new Promise<void>((resolve) => silent.close(() => resolve()));
  });
});
