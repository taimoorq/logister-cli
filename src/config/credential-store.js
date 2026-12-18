import { execFile as execFileCallback, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);
const SERVICE = "logister-cli";
const SECURITY_BINARY = "/usr/bin/security";
// Longest time one `security` process may take while saving a token.
const KEYCHAIN_WRITE_STEP_TIMEOUT_MS = 10_000;
// `security -i` reads each command into a 4096-byte line and runs whatever does
// not fit as a second command, so a command stays well inside one line.
const MAX_SECURITY_COMMAND_CHARS = 2048;
// Printable ASCII without spaces: `security find-generic-password -w` prints
// such a value as it is, so it can be compared with the token exactly.
const KEYCHAIN_TOKEN_PATTERN = /^[\x21-\x7E]+$/;
// The account is written into the `security -i` command without quoting.
const KEYCHAIN_ACCOUNT_PATTERN = /^[A-Za-z0-9_.:-]+$/;

export async function readStoredToken(profileName, origin) {
  const keychain = await readMacosKeychain(profileName, origin);
  if (keychain) return { token: keychain, source: "macos-keychain" };

  return { token: "", source: "" };
}

// Returns the store's name only after the store has handed the same token
// back. Callers delete their plaintext copy of the token on that answer, so an
// unconfirmed write must return "".
export async function writeStoredToken(profileName, origin, token) {
  if (await writeMacosKeychain(profileName, origin, token)) return "macos-keychain";
  return "";
}

export async function deleteStoredToken(profileName, origin, options) {
  return deleteMacosKeychain(profileName, origin, options);
}

export async function legacyStoredTokenStatus(profileName) {
  if (process.platform !== "darwin") return "not-applicable";
  if (keychainDisabled()) return "disabled";
  return inspectLegacyMacosKeychainItem(profileName);
}

async function readMacosKeychain(profileName, origin) {
  if (keychainDisabled()) return "";
  if (process.platform !== "darwin") return "";
  if (!origin) return "";

  try {
    const result = await execFile(SECURITY_BINARY, [
      "find-generic-password",
      "-a",
      account(profileName, origin),
      "-s",
      SERVICE,
      "-w"
    ]);
    return result.stdout.toString("utf8").trim();
  } catch {
    return "";
  }
}

async function writeMacosKeychain(profileName, origin, token) {
  if (keychainDisabled()) return false;
  if (process.platform !== "darwin") return false;
  if (!origin) return false;

  return writeMacosKeychainToken(profileName, origin, token);
}

// Saves the token and resolves true only when the Keychain returns exactly
// that token afterwards. `security add-generic-password -w` cannot be trusted
// with a piped value: on current macOS it prompts on the terminal and waits
// when there is one, and stores an empty password and exits 0 when there is
// none. The command therefore goes to `security -i` on stdin with the value as
// hex, which keeps the token out of the process arguments and needs no quoting,
// and the result is judged by reading the item back, not by the exit status.
//
// A write that is not confirmed never leaves its own result behind: an empty,
// altered, or unreadable item is deleted. A value that was already stored and
// is still unchanged stays, so a failed update does not destroy the sign-in it
// was meant to replace.
export async function writeMacosKeychainToken(
  profileName,
  origin,
  token,
  { spawnImpl = spawn, execImpl = execFile, timeoutMs = KEYCHAIN_WRITE_STEP_TIMEOUT_MS } = {}
) {
  const accountName = account(profileName, origin);
  const command = addPasswordCommand(accountName, token);
  if (!command) return false;

  const previous = await readKeychainItem(accountName, execImpl, timeoutMs);
  if (previous.status === "failed") return false;
  if (previous.status === "found" && previous.value === token) return true;

  await runSecurityCommand(command, spawnImpl, timeoutMs);

  const stored = await readKeychainItem(accountName, execImpl, timeoutMs);
  if (stored.status === "found" && stored.value === token) return true;

  const unchanged = stored.status === "found"
    && previous.status === "found"
    && previous.value !== ""
    && stored.value === previous.value;
  if (stored.status !== "not-found" && !unchanged) {
    await deleteMacosKeychainAccount(accountName, execImpl, timeoutMs);
  }
  return false;
}

// Builds the `security -i` command, or "" when the token or account cannot be
// sent on one unquoted line; the caller then treats the store as unavailable.
function addPasswordCommand(accountName, token) {
  if (typeof token !== "string" || !KEYCHAIN_TOKEN_PATTERN.test(token)) return "";
  if (!KEYCHAIN_ACCOUNT_PATTERN.test(accountName)) return "";

  const hex = Buffer.from(token, "latin1").toString("hex");
  const command = `add-generic-password -a ${accountName} -s ${SERVICE} -U -X ${hex}`;
  return command.length <= MAX_SECURITY_COMMAND_CHARS ? command : "";
}

// Runs one command through `security -i`. Settles when the process ends, and
// kills it once `timeoutMs` has passed.
function runSecurityCommand(command, spawnImpl, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(SECURITY_BINARY, ["-i"], { stdio: ["pipe", "ignore", "ignore"] });
    } catch {
      resolve();
      return;
    }

    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const abandon = () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // The process has already gone.
      }
      finish();
    };
    const timer = setTimeout(abandon, timeoutMs);

    child.on("error", finish);
    child.once("close", finish);
    try {
      child.stdin.on("error", abandon);
      child.stdin.end(`${command}\n`);
    } catch {
      abandon();
    }
  });
}

// Reads the item during a write: "found" with the stored value, "not-found",
// or "failed" when the Keychain gave no usable answer within `timeoutMs`.
async function readKeychainItem(accountName, execImpl, timeoutMs) {
  try {
    const result = await execImpl(SECURITY_BINARY, [
      "find-generic-password",
      "-a",
      accountName,
      "-s",
      SERVICE,
      "-w"
    ], { timeout: timeoutMs, killSignal: "SIGKILL" });
    return { status: "found", value: String(result?.stdout ?? "").replace(/\n$/, "") };
  } catch (error) {
    return { status: keychainItemNotFound(error) ? "not-found" : "failed" };
  }
}

async function deleteMacosKeychain(profileName, origin, { includeOrigin = true, includeLegacy = true } = {}) {
  if (process.platform !== "darwin") return { store: "macos-keychain", status: "not-applicable" };
  if (keychainDisabled()) return { store: "macos-keychain", status: "disabled" };

  const accounts = [];
  if (includeOrigin && origin) accounts.push(account(profileName, origin));
  if (includeLegacy) accounts.push(legacyAccount(profileName));
  if (accounts.length === 0) return { store: "macos-keychain", status: "not-found" };

  const results = [];
  for (const accountName of accounts) results.push(await deleteMacosKeychainAccount(accountName));
  if (results.includes("failed")) return { store: "macos-keychain", status: "failed" };
  if (results.includes("deleted")) return { store: "macos-keychain", status: "deleted" };
  return { store: "macos-keychain", status: "not-found" };
}

export async function deleteMacosKeychainToken(profileName, origin, execImpl = execFile) {
  const status = await deleteMacosKeychainAccount(account(profileName, origin), execImpl);
  return { store: "macos-keychain", status };
}

export async function inspectLegacyMacosKeychainItem(profileName, execImpl = execFile) {
  try {
    await execImpl(SECURITY_BINARY, [
      "find-generic-password",
      "-a",
      legacyAccount(profileName),
      "-s",
      SERVICE
    ]);
    return "present";
  } catch (error) {
    return keychainItemNotFound(error) ? "not-found" : "failed";
  }
}

async function deleteMacosKeychainAccount(accountName, execImpl = execFile, timeoutMs) {
  try {
    await execImpl(SECURITY_BINARY, [
      "delete-generic-password",
      "-a",
      accountName,
      "-s",
      SERVICE
    ], timeoutMs ? { timeout: timeoutMs, killSignal: "SIGKILL" } : {});
    return "deleted";
  } catch (error) {
    if (keychainItemNotFound(error)) return "not-found";
    return "failed";
  }
}

function account(profileName, origin) {
  const originHash = createHash("sha256").update(origin).digest("hex");
  return `profile:${profileName}:origin:${originHash}`;
}

function legacyAccount(profileName) {
  return `profile:${profileName}`;
}

function keychainDisabled() {
  return process.env.LOGISTER_DISABLE_KEYCHAIN === "1" || process.env.LOGISTER_KEYCHAIN === "0";
}

function keychainItemNotFound(error) {
  const detail = `${error?.stderr || ""}\n${error?.message || ""}`;
  return /specified item could not be found|errSecItemNotFound/i.test(detail);
}
