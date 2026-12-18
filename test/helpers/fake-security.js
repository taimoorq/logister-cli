import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { Writable } from "node:stream";
import { writeMacosKeychainToken } from "../../src/config/credential-store.js";

// An in-memory stand-in for /usr/bin/security, so Keychain writes can be tested
// on any platform without touching a real Keychain. `add` picks what the
// `security -i` process does with an add-generic-password command:
//   "store"            saves the value and exits 0
//   "empty"            saves an empty value and exits 0, as macOS does when
//                      `add-generic-password -w` has no terminal to prompt on
//   "garble"           saves a different value and exits 0
//   "fail"             saves nothing and exits 1
//   "hang"             saves nothing and never exits
//   "empty-then-hang"  saves an empty value and never exits
export function fakeSecurity({ add = "store" } = {}) {
  const fake = {
    add,
    items: new Map(),
    execCalls: [],
    spawnCalls: [],
    execImpl,
    spawnImpl
  };

  async function execImpl(command, args, options) {
    fake.execCalls.push({ command, args, options });
    const accountName = args[args.indexOf("-a") + 1];
    if (args[0] === "find-generic-password") {
      if (!fake.items.has(accountName)) throw itemNotFound();
      return { stdout: `${fake.items.get(accountName)}\n`, stderr: "" };
    }
    if (args[0] === "delete-generic-password") {
      if (!fake.items.delete(accountName)) throw itemNotFound();
      return { stdout: "", stderr: "" };
    }
    throw new Error(`unexpected security command: ${args[0]}`);
  }

  function spawnImpl(command, args, options) {
    const call = { command, args, options, input: "", killedWith: null };
    fake.spawnCalls.push(call);

    const child = new EventEmitter();
    child.kill = (signal) => {
      call.killedWith = signal;
      return true;
    };
    child.stdin = new Writable({
      write(chunk, _encoding, callback) {
        call.input += chunk.toString("utf8");
        callback();
      },
      final(callback) {
        callback();
        queueMicrotask(() => runAddCommand(call, child));
      }
    });
    return child;
  }

  function runAddCommand(call, child) {
    const words = call.input.trim().split(" ");
    const accountName = words[words.indexOf("-a") + 1];
    const value = Buffer.from(words[words.indexOf("-X") + 1], "hex").toString("latin1");

    if (fake.add === "store") fake.items.set(accountName, value);
    if (fake.add === "empty" || fake.add === "empty-then-hang") fake.items.set(accountName, "");
    if (fake.add === "garble") fake.items.set(accountName, `${value}-altered`);
    if (fake.add === "hang" || fake.add === "empty-then-hang") return;
    child.emit("close", fake.add === "fail" ? 1 : 0, null);
  }

  return fake;
}

export function keychainAccount(profileName, origin) {
  return `profile:${profileName}:origin:${createHash("sha256").update(origin).digest("hex")}`;
}

// A credential store for loadRuntime and saveProfileLogin that saves through
// the real macOS write path, running against the fake `security`.
export function credentialStoreOver(fake, { timeoutMs = 25 } = {}) {
  return {
    async readStoredToken(profileName, origin) {
      const token = fake.items.get(keychainAccount(profileName, origin)) || "";
      return token ? { token, source: "macos-keychain" } : { token: "", source: "" };
    },
    async writeStoredToken(profileName, origin, token) {
      const saved = await writeMacosKeychainToken(profileName, origin, token, {
        spawnImpl: fake.spawnImpl,
        execImpl: fake.execImpl,
        timeoutMs
      });
      return saved ? "macos-keychain" : "";
    },
    async deleteStoredToken(profileName, origin, { includeOrigin = true } = {}) {
      const deleted = Boolean(includeOrigin && origin) && fake.items.delete(keychainAccount(profileName, origin));
      return { store: "macos-keychain", status: deleted ? "deleted" : "not-found" };
    },
    async legacyStoredTokenStatus() {
      return "not-found";
    }
  };
}

function itemNotFound() {
  return Object.assign(new Error("Command failed: security"), {
    code: 44,
    stderr: "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\n"
  });
}
