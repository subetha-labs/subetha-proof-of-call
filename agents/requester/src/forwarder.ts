import net from "node:net";
import type { Duplex } from "node:stream";

/**
 * The requester's local endpoint for the lab binary (requester-executor design 5.2 step 3; requirement E-2).
 *
 * The published binary connects only to a loopback address, so the requester gives it one: a listener on
 * `127.0.0.1`, on an ephemeral port, that accepts exactly ONE connection and joins it to the one upstream stream the
 * caller supplies (the upgraded stream to the configured witness origin). It connects to nothing by itself.
 *
 * - After the first accept the listener is closed: a later connection attempt is refused by the system. A connection
 *   that was already queued is destroyed without a byte.
 * - Bytes are piped both ways without reframing. End or error of either side destroys the other (no half-close).
 * - `closed` resolves when the listener and both streams are closed; `close()` forces that.
 */
export function startForwarder(options: { readonly connectUpstream: () => Promise<Duplex> | Duplex }): Promise<{ readonly port: number; readonly closed: Promise<void>; close(): void }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer({ allowHalfOpen: false, pauseOnConnect: true });
    let local: net.Socket | undefined;
    let upstream: Duplex | undefined;
    let closing = false;
    let listening = true;
    let open = 0;
    let settle: () => void = () => undefined;
    const closed = new Promise<void>((done) => {
      settle = done;
    });
    /** True while `connectUpstream()` has been asked and has not answered: a stream may still arrive. */
    let pending = false;
    const check = (): void => {
      if (!listening && open === 0 && !pending) settle();
    };
    const stopListening = (): void => {
      if (!listening) return;
      server.close(() => {
        listening = false;
        check();
      });
    };
    const close = (): void => {
      closing = true;
      local?.destroy();
      upstream?.destroy();
      stopListening();
      // `server.close` waits for connections it still counts; nothing but `local` can be one.
      if (local === undefined) server.unref();
    };
    const track = (stream: Duplex, other: () => Duplex | undefined): void => {
      stream.on("error", () => undefined);
      if (stream.destroyed) {
        // Its `close` may have been emitted before anyone listened: it is closed now, and so must the other side be.
        other()?.destroy();
        return;
      }
      open += 1;
      let counted = false;
      const gone = (): void => {
        other()?.destroy();
        if (counted) return;
        counted = true;
        open -= 1;
        check();
      };
      stream.on("error", () => stream.destroy());
      stream.on("end", () => stream.destroy());
      stream.on("close", gone);
    };

    server.on("connection", (socket) => {
      // Exactly one accept, and only from this machine (the listener is bound to 127.0.0.1; this is a second guard).
      if (local !== undefined || closing || socket.remoteAddress !== "127.0.0.1") {
        socket.destroy();
        return;
      }
      local = socket;
      stopListening();
      socket.setNoDelay(true);
      track(socket, () => upstream);
      pending = true;
      void (async () => {
        let stream: Duplex;
        try {
          stream = await options.connectUpstream();
        } catch {
          pending = false;
          socket.destroy();
          check();
          return;
        }
        // However late it arrives (the local side may be long gone), the stream is this forwarder's to close.
        upstream = stream;
        pending = false;
        track(stream, () => local);
        if (closing || socket.destroyed || stream.destroyed) {
          socket.destroy();
          stream.destroy();
          check();
          return;
        }
        socket.pipe(stream);
        stream.pipe(socket);
      })();
    });
    server.once("error", (error) => reject(error));
    server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => {
      const address = server.address();
      if (address === null || typeof address === "string" || address.address !== "127.0.0.1") {
        server.close();
        reject(new Error("the forwarder is not listening on 127.0.0.1"));
        return;
      }
      resolve({ port: address.port, closed, close });
    });
  });
}
