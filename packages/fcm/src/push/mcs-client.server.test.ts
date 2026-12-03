/**
 * The connection client against a local mock MCS server: real TCP sockets
 * (plain `net`, no TLS) through the client's connect seam, with a fake
 * check-in. Real sockets do not mix with fake timers, so the client's timing
 * values are shortened through its options and the test waits on outcomes
 * with `vi.waitFor`, never fixed sleeps.
 *
 * Not covered: the TLS layer itself (Node's own code) and whether Google
 * accepts the client; both are left to the live check.
 */

import { createServer, connect as netConnect, type Server, type Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CHECKIN_RESPONSES } from "./fixtures/checkin.js";
import {
  concatBytes,
  dataMessage,
  heartbeatAck,
  heartbeatPing,
  loginResponse,
  SERVER_VERSION_BYTE,
} from "./fixtures/server-frames.js";
import { createFramer, type Frame } from "./framer.js";
import type { HttpsResponse } from "./http.js";
import { McsClient, type McsPort } from "./mcs-client.js";
import { decodeHeartbeatAck, McsTag } from "./messages.js";
import type { McsStatus, RawPush } from "./types.js";

const WAIT = { timeout: 10_000, interval: 10 };

/** One client connection as the mock server sees it. */
interface ServerConnection {
  socket: Socket;
  /** Every frame the client sent, the login first. */
  frames: Frame[];
  closed: boolean;
}

/** A scripted MCS server: answers every login, and answers pings while told to. */
class MockMcsServer {
  readonly connections: ServerConnection[] = [];
  answerPings = true;

  private constructor(readonly server: Server) {
    server.on("connection", (socket) => {
      const connection: ServerConnection = { socket, frames: [], closed: false };
      this.connections.push(connection);
      const framer = createFramer();
      socket.on("data", (chunk) => {
        for (const frame of framer.push(chunk)) {
          connection.frames.push(frame);
          if (frame.tag === McsTag.LoginRequest) {
            socket.write(concatBytes([SERVER_VERSION_BYTE, loginResponse()]));
          } else if (frame.tag === McsTag.HeartbeatPing && this.answerPings) {
            socket.write(heartbeatAck());
          }
        }
      });
      socket.on("error", () => {});
      socket.on("close", () => (connection.closed = true));
    });
  }

  static async start(): Promise<MockMcsServer> {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return new MockMcsServer(server);
  }

  get port(): number {
    return (this.server.address() as { port: number }).port;
  }

  latest(): ServerConnection {
    const connection = this.connections.at(-1);
    if (!connection) throw new Error("no connection yet");
    return connection;
  }

  async stop(): Promise<void> {
    for (const c of this.connections) c.socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

/** A local port with nothing listening on it, so a connect there is refused. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function okCheckin(): HttpsResponse {
  return {
    status: 200,
    headers: {},
    body: new Uint8Array(Buffer.from(CHECKIN_RESPONSES.ordinary.hex, "hex")),
  };
}

let server: MockMcsServer;
let client: McsClient | undefined;

beforeEach(async () => {
  server = await MockMcsServer.start();
});

afterEach(async () => {
  client?.destroy();
  client = undefined;
  await server.stop();
});

describe("McsClient against a mock MCS server", () => {
  it("logs in, receives a push, answers pings, and recovers from silence, a drop and a refused 5228", async () => {
    const refused = await closedPort();
    let refuse5228 = false;
    const dialled: McsPort[] = [];
    const pushes: RawPush[] = [];
    const statuses: McsStatus[] = [];
    let checkins = 0;

    client = new McsClient({
      credentials: { androidId: "4123456789012345678", securityToken: "1234567890123456789" },
      persistentIds: [],
      onPush: (push) => pushes.push(push),
      onStatus: (status) => statuses.push(status),
      httpsRequest: async () => {
        checkins++;
        return okCheckin();
      },
      // The test maps Google's ports onto local ones.
      connect: ({ port }) => {
        dialled.push(port);
        const target = port === 5228 && refuse5228 ? refused : server.port;
        return netConnect({ host: "127.0.0.1", port: target });
      },
      timing: {
        primaryConnectTimeoutMs: 2_000,
        // Long enough that the scripted frames below never race our own ping.
        heartbeatIntervalMs: 2_000,
        heartbeatAckTimeoutMs: 300,
        // Every drop here is a healthy connection's: reconnect at once.
        stableLoginMs: 0,
      },
    });
    const connected = (port: number): boolean => {
      const last = statuses.at(-1);
      return last?.state === "connected" && last.port === port;
    };

    // Login.
    client.start();
    await vi.waitFor(() => expect(connected(5228)).toBe(true), WAIT);
    const first = server.latest();
    expect(first.frames[0]?.tag).toBe(McsTag.LoginRequest);
    expect(checkins).toBe(1);

    // A push split into awkward chunks arrives whole, once.
    const push = dataMessage({
      persistentId: "0:1764000000000001%0000000000000000",
      appData: [["body", JSON.stringify({ type: "server", note: "y".repeat(200) })]],
    });
    for (let i = 0; i < push.length; i += 5) {
      first.socket.write(push.subarray(i, i + 5));
      await new Promise((resolve) => setImmediate(resolve));
    }
    await vi.waitFor(() => expect(pushes).toHaveLength(1), WAIT);
    expect(pushes[0]?.persistentId).toBe("0:1764000000000001%0000000000000000");
    expect(pushes[0]?.notification).toEqual({
      data: { body: JSON.stringify({ type: "server", note: "y".repeat(200) }) },
    });

    // Google's ping gets an ack carrying the frame count: login response,
    // push, ping.
    first.socket.write(heartbeatPing());
    await vi.waitFor(
      () => expect(first.frames.some((f) => f.tag === McsTag.HeartbeatAck)).toBe(true),
      WAIT,
    );
    const ack = first.frames.find((f) => f.tag === McsTag.HeartbeatAck)!;
    expect(decodeHeartbeatAck(ack.payload).lastStreamIdReceived).toBe(3);
    expect(pushes).toHaveLength(1);

    // Silence after our ping: the client gives up on the connection after the
    // ack timeout and logs in again on a new one.
    server.answerPings = false;
    await vi.waitFor(() => expect(server.connections).toHaveLength(2), WAIT);
    expect(first.frames.some((f) => f.tag === McsTag.HeartbeatPing)).toBe(true);
    server.answerPings = true;
    await vi.waitFor(() => expect(first.closed).toBe(true), WAIT);
    await vi.waitFor(() => {
      expect(server.latest().frames[0]?.tag).toBe(McsTag.LoginRequest);
      expect(connected(5228)).toBe(true);
    }, WAIT);

    // A dropped socket: the client redials and logs in again.
    server.latest().socket.destroy();
    await vi.waitFor(() => {
      expect(server.connections).toHaveLength(3);
      expect(server.latest().frames[0]?.tag).toBe(McsTag.LoginRequest);
      expect(connected(5228)).toBe(true);
    }, WAIT);

    // 5228 refused: the attempt falls back to 443.
    refuse5228 = true;
    const dialledBefore = dialled.length;
    server.latest().socket.destroy();
    await vi.waitFor(() => expect(connected(443)).toBe(true), WAIT);
    expect(dialled.slice(dialledBefore)).toEqual([5228, 443]);
    expect(server.connections).toHaveLength(4);
    expect(statuses.at(-1)).toMatchObject({ consecutiveFailures: 0, consecutiveRejections: 0 });
    expect(pushes).toHaveLength(1);
  }, 30_000);
});
