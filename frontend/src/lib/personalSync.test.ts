import assert from "node:assert/strict";
import test from "node:test";
import { PersonalSyncClient, personalStorageKey, applyPersonalOperations, type PersonalHistoryEntry, type PersonalOperation, type PersonalSnapshot } from "./personalSync";

let deviceSerial = 0;

class MemoryStorage {
  values = new Map<string, string>();
  failWrites = false;
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) {
    if (this.failWrites) throw new Error("quota exceeded");
    this.values.set(key, value);
  }
}

const entry = (path: string, at = 100, currentTime = 20): PersonalHistoryEntry => ({ path, title: path, currentTime, duration: 100, lastWatchedAt: at });
const snapshot = (history: PersonalHistoryEntry[] = [], watchLater: string[] = [], revision = 1, historyClearedAt = 0): PersonalSnapshot => ({ history, watchLater, revision, historyClearedAt });
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function makeClient(accountId: string, storage: MemoryStorage, personal: (init: RequestInit) => Promise<Response> | Response, options: { online?: () => boolean; isCurrent?: () => boolean; identity?: () => string } = {}) {
  let serial = 0;
  const deviceID = ++deviceSerial;
  return new PersonalSyncClient({
    accountId, storage, online: options.online ?? (() => true), isCurrent: options.isCurrent,
    now: () => 1000 + serial,
    createID: () => `${accountId}-${deviceID}-${++serial}`,
    fetch: async (input, init: RequestInit = {}) => {
      if (input === "/api/auth/me") return json({ user: { id: options.identity?.() ?? accountId } });
      assert.equal(input, "/api/personal");
      assert.equal(new Headers(init.headers).get("X-EVD-Account-ID"), accountId);
      return personal(init);
    },
  });
}

test("offline edits survive reload and a lost POST response retries the same operation IDs", async () => {
  const storage = new MemoryStorage();
  const offline = makeClient("a", storage, () => { throw new Error("must stay offline"); }, { online: () => false });
  offline.start();
  offline.progress(entry("film-a", 1000, 35));
  offline.toggleLater("film-b");
  assert.equal(offline.getSnapshot().sync.state, "offline");
  assert.equal(offline.getSnapshot().history[0].currentTime, 35);
  offline.stop();

  let first: PersonalOperation[] = [];
  const interrupted = makeClient("a", storage, init => {
    first = JSON.parse(String(init.body)).operations;
    // The server may already have committed this batch before the connection dies.
    throw new Error("connection lost");
  });
  interrupted.start();
  await interrupted.sync();
  assert.equal(interrupted.getSnapshot().sync.state, "error");
  assert.equal(interrupted.getSnapshot().history[0].currentTime, 35);
  interrupted.stop();

  const reloaded = makeClient("a", storage, init => {
    assert.deepEqual(JSON.parse(String(init.body)).operations, first);
    return json(snapshot([entry("film-a", 1000, 35)], ["film-b"], 2));
  });
  reloaded.start();
  await reloaded.sync();
  assert.equal(reloaded.getSnapshot().sync.state, "synced");
  assert.deepEqual(reloaded.getSnapshot().watchLater, ["film-b"]);
  assert.deepEqual(JSON.parse(storage.getItem(personalStorageKey("a"))!).pending, []);
  reloaded.stop();
});

test("bootstrap imports local history once without replacing another device's paths or removed later items", async () => {
  const storage = new MemoryStorage();
  storage.setItem(personalStorageKey("a"), JSON.stringify({ history: [entry("local")], watchLater: ["previously-removed"] }));
  let submits = 0;
  let remote = snapshot([entry("other-device", 200), entry("local")], ["remote-later"], 4);
  const first = makeClient("a", storage, init => {
    if (init.method === "POST") {
      submits++;
      const operations: PersonalOperation[] = JSON.parse(String(init.body)).operations;
      assert.equal(operations.length, 1);
      assert.equal(operations[0].type, "merge");
      assert.deepEqual(operations[0].history?.map(item => item.path), ["local"]);
    }
    return json(remote);
  });
  first.start();
  assert.deepEqual(first.getSnapshot().history.map(item => item.path), ["local"]);
  await first.sync();
  assert.deepEqual(first.getSnapshot().history.map(item => item.path), ["other-device", "local"]);
  assert.deepEqual(first.getSnapshot().watchLater, ["remote-later"]);
  remote = snapshot([entry("third-device", 300), ...remote.history], ["remote-later"], 5);
  await first.sync();
  assert.deepEqual(first.getSnapshot().history.map(item => item.path), ["third-device", "other-device", "local"]);
  assert.equal(submits, 1);
  first.stop();

  const reloaded = makeClient("a", storage, init => { assert.notEqual(init.method, "POST"); return json(remote); });
  reloaded.start();
  await reloaded.sync();
  assert.equal(reloaded.getSnapshot().history.length, 3);
  reloaded.stop();
});

test("a stale pull cannot resurrect a pending history clear or later removal", async () => {
  const storage = new MemoryStorage();
  const pullStarted = deferred<void>();
  const stalePull = deferred<Response>();
  const postStarted = deferred<PersonalOperation[]>();
  const postReply = deferred<Response>();
  let requests = 0;
  const client = makeClient("a", storage, init => {
    requests++;
    if (requests === 1) return json(snapshot([entry("old")], ["remove-me", "keep-me"]));
    if (!init.method) { pullStarted.resolve(); return stalePull.promise; }
    postStarted.resolve(JSON.parse(String(init.body)).operations);
    return postReply.promise;
  });
  client.start();
  await client.sync();
  const syncing = client.sync();
  await pullStarted.promise;
  client.clearHistory();
  client.toggleLater("remove-me");
  assert.deepEqual(client.getSnapshot().history, []);
  assert.deepEqual(client.getSnapshot().watchLater, ["keep-me"]);
  stalePull.resolve(json(snapshot([entry("old"), entry("also-old", 200)], ["remove-me", "keep-me"], 2)));
  const operations = await postStarted.promise;
  assert.deepEqual(operations.map(operation => operation.type), ["clear_history", "later"]);
  assert.deepEqual(client.getSnapshot().history, []);
  assert.deepEqual(client.getSnapshot().watchLater, ["keep-me"]);
  postReply.resolve(json(snapshot([], ["keep-me"], 3, operations[0].at)));
  await syncing;
  assert.deepEqual(client.getSnapshot().history, []);
  assert.deepEqual(client.getSnapshot().watchLater, ["keep-me"]);
  assert.equal(client.getSnapshot().sync.state, "synced");
  client.stop();
});

test("edits made during POST stay visible and are sent after its immutable batch", async () => {
  const storage = new MemoryStorage();
  const firstStarted = deferred<PersonalOperation[]>();
  const firstReply = deferred<Response>();
  const secondStarted = deferred<PersonalOperation[]>();
  const secondReply = deferred<Response>();
  let posts = 0;
  const client = makeClient("a", storage, init => {
    assert.equal(init.method, "POST");
    const operations: PersonalOperation[] = JSON.parse(String(init.body)).operations;
    if (++posts === 1) { firstStarted.resolve(operations); return firstReply.promise; }
    secondStarted.resolve(operations);
    return secondReply.promise;
  });
  client.start();
  client.progress(entry("playing", 1000, 10));
  const syncing = client.sync();
  const initial = await firstStarted.promise;
  client.progress(entry("playing", 1100, 40));
  client.progress(entry("new-local", 1200, 15));
  firstReply.resolve(json(snapshot([entry("remote", 900), entry("playing", 1000, 10)], [], 2)));
  const next = await secondStarted.promise;
  assert.equal(initial[0].entry?.currentTime, 10);
  assert.ok(next.every(operation => operation.id !== initial[0].id));
  assert.equal(client.getSnapshot().history.find(item => item.path === "playing")?.currentTime, 40);
  assert.ok(client.getSnapshot().history.some(item => item.path === "remote"));
  assert.ok(client.getSnapshot().history.some(item => item.path === "new-local"));
  secondReply.resolve(json(snapshot([entry("new-local", 1200, 15), entry("playing", 1100, 40), entry("remote", 900)], [], 3)));
  await syncing;
  assert.equal(client.getSnapshot().history.length, 3);
  assert.equal(client.getSnapshot().sync.state, "synced");
  client.stop();
});

test("account changes abort in-flight work and never replay the old account queue", async () => {
  const storage = new MemoryStorage();
  const started = deferred<AbortSignal>();
  const reply = deferred<Response>();
  let account = "guest_one";
  const old = makeClient("guest_one", storage, init => { started.resolve(init.signal!); return reply.promise; }, { isCurrent: () => account === "guest_one" });
  old.start();
  old.progress(entry("private-one", 1000));
  const syncing = old.sync();
  const signal = await started.promise;
  account = "guest_two";
  old.stop();
  assert.equal(signal.aborted, true);
  old.progress(entry("must-not-queue", 1200));
  const next = makeClient("guest_two", storage, init => {
    assert.notEqual(init.method, "POST");
    return json(snapshot([entry("private-two")]));
  });
  next.start();
  await next.sync();
  reply.resolve(json(snapshot([entry("late-private-one")], [], 9)));
  await syncing;
  assert.deepEqual(next.getSnapshot().history.map(item => item.path), ["private-two"]);
  const pending: PersonalOperation[] = JSON.parse(storage.getItem(personalStorageKey("guest_one"))!).pending;
  assert.deepEqual(pending.map(operation => operation.entry?.path), ["private-one"]);
  next.stop();
});

test("cookie identity changes and server account-precondition rejection retain the local queue", async () => {
  const storage = new MemoryStorage();
  let identity = "a";
  let requests = 0;
  const client = makeClient("a", storage, () => { requests++; return json({ error: "wrong account" }, 403); }, { identity: () => identity });
  client.start();
  client.toggleLater("private");
  identity = "b";
  await client.sync();
  assert.equal(requests, 0);
  assert.equal(client.getSnapshot().sync.state, "error");
  identity = "a";
  await client.sync();
  assert.equal(requests, 1);
  assert.equal(client.getSnapshot().sync.state, "error");
  assert.deepEqual(client.getSnapshot().watchLater, ["private"]);
  assert.equal(JSON.parse(storage.getItem(personalStorageKey("a"))!).pending.length, 1);
  client.stop();
});

test("ordinary progress preserves explicit watched state; unmark and actual completion remain distinct", () => {
  const storage = new MemoryStorage();
  storage.setItem(personalStorageKey("a"), JSON.stringify({ version: 2, accountId: "a", snapshot: snapshot([{ ...entry("film"), completed: true }]), pending: [] }));
  const client = makeClient("a", storage, () => { throw new Error("offline"); }, { online: () => false });
  client.start();
  client.progress({ ...entry("film", 1000, 5), completed: false });
  assert.equal(client.getSnapshot().history[0].completed, true);
  client.watched({ path: "film", name: "Film" }, false);
  client.progress(entry("film", 1100, 30));
  assert.equal(client.getSnapshot().history[0].completed, false);
  client.progress(entry("film", 1200, 100));
  assert.equal(client.getSnapshot().history[0].completed, true);
  client.stop();
});

test("legacy history migrates only to the first real account identity, not every guest", () => {
  const storage = new MemoryStorage();
  storage.setItem("evd_watch_history:edge-ui", JSON.stringify([entry("legacy")]));
  const first = makeClient("guest_one", storage, () => json(snapshot()), { online: () => false });
  first.start();
  assert.deepEqual(first.getSnapshot().history.map(item => item.path), ["legacy"]);
  first.stop();
  const other = makeClient("guest_two", storage, () => json(snapshot()), { online: () => false });
  other.start();
  assert.deepEqual(other.getSnapshot().history, []);
  assert.ok(storage.getItem("evd_watch_history:edge-ui"));
  other.stop();
});

test("storage failure keeps edits usable and never reports durable sync until storage recovers", async () => {
  const storage = new MemoryStorage();
  storage.failWrites = true;
  const client = makeClient("a", storage, () => json(snapshot([entry("in-memory", 1000)], [], 2)));
  client.start();
  client.progress(entry("in-memory", 1000));
  assert.equal(client.getSnapshot().history.length, 1);
  assert.equal(client.getSnapshot().sync.state, "error");
  await client.sync();
  assert.equal(client.getSnapshot().sync.state, "error");
  assert.equal(client.getSnapshot().history.length, 1);
  storage.failWrites = false;
  await client.sync();
  assert.equal(client.getSnapshot().sync.state, "synced");
  client.stop();
  const reload = makeClient("a", storage, () => json(snapshot()));
  assert.deepEqual(reload.getSnapshot().history.map(item => item.path), ["in-memory"]);
  reload.stop();
});

test("two origins merge independent paths and a subsequent pull exposes the other device's update", async () => {
  const browserA = new MemoryStorage();
  const browserB = new MemoryStorage();
  const aEntry = entry("from-a", 1000, 12);
  const bEntry = entry("from-b", 1100, 27);
  let remote = snapshot([], [], 0);
  const deviceA = makeClient("same-account", browserA, init => {
    if (init.method === "POST") {
      const operations: PersonalOperation[] = JSON.parse(String(init.body)).operations;
      assert.deepEqual(operations.map(operation => operation.entry?.path), ["from-a"]);
      remote = snapshot([aEntry], [], 1);
    }
    return json(remote);
  });
  const deviceB = makeClient("same-account", browserB, init => {
    if (init.method === "POST") {
      const operations: PersonalOperation[] = JSON.parse(String(init.body)).operations;
      assert.deepEqual(operations.map(operation => operation.entry?.path), ["from-b"]);
      assert.ok(operations.every(operation => operation.history === undefined));
      remote = snapshot([bEntry, aEntry], [], 2);
    }
    return json(remote);
  });
  deviceA.start();
  deviceB.start();
  deviceA.progress(aEntry);
  await deviceA.sync();
  deviceB.progress(bEntry);
  await deviceB.sync();
  assert.deepEqual(deviceB.getSnapshot().history.map(item => item.path), ["from-b", "from-a"]);
  await deviceA.sync();
  assert.deepEqual(deviceA.getSnapshot().history.map(item => item.path), ["from-b", "from-a"]);
  deviceA.stop();
  deviceB.stop();
});

test("an interrupted request cannot block immediate reconnect or overwrite its newer response", async () => {
  const storage = new MemoryStorage();
  const firstStarted = deferred<void>();
  const oldReply = deferred<Response>();
  let online = true;
  let requests = 0;
  const client = makeClient("a", storage, () => {
    if (++requests === 1) { firstStarted.resolve(); return oldReply.promise; }
    return json(snapshot([entry("after-reconnect", 1000)], [], 2));
  }, { online: () => online });
  client.start();
  const disconnected = client.sync();
  await firstStarted.promise;
  online = false;
  client.offline();
  online = true;
  await client.sync();
  assert.equal(client.getSnapshot().sync.state, "synced");
  oldReply.resolve(json(snapshot([entry("stale")], [], 1)));
  await disconnected;
  assert.deepEqual(client.getSnapshot().history.map(item => item.path), ["after-reconnect"]);
  client.stop();
});

test("an invalid server snapshot cannot acknowledge or erase local changes", async () => {
  const storage = new MemoryStorage();
  const client = makeClient("a", storage, () => json({ revision: 1, history: [{ path: "broken" }], watchLater: [], historyClearedAt: 0 }));
  client.start();
  client.progress(entry("local", 1000, 32));
  await client.sync();
  assert.equal(client.getSnapshot().sync.state, "error");
  assert.equal(client.getSnapshot().history[0].currentTime, 32);
  assert.equal(JSON.parse(storage.getItem(personalStorageKey("a"))!).pending.length, 1);
  client.stop();
});

test("file deletion forgets both personal lists immediately, survives reload, and overlays a stale pull", async () => {
  const storage = new MemoryStorage();
  storage.setItem(personalStorageKey("a"), JSON.stringify({
    version: 2, accountId: "a",
    snapshot: snapshot([entry("deleted"), entry("keep", 90)], ["deleted", "keep"]),
    pending: [],
  }));
  const first = makeClient("a", storage, () => { throw new Error("offline"); }, { online: () => false });
  first.start();
  first.forget("deleted");
  assert.deepEqual(first.getSnapshot().history.map(item => item.path), ["keep"]);
  assert.deepEqual(first.getSnapshot().watchLater, ["keep"]);
  first.stop();
  let operation: PersonalOperation | undefined;
  const reload = makeClient("a", storage, init => {
    const operations: PersonalOperation[] = JSON.parse(String(init.body)).operations;
    assert.equal(operations.length, 1);
    operation = operations[0];
    assert.equal(operation.type, "forget");
    assert.equal(operation.path, "deleted");
    return json(snapshot([entry("keep", 90)], ["keep"], 2));
  });
  reload.start();
  assert.deepEqual(reload.getSnapshot().history.map(item => item.path), ["keep"]);
  assert.deepEqual(reload.getSnapshot().watchLater, ["keep"]);
  await reload.sync();
  assert.equal(reload.getSnapshot().sync.state, "synced");
  assert.deepEqual(reload.getSnapshot().history.map(item => item.path), ["keep"]);
  assert.deepEqual(reload.getSnapshot().watchLater, ["keep"]);
  assert.deepEqual(JSON.parse(storage.getItem(personalStorageKey("a"))!).pending, []);
  const stale = applyPersonalOperations(snapshot([entry("deleted"), entry("other")], ["deleted", "other"], 3), [operation!]);
  assert.deepEqual(stale.history.map(item => item.path), ["other"]);
  assert.deepEqual(stale.watchLater, ["other"]);
  reload.progress(entry("deleted", 450));
  assert.deepEqual(reload.getSnapshot().history.map(item => item.path), ["keep"]);
  reload.stop();
  const offlineAgain = makeClient("a", storage, () => { throw new Error("offline"); }, { online: () => false });
  offlineAgain.start();
  assert.deepEqual(offlineAgain.getSnapshot().history.map(item => item.path), ["keep"]);
  offlineAgain.stop();
});

test("a queued forget blocks stale progress and bootstrap from resurrecting the removed path", () => {
  const forgotten: PersonalOperation = { id: "forget", at: 500, type: "forget", path: "deleted" };
  const staleProgress: PersonalOperation = { id: "late-progress", at: 600, type: "progress", entry: entry("deleted", 450) };
  const staleImport: PersonalOperation = { id: "stale-import", at: 700, type: "merge", history: [entry("deleted", 400), entry("other", 300)], watchLater: ["deleted", "other"] };
  const staleLater: PersonalOperation = { id: "stale-later", at: 499, type: "later", path: "deleted", enabled: true };
  const projected = applyPersonalOperations(snapshot(), [forgotten, staleProgress, staleImport, staleLater]);
  assert.deepEqual(projected.history.map(item => item.path), ["other"]);
  assert.deepEqual(projected.watchLater, ["other"]);
  const newWatch: PersonalOperation = { id: "new-watch", at: 800, type: "progress", entry: entry("deleted", 800) };
  const newLater: PersonalOperation = { id: "new-later", at: 900, type: "later", path: "deleted", enabled: true };
  const intentional = applyPersonalOperations(snapshot(), [forgotten, staleProgress, newWatch, newLater]);
  assert.deepEqual(intentional.history.map(item => item.path), ["deleted"]);
  assert.deepEqual(intentional.watchLater, ["deleted"]);
});

test("unchanged polls preserve both lists and avoid another synchronous storage write", async () => {
  const storage = new MemoryStorage();
  let writes = 0;
  const set = storage.setItem.bind(storage);
  storage.setItem = (key, value) => { writes++; set(key, value); };
  let remote = snapshot([entry("a", 500), entry("b", 200)], ["a", "b"]);
  const client = makeClient("viewer", storage, () => json(remote));
  client.start();
  await client.sync();
  const first = client.getSnapshot();
  const saved = writes;
  const states: string[] = [];
  const unsubscribe = client.subscribe(() => states.push(client.getSnapshot().sync.state));
  await client.sync();
  assert.equal(writes, saved);
  assert.deepEqual(states, ["syncing", "synced"]);
  assert.equal(client.getSnapshot().history, first.history);
  assert.equal(client.getSnapshot().watchLater, first.watchLater);
  remote = snapshot([entry("b", 600), entry("a", 500)], ["a", "b"], 2);
  await client.sync();
  assert.equal(client.getSnapshot().history[1], first.history[0]);
  assert.equal(client.getSnapshot().watchLater, first.watchLater);
  assert.equal(writes, saved + 1);
  // A changed payload must be accepted even if its revision is unchanged.
  remote.history[0].completed = true;
  remote.watchLater.reverse();
  await client.sync();
  assert.equal(client.getSnapshot().history[0].completed, true);
  assert.deepEqual(client.getSnapshot().watchLater, ["b", "a"]);
  assert.equal(writes, saved + 2);
  unsubscribe();
  client.stop();
});

test("an identical server snapshot still acknowledges an edit and removes it from durable storage", async () => {
  const storage = new MemoryStorage();
  const client = makeClient("viewer", storage, () => json(snapshot([], [])));
  client.start();
  await client.sync();
  client.toggleLater("video");
  assert.deepEqual(client.getSnapshot().watchLater, ["video"]);
  await client.sync();
  assert.deepEqual(client.getSnapshot().watchLater, []);
  assert.deepEqual(JSON.parse(storage.getItem(personalStorageKey("viewer"))!).pending, []);
  client.stop();
});
