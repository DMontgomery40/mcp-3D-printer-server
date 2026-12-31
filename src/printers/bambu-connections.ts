import { createHash } from "node:crypto";
import { PushAllCommand, type BambuClient } from "bambu-node";

/** A changed LAN code must authenticate separately. Never put the code in a log or a connection error. */
export function getPrinterKey(host: string, serial: string, token: string): string {
  return createHash("sha256").update(JSON.stringify([host, serial, token])).digest("hex");
}

// Covers the MQTT handshake *and* subscription setup. The transport's own
// timeout stops at CONNACK, before a printer has a usable report stream.
export const CONNECT_TIMEOUT_MS = 8_000;

/** Version replies and command acknowledgements are not telemetry. */
export function isStatusUpdate(change: Record<string, unknown>): boolean {
  if (change.command !== undefined && change.command !== "push_status") return false;
  return Object.keys(change).some(key => !["model", "modules", "command", "sequence_id", "result"].includes(key));
}

/** A queued publish can outlive a lost socket. Bound only this read, never retry a printer command. */
export async function requestStatusUpdate(printer: BambuClient): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      new PushAllCommand().invoke(printer),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Printer status request timed out.")), 2_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const TRACKING_ERRORS = new Set([
  "Printer model not supported!",
  "OTA module version data not found, unable to determine printer model!",
  "Edge case detected while updating printer status!",
]);

// bambu-node 3.22.21's private subscribe resolves before SUBACK and lets its
// async parser reject outside the caller. Keep this adapter next to the other
// MQTT access so that one bad packet cannot terminate unrelated MCP sessions.
type ReportTransport = {
  mqttClient: {
    subscribe(topic: string, cb: (error: Error | null, grants?: { topic: string; qos: number }[]) => void): void;
  };
  onMessage(message: string, topic: string): Promise<void>;
};

export async function subscribePrinterReports(client: BambuClient): Promise<void> {
  const transport = client as unknown as ReportTransport;
  const topic = "device/" + client.config.serialNumber + "/report";
  client.on("rawMessage", (source, payload) => {
    if (source !== topic) return;
    void transport.onMessage(payload.toString(), topic).catch(error => {
      if (error instanceof SyntaxError) return; // Truncated JSON has no usable status.
      if (error instanceof Error && TRACKING_ERRORS.has(error.message) && /[\\/]bambu-node[\\/]/.test(error.stack ?? "")) {
        console.error("[bambu-node] Ignored internal status-tracking error: " + error.message);
        return;
      }
      // Fail this connection on an unexpected parser error. Never log the payload.
      client.emit("client:error", new Error("Could not read the printer report."));
    });
  });
  await new Promise<void>((resolve, reject) => {
    transport.mqttClient.subscribe(topic, (error, grants) => {
      const grant = grants?.find(granted => granted.topic === topic);
      if (error || !grant || ![0, 1, 2].includes(grant.qos)) {
        reject(new Error("Printer report subscription refused. Check the printer serial and LAN access."));
      } else resolve();
    });
  });
}

interface Connection {
  ready: Promise<BambuClient>;
  retire: (reason?: Error, disconnect?: boolean) => Promise<void>;
}

/**
 * One MQTT connection attempt per set of credentials. On link loss retire the
 * socket and its reports together. Only the next caller may open a new socket.
 * A previous client's delayed close, report or connect must not affect it.
 */
export abstract class BambuConnections {
  protected readonly printers = new Map<string, BambuClient>();
  private readonly connections = new Map<string, Connection>();
  private readonly retired = new WeakSet<BambuClient>();

  /** An in-flight poll must not give a retired socket's cached data to a new session. */
  assertCurrent(client: BambuClient): void {
    if (this.retired.has(client)) throw new Error("Printer connection closed during status read.");
  }

  protected abstract clearReports(key: string): void;

  protected connectOnce(key: string, create: () => BambuClient,
    observe: (client: BambuClient, current: () => boolean) => void): Promise<BambuClient> {
    const connected = this.printers.get(key);
    if (connected) return Promise.resolve(connected);
    const existing = this.connections.get(key);
    if (existing) return existing.ready;

    const client = create();
    let active = true;
    const transport = client as unknown as { mqttClient?: NodeJS.EventEmitter };
    let rejectClosed!: (error: Error) => void;
    const closed = new Promise<never>((_, reject) => { rejectClosed = reject; });
    const retire = async (error = new Error("Printer connection closed."), disconnect = true) => {
      if (!active) return;
      active = false;
      this.retired.add(client);
      this.connections.delete(key);
      this.printers.delete(key);
      this.clearReports(key);
      rejectClosed(error);
      // bambu-node awaits mqttClient?.end(..., resolve) forever with no socket.
      if (disconnect && transport.mqttClient) {
        try { await client.disconnect(true); } catch { /* the connection is already retired */ }
      }
    };
    client.on("client:error", error => { void retire(error); });
    client.on("client:disconnect", () => { void retire(); });
    observe(client, () => active);

    // Register before connecting, even if connect() emits an error synchronously.
    const open = async () => {
      if (!active) throw new Error("Printer connection closed.");
      const handshake = client.connect();
      // With automatic reconnect disabled MQTT.js can close without emitting
      // "offline" or receiving a DISCONNECT packet (e.g. Wi-Fi goes away).
      transport.mqttClient?.once("close", () => {
        // A socket can disappear without an MQTT DISCONNECT. Notify in-flight
        // fresh reads as well as retiring the cached client and its reports.
        if (active) client.emit("client:disconnect", false);
      });
      await handshake;
      if (!active) throw new Error("Printer connection closed.");
      this.printers.set(key, client);
      return client;
    };
    const deadline = setTimeout(() => {
      void retire(new Error("Printer connection timed out. Check the printer and the local network."));
    }, CONNECT_TIMEOUT_MS);
    const ready = Promise.race([closed, Promise.resolve().then(open)]).catch(error => {
      void retire();
      throw error;
    }).finally(() => clearTimeout(deadline));
    this.connections.set(key, { ready, retire });
    return ready;
  }

  /** An emergency command owns its own forced disconnect. */
  forgetPrinter(client: BambuClient): void {
    for (const [key, cached] of this.printers) {
      if (cached !== client) continue;
      const connection = this.connections.get(key);
      if (connection) void connection.retire(undefined, false);
      else { this.printers.delete(key); this.clearReports(key); }
    }
  }

  async disconnectPrinter(host: string, serial: string, token: string): Promise<void> {
    const key = getPrinterKey(host, serial, token);
    const connection = this.connections.get(key);
    if (connection) await connection.retire();
    else { this.printers.delete(key); this.clearReports(key); }
  }

  async disconnectAll(): Promise<void> {
    await Promise.all([...this.connections.values()].map(connection => connection.retire()));
  }
}
