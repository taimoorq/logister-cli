import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { deleteMacosKeychainToken, inspectLegacyMacosKeychainItem, writeMacosKeychainToken } from "../src/config/credential-store.js";
import { fakeSecurity, keychainAccount } from "./helpers/fake-security.js";

const PROFILE = "default";
const ORIGIN = "https://logister.example";
const ACCOUNT = keychainAccount(PROFILE, ORIGIN);

function write(fake, token, { profile = PROFILE, timeoutMs = 25, ...overrides } = {}) {
  return writeMacosKeychainToken(profile, ORIGIN, token, {
    spawnImpl: fake.spawnImpl,
    execImpl: fake.execImpl,
    timeoutMs,
    ...overrides
  });
}

function commandsRun(fake) {
  return fake.execCalls.map((call) => call.args[0]);
}

test("macOS Keychain writes send the token to security -i on stdin as hex, never in process arguments", async () => {
  const secret = "cli-secret-that-must-not-appear-in-argv";
  const hex = Buffer.from(secret, "latin1").toString("hex");
  const fake = fakeSecurity();

  assert.equal(await write(fake, secret, { timeoutMs: 4321 }), true);
  assert.equal(fake.items.get(ACCOUNT), secret);

  assert.equal(fake.spawnCalls.length, 1);
  const [spawned] = fake.spawnCalls;
  assert.equal(spawned.command, "/usr/bin/security");
  assert.deepEqual(spawned.args, ["-i"]);
  assert.deepEqual(spawned.options, { stdio: ["pipe", "ignore", "ignore"] });
  assert.equal(spawned.input, `add-generic-password -a ${ACCOUNT} -s logister-cli -U -X ${hex}\n`);
  assert.equal(spawned.killedWith, null);

  const processArguments = JSON.stringify([spawned.args, fake.execCalls.map((call) => call.args)]);
  assert.equal(processArguments.includes(secret), false);
  assert.equal(processArguments.includes(hex), false);

  // The item is read before and after the write, each time with a time limit.
  assert.deepEqual(commandsRun(fake), ["find-generic-password", "find-generic-password"]);
  for (const call of fake.execCalls) {
    assert.equal(call.command, "/usr/bin/security");
    assert.deepEqual(call.args, ["find-generic-password", "-a", ACCOUNT, "-s", "logister-cli", "-w"]);
    assert.deepEqual(call.options, { timeout: 4321, killSignal: "SIGKILL" });
  }
});

test("macOS Keychain writes replace an existing value and skip the write when the token is already stored", async () => {
  const fake = fakeSecurity();
  fake.items.set(ACCOUNT, "earlier-token");

  assert.equal(await write(fake, "newer-token"), true);
  assert.equal(fake.items.get(ACCOUNT), "newer-token");
  assert.equal(fake.spawnCalls.length, 1);

  assert.equal(await write(fake, "newer-token"), true);
  assert.equal(fake.spawnCalls.length, 1);
});

test("a Keychain write that stores anything but the token is removed and reported as unavailable", async () => {
  for (const add of ["empty", "garble"]) {
    const fake = fakeSecurity({ add });
    assert.equal(await write(fake, "token-to-save"), false, add);
    assert.equal(fake.items.has(ACCOUNT), false, add);
    assert.deepEqual(commandsRun(fake), ["find-generic-password", "find-generic-password", "delete-generic-password"], add);
    assert.deepEqual(fake.execCalls.at(-1).options, { timeout: 25, killSignal: "SIGKILL" }, add);

    // An earlier value that the failed write overwrote is not left behind as an empty or altered item.
    const overwritten = fakeSecurity({ add });
    overwritten.items.set(ACCOUNT, "earlier-token");
    assert.equal(await write(overwritten, "token-to-save"), false, add);
    assert.equal(overwritten.items.has(ACCOUNT), false, add);
  }
});

test("an empty item left by an earlier failed write is removed when the write fails again", async () => {
  const fake = fakeSecurity({ add: "fail" });
  fake.items.set(ACCOUNT, "");

  assert.equal(await write(fake, "token-to-save"), false);
  assert.equal(fake.items.has(ACCOUNT), false);
});

test("an unconfirmed Keychain write keeps an earlier value that it did not change", async () => {
  for (const add of ["fail", "hang"]) {
    const fake = fakeSecurity({ add });
    fake.items.set(ACCOUNT, "earlier-token");

    assert.equal(await write(fake, "token-to-save"), false, add);
    assert.equal(fake.items.get(ACCOUNT), "earlier-token", add);
    assert.equal(commandsRun(fake).includes("delete-generic-password"), false, add);
  }
});

test("a Keychain write that never finishes is killed and fails closed within the time limit", async () => {
  for (const add of ["hang", "empty-then-hang"]) {
    const fake = fakeSecurity({ add });
    const started = Date.now();

    assert.equal(await write(fake, "token-to-save", { timeoutMs: 20 }), false, add);
    assert.ok(Date.now() - started < 2000, `${add} took ${Date.now() - started} ms`);
    assert.equal(fake.spawnCalls[0].killedWith, "SIGKILL", add);
    assert.equal(fake.items.has(ACCOUNT), false, add);
  }
});

test("macOS Keychain writes fail closed when the security process cannot start or cannot take input", async () => {
  const fake = fakeSecurity();
  const cannotStart = () => {
    throw new Error("unavailable");
  };
  assert.equal(await write(fake, "token-to-save", { spawnImpl: cannotStart }), false);

  const missingBinary = () => {
    const child = new EventEmitter();
    child.kill = () => true;
    child.stdin = new EventEmitter();
    child.stdin.end = () => queueMicrotask(() => child.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" })));
    return child;
  };
  assert.equal(await write(fake, "token-to-save", { spawnImpl: missingBinary }), false);

  let killedWith = null;
  const brokenPipe = () => {
    const child = new EventEmitter();
    child.kill = (signal) => {
      killedWith = signal;
      return true;
    };
    child.stdin = new EventEmitter();
    child.stdin.end = () => queueMicrotask(() => child.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" })));
    return child;
  };
  assert.equal(await write(fake, "token-to-save", { spawnImpl: brokenPipe }), false);
  assert.equal(killedWith, "SIGKILL");

  // Node leaves stdin undefined when the process table or descriptor limit is hit.
  const noStdin = () => {
    const child = new EventEmitter();
    child.kill = () => true;
    return child;
  };
  assert.equal(await write(fake, "token-to-save", { spawnImpl: noStdin }), false);
  assert.equal(fake.items.size, 0);
});

test("tokens and profile names that cannot go on one unquoted security line are not offered to Keychain", async () => {
  const fake = fakeSecurity();
  const unsendable = [
    "",
    "token with space",
    " leading-space",
    "trailing-newline\n",
    "tab\tseparated",
    "t\u00f6ken",
    "x".repeat(1000),
    null,
    12345
  ];
  for (const token of unsendable) {
    assert.equal(await write(fake, token), false, JSON.stringify(token));
  }
  for (const profile of ["two words", "quote\"d", "line\nbreak", "semi;colon"]) {
    assert.equal(await write(fake, "token-to-save", { profile }), false, JSON.stringify(profile));
  }
  assert.equal(fake.spawnCalls.length, 0);
  assert.equal(fake.execCalls.length, 0);

  // Punctuation needs no quoting once the value is hex, and a long token still fits one line.
  for (const token of ["quote\"s'and\\slashes;$(x)|&#-w", "x".repeat(900)]) {
    assert.equal(await write(fake, token), true);
    assert.equal(fake.items.get(ACCOUNT), token);
    assert.ok(fake.spawnCalls.at(-1).input.length < 2100);
    assert.match(fake.spawnCalls.at(-1).input, /^add-generic-password -a [A-Za-z0-9_.:-]+ -s logister-cli -U -X [0-9a-f]+\n$/);
  }
});

test("nothing is written when the existing Keychain item cannot be read", async () => {
  const fake = fakeSecurity();
  fake.items.set(ACCOUNT, "earlier-token");
  const execImpl = async () => {
    throw Object.assign(new Error("Command failed: security"), { killed: true, signal: "SIGKILL" });
  };

  assert.equal(await write(fake, "token-to-save", { execImpl }), false);
  assert.equal(fake.spawnCalls.length, 0);
  assert.equal(fake.items.get(ACCOUNT), "earlier-token");
});

test("a Keychain item that cannot be read back after the write is removed", async () => {
  const fake = fakeSecurity();
  let finds = 0;
  const execImpl = async (command, args, options) => {
    if (args[0] === "find-generic-password" && ++finds > 1) {
      throw Object.assign(new Error("Command failed: security"), { killed: true, signal: "SIGKILL" });
    }
    return fake.execImpl(command, args, options);
  };

  assert.equal(await write(fake, "token-to-save", { execImpl }), false);
  assert.equal(fake.items.has(ACCOUNT), false);
  assert.deepEqual(commandsRun(fake), ["find-generic-password", "delete-generic-password"]);
});

test("macOS Keychain deletion distinguishes an absent item from access failure", async () => {
  const absent = Object.assign(new Error("security failed"), {
    stderr: "security: The specified item could not be found in the keychain."
  });
  const denied = Object.assign(new Error("security failed"), {
    stderr: "security: User interaction is not allowed."
  });

  assert.deepEqual(
    await deleteMacosKeychainToken("default", "https://logister.example", async () => { throw absent; }),
    { store: "macos-keychain", status: "not-found" }
  );
  assert.deepEqual(
    await deleteMacosKeychainToken("default", "https://logister.example", async () => { throw denied; }),
    { store: "macos-keychain", status: "failed" }
  );
});

test("legacy Keychain detection checks item existence without reading its secret", async () => {
  let observedArgs;
  const status = await inspectLegacyMacosKeychainItem("default", async (_command, args) => {
    observedArgs = args;
    return { stdout: "metadata only" };
  });
  assert.equal(status, "present");
  assert.equal(observedArgs.includes("-w"), false);
  assert.deepEqual(observedArgs, ["find-generic-password", "-a", "profile:default", "-s", "logister-cli"]);
});
