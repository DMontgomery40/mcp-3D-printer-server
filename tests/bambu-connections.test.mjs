import { test } from "node:test";
import { EventEmitter } from "node:events";
import assert from "node:assert/strict";
import { BambuImplementation, StringSequenceBambuClient as Client } from "../dist/printers/bambu.js";

function fixture(t) {
  const impl = new BambuImplementation();
  const opened = [], closed = [];
  t.mock.method(Client.prototype, "connect", async function () {
    opened.push(this);
    this.emit("client:connect");
  });
  t.mock.method(Client.prototype, "disconnect", async function () { closed.push(this); });
  t.after(() => impl.disconnectAll());
  const connect = (token = "test") => impl.getPrinter("127.0.0.1", "01PTEST", token);
  return { impl, connect, opened, closed };
}

test("only identical connection requests share a Bambu session, including during startup", async t => {
  const { connect, opened } = fixture(t);
  const [first, second] = await Promise.all([connect(), connect()]);
  assert.equal(first, second);
  assert.equal(opened.length, 1);
  const other = await connect("changed");
  assert.notEqual(other, first);
  assert.equal(await connect("changed"), other);
});

test("late MQTT reports, disconnects and reconnects cannot affect a replacement session", async t => {
  const { impl, connect, opened } = fixture(t);
  const updates = [];
  impl.printerStore.onReport = (_host, _serial, report) => updates.push(report.gcode_state);
  const old = await connect();
  old.emit("client:error", new Error("connection lost"));
  const current = await connect();
  assert.notEqual(current, old);
  const report = { gcode_state: "RUNNING" };
  current.emit("printer:dataUpdate", report, report);
  old.emit("printer:dataUpdate", { gcode_state: "FINISH" }, { gcode_state: "FINISH" });
  old.emit("rawMessage", "device/01PTEST/report", Buffer.from('{"print":{"gcode_state":"FAILED"}}'));
  old.emit("client:disconnect", true);
  assert.equal(await connect(), current);
  old.emit("client:connect");
  assert.equal(await connect(), current);
  assert.equal(opened.length, 2);
  assert.deepEqual(updates, ["RUNNING"]);
});

test("shutdown releases in-flight callers and a late handshake cannot revive their connection", async t => {
  const { impl, connect } = fixture(t);
  let finish;
  const entered = new Promise(resolve => {
    t.mock.method(Client.prototype, "connect", function () {
      resolve();
      return new Promise(done => { finish = () => { this.emit("client:connect"); done(); }; });
    });
  });
  const both = Promise.allSettled([connect(), connect()]);
  await entered;
  await impl.disconnectAll();
  finish();
  for (const result of await both) {
    assert.equal(result.status, "rejected");
    assert.doesNotMatch(String(result.reason), /01PTEST|127\.0\.0\.1|test/);
  }
  assert.equal(impl.printerStore.printers.size, 0);
});

test("status refreshes publish a request without accumulating ACK listeners", async t => {
  const { impl, connect } = fixture(t);
  const printer = await connect();
  printer.data.gcode_state = "IDLE";
  const before = printer.listenerCount("rawMessage");
  const frames = [];
  t.mock.method(printer, "publish", async frame => {
    frames.push(frame);
    queueMicrotask(() => {
      const print = { command: "push_status", sequence_id: frame.pushing.sequence_id, gcode_state: "IDLE" };
      printer.emit("rawMessage", "device/01PTEST/report", Buffer.from(JSON.stringify({ print })));
      printer.emit("printer:dataUpdate", printer.data, print);
    });
  });
  for (let i = 0; i < 3; i++) await impl.getStatus("127.0.0.1", "", "01PTEST:test");
  assert.equal(frames.length, 3);
  assert.equal(printer.listenerCount("rawMessage"), before);
});

test("a socket close alone retires the session even when MQTT never sends a disconnect packet", async t => {
  const { connect, closed } = fixture(t);
  t.mock.method(Client.prototype, "connect", async function () { this.mqttClient = new EventEmitter(); });
  const first = await connect();
  first.mqttClient.emit("close");
  assert.notEqual(await connect(), first);
  assert.deepEqual(closed, [first]);
});

test("a stuck handshake has a deadline and cannot keep the next request waiting", async t => {
  const { connect, closed } = fixture(t);
  let expire, began;
  const starting = new Promise(resolve => { began = resolve; });
  const setTimer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => {
    if (!expire && ms === 8_000) { expire = callback; return undefined; }
    return setTimer(callback, ms, ...args);
  });
  let count = 0;
  t.mock.method(Client.prototype, "connect", async function () {
    if (count++ === 0) {
      this.mqttClient = new EventEmitter();
      began();
      await new Promise(() => {});
    }
  });
  const opened = connect();
  await starting;
  expire();
  await assert.rejects(opened, /timed out/);
  assert.equal(closed.length, 1);
  assert.ok(await connect());
});

test("immediate shutdown before connect starts doesn't wait for a nonexistent socket", async t => {
  const { connect, impl, opened, closed } = fixture(t);
  const result = assert.rejects(connect(), /closed/);
  await impl.disconnectAll();
  await result;
  assert.deepEqual(opened, []);
  assert.deepEqual(closed, []);
});

test("Counterpart polls reuse a Bambu push report with its real timestamp and refresh a quiet printer only once", async t => {
  const { CounterpartService } = await import("../dist/counterpart/service.js");
  const { impl, connect } = fixture(t);
  const printer = await connect();
  const target = { type: "bambu", host: "127.0.0.1", port: "8883", apiKey: "01PTEST:test" };
  const service = new CounterpartService(() => impl, {}, { name: "test", version: "0" });
  const requests = [];
  t.mock.method(printer, "publish", async frame => { requests.push(frame); });
  impl.flightRecords.sample = async () => {};
  const received = Date.parse("2026-11-13T12:00:00Z");
  let now = received;
  t.mock.method(Date, "now", () => now);
  Object.assign(printer.data, { gcode_state: "RUNNING", mc_percent: 12, subtask_name: "part" });
  printer.emit("printer:dataUpdate", printer.data, { command: "push_status", gcode_state: "RUNNING", mc_percent: 12 });
  now += 25_000;
  printer.emit("printer:dataUpdate", printer.data, { modules: [] });
  const progress = await service.printProgress(target);
  assert.equal(progress.observedAt, new Date(received).toISOString());
  assert.equal(progress.job.progress, 12);
  assert.equal(requests.length, 0);
  now += 310_000;
  // A direct refresh that a progress request joins also owns the cooldown.
  const [, stale] = await Promise.all([
    impl.getStatus(target.host, target.port, target.apiKey), service.printProgress(target),
  ]);
  const again = await service.printProgress(target);
  assert.equal(stale.observedAt, progress.observedAt);
  assert.equal(again.observedAt, progress.observedAt);
  assert.equal(requests.length, 1);
});

test("an interrupted status request cannot return a retired client's cached job as connected", async t => {
  const { impl, connect } = fixture(t);
  const printer = await connect();
  printer.data.gcode_state = "RUNNING";
  t.mock.method(printer, "publish", async () => { printer.emit("client:disconnect", false); });
  const result = await impl.getStatus("127.0.0.1", "8883", "01PTEST:test");
  assert.equal(result.connected, false);
  assert.equal(result.raw, undefined);
  assert.notEqual(await connect(), printer);
});

// Use the dependency's actual report parser, faking only the MQTT transport.
async function subscribeFixture(t) {
  const { impl, connect, closed } = fixture(t);
  let subscribed;
  const waiting = new Promise(resolve => { subscribed = resolve; });
  t.mock.method(Client.prototype, "connect", async function () {
    this.mqttClient = Object.assign(new EventEmitter(), {
      subscribe: (topic, ack) => subscribed({ client: this, topic, ack }),
    });
    this.publish = async () => {};
    await this.onConnect();
  });
  const opening = connect();
  const { client, topic, ack } = await waiting;
  return { impl, opening, client, topic, ack, closed };
}

test("wait for SUBACK and retire a refused report subscription", async t => {
  const { impl, opening, client, topic, ack, closed } = await subscribeFixture(t);
  assert.equal(topic, "device/01PTEST/report");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(impl.printerStore.printers.size, 0);
  ack(null, [{ topic, qos: 128 }]);
  await assert.rejects(opening, /subscription/i);
  assert.deepEqual(closed, [client]);
});

test("one accepted subscription delivers each report once and isolates malformed frames", async t => {
  const { impl, opening, client, topic, ack } = await subscribeFixture(t);
  const seen = [];
  impl.printerStore.onReport = (_host, _serial, status) => seen.push(status.mc_percent);
  ack(null, [{ topic, qos: 0 }]);
  await opening;
  const push = Buffer.from(JSON.stringify({ print: { command: "push_status", gcode_state: "IDLE", mc_percent: 22 } }));
  client.emit("rawMessage", "device/other/report", push);
  client.emit("rawMessage", topic, Buffer.from("{"));
  client.emit("rawMessage", topic, push);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(client.data.mc_percent, 22);
  assert.deepEqual(seen, [22]);
});

test("a silent socket close fails an in-flight fresh status read and releases its listeners", async t => {
  const { readFreshPrinterStatus } = await import("../dist/safety/printer-state.js");
  const { connect } = fixture(t);
  t.mock.method(Client.prototype, "connect", async function () { this.mqttClient = new EventEmitter(); });
  const printer = await connect();
  t.mock.method(printer, "publish", async () => {});
  const before = printer.listenerCount("rawMessage");
  const result = readFreshPrinterStatus(printer, "01PTEST", 300);
  printer.mqttClient.emit("close");
  await assert.rejects(result, /disconnected/i);
  assert.equal(printer.listenerCount("rawMessage"), before);
  assert.notEqual(await connect(), printer);
});

for (const stream of [true, false])
test("simultaneous " + (stream ? "progress" : "direct") + " reads wait for one refreshed layer", async t => {
  const { impl, connect } = fixture(t);
  const printer = await connect();
  const old = Date.now() - 310_000;
  Object.assign(printer.data, { gcode_state: "RUNNING", layer_num: 4 });
  const now = t.mock.method(Date, "now", () => old);
  printer.emit("printer:dataUpdate", printer.data, printer.data);
  now.mock.restore();
  let requests = 0;
  t.mock.method(printer, "publish", async () => {
    requests++;
    printer.emit("printer:dataUpdate", printer.data, { command: "pause", result: "success", sequence_id: "42" });
    setImmediate(() => {
      printer.data.layer_num = 9;
      printer.emit("printer:dataUpdate", printer.data, { command: "push_status", layer_num: 9 });
    });
  });
  const read = () => impl.getStatus("127.0.0.1", "8883", "01PTEST:test", stream);
  const [result, concurrent] = await Promise.all([read(), read()]);
  assert.equal(result.print.currentLayer, 9);
  assert.equal(concurrent.print.currentLayer, 9);
  assert.equal(requests, 1);
  assert.ok(Date.parse(result.observedAt) > old);
});

test("progress resolves the selected printer rather than the default model for hidden notices", async t => {
  const { CounterpartService } = await import("../dist/counterpart/service.js");
  const { impl } = fixture(t);
  const target = { type: "bambu", host: "127.0.0.1", port: "8883", apiKey: "20PTEST:test" };
  const service = new CounterpartService(() => impl, {}, { name: "test", version: "0" });
  impl.flightRecords.sample = async () => {};
  const raw = { gcode_state: "IDLE", hms: [{ attr: 0x05000600, code: 0x00020070 }] };
  impl.getStatus = async () => ({ connected: true, raw });
  const previous = process.env.BAMBU_MODEL;
  t.after(() => { if (previous === undefined) delete process.env.BAMBU_MODEL; else process.env.BAMBU_MODEL = previous; });
  process.env.BAMBU_MODEL = "p1s";
  assert.equal((await service.printProgress(target)).problems[0].severity, "info");
  raw.model = "P1S";
  assert.equal((await service.printProgress(target)).problems[0].severity, "error");
});

test("shutdown does not call disconnect on a handshake that never allocated a socket", async t => {
  const { connect, impl, closed } = fixture(t);
  let started;
  const entering = new Promise(resolve => { started = resolve; });
  t.mock.method(Client.prototype, "connect", () => { started(); return new Promise(() => {}); });
  const opening = assert.rejects(connect(), /closed/);
  await entering;
  await impl.disconnectAll();
  await opening;
  assert.deepEqual(closed, []);
});

test("a blank state in a sparse hello does not finish a status read", async t => {
  const {impl, connect} = fixture(t);
  const printer = await connect();
  t.mock.method(printer, "publish", async () => {
    printer.data.gcode_state = "";
    printer.emit("printer:dataUpdate", printer.data, { command: "push_status", gcode_state: "" });
    setImmediate(() => {
      printer.data.gcode_state = "RUNNING";
      printer.emit("printer:dataUpdate", printer.data, { command: "push_status", gcode_state: "RUNNING" });
    });
  });
  const result = await impl.getStatus("127.0.0.1", "8883", "01PTEST:test");
  assert.equal(result.status, "RUNNING");
});
