#!/usr/bin/env node
import { createRequire as __createRequire } from "node:module";
const require = __createRequire(import.meta.url);


// src/daemon.ts
import crypto7 from "node:crypto";
import fs10 from "node:fs";
import path12 from "node:path";
import { fileURLToPath as fileURLToPath2 } from "node:url";

// src/circuit-breaker.ts
var DEFAULT_FAIL_THRESHOLD = 3;
var DEFAULT_BASE_COOLDOWN_MS = 3e4;
var DEFAULT_MAX_COOLDOWN_MS = 3e5;
var MAX_EXPONENT_SHIFT = 4;
var MAX_ERROR_LENGTH = 256;
function sanitizeFailureReason(reason) {
  const collapsed = reason.replace(/[\r\n]+/g, " ").trim();
  if (!collapsed) {
    return void 0;
  }
  let sanitized = collapsed.replace(
    /https?:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api(?:\/v\d+)?\/webhooks\/\d+\/[^\s"']+/gi,
    "https://discord.com/api/webhooks/***/***"
  );
  sanitized = sanitized.replace(/(https?:\/\/)[^/\s@]+@/gi, "$1***@");
  if (sanitized.length > MAX_ERROR_LENGTH) {
    return sanitized.slice(0, MAX_ERROR_LENGTH);
  }
  return sanitized;
}
var CircuitBreaker = class {
  failThreshold;
  baseCooldownMs;
  maxCooldownMs;
  now;
  failCount = 0;
  cooldownUntil = 0;
  lastError;
  lastFailureAt = 0;
  constructor(options) {
    const threshold = options?.failThreshold;
    this.failThreshold = typeof threshold === "number" && Number.isFinite(threshold) && threshold >= 1 ? Math.floor(threshold) : DEFAULT_FAIL_THRESHOLD;
    const baseCooldown = options?.baseCooldownMs;
    this.baseCooldownMs = typeof baseCooldown === "number" && Number.isFinite(baseCooldown) && baseCooldown >= 0 ? baseCooldown : DEFAULT_BASE_COOLDOWN_MS;
    const maxCooldown = options?.maxCooldownMs;
    const resolvedMax = typeof maxCooldown === "number" && Number.isFinite(maxCooldown) && maxCooldown >= 0 ? maxCooldown : DEFAULT_MAX_COOLDOWN_MS;
    this.maxCooldownMs = Math.max(this.baseCooldownMs, resolvedMax);
    this.now = options?.now ?? (() => Date.now());
  }
  /**
   * Returns true when closed or when the cooldown has elapsed (half-open probe allowed).
   */
  canAttempt() {
    if (this.cooldownUntil === 0) {
      return true;
    }
    return this.now() >= this.cooldownUntil;
  }
  /**
   * Resets failure state after a successful operation or half-open probe.
   */
  recordSuccess() {
    this.failCount = 0;
    this.cooldownUntil = 0;
    this.lastError = void 0;
  }
  /**
   * Records a failure and opens (or extends) the cooldown window once `failThreshold` is reached.
   */
  recordFailure(reason) {
    const ts = this.now();
    this.failCount += 1;
    this.lastFailureAt = ts;
    if (typeof reason === "string") {
      this.lastError = sanitizeFailureReason(reason);
    }
    if (this.failCount >= this.failThreshold) {
      const exponent = Math.min(MAX_EXPONENT_SHIFT, this.failCount - this.failThreshold);
      const cooldownMs = Math.min(this.maxCooldownMs, this.baseCooldownMs * Math.pow(2, exponent));
      this.cooldownUntil = ts + cooldownMs;
    }
  }
  /**
   * Clears all failure counters, timestamps, and active cooldowns.
   */
  reset() {
    this.failCount = 0;
    this.cooldownUntil = 0;
    this.lastError = void 0;
    this.lastFailureAt = 0;
  }
  /**
   * Returns a point-in-time snapshot of the breaker state.
   */
  getSnapshot() {
    const ts = this.now();
    const remainingMs = this.cooldownUntil > ts ? this.cooldownUntil - ts : 0;
    return {
      open: remainingMs > 0,
      failCount: this.failCount,
      cooldownUntil: this.cooldownUntil,
      remainingMs,
      lastError: this.lastError
    };
  }
};

// src/config.ts
import fs2 from "node:fs";
import os2 from "node:os";
import path2 from "node:path";

// src/fs-atomic.ts
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
var DEFAULT_FILE_MODE = 384;
var RENAME_RETRY_DELAYS_MS = [15, 30, 60];
var TRANSIENT_RENAME_ERRORS = /* @__PURE__ */ new Set(["EBUSY", "EPERM", "EACCES", "EEXIST"]);
function isEnoent(err) {
  return err?.code === "ENOENT";
}
function sleepSync(ms) {
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, ms);
}
function relativeIfWithin(candidate, base) {
  const rel = path.relative(base, candidate);
  if (rel === "") {
    return "";
  }
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return null;
  }
  return rel;
}
function resolveTrustedChainTarget(resolved, explicitStopRoot) {
  if (explicitStopRoot !== void 0) {
    const stopRoot = path.resolve(explicitStopRoot);
    const rel = relativeIfWithin(resolved, stopRoot);
    if (rel === null) {
      throw new Error(`Path ${resolved} is outside stopRoot ${stopRoot}`);
    }
    return { stopRoot, checkTarget: resolved, rel };
  }
  for (const candidateRoot of [os.tmpdir(), os.homedir()]) {
    const resolvedBase = path.resolve(candidateRoot);
    let realBase = resolvedBase;
    try {
      realBase = fs.realpathSync(resolvedBase);
    } catch {
    }
    const relFromReal = relativeIfWithin(resolved, realBase);
    if (relFromReal !== null) {
      return { stopRoot: realBase, checkTarget: resolved, rel: relFromReal };
    }
    const relFromRaw = relativeIfWithin(resolved, resolvedBase);
    if (relFromRaw !== null) {
      const checkTarget = relFromRaw === "" ? realBase : path.join(realBase, relFromRaw);
      return { stopRoot: realBase, checkTarget, rel: relFromRaw };
    }
  }
  const fsRoot = path.parse(resolved).root;
  return {
    stopRoot: fsRoot,
    checkTarget: resolved,
    rel: path.relative(fsRoot, resolved)
  };
}
function assertRegularNonHardlinkedFile(stats, targetPath) {
  if (!stats.isFile()) {
    throw new Error(`Refusing non-regular file at ${targetPath}`);
  }
  if (stats.nlink > 1) {
    throw new Error(`Refusing hardlinked file (nlink=${stats.nlink}) at ${targetPath}`);
  }
}
function resolvePluginDataDir(options) {
  const env = options?.env ?? process.env;
  const raw = env.PLUGIN_DATA;
  if (typeof raw === "string" && raw.trim().length > 0) {
    return path.resolve(raw.trim());
  }
  const home = options?.homedir ?? os.homedir();
  return path.join(home, ".gemini", "antigravity-discord-rpc");
}
function assertNotSymlinkSync(targetPath, label = "path") {
  try {
    const stats = fs.lstatSync(targetPath);
    if (stats.isSymbolicLink()) {
      throw new Error(`Refusing symbolic link for ${label}: ${targetPath}`);
    }
    return stats;
  } catch (err) {
    if (isEnoent(err)) {
      return null;
    }
    throw err;
  }
}
function assertNoSymlinkInChainSync(targetPath, options) {
  const expectDir = options?.expectDir ?? false;
  const resolved = path.resolve(targetPath);
  const { stopRoot, checkTarget, rel } = resolveTrustedChainTarget(resolved, options?.stopRoot);
  const segments = rel.length > 0 ? rel.split(path.sep).filter(Boolean) : [];
  let cur = stopRoot;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    let stats;
    try {
      stats = fs.lstatSync(cur);
    } catch (err) {
      if (isEnoent(err)) {
        return checkTarget;
      }
      throw err;
    }
    if (stats.isSymbolicLink()) {
      throw new Error(`Refusing symbolic link in path: ${cur}`);
    }
  }
  let finalStats;
  try {
    finalStats = fs.lstatSync(checkTarget);
  } catch (err) {
    if (isEnoent(err)) {
      return checkTarget;
    }
    throw err;
  }
  if (finalStats.isSymbolicLink()) {
    throw new Error(`Refusing symbolic link in path: ${checkTarget}`);
  }
  if (expectDir) {
    if (!finalStats.isDirectory()) {
      throw new Error(`Expected directory at ${checkTarget}`);
    }
  } else {
    assertRegularNonHardlinkedFile(finalStats, checkTarget);
  }
  return checkTarget;
}
function writeFileAtomicSync(targetPath, content, options) {
  const mode = options?.mode ?? DEFAULT_FILE_MODE;
  const resolvedTarget = path.resolve(targetPath);
  const rawDir = path.dirname(resolvedTarget);
  assertNoSymlinkInChainSync(rawDir, { expectDir: true, stopRoot: options?.stopRoot });
  fs.mkdirSync(rawDir, { recursive: true });
  const safeDir = assertNoSymlinkInChainSync(rawDir, { expectDir: true, stopRoot: options?.stopRoot });
  const safeTarget = assertNoSymlinkInChainSync(resolvedTarget, { expectDir: false, stopRoot: options?.stopRoot });
  const base = path.basename(safeTarget);
  const randomHex = crypto.randomBytes(6).toString("hex");
  const tmpPath = path.join(safeDir, `.${base}.${process.pid}.${randomHex}.tmp`);
  const data = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
  let fd;
  try {
    fd = fs.openSync(tmpPath, "wx", mode);
    let offset = 0;
    while (offset < data.length) {
      offset += fs.writeSync(fd, data, offset, data.length - offset);
    }
    try {
      fs.fsyncSync(fd);
    } catch {
    }
    try {
      fs.chmodSync(tmpPath, mode);
    } catch {
    }
    fs.closeSync(fd);
    fd = void 0;
    for (let attempt = 0; attempt <= RENAME_RETRY_DELAYS_MS.length; attempt++) {
      const existing = assertNotSymlinkSync(safeTarget, "target");
      if (existing) {
        assertRegularNonHardlinkedFile(existing, safeTarget);
      }
      try {
        fs.renameSync(tmpPath, safeTarget);
        return;
      } catch (err) {
        const code = err?.code;
        if (process.platform === "win32" && code && TRANSIENT_RENAME_ERRORS.has(code) && attempt < RENAME_RETRY_DELAYS_MS.length) {
          sleepSync(RENAME_RETRY_DELAYS_MS[attempt]);
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    if (fd !== void 0) {
      try {
        fs.closeSync(fd);
      } catch {
      }
      fd = void 0;
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
    }
    throw err;
  }
}
function resolveSafeWatchDir(dirPath) {
  try {
    if (typeof fs.realpathSync.native === "function") {
      return fs.realpathSync.native(dirPath);
    }
  } catch {
  }
  try {
    return fs.realpathSync(dirPath);
  } catch {
    return path.resolve(dirPath);
  }
}

// src/config-schema.ts
import crypto2 from "node:crypto";
function parseTechStackIcons(raw) {
  if (typeof raw === "boolean") {
    return raw;
  }
  if (typeof raw !== "string") {
    return void 0;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "auto") {
    return "auto";
  }
  if (normalized === "true" || normalized === "1") {
    return true;
  }
  if (normalized === "false" || normalized === "0") {
    return false;
  }
  return void 0;
}
function parseTechStackIconSlot(raw) {
  if (typeof raw !== "string") {
    return void 0;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "small" || normalized === "large") {
    return normalized;
  }
  return void 0;
}
function parsePrivacyProfile(raw) {
  if (!raw || typeof raw !== "string") {
    return void 0;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "stealth" || normalized === "balanced" || normalized === "showcase") {
    return normalized;
  }
  return void 0;
}
function resolveEffectivePrivacyProfile(config) {
  if (config.privacyMode === true) {
    return "stealth";
  }
  return parsePrivacyProfile(config.privacyProfile) ?? DEFAULT_CONFIG.privacyProfile;
}
function parseOptionalNonEmptyString(raw) {
  if (typeof raw !== "string") {
    return void 0;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : void 0;
}
function parseOptionalBoolean(raw, allowString) {
  if (typeof raw === "boolean") {
    return raw;
  }
  if (!allowString || typeof raw !== "string") {
    return void 0;
  }
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "true" || trimmed === "1") {
    return true;
  }
  if (trimmed === "false" || trimmed === "0") {
    return false;
  }
  return void 0;
}
function parseStrictJsonBoolean(raw) {
  return parseOptionalBoolean(raw, false);
}
function parseEnvBoolean(raw) {
  return parseOptionalBoolean(raw, true);
}
function parsePositiveFiniteNumber(raw) {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : void 0;
}
function parsePositiveIntNumber(raw) {
  return typeof raw === "number" && Number.isInteger(raw) && raw > 0 ? raw : void 0;
}
function parsePositiveIntString(raw) {
  const trimmed = raw?.trim();
  if (trimmed && /^\d+$/.test(trimmed)) {
    const parsed = Number.parseInt(trimmed, 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return void 0;
}
function parsePrivacyProfileFromJson(raw) {
  return typeof raw === "string" ? parsePrivacyProfile(raw) : void 0;
}
var CONFIG_SCHEMA = {
  clientId: {
    key: "clientId",
    envVar: "AGY_DISCORD_CLIENT_ID",
    scope: "daemon",
    inPluginConfig: true,
    defaultValue: "1568484776703299726",
    parseJson: parseOptionalNonEmptyString,
    parseEnv: parseOptionalNonEmptyString
  },
  watchdogTimeoutSeconds: {
    key: "watchdogTimeoutSeconds",
    envVar: "AGY_DISCORD_WATCHDOG_TIMEOUT",
    scope: "daemon",
    inPluginConfig: false,
    defaultValue: 1800,
    parseJson: parsePositiveIntNumber,
    parseEnv: parsePositiveIntString
  },
  subagentTtlSeconds: {
    key: "subagentTtlSeconds",
    envVar: "AGY_DISCORD_SUBAGENT_TTL",
    scope: "daemon",
    inPluginConfig: false,
    defaultValue: 600,
    parseJson: parsePositiveIntNumber,
    parseEnv: parsePositiveIntString
  },
  webhookUrl: {
    key: "webhookUrl",
    envVar: "AGY_DISCORD_WEBHOOK_URL",
    scope: "global",
    inPluginConfig: true,
    parseJson: parseOptionalNonEmptyString,
    parseEnv: parseOptionalNonEmptyString
  },
  logEnabled: {
    key: "logEnabled",
    envVar: "AGY_DISCORD_LOG_ENABLED",
    scope: "global",
    inPluginConfig: true,
    defaultValue: true,
    parseJson: parseStrictJsonBoolean,
    parseEnv: parseEnvBoolean
  },
  privacyProfile: {
    key: "privacyProfile",
    envVar: "AGY_DISCORD_PRIVACY_PROFILE",
    scope: "workspace",
    inPluginConfig: true,
    defaultValue: "balanced",
    parseJson: parsePrivacyProfileFromJson,
    parseEnv: parsePrivacyProfile
  },
  privacyMode: {
    key: "privacyMode",
    envVar: "AGY_DISCORD_PRIVACY_MODE",
    scope: "workspace",
    inPluginConfig: true,
    defaultValue: false,
    parseJson: parseStrictJsonBoolean,
    parseEnv: parseEnvBoolean
  },
  idleTimeoutSeconds: {
    key: "idleTimeoutSeconds",
    envVar: "AGY_DISCORD_IDLE_TIMEOUT",
    scope: "workspace",
    inPluginConfig: true,
    defaultValue: 300,
    parseJson: parsePositiveFiniteNumber,
    parseEnv: parsePositiveIntString
  },
  showRepoButton: {
    key: "showRepoButton",
    envVar: "AGY_DISCORD_SHOW_REPO_BUTTON",
    scope: "workspace",
    inPluginConfig: true,
    defaultValue: true,
    parseJson: parseStrictJsonBoolean,
    parseEnv: parseEnvBoolean
  },
  techStackIcons: {
    key: "techStackIcons",
    envVar: "AGY_DISCORD_TECH_STACK_ICONS",
    scope: "workspace",
    inPluginConfig: true,
    defaultValue: "auto",
    parseJson: parseTechStackIcons,
    parseEnv: parseTechStackIcons
  },
  techStackIconSlot: {
    key: "techStackIconSlot",
    envVar: "AGY_DISCORD_TECH_STACK_ICON_SLOT",
    scope: "workspace",
    inPluginConfig: true,
    defaultValue: "small",
    parseJson: parseTechStackIconSlot,
    parseEnv: parseTechStackIconSlot
  },
  showBranchUrl: {
    key: "showBranchUrl",
    envVar: "AGY_DISCORD_SHOW_BRANCH_URL",
    scope: "workspace",
    inPluginConfig: true,
    defaultValue: true,
    parseJson: parseStrictJsonBoolean,
    parseEnv: parseEnvBoolean
  },
  customButtonLabel: {
    key: "customButtonLabel",
    envVar: "AGY_DISCORD_CUSTOM_BUTTON_LABEL",
    scope: "workspace",
    inPluginConfig: true,
    parseJson: parseOptionalNonEmptyString,
    parseEnv: parseOptionalNonEmptyString
  },
  customButtonUrl: {
    key: "customButtonUrl",
    envVar: "AGY_DISCORD_CUSTOM_BUTTON_URL",
    scope: "workspace",
    inPluginConfig: true,
    parseJson: parseOptionalNonEmptyString,
    parseEnv: parseOptionalNonEmptyString
  },
  notifyMinSeconds: {
    key: "notifyMinSeconds",
    envVar: "AGY_DISCORD_NOTIFY_MIN_SECONDS",
    scope: "workspace",
    inPluginConfig: true,
    defaultValue: 180,
    parseJson: parsePositiveIntNumber,
    parseEnv: parsePositiveIntString
  }
};
var SCHEMA_ENTRIES = Object.values(CONFIG_SCHEMA);
function buildDefaultConfig() {
  const defaults = {};
  for (const entry of SCHEMA_ENTRIES) {
    if (entry.inPluginConfig && "defaultValue" in entry && entry.defaultValue !== void 0) {
      defaults[entry.key] = entry.defaultValue;
    }
  }
  return defaults;
}
var DEFAULT_CONFIG = buildDefaultConfig();
var DEFAULT_WATCHDOG_TIMEOUT_MS = CONFIG_SCHEMA.watchdogTimeoutSeconds.defaultValue * 1e3;
var DEFAULT_SUBAGENT_TTL_MS = CONFIG_SCHEMA.subagentTtlSeconds.defaultValue * 1e3;
var WORKSPACE_OVERRIDE_KEYS = SCHEMA_ENTRIES.filter((entry) => entry.scope === "workspace").map((entry) => entry.key);
var GLOBAL_PLUGIN_OVERRIDE_KEYS = SCHEMA_ENTRIES.filter((entry) => entry.inPluginConfig).map((entry) => entry.key);
function normalizePrivacyCoupling(overrides) {
  if (overrides.privacyProfile !== void 0) {
    overrides.privacyMode = overrides.privacyProfile === "stealth";
  } else if (overrides.privacyMode !== void 0) {
    overrides.privacyProfile = overrides.privacyMode ? "stealth" : "balanced";
  }
}
function pickPluginKeys(overrides, keys) {
  const result = {};
  for (const key of keys) {
    const value = overrides[key];
    if (value !== void 0) {
      result[key] = value;
    }
  }
  return result;
}
function toWorkspaceOverrides(overrides) {
  return pickPluginKeys(overrides, WORKSPACE_OVERRIDE_KEYS);
}
function toPluginOverrides(overrides) {
  return pickPluginKeys(overrides, GLOBAL_PLUGIN_OVERRIDE_KEYS);
}
function parseConfigObject(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const data = raw;
  const overrides = {};
  for (const entry of SCHEMA_ENTRIES) {
    const parsed = entry.parseJson(data[entry.key]);
    if (parsed !== void 0) {
      overrides[entry.key] = parsed;
    }
  }
  normalizePrivacyCoupling(overrides);
  return overrides;
}
function parseConfigOverridesFromEnv(env = process.env) {
  const overrides = {};
  for (const entry of SCHEMA_ENTRIES) {
    const parsed = entry.parseEnv(env[entry.envVar]);
    if (parsed !== void 0) {
      overrides[entry.key] = parsed;
    }
  }
  normalizePrivacyCoupling(overrides);
  return overrides;
}
function canonicalizeValue(value) {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  if (value && typeof value === "object") {
    const record = value;
    const sorted = {};
    for (const key of Object.keys(record).sort()) {
      const prop = record[key];
      if (prop !== void 0) {
        sorted[key] = canonicalizeValue(prop);
      }
    }
    return sorted;
  }
  return value;
}
function computeConfigFingerprint(objOrRaw) {
  if (objOrRaw === void 0 || objOrRaw === null) {
    return "";
  }
  let target = objOrRaw;
  if (typeof objOrRaw === "string") {
    const trimmed = objOrRaw.replace(/^\uFEFF/, "").trim();
    if (trimmed.length === 0) {
      return "";
    }
    try {
      target = JSON.parse(trimmed);
    } catch {
      return "";
    }
  }
  if (target === null || typeof target !== "object" || Array.isArray(target)) {
    return "";
  }
  try {
    const serialized = JSON.stringify(canonicalizeValue(target));
    if (typeof serialized !== "string") {
      return "";
    }
    return crypto2.createHash("sha256").update(serialized, "utf8").digest("hex");
  } catch {
    return "";
  }
}
var ConfigFingerprintTracker = class {
  _lastKnownHash = "";
  _selfWrittenHash = "";
  constructor(initialObjOrRaw) {
    if (initialObjOrRaw !== void 0) {
      this._lastKnownHash = computeConfigFingerprint(initialObjOrRaw);
    }
  }
  get lastHash() {
    return this._lastKnownHash;
  }
  get selfHash() {
    return this._selfWrittenHash;
  }
  setBaseline(objOrRaw) {
    const hash = computeConfigFingerprint(objOrRaw);
    this._lastKnownHash = hash;
    this._selfWrittenHash = "";
    return hash;
  }
  markSelfWrite(objOrRaw) {
    const hash = computeConfigFingerprint(objOrRaw);
    if (hash) {
      this._selfWrittenHash = hash;
      this._lastKnownHash = hash;
    }
    return hash;
  }
  checkAndUpdate(objOrRaw) {
    const hash = computeConfigFingerprint(objOrRaw);
    if (!hash) {
      return { changed: false, hash: "", isSelfWrite: false };
    }
    if (this._selfWrittenHash && hash === this._selfWrittenHash) {
      this._selfWrittenHash = "";
      this._lastKnownHash = hash;
      return { changed: false, hash, isSelfWrite: true };
    }
    this._selfWrittenHash = "";
    if (hash === this._lastKnownHash) {
      return { changed: false, hash, isSelfWrite: false };
    }
    this._lastKnownHash = hash;
    return { changed: true, hash, isSelfWrite: false };
  }
};

// src/config.ts
var DEFAULT_WATCH_DEBOUNCE_MS = 150;
var ALL_CONFIG_KEYS = new Set(Object.keys(CONFIG_SCHEMA));
var WORKSPACE_OVERRIDE_KEY_SET = new Set(WORKSPACE_OVERRIDE_KEYS);
function isEnoent2(err) {
  return err?.code === "ENOENT";
}
function readExistingObjectStrictForWrite(filePath) {
  assertNoSymlinkInChainSync(filePath, { expectDir: false });
  let raw;
  try {
    raw = fs2.readFileSync(filePath, "utf-8").replace(/^\uFEFF/, "");
  } catch (err) {
    if (isEnoent2(err)) {
      return {};
    }
    throw err;
  }
  if (raw.trim().length === 0) {
    return {};
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Refusing to overwrite malformed JSON config (${path2.basename(filePath)})`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      `Refusing to overwrite malformed JSON config (${path2.basename(filePath)}): expected a JSON object`
    );
  }
  return parsed;
}
function applyRemoveKeys(merged, removeKeys, allowedKeys, parsedUpdates) {
  if (!removeKeys || removeKeys.length === 0) {
    return;
  }
  const hasExplicitPrivacy = parsedUpdates.privacyProfile !== void 0 || parsedUpdates.privacyMode !== void 0;
  for (const key of removeKeys) {
    if (!allowedKeys.has(key)) {
      continue;
    }
    delete merged[key];
    if (key === "privacyProfile" && !hasExplicitPrivacy) {
      delete merged.privacyMode;
    }
  }
}
function matchesWatchedFilename(filename, targetBasename) {
  if (filename === null || filename === void 0) {
    return true;
  }
  const rawName = Buffer.isBuffer(filename) ? filename.toString("utf8") : filename;
  if (!rawName) {
    return true;
  }
  const eventBase = path2.basename(rawName);
  if (process.platform === "win32") {
    return eventBase.toLowerCase() === targetBasename.toLowerCase();
  }
  return eventBase === targetBasename;
}
function getGlobalConfigPath(homedir = os2.homedir()) {
  return path2.join(homedir, ".gemini", "antigravity-discord-rpc.json");
}
function getWorkspaceConfigPath(cwd) {
  return path2.join(path2.resolve(cwd), ".agents", "discord-rpc.json");
}
function loadConfigFileStrict(filePath) {
  let raw;
  try {
    raw = fs2.readFileSync(filePath, "utf-8").replace(/^\uFEFF/, "");
  } catch (err) {
    if (isEnoent2(err)) {
      return { ok: false, missing: true, overrides: {} };
    }
    return { ok: false, overrides: {} };
  }
  if (raw.trim().length === 0) {
    return { ok: false, overrides: {} };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, overrides: {} };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, overrides: {} };
  }
  return {
    ok: true,
    overrides: parseConfigObject(parsed)
  };
}
function loadConfigFile(filePath) {
  return loadConfigFileStrict(filePath).overrides;
}
function writeGlobalConfigAtomic(filePath, updates, options) {
  const resolvedPath = path2.resolve(filePath);
  const existing = readExistingObjectStrictForWrite(resolvedPath);
  const existingOverrides = parseConfigObject(existing);
  const parsedUpdates = parseConfigObject(updates);
  const merged = {
    ...existingOverrides,
    ...parsedUpdates
  };
  applyRemoveKeys(merged, options?.removeKeys, ALL_CONFIG_KEYS, parsedUpdates);
  writeFileAtomicSync(resolvedPath, `${JSON.stringify(merged, null, 2)}
`, { mode: 384 });
  return toPluginOverrides(merged);
}
function writeWorkspaceConfigAtomic(cwd, updates, options) {
  const filePath = getWorkspaceConfigPath(cwd);
  const agentsDir = path2.dirname(filePath);
  assertNoSymlinkInChainSync(agentsDir, { expectDir: true });
  const existing = readExistingObjectStrictForWrite(filePath);
  const existingWs = toWorkspaceOverrides(parseConfigObject(existing));
  const parsedUpdates = toWorkspaceOverrides(parseConfigObject(updates));
  const merged = {
    ...existingWs,
    ...parsedUpdates
  };
  applyRemoveKeys(merged, options?.removeKeys, WORKSPACE_OVERRIDE_KEY_SET, parsedUpdates);
  const filtered = toWorkspaceOverrides(merged);
  assertNoSymlinkInChainSync(agentsDir, { expectDir: true });
  fs2.mkdirSync(agentsDir, { recursive: true });
  writeFileAtomicSync(filePath, `${JSON.stringify(filtered, null, 2)}
`, { mode: 384 });
  return filtered;
}
function loadDaemonConfig(options = {}) {
  const env = options.env ?? process.env;
  const globalPath = options.globalConfigPath ?? getGlobalConfigPath();
  const globalRaw = loadConfigFile(globalPath);
  const envRaw = parseConfigOverridesFromEnv(env);
  const globalConfig = toPluginOverrides(globalRaw);
  const envOverrides = toPluginOverrides(envRaw);
  const config = {
    ...DEFAULT_CONFIG,
    ...globalConfig,
    ...envOverrides
  };
  const watchdogSeconds = envRaw.watchdogTimeoutSeconds ?? globalRaw.watchdogTimeoutSeconds;
  const subagentTtlSeconds = envRaw.subagentTtlSeconds ?? globalRaw.subagentTtlSeconds;
  return {
    config,
    globalConfig,
    envOverrides,
    watchdogMs: watchdogSeconds !== void 0 ? watchdogSeconds * 1e3 : DEFAULT_WATCHDOG_TIMEOUT_MS,
    subagentTtlMs: subagentTtlSeconds !== void 0 ? subagentTtlSeconds * 1e3 : DEFAULT_SUBAGENT_TTL_MS
  };
}
var GlobalConfigWatcher = class {
  globalConfigPath;
  debounceMs;
  onChange;
  onWarning;
  tracker = new ConfigFingerprintTracker();
  watcher = null;
  debounceTimer = null;
  constructor(options) {
    this.globalConfigPath = path2.resolve(options.globalConfigPath ?? getGlobalConfigPath());
    this.debounceMs = typeof options.debounceMs === "number" && Number.isFinite(options.debounceMs) && options.debounceMs >= 0 ? options.debounceMs : DEFAULT_WATCH_DEBOUNCE_MS;
    this.onChange = options.onChange;
    this.onWarning = options.onWarning;
  }
  start() {
    if (this.watcher) {
      return;
    }
    const initial = loadConfigFileStrict(this.globalConfigPath);
    this.tracker.setBaseline(initial.ok ? toPluginOverrides(initial.overrides) : {});
    const watchDir = resolveSafeWatchDir(path2.dirname(this.globalConfigPath));
    const targetBasename = path2.basename(this.globalConfigPath);
    try {
      if (!fs2.existsSync(watchDir)) {
        return;
      }
      const watcher = fs2.watch(watchDir, { persistent: false }, (_eventType, filename) => {
        if (!matchesWatchedFilename(filename, targetBasename)) {
          return;
        }
        this.scheduleReload();
      });
      watcher.on("error", () => {
        this.onWarning?.("Global config directory watcher encountered an error; stopping watcher.");
        this.stop();
      });
      this.watcher = watcher;
    } catch {
    }
  }
  markSelfWrite(objOrRaw) {
    return this.tracker.markSelfWrite(objOrRaw);
  }
  stop() {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
      }
      this.watcher = null;
    }
  }
  scheduleReload() {
    if (!this.watcher) {
      return;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      if (!this.watcher) {
        return;
      }
      this.handleReload();
    }, this.debounceMs);
    this.debounceTimer.unref?.();
  }
  handleReload() {
    const loaded = loadConfigFileStrict(this.globalConfigPath);
    if (loaded.missing) {
      const result2 = this.tracker.checkAndUpdate({});
      if (result2.changed) {
        this.onChange({});
      }
      return;
    }
    if (!loaded.ok) {
      this.onWarning?.(
        `Ignoring malformed or incomplete global config (${path2.basename(this.globalConfigPath)}); keeping previous configuration.`
      );
      return;
    }
    const pluginOverrides = toPluginOverrides(loaded.overrides);
    const result = this.tracker.checkAndUpdate(pluginOverrides);
    if (result.changed) {
      this.onChange(pluginOverrides);
    }
  }
};

// src/discord-ipc.ts
import crypto3 from "node:crypto";
import { EventEmitter } from "node:events";
import fs3 from "node:fs";
import net from "node:net";
import path3 from "node:path";
var DISCORD_IPC_OPCODE = {
  HANDSHAKE: 0,
  FRAME: 1,
  CLOSE: 2,
  PING: 3,
  PONG: 4
};
var MAX_IPC_FRAME_BYTES = 1048576;
var HEADER_BYTES = 8;
var DEFAULT_PIPE_IDS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
var LINUX_FLATPAK_DIRS = [
  "app/com.discordapp.Discord",
  "app/com.discordapp.DiscordCanary",
  "app/com.discordapp.DiscordPTB",
  "app/dev.vencord.Vesktop"
];
var DEFAULT_CONNECT_TIMEOUT_MS = 1e3;
var DEFAULT_HANDSHAKE_TIMEOUT_MS = 5e3;
var DEFAULT_REQUEST_TIMEOUT_MS = 5e3;
var DEFAULT_HEARTBEAT_INTERVAL_MS = 15e3;
var DEFAULT_HEARTBEAT_TIMEOUT_MS = 3e4;
function encodeIpcFrame(op, payload) {
  const serialized = payload === void 0 ? "{}" : JSON.stringify(payload);
  const body = Buffer.from(serialized, "utf-8");
  const header = Buffer.allocUnsafe(HEADER_BYTES);
  header.writeUInt32LE(op, 0);
  header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}
function decodeIpcFrames(buffer, maxFrameBytes = MAX_IPC_FRAME_BYTES) {
  const frames = [];
  let offset = 0;
  while (offset + HEADER_BYTES <= buffer.length) {
    const op = buffer.readUInt32LE(offset);
    const bodyLen = buffer.readUInt32LE(offset + 4);
    if (bodyLen > maxFrameBytes) {
      return {
        frames,
        rest: Buffer.alloc(0),
        oversized: true
      };
    }
    const frameEnd = offset + HEADER_BYTES + bodyLen;
    if (frameEnd > buffer.length) {
      break;
    }
    const bodyText = buffer.subarray(offset + HEADER_BYTES, frameEnd).toString("utf-8");
    offset = frameEnd;
    try {
      const data = JSON.parse(bodyText);
      frames.push({ op, data });
    } catch {
    }
  }
  const rest = offset === 0 ? buffer : offset >= buffer.length ? Buffer.alloc(0) : Buffer.from(buffer.subarray(offset));
  return {
    frames,
    rest,
    oversized: false
  };
}
function extractPipeLabel(socketPath) {
  const trimmed = socketPath.replace(/[\\/]+$/, "");
  const lastSep = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return lastSep >= 0 ? trimmed.slice(lastSep + 1) : trimmed;
}
function normalizePosixRuntimeDir(dir, resolveRealPath) {
  let candidate = dir;
  if (resolveRealPath) {
    try {
      candidate = fs3.realpathSync(dir);
    } catch {
      candidate = dir;
    }
  }
  const normalized = path3.posix.normalize(candidate.replace(/\\/g, "/"));
  return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
}
function getDiscordIpcCandidatePaths(options) {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  let pipeIds = DEFAULT_PIPE_IDS;
  if (options?.pipeId !== void 0) {
    if (!Number.isInteger(options.pipeId) || options.pipeId < 0 || options.pipeId > 9) {
      throw new RangeError("Discord IPC pipeId must be an integer between 0 and 9");
    }
    pipeIds = [options.pipeId];
  }
  if (platform === "win32") {
    return pipeIds.map((id) => `\\\\?\\pipe\\discord-ipc-${id}`);
  }
  const rawDirs = [env.XDG_RUNTIME_DIR, env.TMPDIR, env.TMP, env.TEMP, "/tmp"];
  const resolveRealPath = platform === process.platform;
  const runtimeDirs = /* @__PURE__ */ new Set();
  for (const raw of rawDirs) {
    if (typeof raw !== "string" || raw.trim().length === 0) {
      continue;
    }
    runtimeDirs.add(normalizePosixRuntimeDir(raw.trim(), resolveRealPath));
  }
  const candidates = /* @__PURE__ */ new Set();
  for (const dir of runtimeDirs) {
    for (const id of pipeIds) {
      candidates.add(path3.posix.join(dir, `discord-ipc-${id}`));
      if (platform === "linux") {
        candidates.add(path3.posix.join(dir, "snap.discord", `discord-ipc-${id}`));
        for (const flatpakDir of LINUX_FLATPAK_DIRS) {
          candidates.add(path3.posix.join(dir, flatpakDir, `discord-ipc-${id}`));
        }
      }
    }
  }
  return [...candidates];
}
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function extractProtocolError(data, fallback) {
  if (isRecord(data)) {
    const inner = data.data;
    if (isRecord(inner) && typeof inner.message === "string" && inner.message.trim().length > 0) {
      return inner.message;
    }
    if (typeof data.message === "string" && data.message.trim().length > 0) {
      return data.message;
    }
  }
  return fallback;
}
function mapActivityPayload(payload) {
  const activity = {
    type: 0,
    instance: false
  };
  if (payload.details !== void 0) {
    activity.details = payload.details;
  }
  if (payload.state !== void 0) {
    activity.state = payload.state;
  }
  if (payload.startTimestamp !== void 0) {
    const start = payload.startTimestamp instanceof Date ? payload.startTimestamp.getTime() : payload.startTimestamp;
    activity.timestamps = { start };
  }
  const assets = {};
  if (payload.largeImageKey !== void 0) assets.large_image = payload.largeImageKey;
  if (payload.largeImageText !== void 0) assets.large_text = payload.largeImageText;
  if (payload.smallImageKey !== void 0) assets.small_image = payload.smallImageKey;
  if (payload.smallImageText !== void 0) assets.small_text = payload.smallImageText;
  if (Object.keys(assets).length > 0) {
    activity.assets = assets;
  }
  const party = {};
  if (payload.partyId !== void 0) {
    party.id = payload.partyId;
  }
  if (payload.partySize !== void 0 && payload.partyMax !== void 0) {
    party.size = [payload.partySize, payload.partyMax];
  }
  if (Object.keys(party).length > 0) {
    activity.party = party;
  }
  if (Array.isArray(payload.buttons) && payload.buttons.length > 0) {
    activity.buttons = payload.buttons.map((button) => ({
      label: button.label,
      url: button.url
    }));
  }
  return activity;
}
function detachAndDestroySocket(socket) {
  if (!socket) return;
  try {
    socket.setTimeout(0);
  } catch {
  }
  socket.removeAllListeners();
  socket.on("error", () => {
  });
  if (!socket.destroyed) {
    try {
      socket.destroy();
    } catch {
    }
  }
}
var NativeDiscordIpcClient = class extends EventEmitter {
  user;
  transport;
  clientId;
  pipeId;
  explicitCandidatePaths;
  connectTimeoutMs;
  handshakeTimeoutMs;
  requestTimeoutMs;
  heartbeatIntervalMs;
  heartbeatTimeoutMs;
  pid;
  transportEmitter = new EventEmitter();
  socket = null;
  cancelActiveProbe = null;
  readBuffer = Buffer.alloc(0);
  _connectedPipe;
  connected = false;
  destroyed = false;
  disconnectNotified = false;
  loginPromise = null;
  handshakeResolve = null;
  handshakeReject = null;
  handshakeTimer = null;
  heartbeatIntervalTimer = null;
  heartbeatTimeoutTimer = null;
  pendingPongNonce = null;
  pendingRequests = /* @__PURE__ */ new Map();
  constructor(options) {
    super();
    this.clientId = options.clientId;
    this.pipeId = options.pipeId;
    this.explicitCandidatePaths = options.candidatePaths;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
    this.pid = options.pid ?? process.pid;
    this.user = {
      setActivity: (payload) => this.sendRequest("SET_ACTIVITY", {
        pid: this.pid,
        activity: mapActivityPayload(payload)
      }),
      clearActivity: () => this.sendRequest("SET_ACTIVITY", {
        pid: this.pid,
        activity: null
      })
    };
    this.transport = {
      on: (event, listener) => this.transportEmitter.on(event, listener),
      removeAllListeners: () => this.transportEmitter.removeAllListeners()
    };
  }
  get connectedPipe() {
    return this._connectedPipe;
  }
  /**
   * Connects to the first available Discord IPC pipe, completes the v1 handshake,
   * starts the unref'd PING/PONG heartbeat loop, and emits "ready".
   */
  login() {
    if (this.destroyed) {
      return Promise.reject(new Error("NativeDiscordIpcClient has been destroyed"));
    }
    if (this.connected) {
      return Promise.resolve();
    }
    if (this.loginPromise) {
      return this.loginPromise;
    }
    this.loginPromise = this.performLogin().finally(() => {
      this.loginPromise = null;
    });
    return this.loginPromise;
  }
  /**
   * Idempotently closes the IPC connection, sends a best-effort OP_CLOSE frame,
   * clears all timers, rejects pending promises, and detaches event listeners.
   */
  async destroy() {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.connected = false;
    this._connectedPipe = void 0;
    this.readBuffer = Buffer.alloc(0);
    this.clearHeartbeatTimers();
    this.clearHandshakeTimer();
    if (this.cancelActiveProbe) {
      const cancel = this.cancelActiveProbe;
      this.cancelActiveProbe = null;
      cancel();
    }
    const sock = this.socket;
    this.socket = null;
    if (sock) {
      if (!sock.destroyed && sock.writable) {
        try {
          sock.write(encodeIpcFrame(DISCORD_IPC_OPCODE.CLOSE, {}));
        } catch {
        }
      }
      detachAndDestroySocket(sock);
    }
    const destroyError = new Error("Discord IPC client destroyed");
    this.rejectPendingHandshake(destroyError);
    this.rejectPendingRequests(destroyError);
    this.removeAllListeners();
    this.on("error", () => {
    });
    this.transportEmitter.removeAllListeners();
    this.transportEmitter.on("error", () => {
    });
  }
  async performLogin() {
    const useDefaultDiscovery = this.explicitCandidatePaths === void 0;
    const candidates = useDefaultDiscovery ? getDiscordIpcCandidatePaths({ pipeId: this.pipeId }) : this.explicitCandidatePaths;
    let chosenPath = null;
    let connectedSocket = null;
    for (const candidate of candidates) {
      if (this.destroyed) {
        throw new Error("NativeDiscordIpcClient has been destroyed");
      }
      if (useDefaultDiscovery && process.platform !== "win32" && !fs3.existsSync(candidate)) {
        continue;
      }
      const sock = await this.probeCandidate(candidate);
      if (sock) {
        chosenPath = candidate;
        connectedSocket = sock;
        break;
      }
    }
    if (!connectedSocket || !chosenPath) {
      throw new Error("Could not connect to Discord IPC pipe (discord-ipc-0..9)");
    }
    if (this.destroyed) {
      detachAndDestroySocket(connectedSocket);
      throw new Error("NativeDiscordIpcClient has been destroyed");
    }
    this.disconnectNotified = false;
    this.readBuffer = Buffer.alloc(0);
    this.socket = connectedSocket;
    this.attachSocketHandlers(connectedSocket);
    await this.performHandshake(connectedSocket);
    if (this.destroyed || this.socket !== connectedSocket || this.disconnectNotified) {
      throw new Error(
        this.destroyed ? "NativeDiscordIpcClient has been destroyed" : "Discord IPC disconnected during handshake"
      );
    }
    this.connected = true;
    this._connectedPipe = extractPipeLabel(chosenPath);
    this.startHeartbeat();
    this.emit("ready");
  }
  probeCandidate(pipePath) {
    return new Promise((resolve) => {
      let settled = false;
      let sock = null;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (this.cancelActiveProbe === cancel) {
          this.cancelActiveProbe = null;
        }
        if (sock && result !== sock) {
          detachAndDestroySocket(sock);
        } else if (sock) {
          try {
            sock.setTimeout(0);
          } catch {
          }
          sock.removeAllListeners();
          sock.on("error", () => {
          });
        }
        resolve(result);
      };
      const cancel = () => finish(null);
      this.cancelActiveProbe = cancel;
      try {
        sock = net.createConnection(pipePath);
        sock.setTimeout(this.connectTimeoutMs);
        sock.once("connect", () => finish(this.destroyed ? null : sock));
        sock.once("timeout", () => finish(null));
        sock.once("error", () => finish(null));
        sock.once("close", () => finish(null));
      } catch {
        finish(null);
      }
    });
  }
  attachSocketHandlers(socket) {
    socket.removeAllListeners();
    socket.on("data", (chunk) => {
      if (this.socket !== socket || this.destroyed) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf-8");
      this.readBuffer = this.readBuffer.length === 0 ? buf : Buffer.concat([this.readBuffer, buf]);
      const decoded = decodeIpcFrames(this.readBuffer, MAX_IPC_FRAME_BYTES);
      if (decoded.oversized) {
        this.readBuffer = Buffer.alloc(0);
        this.handleDisconnect(
          new Error(`Discord IPC frame exceeded ${MAX_IPC_FRAME_BYTES} bytes`),
          true
        );
        return;
      }
      this.readBuffer = decoded.rest;
      for (const frame of decoded.frames) {
        if (this.socket !== socket || this.destroyed) return;
        this.handleIncomingFrame(frame);
      }
    });
    socket.on("error", (err) => {
      if (this.socket !== socket || this.destroyed) return;
      this.handleDisconnect(err, true);
    });
    socket.on("close", () => {
      if (this.socket !== socket || this.destroyed) return;
      this.handleDisconnect(void 0, false);
    });
  }
  performHandshake(socket) {
    return new Promise((resolve, reject) => {
      this.handshakeResolve = resolve;
      this.handshakeReject = reject;
      this.handshakeTimer = setTimeout(() => {
        this.handshakeTimer = null;
        this.handleDisconnect(
          new Error(`Discord IPC handshake timed out after ${this.handshakeTimeoutMs}ms`),
          false
        );
      }, this.handshakeTimeoutMs);
      this.handshakeTimer.unref();
      try {
        socket.write(
          encodeIpcFrame(DISCORD_IPC_OPCODE.HANDSHAKE, {
            v: 1,
            client_id: this.clientId
          })
        );
      } catch (err) {
        const writeErr = err instanceof Error ? err : new Error(String(err));
        this.handleDisconnect(writeErr, false);
      }
    });
  }
  handleIncomingFrame(frame) {
    if (frame.op === DISCORD_IPC_OPCODE.PING) {
      if (this.socket && !this.socket.destroyed && this.socket.writable) {
        try {
          this.socket.write(encodeIpcFrame(DISCORD_IPC_OPCODE.PONG, frame.data));
        } catch {
        }
      }
      return;
    }
    if (frame.op === DISCORD_IPC_OPCODE.PONG) {
      if (this.pendingPongNonce !== null && frame.data === this.pendingPongNonce) {
        this.pendingPongNonce = null;
        if (this.heartbeatTimeoutTimer) {
          clearTimeout(this.heartbeatTimeoutTimer);
          this.heartbeatTimeoutTimer = null;
        }
      }
      return;
    }
    if (frame.op === DISCORD_IPC_OPCODE.CLOSE) {
      const msg = extractProtocolError(frame.data, "Discord IPC closed by server");
      this.handleDisconnect(new Error(msg), false);
      return;
    }
    if (frame.op !== DISCORD_IPC_OPCODE.FRAME || !isRecord(frame.data)) {
      return;
    }
    const evt = frame.data.evt;
    if (this.handshakeResolve && this.handshakeReject) {
      if (evt === "READY") {
        const resolve = this.handshakeResolve;
        this.clearHandshakeState();
        resolve();
        return;
      }
      if (evt === "ERROR") {
        const msg = extractProtocolError(frame.data, "Discord IPC handshake error");
        this.handleDisconnect(new Error(msg), false);
        return;
      }
      return;
    }
    const nonce = frame.data.nonce;
    if (typeof nonce === "string") {
      const pending = this.pendingRequests.get(nonce);
      if (!pending) return;
      this.pendingRequests.delete(nonce);
      clearTimeout(pending.timer);
      if (evt === "ERROR") {
        pending.reject(new Error(extractProtocolError(frame.data, "Discord IPC request error")));
      } else {
        pending.resolve(frame.data);
      }
    }
  }
  sendRequest(cmd, args) {
    if (this.destroyed || !this.connected || !this.socket || this.socket.destroyed) {
      return Promise.reject(new Error("Discord IPC client is not connected"));
    }
    const nonce = crypto3.randomUUID();
    const socket = this.socket;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(nonce);
        reject(
          new Error(`Discord IPC request "${cmd}" timed out after ${this.requestTimeoutMs}ms`)
        );
      }, this.requestTimeoutMs);
      timer.unref();
      this.pendingRequests.set(nonce, { resolve, reject, timer });
      try {
        socket.write(encodeIpcFrame(DISCORD_IPC_OPCODE.FRAME, { cmd, args, nonce }));
      } catch (err) {
        this.pendingRequests.delete(nonce);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }
  startHeartbeat() {
    this.clearHeartbeatTimers();
    if (this.heartbeatIntervalMs <= 0 || this.heartbeatTimeoutMs <= 0) {
      return;
    }
    this.heartbeatIntervalTimer = setInterval(() => {
      if (this.destroyed || !this.connected || !this.socket || this.socket.destroyed) {
        this.clearHeartbeatTimers();
        return;
      }
      if (this.pendingPongNonce !== null) {
        return;
      }
      const nonce = crypto3.randomUUID();
      this.pendingPongNonce = nonce;
      this.heartbeatTimeoutTimer = setTimeout(() => {
        this.heartbeatTimeoutTimer = null;
        this.handleDisconnect(
          new Error(`Discord IPC heartbeat timed out after ${this.heartbeatTimeoutMs}ms`),
          false
        );
      }, this.heartbeatTimeoutMs);
      this.heartbeatTimeoutTimer.unref();
      try {
        this.socket.write(encodeIpcFrame(DISCORD_IPC_OPCODE.PING, nonce));
      } catch (err) {
        this.handleDisconnect(err instanceof Error ? err : new Error(String(err)), true);
      }
    }, this.heartbeatIntervalMs);
    this.heartbeatIntervalTimer.unref();
  }
  handleDisconnect(err, emitError) {
    if (this.destroyed) return;
    const hadSession = this.connected || this.socket !== null;
    if (!hadSession && this.disconnectNotified) return;
    this.disconnectNotified = true;
    this.connected = false;
    this._connectedPipe = void 0;
    this.readBuffer = Buffer.alloc(0);
    this.clearHeartbeatTimers();
    this.clearHandshakeTimer();
    const sock = this.socket;
    this.socket = null;
    detachAndDestroySocket(sock);
    const disconnectError = err ?? new Error("Discord IPC socket closed");
    this.rejectPendingHandshake(disconnectError);
    this.rejectPendingRequests(disconnectError);
    if (emitError && err && this.listenerCount("error") > 0) {
      this.emit("error", err);
    }
    if (hadSession) {
      this.emit("disconnected");
    }
  }
  clearHandshakeTimer() {
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
  }
  clearHandshakeState() {
    this.clearHandshakeTimer();
    this.handshakeResolve = null;
    this.handshakeReject = null;
  }
  rejectPendingHandshake(err) {
    const reject = this.handshakeReject;
    this.clearHandshakeState();
    if (reject) {
      reject(err);
    }
  }
  rejectPendingRequests(err) {
    for (const [nonce, pending] of this.pendingRequests.entries()) {
      this.pendingRequests.delete(nonce);
      clearTimeout(pending.timer);
      pending.reject(err);
    }
  }
  clearHeartbeatTimers() {
    if (this.heartbeatIntervalTimer) {
      clearInterval(this.heartbeatIntervalTimer);
      this.heartbeatIntervalTimer = null;
    }
    if (this.heartbeatTimeoutTimer) {
      clearTimeout(this.heartbeatTimeoutTimer);
      this.heartbeatTimeoutTimer = null;
    }
    this.pendingPongNonce = null;
  }
};

// src/host-config.ts
import fs4 from "node:fs";
import os3 from "node:os";
import path4 from "node:path";
import { fileURLToPath } from "node:url";
var DEFAULT_PLUGIN_DIR_NAMES = [
  "antigravity-discord-presence",
  "antigravity-discord-rich-presence"
];
var DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
var MAX_CACHE_ENTRIES = 16;
var PROTOTYPE_KEYS = /* @__PURE__ */ new Set(["__proto__", "constructor", "prototype"]);
var hostConfigCache = /* @__PURE__ */ new Map();
function isPlainObject(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
function buildCandidateKeys(options) {
  const primaryDir = options?.pluginDirName !== void 0 ? options.pluginDirName : inferInstalledPluginDirName();
  const fallbacks = options?.fallbackDirNames ?? DEFAULT_PLUGIN_DIR_NAMES;
  const candidateKeys = [];
  const seen = /* @__PURE__ */ new Set();
  const addKey = (key) => {
    if (typeof key !== "string" || key.length === 0 || seen.has(key)) {
      return;
    }
    seen.add(key);
    candidateKeys.push(key);
  };
  addKey(primaryDir);
  for (const fallback of fallbacks) {
    addKey(fallback);
  }
  return candidateKeys;
}
function getHostConfigPath(homedir) {
  const home = homedir ?? os3.homedir();
  return path4.join(home, ".gemini", "config", "config.json");
}
function inferInstalledPluginDirName(modulePath) {
  let targetPath = modulePath;
  if (targetPath === void 0) {
    targetPath = fileURLToPath(import.meta.url);
  } else if (typeof targetPath !== "string" || targetPath.length === 0) {
    return void 0;
  } else if (targetPath.startsWith("file://")) {
    try {
      targetPath = fileURLToPath(targetPath);
    } catch {
      return void 0;
    }
  }
  const segments = targetPath.split(/[\\/]+/).filter(Boolean);
  const isWin32 = process.platform === "win32";
  for (let i = segments.length - 3; i >= 0; i--) {
    const segment = segments[i];
    const isPluginsDir = isWin32 ? segment.toLowerCase() === "plugins" : segment === "plugins";
    if (isPluginsDir) {
      const dirName = segments[i + 1];
      if (dirName && dirName !== "." && dirName !== "..") {
        return dirName;
      }
    }
  }
  return void 0;
}
function isPluginEnabledInHostConfig(options) {
  const candidateKeys = buildCandidateKeys(options);
  if (candidateKeys.length === 0) {
    return true;
  }
  const configPath = options?.configPath ?? getHostConfigPath();
  const resolvedPath = path4.resolve(configPath);
  const maxBytes = typeof options?.maxBytes === "number" && Number.isFinite(options.maxBytes) && options.maxBytes >= 0 ? options.maxBytes : DEFAULT_MAX_BYTES;
  let st;
  try {
    st = fs4.statSync(resolvedPath);
  } catch {
    return true;
  }
  if (!st.isFile() || st.size > maxBytes) {
    return true;
  }
  const sig = `${st.mtimeMs}:${st.size}:${st.ctimeMs}`;
  const cacheKey = `${resolvedPath}\0${candidateKeys.join("\0")}`;
  const cached = hostConfigCache.get(cacheKey);
  if (cached && cached.sig === sig) {
    hostConfigCache.delete(cacheKey);
    hostConfigCache.set(cacheKey, cached);
    return cached.enabled;
  }
  let enabled = true;
  try {
    let raw = fs4.readFileSync(resolvedPath, "utf8");
    if (raw.charCodeAt(0) === 65279) {
      raw = raw.slice(1);
    }
    const parsed = JSON.parse(raw);
    if (isPlainObject(parsed) && isPlainObject(parsed.plugins)) {
      const plugins = parsed.plugins;
      for (const key of candidateKeys) {
        if (PROTOTYPE_KEYS.has(key)) {
          continue;
        }
        if (!Object.prototype.hasOwnProperty.call(plugins, key)) {
          continue;
        }
        const entry = plugins[key];
        if (!isPlainObject(entry)) {
          continue;
        }
        enabled = entry.enabled !== false;
        break;
      }
    }
  } catch {
    return true;
  }
  if (hostConfigCache.has(cacheKey)) {
    hostConfigCache.delete(cacheKey);
  } else if (hostConfigCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = hostConfigCache.keys().next().value;
    if (oldestKey !== void 0) {
      hostConfigCache.delete(oldestKey);
    }
  }
  hostConfigCache.set(cacheKey, { sig, enabled });
  return enabled;
}

// src/ipc.ts
import net2 from "node:net";
import fs5 from "node:fs";
function getIpcAddress() {
  if (process.env.AGY_IPC_PATH) {
    return process.env.AGY_IPC_PATH;
  }
  if (process.env.AGY_DISCORD_RPC_PIPE) {
    return process.env.AGY_DISCORD_RPC_PIPE;
  }
  return process.platform === "win32" ? "\\\\.\\pipe\\agy-discord-rpc" : "/tmp/agy-discord-rpc.sock";
}
var IpcServer = class {
  path;
  onMessage;
  onQuery;
  onCommand;
  server = null;
  connections = /* @__PURE__ */ new Set();
  _isListening = false;
  constructor(socketPath) {
    this.path = socketPath || getIpcAddress();
  }
  get isListening() {
    return this._isListening;
  }
  /**
   * Starts listening on the configured named pipe or Unix socket.
   */
  async start() {
    if (this._isListening) return;
    if (process.platform !== "win32" && fs5.existsSync(this.path)) {
      const active = await probeSocketActive(this.path, 50);
      if (active) {
        const err = new Error(`EADDRINUSE: address already in use ${this.path}`);
        err.code = "EADDRINUSE";
        throw err;
      }
      try {
        fs5.unlinkSync(this.path);
      } catch {
      }
    }
    return new Promise((resolve, reject) => {
      const server = net2.createServer((socket) => {
        this.connections.add(socket);
        let buffer = "";
        socket.on("data", async (chunk) => {
          buffer += chunk.toString("utf-8");
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            let parsed;
            try {
              parsed = JSON.parse(trimmed);
            } catch {
              if (!socket.destroyed) {
                socket.write(JSON.stringify({ error: "invalid_json" }) + "\n");
              }
              continue;
            }
            try {
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof parsed.__query === "string") {
                const queryName = parsed.__query;
                if (queryName === "status" && this.onQuery) {
                  const data = await this.onQuery(parsed);
                  if (!socket.destroyed) {
                    socket.write(JSON.stringify({ ok: true, data }) + "\n");
                  }
                } else if (!socket.destroyed) {
                  socket.write(JSON.stringify({ ok: false, error: "unsupported_query" }) + "\n");
                }
                continue;
              }
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof parsed.__command === "string") {
                const commandName = parsed.__command;
                if (commandName === "yield_to_sidecar" && this.onCommand) {
                  const accepted = await this.onCommand(parsed);
                  if (!socket.destroyed) {
                    socket.write(JSON.stringify({ ok: Boolean(accepted) }) + "\n");
                  }
                } else if (!socket.destroyed) {
                  socket.write(JSON.stringify({ ok: false, error: "unsupported_command" }) + "\n");
                }
                continue;
              }
              if (this.onMessage) {
                await this.onMessage(parsed);
              }
              if (!socket.destroyed) {
                socket.write(JSON.stringify({ ok: true }) + "\n");
              }
            } catch {
              if (!socket.destroyed) {
                socket.write(JSON.stringify({ ok: false, error: "internal_error" }) + "\n");
              }
            }
          }
        });
        socket.on("error", () => {
          this.connections.delete(socket);
        });
        socket.on("close", () => {
          this.connections.delete(socket);
        });
      });
      server.once("error", (err) => {
        this._isListening = false;
        reject(err);
      });
      server.listen(this.path, () => {
        this._isListening = true;
        this.server = server;
        resolve();
      });
    });
  }
  /**
   * Closes all active connections and terminates the IPC server.
   */
  async stop() {
    if (!this.server && !this._isListening) return;
    for (const sock of this.connections) {
      try {
        sock.destroy();
      } catch {
      }
    }
    this.connections.clear();
    return new Promise((resolve) => {
      if (!this.server) {
        this._isListening = false;
        resolve();
        return;
      }
      this.server.close(() => {
        this._isListening = false;
        this.server = null;
        if (process.platform !== "win32" && fs5.existsSync(this.path)) {
          try {
            fs5.unlinkSync(this.path);
          } catch {
          }
        }
        resolve();
      });
    });
  }
};
function sendIpcMessage(payload, timeoutMs = 1e3, socketPath) {
  return new Promise((resolve) => {
    const targetPath = socketPath || getIpcAddress();
    let settled = false;
    let client;
    try {
      client = net2.createConnection(targetPath);
    } catch {
      resolve(false);
      return;
    }
    const finish = (result) => {
      if (!settled) {
        settled = true;
        try {
          client.destroy();
        } catch {
        }
        resolve(result);
      }
    };
    client.setTimeout(timeoutMs);
    client.on("connect", () => {
      const data = JSON.stringify(payload) + "\n";
      client.write(data, "utf-8");
    });
    client.on("data", () => {
      finish(true);
    });
    client.on("end", () => {
      finish(true);
    });
    client.on("timeout", () => {
      finish(false);
    });
    client.on("error", () => {
      finish(false);
    });
  });
}
function sendIpcRequest(payload, timeoutMs = 1e3, socketPath) {
  return new Promise((resolve) => {
    const targetPath = socketPath || getIpcAddress();
    let settled = false;
    let buffer = "";
    let client;
    try {
      client = net2.createConnection(targetPath);
    } catch {
      resolve(null);
      return;
    }
    const finish = (result) => {
      if (!settled) {
        settled = true;
        try {
          client.setTimeout(0);
        } catch {
        }
        client.removeAllListeners();
        client.on("error", () => {
        });
        try {
          client.destroy();
        } catch {
        }
        resolve(result);
      }
    };
    client.setTimeout(timeoutMs);
    client.on("connect", () => {
      try {
        client.write(JSON.stringify(payload) + "\n", "utf-8");
      } catch {
        finish(null);
      }
    });
    client.on("data", (chunk) => {
      buffer += chunk.toString("utf-8");
      const newlineIdx = buffer.indexOf("\n");
      if (newlineIdx === -1) {
        return;
      }
      const line = buffer.slice(0, newlineIdx).trim();
      if (!line) {
        finish(null);
        return;
      }
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof parsed.ok === "boolean") {
          finish(parsed);
        } else {
          finish(null);
        }
      } catch {
        finish(null);
      }
    });
    client.on("end", () => {
      finish(null);
    });
    client.on("timeout", () => {
      finish(null);
    });
    client.on("error", () => {
      finish(null);
    });
    client.on("close", () => {
      finish(null);
    });
  });
}
function probeSocketActive(socketPath, timeoutMs = 50) {
  return new Promise((resolve) => {
    let settled = false;
    let client = null;
    const finish = (result) => {
      if (!settled) {
        settled = true;
        if (client) {
          try {
            client.setTimeout(0);
          } catch {
          }
          client.removeAllListeners();
          client.on("error", () => {
          });
          try {
            client.destroy();
          } catch {
          }
        }
        resolve(result);
      }
    };
    try {
      client = net2.createConnection(socketPath);
      client.setTimeout(timeoutMs);
      client.once("connect", () => finish(true));
      client.once("timeout", () => finish(false));
      client.once("error", () => finish(false));
      client.once("close", () => finish(false));
    } catch {
      finish(false);
    }
  });
}

// src/logger.ts
import fs6 from "node:fs";
import os5 from "node:os";
import path6 from "node:path";

// src/sanitizer.ts
import os4 from "node:os";
import path5 from "node:path";
function sanitizeGitUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") {
    return void 0;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return void 0;
  }
  const scpMatch = trimmed.match(/^(?:([a-zA-Z0-9._-]+)@)?([a-zA-Z0-9._-]+):([a-zA-Z0-9._/~-]+?)(?:\.git)?\/?$/);
  if (scpMatch) {
    const [, user, host, repoPath] = scpMatch;
    if (host.length > 1 && (user || host.includes("."))) {
      const cleanPath = repoPath.replace(/^\/+/, "");
      return `https://${host}/${cleanPath}`;
    }
  }
  try {
    const parsed = new URL(trimmed);
    if (!["http:", "https:", "git:", "ssh:"].includes(parsed.protocol)) {
      return void 0;
    }
    const protocol = parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.protocol : "https:";
    parsed.username = "";
    parsed.password = "";
    const cleanPath = parsed.pathname.replace(/\.git\/?$/, "").replace(/\/+$/, "");
    if (!cleanPath || cleanPath === "/") {
      return `${protocol}//${parsed.host}`;
    }
    return `${protocol}//${parsed.host}${cleanPath}`;
  } catch {
    return void 0;
  }
}
var RAW_TOKEN_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{6,}\b/g,
  /\bAIza[A-Za-z0-9_-]{12,}\b/g,
  /\bxai-[A-Za-z0-9_-]{8,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{12,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9_]{12,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{20,}\b/g
];
function scrubSecrets(text, inlineUrlReplacement) {
  if (!text || typeof text !== "string") {
    return "";
  }
  let sanitized = text;
  sanitized = sanitized.replace(
    /https?:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api(?:\/v\d+)?\/webhooks\/\d+\/[^\s"']+/gi,
    "https://discord.com/api/webhooks/***/***"
  );
  sanitized = sanitized.replace(/(https?:\/\/)[^/\s@]+@/gi, inlineUrlReplacement);
  sanitized = sanitized.replace(
    /([?&](?:token|auth|signature|key|secret)=)[^&\s#"']+/gi,
    "$1***"
  );
  sanitized = sanitized.replace(
    /(\b(?:token|password|pass|secret|api[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key)\b\s*[:=]\s*)('[^']*'|"[^"]*"|[^\s'";&|]+)/gi,
    "$1***"
  );
  sanitized = sanitized.replace(
    /(^|\s)(--token|--password|--secret|--api[_-]?key)(\s+|=\s*)('[^']*'|"[^"]*"|[^\s'";&|]+)/gi,
    "$1$2$3***"
  );
  sanitized = sanitized.replace(/(Bearer\s+)[A-Za-z0-9_.~+/=-]+/gi, "$1***");
  for (const pattern of RAW_TOKEN_PATTERNS) {
    sanitized = sanitized.replace(pattern, "***");
  }
  return sanitized;
}
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function sanitizeSecretText(text) {
  return scrubSecrets(text, "$1***@");
}
function sanitizeHomeDirPaths(text, homeDir = os4.homedir()) {
  if (!text || typeof text !== "string") {
    return "";
  }
  if (!homeDir || typeof homeDir !== "string" || homeDir.length < 4) {
    return text;
  }
  const trimmedHome = homeDir.replace(/[\\/]+$/, "");
  if (trimmedHome.length < 4) {
    return text;
  }
  const forward = trimmedHome.replace(/\\/g, "/");
  const backslash = trimmedHome.replace(/\//g, "\\");
  const jsonEscaped = backslash.replace(/\\/g, "\\\\");
  const variants = Array.from(/* @__PURE__ */ new Set([trimmedHome, forward, backslash, jsonEscaped])).filter(Boolean).sort((a, b) => b.length - a.length);
  if (variants.length === 0) {
    return text;
  }
  const flags = process.platform === "win32" ? "gi" : "g";
  const pattern = new RegExp(variants.map(escapeRegExp).join("|"), flags);
  return text.replace(pattern, "<USER_HOME>");
}
function sanitizeLogLine(text, homeDir = os4.homedir()) {
  if (!text || typeof text !== "string") {
    return "";
  }
  const collapsed = text.replace(/[\r\n]+/g, " ");
  return sanitizeHomeDirPaths(sanitizeSecretText(collapsed), homeDir);
}
function sanitizeCommand(command, privacyMode = false) {
  if (!command || typeof command !== "string") {
    return "";
  }
  if (privacyMode) {
    const trimmed = command.trim();
    if (!trimmed) {
      return "";
    }
    let firstToken = "";
    if (trimmed.startsWith('"')) {
      const endIdx = trimmed.indexOf('"', 1);
      firstToken = endIdx !== -1 ? trimmed.slice(1, endIdx) : trimmed.slice(1);
    } else if (trimmed.startsWith("'")) {
      const endIdx = trimmed.indexOf("'", 1);
      firstToken = endIdx !== -1 ? trimmed.slice(1, endIdx) : trimmed.slice(1);
    } else {
      firstToken = trimmed.split(/\s+/)[0];
    }
    const base = path5.basename(firstToken.replace(/\\/g, "/"));
    return base.replace(/\.(exe|cmd|bat)$/i, "") || firstToken;
  }
  return scrubSecrets(command, "$1");
}
var SENSITIVE_DIR_SEGMENTS = /* @__PURE__ */ new Set([
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".azure"
]);
var SENSITIVE_SYSTEM_SUBPATHS = [
  /^\/etc\/(?:shadow|gshadow|master\.passwd|sudoers)(?:\/|$)/,
  /(?:^|\/)windows\/system32\/config\/(?:sam|system|security)(?:\/|$)/,
  /(?:^|\/)\.config\/(?:gcloud|gh)(?:\/|$)/,
  /(?:^|\/)library\/keychains(?:\/|$)/,
  /(?:^|\/)\.gemini\/config\/(?:config|mcp_config)\.json$/,
  /(?:^|\/)\.gemini\/antigravity\/state\.vscdb$/,
  /(?:^|\/)\.gemini\/antigravity\/conversations(?:\/|$)/
];
var SENSITIVE_BASENAMES = /* @__PURE__ */ new Set([
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".htpasswd",
  ".pgpass",
  ".git-credentials",
  ".claude.json",
  "kubeconfig",
  "mcp_config.json",
  "oauth_creds.json",
  "google_accounts.json",
  "secrets.json",
  "credentials.json",
  "auth.json",
  "token.json",
  "keys.txt",
  "state.vscdb",
  "transcript.jsonl",
  "transcript_full.jsonl",
  "cookies",
  "cookies-journal",
  "login data",
  "login data-journal",
  "local state",
  "web data",
  "antigravity-discord-rpc.json"
]);
var SENSITIVE_EXTENSIONS_RE = /\.(pem|key|p12|pfx|jks|keystore|ppk|kdbx|ovpn|vscdb|sqlite|sqlite3|db)$/i;
var SSH_PUBLIC_KEY_RE = /^id_(rsa|ed25519|ecdsa|dsa)(?:_sk)?\.pub$/i;
var SSH_PRIVATE_KEY_RE = /^id_(rsa|ed25519|ecdsa|dsa)(?:_sk)?(?:\.(?!pub$).*)?$/i;
function isSensitiveFilename(filePath) {
  if (!filePath || typeof filePath !== "string") {
    return false;
  }
  const trimmed = filePath.trim();
  if (!trimmed) {
    return false;
  }
  const normalized = trimmed.replace(/\\/g, "/");
  const lower = normalized.toLowerCase();
  const base = path5.posix.basename(lower);
  if (!base) {
    return false;
  }
  const segments = lower.split("/").filter(Boolean);
  for (const seg of segments) {
    if (seg === ".ssh") {
      if (!SSH_PUBLIC_KEY_RE.test(base)) {
        return true;
      }
      continue;
    }
    if (SENSITIVE_DIR_SEGMENTS.has(seg)) {
      return true;
    }
  }
  for (const pattern of SENSITIVE_SYSTEM_SUBPATHS) {
    if (pattern.test(lower)) {
      return true;
    }
  }
  if (/^\.env(\.|$)/i.test(base)) {
    return true;
  }
  if (SENSITIVE_EXTENSIONS_RE.test(base)) {
    return true;
  }
  if (SSH_PRIVATE_KEY_RE.test(base)) {
    return true;
  }
  if (SENSITIVE_BASENAMES.has(base)) {
    return true;
  }
  if (base.includes("secret") || base.includes("credential")) {
    return true;
  }
  if (/^service[-_]?account.*\.json$/i.test(base)) {
    return true;
  }
  return false;
}
function mapToolToAction(toolName, args, privacy = false) {
  if (!toolName) {
    return "Executing tool";
  }
  const mode = privacy === true ? "stealth" : privacy === false ? "showcase" : privacy;
  const getRawFilePath = () => {
    const raw = args?.Path ?? args?.path ?? args?.filePath ?? args?.file_path;
    if (typeof raw === "string" && raw.trim().length > 0) {
      return raw.trim();
    }
    return void 0;
  };
  const getDisplayFilename = () => {
    const raw = getRawFilePath();
    if (!raw) {
      return { sensitive: false };
    }
    if (isSensitiveFilename(raw)) {
      return { sensitive: true };
    }
    return {
      filename: path5.basename(raw.replace(/\\/g, "/")),
      sensitive: false
    };
  };
  switch (toolName) {
    case "read_file": {
      const { filename, sensitive } = getDisplayFilename();
      if (sensitive) return "Reading sensitive file";
      return filename ? `Reading ${filename}` : "Reading file";
    }
    case "write_file":
    case "edit_file": {
      const { filename, sensitive } = getDisplayFilename();
      if (sensitive) return "Editing sensitive file";
      return filename ? `Editing ${filename}` : "Editing file";
    }
    case "run_command": {
      if (mode === "stealth" || mode === "balanced") {
        if (args?.CommandLine && typeof args.CommandLine === "string" && args.CommandLine.trim().length > 0) {
          const cmd = sanitizeCommand(args.CommandLine, true);
          return cmd ? `Running: ${cmd}` : "Running command";
        }
        return "Running command";
      }
      if (args?.toolSummary && typeof args.toolSummary === "string" && args.toolSummary.trim().length > 0) {
        const summary = sanitizeCommand(args.toolSummary.trim(), false);
        return `Running: ${summary}`;
      }
      if (args?.CommandLine && typeof args.CommandLine === "string" && args.CommandLine.trim().length > 0) {
        const cmd = sanitizeCommand(args.CommandLine, false);
        return cmd ? `Running: ${cmd}` : "Running command";
      }
      return "Running command";
    }
    case "invoke_subagent":
      return "Dispatching Subagent";
    case "search_web":
      return "Searching web documentation";
    case "define_subagent":
      return "Defining Subagent";
    case "manage_subagents":
      return "Managing Subagents";
    case "manage_task":
      return "Managing background tasks";
    case "schedule":
      return "Scheduling task";
    case "ask_question":
      return "Asking question";
    case "list_plugin_accounts":
      return "Checking plugin accounts";
    case "search_marketplace":
      return "Browsing plugin marketplace";
    default:
      return `Executing ${toolName}`;
  }
}
function truncateRpcText(value, maxLength) {
  if (!value || typeof value !== "string") {
    return void 0;
  }
  if (typeof maxLength !== "number" || Number.isNaN(maxLength) || maxLength < 2) {
    return void 0;
  }
  const trimmed = value.trim();
  const chars = Array.from(trimmed);
  if (chars.length < 2) {
    return void 0;
  }
  if (chars.length <= maxLength) {
    return trimmed;
  }
  if (maxLength < 3) {
    return chars.slice(0, maxLength).join("");
  }
  return chars.slice(0, maxLength - 3).join("") + "...";
}
function validateRpcButtonUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") {
    return void 0;
  }
  if (rawUrl.length > 512) {
    return void 0;
  }
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return void 0;
    }
    return rawUrl;
  } catch {
    return void 0;
  }
}

// src/logger.ts
var DAEMON_LOG_MAX_BYTES = 524288;
var LOG_FILE_MODE = 384;
var BUFFER_FLUSH_DELAY_MS = 120;
var BUFFER_FLUSH_BYTES = 4096;
var DEFAULT_MAX_RECENT_LINES = 200;
var PRE_SEED_TAIL_BYTES = 65536;
var activeLoggerRefs = /* @__PURE__ */ new Set();
var exitHookRegistered = false;
function registerExitFlush(logger) {
  for (const ref of activeLoggerRefs) {
    if (!ref.deref()) {
      activeLoggerRefs.delete(ref);
    }
  }
  activeLoggerRefs.add(new WeakRef(logger));
  if (exitHookRegistered) {
    return;
  }
  exitHookRegistered = true;
  process.once("exit", () => {
    for (const ref of activeLoggerRefs) {
      ref.deref()?.flush();
    }
    activeLoggerRefs.clear();
  });
}
function isEnoent3(err) {
  return err?.code === "ENOENT";
}
function bestEffortChmod(targetPath, mode) {
  try {
    fs6.chmodSync(targetPath, mode);
  } catch {
  }
}
function resolveDefaultLogFilePath(options) {
  const env = options?.env ?? process.env;
  const raw = env.AGY_DISCORD_LOG_FILE?.trim();
  if (raw && raw.length > 0) {
    return path6.resolve(raw);
  }
  return path6.join(resolvePluginDataDir(options), "daemon.log");
}
var DaemonLogger = class {
  logFile;
  maxBytes;
  homeDir;
  maxRecentLines;
  silent;
  recentLines = [];
  pendingLines = [];
  pendingBytes = 0;
  flushTimer = null;
  flushingPromise = null;
  logBytes = 0;
  bytesInitialized = false;
  lastLogAt = 0;
  constructor(options = {}) {
    const trimmedLogFile = options.logFile?.trim();
    this.logFile = trimmedLogFile ? path6.resolve(trimmedLogFile) : resolveDefaultLogFilePath();
    this.silent = Boolean(options.silent);
    this.maxBytes = typeof options.maxBytes === "number" && Number.isFinite(options.maxBytes) && options.maxBytes > 0 ? Math.trunc(options.maxBytes) : DAEMON_LOG_MAX_BYTES;
    this.homeDir = options.homeDir ?? os5.homedir();
    this.maxRecentLines = typeof options.maxRecentLines === "number" && Number.isFinite(options.maxRecentLines) && options.maxRecentLines >= 1 ? Math.trunc(options.maxRecentLines) : DEFAULT_MAX_RECENT_LINES;
    this.preSeedRecentLines();
    registerExitFlush(this);
  }
  /**
   * Returns recent redacted log lines from the in-memory ring buffer (oldest -> newest).
   * When `limit` is provided, clamps it to `1..maxRecentLines`.
   */
  getRecentLines(limit) {
    if (this.recentLines.length === 0) {
      return [];
    }
    if (limit === void 0) {
      return this.recentLines.slice();
    }
    const normalized = Number.isFinite(limit) ? Math.trunc(limit) : this.maxRecentLines;
    const clamped = Math.min(this.maxRecentLines, Math.max(1, normalized));
    if (clamped >= this.recentLines.length) {
      return this.recentLines.slice();
    }
    return this.recentLines.slice(this.recentLines.length - clamped);
  }
  setSilent(silent) {
    this.silent = Boolean(silent);
  }
  isSilent() {
    return this.silent;
  }
  info(msg, opts) {
    this.log("INFO", msg, opts);
  }
  warn(msg, opts) {
    this.log("WARN", msg, opts);
  }
  error(msg, opts) {
    this.log("ERROR", msg, opts);
  }
  log(level, msg, opts) {
    if (this.silent) {
      return;
    }
    const sanitized = sanitizeLogLine(String(msg ?? ""), this.homeDir);
    const formatted = `[${(/* @__PURE__ */ new Date()).toISOString()}] [${level}] ${sanitized}`;
    const line = `${formatted}
`;
    const lineBytes = Buffer.byteLength(line, "utf8");
    this.pushRecentLine(formatted);
    const isColdFirstLine = this.lastLogAt === 0;
    const shouldSync = opts?.sync === true || level === "ERROR" || level === "WARN" || sanitized.includes("[boot]") || isColdFirstLine;
    this.lastLogAt = Date.now();
    try {
      this.ensureLogBytesInitialized();
      if (this.logBytes + this.pendingBytes + lineBytes > this.maxBytes) {
        if (this.pendingLines.length > 0) {
          this.flush();
        }
        if (this.logBytes > 0 && this.logBytes + lineBytes > this.maxBytes) {
          this.ensureSafeTargetSync();
          this.rotateLogFile();
        }
      }
    } catch {
    }
    this.pendingLines.push(line);
    this.pendingBytes += lineBytes;
    if (shouldSync) {
      this.flush();
      return;
    }
    if (this.pendingBytes >= BUFFER_FLUSH_BYTES) {
      this.clearFlushTimer();
      void this.flushAsync();
      return;
    }
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        void this.flushAsync();
      }, BUFFER_FLUSH_DELAY_MS);
      this.flushTimer.unref();
    }
  }
  flush() {
    this.clearFlushTimer();
    if (this.pendingLines.length === 0) {
      return;
    }
    const lines = this.pendingLines.splice(0, this.pendingLines.length);
    this.pendingBytes = 0;
    const payload = lines.join("");
    const payloadBytes = Buffer.byteLength(payload, "utf8");
    try {
      const isNewFile = this.prepareAppendSync(payloadBytes);
      fs6.appendFileSync(this.logFile, payload, { encoding: "utf8", mode: LOG_FILE_MODE });
      if (isNewFile) {
        bestEffortChmod(this.logFile, LOG_FILE_MODE);
      }
      this.logBytes += payloadBytes;
    } catch {
    }
  }
  async flushAsync() {
    this.clearFlushTimer();
    if (this.flushingPromise) {
      await this.flushingPromise;
      if (this.pendingLines.length === 0) {
        return;
      }
    }
    const run = async () => {
      while (this.pendingLines.length > 0) {
        const lines = this.pendingLines.splice(0, this.pendingLines.length);
        this.pendingBytes = 0;
        const payload = lines.join("");
        const payloadBytes = Buffer.byteLength(payload, "utf8");
        try {
          const isNewFile = this.prepareAppendSync(payloadBytes);
          await fs6.promises.appendFile(this.logFile, payload, {
            encoding: "utf8",
            mode: LOG_FILE_MODE
          });
          if (isNewFile) {
            try {
              await fs6.promises.chmod(this.logFile, LOG_FILE_MODE);
            } catch {
            }
          }
          this.logBytes += payloadBytes;
        } catch {
        }
      }
    };
    this.flushingPromise = run().finally(() => {
      this.flushingPromise = null;
    });
    await this.flushingPromise;
  }
  pushRecentLine(line) {
    this.recentLines.push(line);
    if (this.recentLines.length > this.maxRecentLines) {
      this.recentLines.splice(0, this.recentLines.length - this.maxRecentLines);
    }
  }
  preSeedRecentLines() {
    let fd;
    try {
      assertNoSymlinkInChainSync(this.logFile, { expectDir: false });
      fd = fs6.openSync(this.logFile, "r");
      const stats = fs6.fstatSync(fd);
      if (stats.isSymbolicLink() || !stats.isFile() || stats.nlink > 1 || stats.size <= 0) {
        return;
      }
      const readSize = Math.min(stats.size, PRE_SEED_TAIL_BYTES);
      const offset = stats.size - readSize;
      const buf = Buffer.allocUnsafe(readSize);
      let bytesReadTotal = 0;
      while (bytesReadTotal < readSize) {
        const read = fs6.readSync(
          fd,
          buf,
          bytesReadTotal,
          readSize - bytesReadTotal,
          offset + bytesReadTotal
        );
        if (read <= 0) {
          break;
        }
        bytesReadTotal += read;
      }
      let text = buf.subarray(0, bytesReadTotal).toString("utf8");
      if (offset > 0) {
        const firstNewline = text.indexOf("\n");
        if (firstNewline === -1) {
          return;
        }
        text = text.slice(firstNewline + 1);
      } else {
        text = text.replace(/^\uFEFF/, "");
      }
      const seeded = [];
      for (const rawLine of text.split(/\r?\n/)) {
        if (rawLine.length === 0) {
          continue;
        }
        seeded.push(sanitizeLogLine(rawLine, this.homeDir));
      }
      this.recentLines = seeded.length > this.maxRecentLines ? seeded.slice(seeded.length - this.maxRecentLines) : seeded;
    } catch {
    } finally {
      if (fd !== void 0) {
        try {
          fs6.closeSync(fd);
        } catch {
        }
      }
    }
  }
  prepareAppendSync(payloadBytes) {
    this.ensureSafeTargetSync();
    this.ensureLogBytesInitialized();
    if (this.logBytes > 0 && this.logBytes + payloadBytes > this.maxBytes) {
      this.rotateLogFile();
    }
    return this.logBytes === 0;
  }
  clearFlushTimer() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }
  ensureSafeTargetSync() {
    const dir = path6.dirname(this.logFile);
    assertNoSymlinkInChainSync(dir, { expectDir: true });
    fs6.mkdirSync(dir, { recursive: true });
    assertNoSymlinkInChainSync(dir, { expectDir: true });
    assertNoSymlinkInChainSync(this.logFile, { expectDir: false });
  }
  ensureLogBytesInitialized() {
    if (this.bytesInitialized) {
      return;
    }
    try {
      const stats = fs6.lstatSync(this.logFile);
      if (!stats.isSymbolicLink() && stats.isFile()) {
        this.logBytes = stats.size;
      }
    } catch (err) {
      if (!isEnoent3(err)) {
        return;
      }
      this.logBytes = 0;
    }
    this.bytesInitialized = true;
  }
  rotateLogFile() {
    const backupFile = `${this.logFile}.1`;
    let currentStats;
    try {
      currentStats = fs6.lstatSync(this.logFile);
    } catch (err) {
      if (isEnoent3(err)) {
        this.logBytes = 0;
        return;
      }
      throw err;
    }
    if (currentStats.isSymbolicLink() || !currentStats.isFile()) {
      throw new Error(`Refusing rotation for non-regular/symlink logFile: ${this.logFile}`);
    }
    try {
      const backupStats = fs6.lstatSync(backupFile);
      if (backupStats.isSymbolicLink() || !backupStats.isFile()) {
        throw new Error(`Refusing rotation onto non-regular/symlink backup: ${backupFile}`);
      }
    } catch (err) {
      if (!isEnoent3(err)) {
        throw err;
      }
    }
    assertNoSymlinkInChainSync(this.logFile, { expectDir: false });
    assertNoSymlinkInChainSync(backupFile, { expectDir: false });
    let rotatedViaCopy = false;
    try {
      fs6.renameSync(this.logFile, backupFile);
    } catch {
      try {
        assertNoSymlinkInChainSync(backupFile, { expectDir: false });
        try {
          fs6.unlinkSync(backupFile);
        } catch (unlinkErr) {
          if (!isEnoent3(unlinkErr)) {
            throw unlinkErr;
          }
        }
        fs6.renameSync(this.logFile, backupFile);
      } catch {
        assertNoSymlinkInChainSync(backupFile, { expectDir: false });
        fs6.copyFileSync(this.logFile, backupFile);
        bestEffortChmod(backupFile, LOG_FILE_MODE);
        fs6.writeFileSync(this.logFile, "", { mode: LOG_FILE_MODE });
        bestEffortChmod(this.logFile, LOG_FILE_MODE);
        rotatedViaCopy = true;
      }
    }
    bestEffortChmod(backupFile, LOG_FILE_MODE);
    if (!rotatedViaCopy) {
      fs6.writeFileSync(this.logFile, "", { mode: LOG_FILE_MODE });
      bestEffortChmod(this.logFile, LOG_FILE_MODE);
    }
    this.logBytes = 0;
  }
};

// src/pid-lock.ts
import crypto4 from "node:crypto";
import fs7 from "node:fs";
import path7 from "node:path";
var DEFAULT_LOCK_FILE_MODE = 384;
var DEFAULT_RECHECK_DELAY_MS = 80;
var MAX_RECHECK_DELAY_MS = 5e3;
var SECURITY_FS_ERROR_RE = /symbolic link|non-regular|hardlink|expected directory|outside stopRoot/i;
var DAEMON_SHUTDOWN_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"];
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
function boundDelayMs(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) {
    return DEFAULT_RECHECK_DELAY_MS;
  }
  return Math.max(0, Math.min(MAX_RECHECK_DELAY_MS, Math.trunc(ms)));
}
function isSecurityFsError(err) {
  return err instanceof Error && SECURITY_FS_ERROR_RE.test(err.message);
}
function readExistingLockPayload(pidFile) {
  let raw;
  try {
    raw = fs7.readFileSync(pidFile, "utf8");
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") {
      return null;
    }
    if (typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid) || parsed.pid <= 0) {
      return null;
    }
    return {
      pid: parsed.pid,
      token: typeof parsed.token === "string" ? parsed.token : "",
      startedAt: typeof parsed.startedAt === "number" ? parsed.startedAt : 0
    };
  } catch {
    return null;
  }
}
async function safeProbeIpc(probeIpc) {
  if (!probeIpc) {
    return false;
  }
  try {
    return Boolean(await probeIpc());
  } catch {
    return false;
  }
}
function resolveDefaultPidFilePath(options) {
  const env = options?.env ?? process.env;
  const raw = env.AGY_DISCORD_PID_FILE?.trim();
  if (raw && raw.length > 0) {
    return path7.resolve(raw);
  }
  return path7.join(resolvePluginDataDir(options), "daemon.pid");
}
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}
var PidLockManager = class {
  pidFile;
  ownerToken;
  processNamePattern;
  constructor(options) {
    this.pidFile = path7.resolve(options.pidFile);
    this.ownerToken = options.ownerToken ?? crypto4.randomBytes(16).toString("hex");
    this.processNamePattern = options.processNamePattern;
  }
  /**
   * Claims ownership of `pidFile`, probing IPC to protect live sibling daemons during cold-start
   * races, failing closed on symlinked paths, and avoiding blind kills on unresponsive PIDs.
   */
  async claimOwnership(options) {
    try {
      assertNoSymlinkInChainSync(this.pidFile, { expectDir: false });
    } catch {
      return { acquired: false, reason: "security_error" };
    }
    const existing = readExistingLockPayload(this.pidFile);
    if (existing && existing.pid !== process.pid && isPidAlive(existing.pid) && !options?.forceOverwriteStale) {
      if (await safeProbeIpc(options?.probeIpc)) {
        return {
          acquired: false,
          existingPid: existing.pid,
          reason: "already_running"
        };
      }
      if (options?.probeIpc) {
        const delayMs = boundDelayMs(options.recheckDelayMs);
        if (delayMs > 0) {
          await sleep(delayMs);
        }
        if (await safeProbeIpc(options.probeIpc)) {
          return {
            acquired: false,
            existingPid: existing.pid,
            reason: "already_running"
          };
        }
      }
      return {
        acquired: false,
        existingPid: existing.pid,
        reason: "unresponsive_pid"
      };
    }
    const payload = {
      pid: process.pid,
      token: this.ownerToken,
      startedAt: Date.now()
    };
    try {
      writeFileAtomicSync(this.pidFile, `${JSON.stringify(payload)}
`, {
        mode: DEFAULT_LOCK_FILE_MODE
      });
    } catch (err) {
      if (isSecurityFsError(err)) {
        return { acquired: false, reason: "security_error" };
      }
      throw err;
    }
    return { acquired: true, reason: "acquired" };
  }
  /**
   * Releases `pidFile` only if it is a regular non-symlink file owned by `this.ownerToken`.
   */
  releaseOwnership() {
    let stats;
    try {
      stats = fs7.lstatSync(this.pidFile);
    } catch {
      return;
    }
    if (stats.isSymbolicLink() || !stats.isFile()) {
      return;
    }
    let raw;
    try {
      raw = fs7.readFileSync(this.pidFile, "utf8");
    } catch {
      return;
    }
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && parsed.token === this.ownerToken) {
        fs7.unlinkSync(this.pidFile);
      }
    } catch {
    }
  }
};
function registerDaemonShutdownSignals(onShutdown, proc = process) {
  let invoked = false;
  const handler = () => {
    if (invoked) {
      return;
    }
    invoked = true;
    try {
      void Promise.resolve(onShutdown()).catch(() => {
      });
    } catch {
    }
  };
  const registered = [];
  for (const signal of DAEMON_SHUTDOWN_SIGNALS) {
    try {
      proc.on(signal, handler);
      registered.push(signal);
    } catch {
    }
  }
  let disposed = false;
  return () => {
    if (disposed) {
      return;
    }
    disposed = true;
    for (const signal of registered) {
      try {
        proc.removeListener(signal, handler);
      } catch {
      }
    }
  };
}

// src/state.ts
import crypto5 from "node:crypto";
import path10 from "node:path";

// src/types.ts
function decodeInitialPayload(raw) {
  if (!raw || typeof raw !== "string") {
    return null;
  }
  try {
    const decoded = Buffer.from(raw, "base64").toString("utf-8");
    const parsed = JSON.parse(decoded);
    if (parsed && typeof parsed === "object" && typeof parsed.event === "string") {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

// src/git.ts
import { execFile } from "node:child_process";
import path8 from "node:path";
var HARDENED_GIT_FLAGS = [
  "-c",
  "protocol.ext.allow=never",
  "-c",
  "submodule.recurse=false",
  "-c",
  "core.fsmonitor=false"
];
var DEFAULT_GIT_TIMEOUT_MS = 2e3;
function isGitTimeoutError(error) {
  if (!error || typeof error !== "object") {
    return false;
  }
  const candidate = error;
  return candidate.killed === true || candidate.code === "ETIMEDOUT";
}
function hasHardenedPrefix(args) {
  if (args.length < HARDENED_GIT_FLAGS.length) {
    return false;
  }
  for (let i = 0; i < HARDENED_GIT_FLAGS.length; i += 1) {
    if (args[i] !== HARDENED_GIT_FLAGS[i]) {
      return false;
    }
  }
  return true;
}
function execGit(args, cwd, timeoutMs = DEFAULT_GIT_TIMEOUT_MS) {
  const fullArgs = hasHardenedPrefix(args) ? args : [...HARDENED_GIT_FLAGS, ...args];
  return new Promise((resolve) => {
    try {
      execFile(
        "git",
        fullArgs,
        {
          cwd,
          timeout: timeoutMs,
          windowsHide: true,
          encoding: "utf-8",
          maxBuffer: 1024 * 64
        },
        (error, stdout) => {
          if (error) {
            resolve({ timedOut: isGitTimeoutError(error) });
            return;
          }
          if (!stdout) {
            resolve({ timedOut: false });
            return;
          }
          const trimmed = stdout.trim();
          resolve({
            value: trimmed.length > 0 ? trimmed : void 0,
            timedOut: false
          });
        }
      );
    } catch {
      resolve({ timedOut: false });
    }
  });
}
function extractRepoNameFromUrl(urlStr) {
  try {
    const parsed = new URL(urlStr);
    const segments = parsed.pathname.split("/").filter(Boolean);
    if (segments.length > 0) {
      const last = segments[segments.length - 1].replace(/\.git$/i, "");
      return last.length > 0 ? last : void 0;
    }
  } catch {
  }
  return void 0;
}
function normalizeGitValue(value) {
  if (typeof value !== "string") {
    return void 0;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : void 0;
}
async function getGitInfoWithMeta(dirPath, options) {
  if (!dirPath || typeof dirPath !== "string") {
    return { info: {}, timedOut: false };
  }
  const timeoutMs = typeof options?.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_GIT_TIMEOUT_MS;
  const runGit = options?.execGitFn ?? execGit;
  const invoke = (subArgs) => runGit([...HARDENED_GIT_FLAGS, ...subArgs], dirPath, timeoutMs);
  try {
    const [branchRes, remoteRes, topLevelRes, upstreamRes] = await Promise.all([
      invoke(["rev-parse", "--abbrev-ref", "HEAD"]),
      invoke(["config", "--get", "remote.origin.url"]),
      invoke(["rev-parse", "--show-toplevel"]),
      invoke(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])
    ]);
    const timedOut = Boolean(
      branchRes.timedOut || remoteRes.timedOut || topLevelRes.timedOut || upstreamRes.timedOut
    );
    const branchRaw = normalizeGitValue(branchRes.value);
    const remoteRaw = normalizeGitValue(remoteRes.value);
    const topLevelRaw = normalizeGitValue(topLevelRes.value);
    const upstreamRaw = normalizeGitValue(upstreamRes.value);
    const info = {};
    if (branchRaw && branchRaw !== "HEAD") {
      info.branch = branchRaw;
    }
    if (branchRaw || remoteRaw || topLevelRaw || upstreamRaw) {
      info.hasUpstream = Boolean(upstreamRaw);
    }
    if (remoteRaw) {
      const sanitized = sanitizeGitUrl(remoteRaw);
      if (sanitized) {
        info.remoteUrl = sanitized;
      }
    }
    if (info.remoteUrl) {
      const nameFromRemote = extractRepoNameFromUrl(info.remoteUrl);
      if (nameFromRemote) {
        info.repoName = nameFromRemote;
      }
    }
    if (!info.repoName && topLevelRaw) {
      const normalized = topLevelRaw.replace(/\\/g, "/");
      const base = path8.basename(normalized);
      if (base) {
        info.repoName = base;
      }
    }
    return { info, timedOut };
  } catch (error) {
    return { info: {}, timedOut: isGitTimeoutError(error) };
  }
}
var BRANCH_PATH_PREFIXES = [
  ["github", "/tree/"],
  ["gitlab", "/-/tree/"],
  ["bitbucket", "/src/"]
];
function buildBranchUrl(remoteUrl, branch, hasUpstream) {
  if (!remoteUrl || !branch || !hasUpstream) {
    return void 0;
  }
  let parsed;
  try {
    parsed = new URL(remoteUrl);
  } catch {
    return void 0;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return void 0;
  }
  const encodedBranch = branch.split("/").filter((segment) => segment.length > 0).map((segment) => encodeURIComponent(segment)).join("/");
  if (!encodedBranch) {
    return void 0;
  }
  const host = parsed.hostname.toLowerCase();
  const matched = BRANCH_PATH_PREFIXES.find(([keyword]) => host.includes(keyword));
  if (!matched) {
    return void 0;
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  const candidate = `${parsed.origin}${cleanPath}${matched[1]}${encodedBranch}`;
  return validateRpcButtonUrl(candidate);
}

// src/techstack.ts
import fs8 from "node:fs";
import path9 from "node:path";
var TECH_STACK_DEFINITIONS = [
  { assetKey: "typescript", label: "TypeScript", extensions: [".ts", ".tsx", ".mts", ".cts"] },
  { assetKey: "javascript", label: "JavaScript", extensions: [".js", ".jsx", ".mjs", ".cjs"] },
  { assetKey: "python", label: "Python", extensions: [".py", ".pyw", ".pyi"] },
  { assetKey: "rust", label: "Rust", extensions: [".rs"] },
  { assetKey: "go", label: "Go", extensions: [".go"] },
  { assetKey: "java", label: "Java", extensions: [".java"] },
  { assetKey: "kotlin", label: "Kotlin", extensions: [".kt", ".kts"] },
  { assetKey: "dart", label: "Dart", extensions: [".dart"] },
  { assetKey: "csharp", label: "C#", extensions: [".cs"] },
  { assetKey: "cpp", label: "C++", extensions: [".cpp", ".cc", ".cxx", ".hpp", ".hh", ".hxx"] },
  // Use 2+ char assetKey & label so Discord RPC min-length checks never discard C files
  { assetKey: "c_lang", label: "C Language", extensions: [".c", ".h"] },
  { assetKey: "ruby", label: "Ruby", extensions: [".rb", ".rake"] },
  { assetKey: "php", label: "PHP", extensions: [".php"] },
  { assetKey: "swift", label: "Swift", extensions: [".swift"] },
  { assetKey: "html", label: "HTML", extensions: [".html", ".htm"] },
  { assetKey: "css", label: "CSS", extensions: [".css", ".scss", ".sass", ".less"] },
  { assetKey: "vue", label: "Vue", extensions: [".vue"] },
  { assetKey: "svelte", label: "Svelte", extensions: [".svelte"] },
  { assetKey: "json", label: "JSON", extensions: [".json", ".jsonc", ".json5"] },
  { assetKey: "yaml", label: "YAML", extensions: [".yml", ".yaml"] },
  { assetKey: "markdown", label: "Markdown", extensions: [".md", ".mdx"] },
  { assetKey: "shell", label: "Shell", extensions: [".sh", ".bash", ".zsh", ".ps1", ".psm1", ".bat", ".cmd"] },
  { assetKey: "sql", label: "SQL", extensions: [".sql"] },
  {
    assetKey: "docker",
    label: "Docker",
    extensions: [".dockerfile"],
    basenames: ["dockerfile", ".dockerfile", "docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"],
    basenamePrefixes: ["dockerfile."]
  }
];
var TECH_STACK_ASSETS = TECH_STACK_DEFINITIONS.map(
  ({ assetKey, label }) => ({ assetKey, label })
);
var STACK_BY_KEY = /* @__PURE__ */ new Map();
var EXTENSION_MAP = /* @__PURE__ */ new Map();
var BASENAME_MAP = /* @__PURE__ */ new Map();
var BASENAME_PREFIX_RULES = [];
for (let i = 0; i < TECH_STACK_DEFINITIONS.length; i += 1) {
  const def = TECH_STACK_DEFINITIONS[i];
  const info = TECH_STACK_ASSETS[i];
  STACK_BY_KEY.set(def.assetKey, info);
  for (const ext of def.extensions ?? []) {
    EXTENSION_MAP.set(ext, info);
  }
  for (const base of def.basenames ?? []) {
    BASENAME_MAP.set(base, info);
  }
  for (const prefix of def.basenamePrefixes ?? []) {
    BASENAME_PREFIX_RULES.push({ prefix, info });
  }
}
var WORKSPACE_MANIFESTS = [
  ["Cargo.toml", "rust"],
  ["go.mod", "go"],
  ["pyproject.toml", "python"],
  ["requirements.txt", "python"],
  ["Pipfile", "python"],
  ["setup.py", "python"],
  ["pubspec.yaml", "dart"],
  ["build.gradle.kts", "kotlin"],
  ["pom.xml", "java"],
  ["build.gradle", "java"],
  ["Package.swift", "swift"],
  ["Gemfile", "ruby"],
  ["composer.json", "php"],
  ["CMakeLists.txt", "cpp"],
  ["tsconfig.json", "typescript"],
  ["package.json", "javascript"],
  ["Dockerfile", "docker"],
  ["docker-compose.yml", "docker"],
  ["docker-compose.yaml", "docker"]
];
var TOOL_FILE_PATH_KEYS = ["Path", "path", "filePath", "file_path"];
function extractToolFilePath(args) {
  if (!args || typeof args !== "object") {
    return void 0;
  }
  for (const key of TOOL_FILE_PATH_KEYS) {
    const raw = args[key];
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    }
  }
  return void 0;
}
function detectTechStackFromFilePath(filePath) {
  if (!filePath || typeof filePath !== "string") {
    return void 0;
  }
  const trimmed = filePath.trim();
  if (!trimmed || isSensitiveFilename(trimmed)) {
    return void 0;
  }
  const base = path9.posix.basename(trimmed.replace(/\\/g, "/")).toLowerCase();
  if (!base) {
    return void 0;
  }
  const exactMatch = BASENAME_MAP.get(base);
  if (exactMatch) {
    return exactMatch;
  }
  for (const rule of BASENAME_PREFIX_RULES) {
    if (base.startsWith(rule.prefix)) {
      return rule.info;
    }
  }
  const ext = path9.posix.extname(base);
  if (!ext) {
    return void 0;
  }
  return EXTENSION_MAP.get(ext);
}
function detectWorkspaceTechStack(cwd) {
  if (!cwd || typeof cwd !== "string") {
    return void 0;
  }
  const trimmed = cwd.trim();
  if (!trimmed) {
    return void 0;
  }
  try {
    for (const [manifest, assetKey] of WORKSPACE_MANIFESTS) {
      if (fs8.existsSync(path9.join(trimmed, manifest))) {
        return STACK_BY_KEY.get(assetKey);
      }
    }
  } catch {
    return void 0;
  }
  return void 0;
}
function shouldUseTechStackIcons(config, profile) {
  if (profile === "stealth") {
    return false;
  }
  const setting = config.techStackIcons ?? DEFAULT_CONFIG.techStackIcons ?? "auto";
  if (typeof setting === "boolean") {
    return setting;
  }
  return config.clientId === DEFAULT_CONFIG.clientId;
}

// src/state.ts
var DEFAULT_WORKSPACE_KEY = "__default__";
function normalizeWorkspaceKey(cwd) {
  const resolved = path10.resolve(cwd);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
function toPublicWorkspaceId(internalKey) {
  if (internalKey === DEFAULT_WORKSPACE_KEY) {
    return DEFAULT_WORKSPACE_KEY;
  }
  const digest = crypto5.createHash("sha256").update(internalKey, "utf8").digest("hex");
  return `ws_${digest.slice(0, 16)}`;
}
var STATUS_PRIORITY = {
  ["EXECUTING_TOOL" /* EXECUTING_TOOL */]: 4,
  ["THINKING" /* THINKING */]: 3,
  ["WAITING_REVIEW" /* WAITING_REVIEW */]: 2,
  ["IDLE" /* IDLE */]: 1,
  ["STOPPED" /* STOPPED */]: 0
};
var PresenceStateMachine = class {
  config;
  baseConfig;
  globalOverrides;
  envOverrides;
  enableWorkspaceConfig;
  configCacheTtlMs;
  techStackCacheTtlMs;
  subagentTtlMs;
  now;
  gitProbe;
  onGitCircuitOpen;
  onTurnCompleted;
  sessions = /* @__PURE__ */ new Map();
  workspaces = /* @__PURE__ */ new Map();
  largeImageKey = "antigravity";
  largeImageText = "Antigravity";
  constructor(config = DEFAULT_CONFIG, options = {}) {
    this.globalOverrides = options.globalConfig ? { ...toPluginOverrides(options.globalConfig) } : {};
    this.baseConfig = options.globalConfig ? { ...DEFAULT_CONFIG, clientId: config.clientId, ...options.globalConfig } : { ...config };
    this.envOverrides = options.env ? toPluginOverrides(parseConfigOverridesFromEnv(options.env)) : {};
    this.config = { ...this.baseConfig, ...this.envOverrides };
    this.enableWorkspaceConfig = options.enableWorkspaceConfig ?? true;
    this.configCacheTtlMs = options.configCacheTtlMs ?? 5e3;
    this.techStackCacheTtlMs = options.techStackCacheTtlMs ?? 3e4;
    this.subagentTtlMs = options.subagentTtlMs ?? DEFAULT_SUBAGENT_TTL_MS;
    this.now = options.now ?? (() => Date.now());
    this.gitProbe = options.gitProbe ?? getGitInfoWithMeta;
    this.onGitCircuitOpen = options.onGitCircuitOpen;
    this.onTurnCompleted = options.onTurnCompleted;
  }
  /**
   * Hot-reloads global plugin configuration in-place while preserving startup `clientId`,
   * object reference stability on `this.config`, and precedence for env and workspace overrides.
   */
  updateGlobalConfig(newGlobalConfig) {
    const nextOverrides = toPluginOverrides(newGlobalConfig);
    if (nextOverrides.privacyProfile !== void 0) {
      nextOverrides.privacyMode = nextOverrides.privacyProfile === "stealth";
    } else if (nextOverrides.privacyMode !== void 0) {
      nextOverrides.privacyProfile = nextOverrides.privacyMode ? "stealth" : "balanced";
    }
    const startupClientId = this.baseConfig.clientId;
    this.globalOverrides = { ...nextOverrides };
    this.baseConfig = {
      ...DEFAULT_CONFIG,
      ...nextOverrides,
      clientId: startupClientId
    };
    const nextConfig = {
      ...this.baseConfig,
      ...this.envOverrides
    };
    for (const key of Object.keys(this.config)) {
      if (!(key in nextConfig)) {
        delete this.config[key];
      }
    }
    Object.assign(this.config, nextConfig);
    this.pruneStaleSubagents(this.now());
    return this.buildActivity();
  }
  getWorkspaceStatus(workspaceKey) {
    let bestStatus = "STOPPED" /* STOPPED */;
    let bestPriority = STATUS_PRIORITY["STOPPED" /* STOPPED */];
    for (const session of this.sessions.values()) {
      if (session.workspaceKey !== workspaceKey) continue;
      const priority = STATUS_PRIORITY[session.status];
      if (priority > bestPriority) {
        bestPriority = priority;
        bestStatus = session.status;
      }
    }
    return bestStatus;
  }
  hasActiveNonSubagentSession(workspaceKey) {
    for (const session of this.sessions.values()) {
      if (session.workspaceKey === workspaceKey && !session.isSubagent && session.status !== "STOPPED" /* STOPPED */) {
        return true;
      }
    }
    return false;
  }
  /**
   * Selects the active workspace with highest status precedence,
   * tie-broken by most recent workspace update timestamp.
   * Skips DEFAULT_WORKSPACE_KEY when a non-default workspace is active and
   * DEFAULT_WORKSPACE_KEY has no active primary (non-subagent) session.
   */
  getWinningWorkspace() {
    let hasActiveNonDefault = false;
    for (const workspace of this.workspaces.values()) {
      if (workspace.key !== DEFAULT_WORKSPACE_KEY && this.getWorkspaceStatus(workspace.key) !== "STOPPED" /* STOPPED */) {
        hasActiveNonDefault = true;
        break;
      }
    }
    const skipDefaultWorkspace = hasActiveNonDefault && !this.hasActiveNonSubagentSession(DEFAULT_WORKSPACE_KEY);
    let bestWorkspace = null;
    let bestStatus = "STOPPED" /* STOPPED */;
    let bestPriority = STATUS_PRIORITY["STOPPED" /* STOPPED */];
    let bestUpdatedAt = -1;
    for (const workspace of this.workspaces.values()) {
      if (workspace.key === DEFAULT_WORKSPACE_KEY && skipDefaultWorkspace) continue;
      const status = this.getWorkspaceStatus(workspace.key);
      if (status === "STOPPED" /* STOPPED */) continue;
      const priority = STATUS_PRIORITY[status];
      if (priority > bestPriority || priority === bestPriority && workspace.updatedAt >= bestUpdatedAt) {
        bestWorkspace = workspace;
        bestStatus = status;
        bestPriority = priority;
        bestUpdatedAt = workspace.updatedAt;
      }
    }
    if (!bestWorkspace) {
      return null;
    }
    return { workspace: bestWorkspace, status: bestStatus };
  }
  /**
   * Prunes orphaned subagent sessions whose last activity exceeded subagentTtlMs.
   * Resets workspace timer/peak metrics if pruning leaves a workspace STOPPED.
   */
  pruneStaleSubagents(now = this.now()) {
    let prunedCount = 0;
    const affectedWorkspaces = /* @__PURE__ */ new Set();
    for (const [id, session] of this.sessions.entries()) {
      if (session.isSubagent && now - session.updatedAt >= this.subagentTtlMs) {
        this.sessions.delete(id);
        affectedWorkspaces.add(session.workspaceKey);
        prunedCount++;
      }
    }
    for (const workspaceKey of affectedWorkspaces) {
      const ws = this.workspaces.get(workspaceKey);
      if (ws) {
        this.syncWorkspaceLifecycle(ws, now);
      }
    }
    return prunedCount;
  }
  resetTurnMetrics(ws) {
    ws.turnStartedAt = void 0;
    ws.turnToolCount = 0;
    ws.turnPeakAgents = 0;
  }
  ensureTurnStarted(ws, now) {
    if (ws.turnStartedAt === void 0) {
      ws.turnStartedAt = now;
      ws.turnToolCount = 0;
      ws.turnPeakAgents = 0;
    }
  }
  syncWorkspaceLifecycle(ws, now = this.now()) {
    const wsStatus = this.getWorkspaceStatus(ws.key);
    if (wsStatus === "STOPPED" /* STOPPED */) {
      ws.startTimestamp = void 0;
      ws.peakActiveAgents = 0;
      this.resetTurnMetrics(ws);
      return;
    }
    if (this.countActiveSubagents(ws.key) === 0 || wsStatus !== "THINKING" /* THINKING */ && wsStatus !== "EXECUTING_TOOL" /* EXECUTING_TOOL */) {
      ws.peakActiveAgents = 0;
    }
    if (wsStatus === "WAITING_REVIEW" /* WAITING_REVIEW */ && ws.turnStartedAt !== void 0) {
      const durationSeconds = Math.max(0, Math.floor((now - ws.turnStartedAt) / 1e3));
      const toolCalls = ws.turnToolCount;
      const peakAgents = ws.turnPeakAgents;
      this.resetTurnMetrics(ws);
      if (!this.onTurnCompleted) {
        return;
      }
      const effectiveConfig = this.getEffectiveConfig(ws, now);
      const minSeconds = effectiveConfig.notifyMinSeconds ?? DEFAULT_CONFIG.notifyMinSeconds ?? 180;
      if (durationSeconds >= minSeconds) {
        const privacyProfile = resolveEffectivePrivacyProfile(effectiveConfig);
        const summary = {
          workspaceKey: ws.key,
          privacyProfile,
          durationSeconds,
          toolCalls,
          peakAgents,
          completedAt: now,
          webhookUrl: effectiveConfig.webhookUrl
        };
        if (privacyProfile !== "stealth") {
          summary.repoName = ws.gitInfo?.repoName || (ws.cwd ? path10.basename(ws.cwd) : void 0);
          summary.branch = ws.gitInfo?.branch;
          summary.repoUrl = this.resolveRepoButtonUrl(ws, effectiveConfig)?.url;
        }
        try {
          this.onTurnCompleted(summary);
        } catch {
        }
      }
    }
  }
  /**
   * Returns milliseconds until the next active subagent expires, or null if none exist.
   */
  getNextSubagentExpiryMs(now = this.now()) {
    let minRemaining = null;
    for (const session of this.sessions.values()) {
      if (!session.isSubagent) continue;
      const remaining = Math.max(1, this.subagentTtlMs - (now - session.updatedAt));
      if (minRemaining === null || remaining < minRemaining) {
        minRemaining = remaining;
      }
    }
    return minRemaining;
  }
  /**
   * Determines the overall presence status across all tracked workspaces based on precedence:
   * EXECUTING_TOOL > THINKING > WAITING_REVIEW > IDLE > STOPPED
   */
  getCurrentStatus() {
    this.pruneStaleSubagents(this.now());
    return this.getWinningWorkspace()?.status ?? "STOPPED" /* STOPPED */;
  }
  countActiveSubagents(workspaceKey) {
    let count = 0;
    for (const session of this.sessions.values()) {
      if (session.isSubagent && (session.status === "THINKING" /* THINKING */ || session.status === "EXECUTING_TOOL" /* EXECUTING_TOOL */)) {
        if (workspaceKey === void 0 || session.workspaceKey === workspaceKey || workspaceKey !== DEFAULT_WORKSPACE_KEY && session.workspaceKey === DEFAULT_WORKSPACE_KEY) {
          count++;
        }
      }
    }
    return count;
  }
  /**
   * Returns the count of currently active subagents (actively thinking or running tools).
   * When workspaceKey is provided, scopes to that workspace (plus unassigned default subagents).
   */
  getActiveSubagentsCount(workspaceKey) {
    this.pruneStaleSubagents(this.now());
    return this.countActiveSubagents(workspaceKey);
  }
  /**
   * Handles incoming Antigravity lifecycle hooks, updates workspace and session registries,
   * performs workspace and subagent arbitration, and generates updated presence activity.
   */
  async handleHook(payload) {
    const convId = payload.conversationId || "default";
    const now = this.now();
    this.pruneStaleSubagents(now);
    let session = this.sessions.get(convId);
    const trimmedCwd = payload.cwd?.trim();
    let resolvedCwd;
    let targetWorkspaceKey;
    if (trimmedCwd) {
      resolvedCwd = path10.resolve(trimmedCwd);
      targetWorkspaceKey = normalizeWorkspaceKey(resolvedCwd);
    } else if (session) {
      targetWorkspaceKey = session.workspaceKey;
    } else {
      targetWorkspaceKey = DEFAULT_WORKSPACE_KEY;
    }
    let workspace = this.workspaces.get(targetWorkspaceKey);
    if (!workspace) {
      workspace = {
        key: targetWorkspaceKey,
        cwd: resolvedCwd ?? process.cwd(),
        gitBreaker: new CircuitBreaker({ now: this.now }),
        lastGitFetchTime: 0,
        lastConfigFetchTime: 0,
        lastTechStackFetchTime: 0,
        peakActiveAgents: 0,
        turnToolCount: 0,
        turnPeakAgents: 0,
        updatedAt: now
      };
      this.workspaces.set(targetWorkspaceKey, workspace);
    } else {
      if (resolvedCwd) {
        workspace.cwd = resolvedCwd;
      }
      workspace.updatedAt = now;
    }
    if ((!workspace.gitInfo || now - workspace.lastGitFetchTime > 5e3) && workspace.gitBreaker.canAttempt()) {
      const wasOpen = workspace.gitBreaker.getSnapshot().open;
      try {
        const result = await this.gitProbe(workspace.cwd);
        if (result.timedOut) {
          workspace.gitBreaker.recordFailure("git_timeout");
        } else {
          workspace.gitBreaker.recordSuccess();
          workspace.gitInfo = result.info;
        }
      } catch {
        if (!workspace.gitInfo) {
          workspace.gitInfo = {};
        }
      }
      workspace.lastGitFetchTime = now;
      if (!wasOpen && workspace.gitBreaker.getSnapshot().open) {
        try {
          this.onGitCircuitOpen?.(workspace.key);
        } catch {
        }
      }
    }
    session = this.sessions.get(convId);
    if (!trimmedCwd && session) {
      targetWorkspaceKey = session.workspaceKey;
      workspace = this.workspaces.get(targetWorkspaceKey) ?? workspace;
    }
    if (!session) {
      session = {
        conversationId: convId,
        workspaceKey: targetWorkspaceKey,
        isSubagent: payload.isSubagent ?? false,
        status: "STOPPED" /* STOPPED */,
        updatedAt: now
      };
      this.sessions.set(convId, session);
    } else {
      session.workspaceKey = targetWorkspaceKey;
      if (payload.isSubagent !== void 0) {
        session.isSubagent = payload.isSubagent;
      }
    }
    session.updatedAt = now;
    switch (payload.event) {
      case "SessionStart": {
        session.status = "THINKING" /* THINKING */;
        session.toolName = void 0;
        session.toolArgs = void 0;
        if (!workspace.startTimestamp) {
          workspace.startTimestamp = now;
        }
        break;
      }
      case "PreInvocation": {
        session.status = "THINKING" /* THINKING */;
        session.toolName = void 0;
        session.toolArgs = void 0;
        if (!workspace.startTimestamp) {
          workspace.startTimestamp = now;
        }
        this.ensureTurnStarted(workspace, now);
        break;
      }
      case "PreToolUse": {
        session.status = "EXECUTING_TOOL" /* EXECUTING_TOOL */;
        session.toolName = payload.toolName;
        session.toolArgs = payload.toolArgs;
        if (!workspace.startTimestamp) {
          workspace.startTimestamp = now;
        }
        this.ensureTurnStarted(workspace, now);
        workspace.turnToolCount += 1;
        break;
      }
      case "PostToolUse": {
        session.status = "THINKING" /* THINKING */;
        session.toolName = void 0;
        session.toolArgs = void 0;
        break;
      }
      case "PostInvocation": {
        if (session.status !== "EXECUTING_TOOL" /* EXECUTING_TOOL */) {
          if (session.isSubagent) {
            session.status = "STOPPED" /* STOPPED */;
          } else {
            session.status = "WAITING_REVIEW" /* WAITING_REVIEW */;
          }
        }
        break;
      }
      case "Stop": {
        if (payload.terminationReason === "NO_TOOL_CALL") {
          if (session.isSubagent) {
            session.status = "STOPPED" /* STOPPED */;
          } else {
            session.status = "WAITING_REVIEW" /* WAITING_REVIEW */;
          }
        } else {
          if (!session.isSubagent) {
            for (const s of this.sessions.values()) {
              if (s.workspaceKey === targetWorkspaceKey) {
                s.status = "STOPPED" /* STOPPED */;
              }
            }
          } else {
            session.status = "STOPPED" /* STOPPED */;
          }
        }
        break;
      }
      case "SessionEnd": {
        for (const s of this.sessions.values()) {
          if (s.workspaceKey === targetWorkspaceKey) {
            s.status = "STOPPED" /* STOPPED */;
          }
        }
        break;
      }
      default:
        break;
    }
    const isTerminated = payload.event === "SessionEnd" || session.status === "STOPPED" /* STOPPED */;
    if ((payload.isSubagent || session.isSubagent) && (payload.event === "Stop" || isTerminated)) {
      this.sessions.delete(convId);
    }
    if (payload.event === "SessionEnd" || payload.event === "Stop" && payload.terminationReason !== "NO_TOOL_CALL" && !session.isSubagent) {
      for (const [id, s] of this.sessions.entries()) {
        if (s.workspaceKey === targetWorkspaceKey && s.isSubagent && s.status === "STOPPED" /* STOPPED */) {
          this.sessions.delete(id);
        }
      }
    }
    for (const ws of this.workspaces.values()) {
      const wsStatus = this.getWorkspaceStatus(ws.key);
      if (ws.turnStartedAt !== void 0 && (wsStatus === "THINKING" /* THINKING */ || wsStatus === "EXECUTING_TOOL" /* EXECUTING_TOOL */)) {
        let activePrimaryCount = 0;
        for (const s of this.sessions.values()) {
          if (s.workspaceKey === ws.key && !s.isSubagent && (s.status === "THINKING" /* THINKING */ || s.status === "EXECUTING_TOOL" /* EXECUTING_TOOL */)) {
            activePrimaryCount++;
            break;
          }
        }
        const activeAgentsInWs = (activePrimaryCount > 0 ? 1 : 0) + this.countActiveSubagents(ws.key);
        ws.turnPeakAgents = Math.max(ws.turnPeakAgents, activeAgentsInWs);
      }
      this.syncWorkspaceLifecycle(ws, now);
    }
    return this.buildActivity();
  }
  /**
   * Handles 5-minute inactivity timeout, transitioning WAITING_REVIEW sessions to IDLE.
   */
  handleIdleTimeout() {
    const now = this.now();
    this.pruneStaleSubagents(now);
    const current = this.getCurrentStatus();
    if (current === "WAITING_REVIEW" /* WAITING_REVIEW */) {
      for (const session of this.sessions.values()) {
        if (session.status === "WAITING_REVIEW" /* WAITING_REVIEW */) {
          session.status = "IDLE" /* IDLE */;
        }
      }
      return this.buildActivity();
    }
    if (current === "IDLE" /* IDLE */) {
      return this.buildActivity();
    }
    if (current === "STOPPED" /* STOPPED */) {
      return null;
    }
    return this.buildActivity();
  }
  /**
   * Finds the session currently executing a tool in the given workspace, preferring the most recent.
   */
  getExecutingSession(workspaceKey) {
    let latest;
    for (const session of this.sessions.values()) {
      if (session.workspaceKey === workspaceKey && session.status === "EXECUTING_TOOL" /* EXECUTING_TOOL */) {
        if (!latest || session.updatedAt >= latest.updatedAt) {
          latest = session;
        }
      }
    }
    return latest;
  }
  /**
   * Prunes stale subagents once and returns the prune count along with the resulting status and activity.
   */
  reapStaleSubagents() {
    const prunedCount = this.pruneStaleSubagents(this.now());
    const winning = this.getWinningWorkspace();
    if (!winning) {
      return { prunedCount, status: "STOPPED" /* STOPPED */, activity: null };
    }
    return {
      prunedCount,
      status: winning.status,
      activity: this.buildActivity(winning)
    };
  }
  /**
   * Returns the currently active PresenceActivity payload, or null if stopped.
   */
  getCurrentActivity() {
    this.pruneStaleSubagents(this.now());
    return this.buildActivity();
  }
  getEffectiveConfig(workspace, now = this.now()) {
    if (this.enableWorkspaceConfig && workspace.key !== DEFAULT_WORKSPACE_KEY && (workspace.workspaceOverrides === void 0 || now - workspace.lastConfigFetchTime > this.configCacheTtlMs)) {
      workspace.workspaceOverrides = toWorkspaceOverrides(
        loadConfigFile(getWorkspaceConfigPath(workspace.cwd))
      );
      workspace.lastConfigFetchTime = now;
    }
    return {
      ...this.baseConfig,
      ...workspace.workspaceOverrides ?? {},
      ...this.envOverrides
    };
  }
  /**
   * Returns the effective global/env webhook URL while strictly ignoring workspace overrides.
   */
  getEffectiveWebhookUrl() {
    return (this.envOverrides.webhookUrl ?? this.baseConfig.webhookUrl)?.trim() || void 0;
  }
  /**
   * Returns sorted configuration keys currently overridden by environment variables (never values).
   */
  getEnvOverriddenKeys() {
    return Object.keys(this.envOverrides).sort();
  }
  /**
   * Returns a shallow copy of tracked global config overrides with `webhookUrl` omitted.
   */
  getGlobalConfigSnapshot() {
    const snapshot = { ...this.globalOverrides };
    delete snapshot.webhookUrl;
    return snapshot;
  }
  findWorkspaceByPublicId(publicId) {
    for (const workspace of this.workspaces.values()) {
      if (toPublicWorkspaceId(workspace.key) === publicId) {
        return workspace;
      }
    }
    return void 0;
  }
  /**
   * Returns the filesystem cwd for a tracked non-default public workspace ID; undefined otherwise.
   * Rejects raw filesystem paths and DEFAULT_WORKSPACE_KEY to avoid path-existence oracles.
   */
  getWorkspaceCwd(workspaceKey) {
    if (!workspaceKey || workspaceKey === DEFAULT_WORKSPACE_KEY) {
      return void 0;
    }
    const workspace = this.findWorkspaceByPublicId(workspaceKey);
    if (!workspace || workspace.key === DEFAULT_WORKSPACE_KEY) {
      return void 0;
    }
    return workspace.cwd;
  }
  /**
   * Invalidates cached `.agents/discord-rpc.json` overrides for one workspace (by opaque public ID
   * or internal normalized key) or all workspaces.
   */
  invalidateWorkspaceConfigCache(workspaceKey) {
    if (workspaceKey !== void 0) {
      const workspace = this.workspaces.get(workspaceKey) ?? this.findWorkspaceByPublicId(workspaceKey);
      if (workspace) {
        workspace.lastConfigFetchTime = 0;
        workspace.workspaceOverrides = void 0;
      }
      return;
    }
    for (const workspace of this.workspaces.values()) {
      workspace.lastConfigFetchTime = 0;
      workspace.workspaceOverrides = void 0;
    }
  }
  /**
   * Returns redacted, winning-first workspace summaries for Control Center snapshots.
   * Excludes DEFAULT_WORKSPACE_KEY unless it has active non-STOPPED sessions.
   */
  getControlCenterWorkspaceSnapshots(homeDir) {
    const now = this.now();
    this.pruneStaleSubagents(now);
    const winningKey = this.getWinningWorkspace()?.workspace.key;
    const publicWinningKey = winningKey !== void 0 ? toPublicWorkspaceId(winningKey) : void 0;
    const entries = [];
    for (const workspace of this.workspaces.values()) {
      const status = this.getWorkspaceStatus(workspace.key);
      const isDefault = workspace.key === DEFAULT_WORKSPACE_KEY;
      if (isDefault && status === "STOPPED" /* STOPPED */) {
        continue;
      }
      const effectiveConfig = this.getEffectiveConfig(workspace, now);
      const effectivePrivacyProfile = resolveEffectivePrivacyProfile(effectiveConfig);
      let hasWorkspaceConfig = false;
      let workspaceOverrides = {};
      if (!isDefault) {
        const strictConfig = loadConfigFileStrict(getWorkspaceConfigPath(workspace.cwd));
        hasWorkspaceConfig = strictConfig.ok;
        if (strictConfig.ok) {
          workspaceOverrides = toWorkspaceOverrides(strictConfig.overrides);
        }
      }
      const rawBreaker = workspace.gitBreaker.getSnapshot();
      const gitBreaker = {
        open: rawBreaker.open,
        failCount: rawBreaker.failCount,
        remainingMs: rawBreaker.remainingMs
      };
      const publicKey = toPublicWorkspaceId(workspace.key);
      const item = {
        key: publicKey,
        name: isDefault ? "Default Workspace" : workspace.gitInfo?.repoName || (workspace.cwd ? path10.basename(workspace.cwd) : publicKey),
        displayPath: isDefault ? "(default)" : sanitizeHomeDirPaths(workspace.cwd, homeDir),
        status,
        activeSubagents: this.countActiveSubagents(workspace.key),
        effectivePrivacyProfile,
        hasWorkspaceConfig,
        workspaceOverrides,
        gitBreaker
      };
      if (workspace.gitInfo?.branch) {
        item.branch = workspace.gitInfo.branch;
      }
      entries.push({ item, updatedAt: workspace.updatedAt });
    }
    entries.sort((a, b) => {
      const aWin = a.item.key === publicWinningKey ? 1 : 0;
      const bWin = b.item.key === publicWinningKey ? 1 : 0;
      if (aWin !== bWin) {
        return bWin - aWin;
      }
      if (b.updatedAt !== a.updatedAt) {
        return b.updatedAt - a.updatedAt;
      }
      return a.item.key.localeCompare(b.item.key);
    });
    return entries.map((entry) => entry.item);
  }
  /**
   * Returns a sanitized snapshot of current presence state for IPC status queries.
   * Never exposes raw filesystem paths or webhook URLs, and omits activeWorkspaceName under stealth.
   */
  getStatusSnapshot() {
    const now = this.now();
    this.pruneStaleSubagents(now);
    let activeWorkspaces = 0;
    for (const workspace of this.workspaces.values()) {
      if (this.getWorkspaceStatus(workspace.key) !== "STOPPED" /* STOPPED */) {
        activeWorkspaces++;
      }
    }
    const activeSubagents = this.countActiveSubagents();
    const winning = this.getWinningWorkspace();
    if (!winning) {
      return {
        status: "STOPPED" /* STOPPED */,
        activeWorkspaces,
        activeSubagents,
        effectivePrivacyProfile: resolveEffectivePrivacyProfile(this.config)
      };
    }
    const effectiveConfig = this.getEffectiveConfig(winning.workspace, now);
    const effectivePrivacyProfile = resolveEffectivePrivacyProfile(effectiveConfig);
    const activity = this.buildActivity(winning);
    const snapshot = {
      status: winning.status,
      activeWorkspaces,
      activeSubagents,
      effectivePrivacyProfile
    };
    if (effectivePrivacyProfile !== "stealth" && winning.workspace.key !== DEFAULT_WORKSPACE_KEY) {
      const rawName = winning.workspace.gitInfo?.repoName || (winning.workspace.cwd ? path10.basename(winning.workspace.cwd) : void 0);
      const sanitizedName = rawName ? truncateRpcText(rawName, 128) : void 0;
      if (sanitizedName) {
        snapshot.activeWorkspaceName = sanitizedName;
      }
    }
    if (activity?.details) {
      snapshot.currentDetails = activity.details;
    }
    if (activity?.state) {
      snapshot.currentState = activity.state;
    }
    return snapshot;
  }
  /**
   * Returns the effective idleTimeoutSeconds for the currently winning workspace,
   * falling back to the daemon/base config idleTimeoutSeconds.
   */
  getActiveIdleTimeoutSeconds() {
    const winning = this.getWinningWorkspace();
    if (!winning) {
      return this.config.idleTimeoutSeconds;
    }
    return this.getEffectiveConfig(winning.workspace).idleTimeoutSeconds;
  }
  /**
   * Resolves and caches the workspace manifest tech stack with techStackCacheTtlMs.
   * Strictly skips DEFAULT_WORKSPACE_KEY so omitted cwd never scans process.cwd().
   */
  getWorkspaceTechStack(workspace, now = this.now()) {
    if (workspace.key === DEFAULT_WORKSPACE_KEY) {
      return void 0;
    }
    if (workspace.lastTechStackFetchTime === 0 || now - workspace.lastTechStackFetchTime > this.techStackCacheTtlMs) {
      workspace.workspaceTechStack = detectWorkspaceTechStack(workspace.cwd);
      workspace.lastTechStackFetchTime = now;
    }
    return workspace.workspaceTechStack;
  }
  /**
   * Resolves the contextual tech stack icon for the current activity while suppressing
   * both file-level and workspace-manifest detection on sensitive file operations.
   */
  resolveActiveTechStack(workspace, status, effectiveConfig, profile, activeSession, now) {
    if (profile === "stealth" || !shouldUseTechStackIcons(effectiveConfig, profile)) {
      return { isSensitiveTarget: false };
    }
    const slot = effectiveConfig.techStackIconSlot ?? "small";
    if (status === "EXECUTING_TOOL" /* EXECUTING_TOOL */) {
      const rawPath = extractToolFilePath(activeSession?.toolArgs);
      if (rawPath && isSensitiveFilename(rawPath)) {
        return { isSensitiveTarget: true };
      }
      return {
        stack: detectTechStackFromFilePath(rawPath) ?? this.getWorkspaceTechStack(workspace, now),
        isSensitiveTarget: false
      };
    }
    if (slot === "large" && (status === "THINKING" /* THINKING */ || status === "WAITING_REVIEW" /* WAITING_REVIEW */)) {
      return {
        stack: this.getWorkspaceTechStack(workspace, now),
        isSensitiveTarget: false
      };
    }
    return { isSensitiveTarget: false };
  }
  /**
   * Resolves the repository or branch button target for a workspace according to config.
   */
  resolveRepoButtonUrl(workspace, effectiveConfig) {
    if (!effectiveConfig.showRepoButton || !workspace.gitInfo?.remoteUrl) {
      return void 0;
    }
    const showBranchUrl = effectiveConfig.showBranchUrl ?? true;
    const branchUrl = showBranchUrl ? buildBranchUrl(
      workspace.gitInfo.remoteUrl,
      workspace.gitInfo.branch,
      workspace.gitInfo.hasUpstream
    ) : void 0;
    if (branchUrl) {
      return { label: "View Branch", url: branchUrl };
    }
    const rootUrl = validateRpcButtonUrl(workspace.gitInfo.remoteUrl);
    if (rootUrl) {
      return { label: "View Repository", url: rootUrl };
    }
    return void 0;
  }
  /**
   * Formats repository/branch and optional companion action buttons for Discord Rich Presence.
   * Enforces valid HTTP/HTTPS URL, max 512 URL length, 2-32 label length, max 2 buttons.
   */
  getButtons(workspace, effectiveConfig, profile) {
    if (profile === "stealth") {
      return void 0;
    }
    const buttons = [];
    const repoButton = this.resolveRepoButtonUrl(workspace, effectiveConfig);
    if (repoButton) {
      buttons.push(repoButton);
    }
    const customLabel = truncateRpcText(effectiveConfig.customButtonLabel, 32);
    const trimmedCustomUrl = effectiveConfig.customButtonUrl?.trim();
    const customUrl = trimmedCustomUrl ? validateRpcButtonUrl(trimmedCustomUrl) : void 0;
    if (customLabel && customUrl) {
      buttons.push({ label: customLabel, url: customUrl });
    }
    return buttons.length > 0 ? buttons.slice(0, 2) : void 0;
  }
  /**
   * Formats the Discord state string showing project and branch info for the winning workspace.
   * Truncates output to Discord's 128 character limit.
   */
  formatState(workspace, status) {
    const repoName = workspace.gitInfo?.repoName || (workspace.cwd ? path10.basename(workspace.cwd) : void 0);
    const branch = workspace.gitInfo?.branch;
    let rawState;
    if (status === "IDLE" /* IDLE */) {
      if (repoName) {
        rawState = `Project: ${repoName}`;
      }
    } else if (repoName && branch) {
      rawState = `Project: ${repoName} (${branch})`;
    } else if (repoName) {
      rawState = `Project: ${repoName}`;
    } else if (branch) {
      rawState = `Branch: ${branch}`;
    }
    return truncateRpcText(rawState, 128);
  }
  /**
   * Computes Discord RPC party metrics for an active subagent swarm in the winning workspace.
   * Resets peakActiveAgents when no subagents are active or the workspace is not actively working.
   */
  buildPartyMetrics(workspace, status, subCount) {
    if (status !== "THINKING" /* THINKING */ && status !== "EXECUTING_TOOL" /* EXECUTING_TOOL */ || subCount <= 0) {
      workspace.peakActiveAgents = 0;
      return void 0;
    }
    let activePrimary;
    let fallbackPrimary;
    for (const session of this.sessions.values()) {
      if (session.workspaceKey !== workspace.key || session.isSubagent) continue;
      const isActive = session.status === "THINKING" /* THINKING */ || session.status === "EXECUTING_TOOL" /* EXECUTING_TOOL */;
      if (isActive && (!activePrimary || session.updatedAt >= activePrimary.updatedAt)) {
        activePrimary = session;
      }
      if (!fallbackPrimary || session.updatedAt >= fallbackPrimary.updatedAt) {
        fallbackPrimary = session;
      }
    }
    const activeAgents = (activePrimary ? 1 : 0) + subCount;
    workspace.peakActiveAgents = Math.max(workspace.peakActiveAgents, activeAgents);
    const rawPartyId = activePrimary?.conversationId ?? fallbackPrimary?.conversationId ?? "antigravity-swarm";
    const partyId = truncateRpcText(rawPartyId, 128) || "antigravity-swarm";
    return {
      id: partyId,
      size: [activeAgents, workspace.peakActiveAgents]
    };
  }
  /**
   * Constructs the full PresenceActivity payload for the winning workspace.
   */
  buildActivity(winning = this.getWinningWorkspace()) {
    if (!winning) {
      return null;
    }
    const { workspace, status } = winning;
    const now = this.now();
    if (!workspace.startTimestamp) {
      workspace.startTimestamp = now;
    }
    const effectiveConfig = this.getEffectiveConfig(workspace, now);
    const profile = resolveEffectivePrivacyProfile(effectiveConfig);
    if (profile === "stealth") {
      if (status === "STOPPED" /* STOPPED */) {
        return null;
      }
      workspace.peakActiveAgents = 0;
      return {
        details: "Working in Antigravity",
        startTimestamp: workspace.startTimestamp,
        largeImageKey: this.largeImageKey,
        largeImageText: truncateRpcText(this.largeImageText, 128)
      };
    }
    let details;
    let smallImageKey;
    let smallImageText;
    let activeSession;
    const subCount = this.countActiveSubagents(workspace.key);
    switch (status) {
      case "THINKING" /* THINKING */: {
        const subSuffix = subCount > 0 ? ` (${subCount} subagent${subCount > 1 ? "s" : ""} active)` : "";
        details = `Agent is thinking...${subSuffix}`;
        smallImageKey = "brain";
        smallImageText = "Thinking";
        break;
      }
      case "EXECUTING_TOOL" /* EXECUTING_TOOL */: {
        activeSession = this.getExecutingSession(workspace.key);
        const action = mapToolToAction(
          activeSession?.toolName || "",
          activeSession?.toolArgs,
          profile
        );
        const isExecutingSubagent = activeSession?.isSubagent ?? false;
        const subSuffix = !isExecutingSubagent && subCount > 0 || isExecutingSubagent && subCount > 1 ? ` (${subCount} subagent${subCount > 1 ? "s" : ""} active)` : "";
        const maxActionLen = Math.max(2, 128 - subSuffix.length);
        const truncatedAction = truncateRpcText(action, maxActionLen) || action;
        details = truncateRpcText(`${truncatedAction}${subSuffix}`, 128);
        smallImageKey = "gear";
        smallImageText = "Executing tool";
        break;
      }
      case "WAITING_REVIEW" /* WAITING_REVIEW */: {
        details = "Waiting for user review";
        smallImageKey = "hourglass";
        smallImageText = "Waiting for review";
        break;
      }
      case "IDLE" /* IDLE */: {
        details = "Idling in workspace";
        smallImageKey = "zzz";
        smallImageText = "Idle";
        break;
      }
      default:
        return null;
    }
    let largeImageKey = this.largeImageKey;
    let largeImageText = this.largeImageText;
    const slot = effectiveConfig.techStackIconSlot ?? "small";
    const { stack: activeStack, isSensitiveTarget } = this.resolveActiveTechStack(
      workspace,
      status,
      effectiveConfig,
      profile,
      activeSession,
      now
    );
    if (activeStack && !isSensitiveTarget) {
      if (slot === "large") {
        largeImageKey = truncateRpcText(activeStack.assetKey, 32) ?? this.largeImageKey;
        largeImageText = truncateRpcText(`${activeStack.label} \u2014 ${this.largeImageText}`, 128) ?? this.largeImageText;
      } else if (status === "EXECUTING_TOOL" /* EXECUTING_TOOL */) {
        smallImageKey = truncateRpcText(activeStack.assetKey, 32) ?? "gear";
        smallImageText = truncateRpcText(activeStack.label, 128) ?? "Executing tool";
      }
    }
    const party = this.buildPartyMetrics(workspace, status, subCount);
    const activity = {
      details: truncateRpcText(details, 128),
      state: this.formatState(workspace, status),
      startTimestamp: workspace.startTimestamp,
      largeImageKey,
      largeImageText: truncateRpcText(largeImageText, 128),
      smallImageKey,
      smallImageText: truncateRpcText(smallImageText, 128),
      buttons: this.getButtons(workspace, effectiveConfig, profile)
    };
    if (party) {
      activity.party = party;
    }
    return activity;
  }
};

// src/webhook.ts
var DEFAULT_WEBHOOK_TIMEOUT_MS = 2500;
var EMBED_COLOR_GREEN = 2278750;
var EMBED_COLOR_BLURPLE = 5793266;
var MAX_WEBHOOK_URL_LENGTH = 512;
var ALLOWED_DISCORD_WEBHOOK_HOSTS = /* @__PURE__ */ new Set([
  "discord.com",
  "ptb.discord.com",
  "canary.discord.com",
  "discordapp.com",
  "ptb.discordapp.com",
  "canary.discordapp.com"
]);
var DISCORD_WEBHOOK_PATH_REGEX = /^\/api(?:\/v\d+)?\/webhooks\/\d+\/[A-Za-z0-9._-]+\/?$/;
function validateDiscordWebhookUrl(raw) {
  if (!raw || typeof raw !== "string") {
    return void 0;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_WEBHOOK_URL_LENGTH) {
    return void 0;
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return void 0;
  }
  if (parsed.protocol !== "https:") {
    return void 0;
  }
  if (parsed.username || parsed.password || parsed.port !== "") {
    return void 0;
  }
  if (!ALLOWED_DISCORD_WEBHOOK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return void 0;
  }
  if (!DISCORD_WEBHOOK_PATH_REGEX.test(parsed.pathname)) {
    return void 0;
  }
  return trimmed;
}
function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return "0s";
  }
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total % 3600 / 60);
  const secs = total % 60;
  if (hours > 0) {
    return `${hours}h ${minutes}m ${secs}s`;
  }
  if (minutes > 0) {
    return `${minutes}m ${secs}s`;
  }
  return `${secs}s`;
}
function buildWebhookPayload(summary) {
  const timestamp = Number.isFinite(summary.completedAt) ? new Date(summary.completedAt).toISOString() : (/* @__PURE__ */ new Date()).toISOString();
  const footer = { text: "Antigravity Discord RPC" };
  if (summary.privacyProfile === "stealth") {
    return {
      embeds: [
        {
          title: "Antigravity Task Ready for Review",
          color: EMBED_COLOR_GREEN,
          fields: [
            { name: "Duration", value: formatDuration(summary.durationSeconds), inline: true },
            { name: "Status", value: "Waiting for review", inline: true }
          ],
          footer,
          timestamp
        }
      ]
    };
  }
  const fields = [];
  const repoName = summary.repoName?.trim();
  if (repoName) {
    fields.push({ name: "Project", value: repoName, inline: true });
  }
  const branch = summary.branch?.trim();
  if (branch) {
    fields.push({ name: "Branch", value: branch, inline: true });
  }
  fields.push({ name: "Duration", value: formatDuration(summary.durationSeconds), inline: true });
  const toolCalls = Number.isFinite(summary.toolCalls) && summary.toolCalls >= 0 ? Math.floor(summary.toolCalls) : 0;
  fields.push({
    name: "Steps",
    value: toolCalls === 1 ? "1 tool call" : `${toolCalls} tool calls`,
    inline: true
  });
  if (summary.privacyProfile === "showcase" && Number.isFinite(summary.peakAgents) && summary.peakAgents > 1) {
    fields.push({
      name: "Agents",
      value: `${Math.floor(summary.peakAgents)} peak agents`,
      inline: true
    });
  }
  const embed = {
    title: "Task Ready for Review",
    color: EMBED_COLOR_GREEN,
    fields,
    footer,
    timestamp
  };
  if (summary.privacyProfile === "showcase" && summary.repoUrl) {
    const validatedRepoUrl = validateRpcButtonUrl(summary.repoUrl);
    if (validatedRepoUrl) {
      embed.url = validatedRepoUrl;
    }
  }
  return { embeds: [embed] };
}
function isAbortOrTimeoutError(error) {
  if (!error || typeof error !== "object") {
    return false;
  }
  const name = error.name;
  return name === "AbortError" || name === "TimeoutError";
}
function classifyHttpFailureReason(statusCode) {
  if (statusCode >= 500) {
    return "http_5xx";
  }
  if (statusCode >= 400) {
    return "http_4xx";
  }
  return "http_error";
}
async function postDiscordWebhookPayload(rawUrl, payload, options) {
  const validatedUrl = validateDiscordWebhookUrl(rawUrl);
  if (!validatedUrl) {
    return { ok: false, reason: "invalid_url" };
  }
  const fetchFn = options?.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== "function") {
    return { ok: false, reason: "fetch_unavailable" };
  }
  const rawTimeout = options?.timeoutMs;
  const timeoutMs = typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : DEFAULT_WEBHOOK_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref?.();
  try {
    const response = await fetchFn(validatedUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    if (!response) {
      return { ok: false, reason: timedOut ? "timeout" : "network_error" };
    }
    if (response.ok) {
      return { ok: true, statusCode: response.status };
    }
    return {
      ok: false,
      statusCode: response.status,
      reason: classifyHttpFailureReason(response.status)
    };
  } catch (error) {
    if (timedOut || controller.signal.aborted || isAbortOrTimeoutError(error)) {
      return { ok: false, reason: "timeout" };
    }
    return { ok: false, reason: "network_error" };
  } finally {
    clearTimeout(timer);
  }
}
async function sendTaskCompletedWebhookDetailed(summary, options) {
  return postDiscordWebhookPayload(summary.webhookUrl, buildWebhookPayload(summary), options);
}
async function sendTestWebhook(webhookUrl, options) {
  const payload = {
    embeds: [
      {
        title: "Antigravity Discord RPC \u2014 Webhook Test",
        color: EMBED_COLOR_BLURPLE,
        fields: [
          { name: "Status", value: "Connection verified", inline: true },
          { name: "Source", value: "CLI diagnostics", inline: true }
        ],
        footer: { text: "Antigravity Discord Rich Presence" },
        timestamp: (/* @__PURE__ */ new Date()).toISOString()
      }
    ]
  };
  return postDiscordWebhookPayload(webhookUrl, payload, options);
}

// src/web-ui-server.ts
import crypto6 from "node:crypto";
import fs9 from "node:fs";
import http from "node:http";
import path11 from "node:path";

// src/web-ui-html.ts
function escapeHtml(value) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function renderControlCenterHtml(options) {
  const escapedToken = escapeHtml(options.csrfToken);
  const escapedVersion = escapeHtml(options.version);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="agy-csrf" content="${escapedToken}">
<title>Antigravity Discord Rich Presence</title>
<style>
:root {
    --bg: #f2f3f5;
    --surface: #ffffff;
    --surface-subtle: #ebedef;
    --card-bg: #ffffff;
    --card-border: #e3e5e8;
    --border: #dcdfe4;
    --text: #1e1f22;
    --text-muted: #4e5058;
    --text-faint: #6d6f78;
    --accent: #5865f2;
    --accent-hover: #4752c4;
    --accent-soft: rgba(88, 101, 242, 0.12);
    --success: #1f8b4c;
    --success-soft: rgba(31, 139, 76, 0.12);
    --warning: #b87300;
    --warning-soft: rgba(184, 115, 0, 0.14);
    --danger: #c62828;
    --danger-soft: rgba(198, 40, 40, 0.12);
    --input-bg: #f7f8fa;
    --mono-bg: #f5f6f8;
    --shadow: 0 1px 3px rgba(0, 0, 0, 0.08);
}

@media (prefers-color-scheme: dark) {
    :root {
        --bg: #111214;
        --surface: #1e1f22;
        --surface-subtle: #2b2d31;
        --card-bg: #2b2d31;
        --card-border: #3f4147;
        --border: #35373c;
        --text: #f2f3f5;
        --text-muted: #b5bac1;
        --text-faint: #949ba4;
        --accent: #5865f2;
        --accent-hover: #6d78f8;
        --accent-soft: rgba(88, 101, 242, 0.22);
        --success: #23a55a;
        --success-soft: rgba(35, 165, 90, 0.18);
        --warning: #f0b232;
        --warning-soft: rgba(240, 178, 50, 0.18);
        --danger: #f23f42;
        --danger-soft: rgba(242, 63, 66, 0.18);
        --input-bg: #1e1f22;
        --mono-bg: #111214;
        --shadow: 0 2px 6px rgba(0, 0, 0, 0.35);
    }
}

* {
    box-sizing: border-box;
}

html, body {
    margin: 0;
    padding: 0;
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    font-size: 13px;
    line-height: 1.45;
    -webkit-font-smoothing: antialiased;
}

.app {
    max-width: 560px;
    min-width: 280px;
    margin: 0 auto;
    padding: 10px;
    display: flex;
    flex-direction: column;
    gap: 10px;
}

.panel {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 12px;
    box-shadow: var(--shadow);
}

.panel-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 10px;
    flex-wrap: wrap;
}

.panel-title {
    margin: 0;
    font-size: 12px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--text-muted);
}

.header-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
}

.brand-group {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    flex-wrap: wrap;
}

.brand-title {
    margin: 0;
    font-size: 15px;
    font-weight: 700;
    letter-spacing: -0.01em;
}

.version-badge {
    font-size: 11px;
    font-weight: 600;
    padding: 2px 6px;
    border-radius: 999px;
    background: var(--surface-subtle);
    color: var(--text-muted);
    border: 1px solid var(--border);
}

.header-controls {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
}

.status-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 8px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    background: var(--surface-subtle);
    color: var(--text-muted);
    border: 1px solid var(--border);
    max-width: 100%;
}

.status-pill[data-tone="connected"] {
    background: var(--success-soft);
    color: var(--success);
    border-color: transparent;
}

.status-pill[data-tone="reconnecting"] {
    background: var(--warning-soft);
    color: var(--warning);
    border-color: transparent;
}

.status-pill[data-tone="disconnected"] {
    background: var(--danger-soft);
    color: var(--danger);
    border-color: transparent;
}

.status-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: currentColor;
    flex-shrink: 0;
}

.btn {
    appearance: none;
    border: 1px solid var(--border);
    background: var(--surface-subtle);
    color: var(--text);
    font-family: inherit;
    font-size: 12px;
    font-weight: 600;
    padding: 6px 10px;
    border-radius: 6px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    transition: background-color 0.12s ease, border-color 0.12s ease, opacity 0.12s ease;
    text-decoration: none;
}

.btn:hover:not(:disabled) {
    border-color: var(--text-faint);
}

.btn:disabled {
    opacity: 0.52;
    cursor: not-allowed;
}

.btn-primary {
    background: var(--accent);
    border-color: var(--accent);
    color: #ffffff;
}

.btn-primary:hover:not(:disabled) {
    background: var(--accent-hover);
    border-color: var(--accent-hover);
}

.btn-danger {
    color: var(--danger);
    border-color: var(--danger-soft);
    background: var(--danger-soft);
}

.btn-sm {
    padding: 4px 8px;
    font-size: 11px;
}

.discord-card {
    background: var(--card-bg);
    border: 1px solid var(--card-border);
    border-radius: 8px;
    padding: 12px;
}

.discord-card-kicker {
    font-size: 10px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--text-faint);
    margin-bottom: 8px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
}

.discord-body {
    display: flex;
    align-items: flex-start;
    gap: 12px;
    min-width: 0;
}

.icon-stack {
    position: relative;
    width: 60px;
    height: 60px;
    flex-shrink: 0;
}

.icon-large {
    width: 60px;
    height: 60px;
    border-radius: 10px;
    background: var(--surface-subtle);
    border: 1px solid var(--border);
    overflow: hidden;
    display: flex;
    align-items: center;
    justify-content: center;
}

.icon-large img,
.icon-small img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
}

.icon-small {
    position: absolute;
    right: -4px;
    bottom: -4px;
    width: 24px;
    height: 24px;
    border-radius: 50%;
    background: var(--card-bg);
    border: 2px solid var(--card-bg);
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.25);
    overflow: hidden;
    display: flex;
    align-items: center;
    justify-content: center;
}

.icon-fallback {
    font-weight: 700;
    font-size: 16px;
    color: var(--accent);
    user-select: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 100%;
    height: 100%;
}

.icon-small .icon-fallback {
    font-size: 10px;
    background: var(--surface-subtle);
}

.discord-meta {
    min-width: 0;
    flex: 1;
}

.discord-app-name {
    font-size: 13px;
    font-weight: 700;
    color: var(--text);
}

.discord-line {
    font-size: 12px;
    color: var(--text-muted);
    overflow-wrap: anywhere;
    margin-top: 2px;
}

.discord-timer {
    font-size: 11px;
    font-weight: 600;
    color: var(--success);
    margin-top: 3px;
    font-variant-numeric: tabular-nums;
}

.party-badge {
    display: inline-block;
    margin-top: 6px;
    padding: 2px 7px;
    border-radius: 999px;
    background: var(--accent-soft);
    color: var(--accent);
    font-size: 11px;
    font-weight: 600;
}

.preview-buttons {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 10px;
}

.preview-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 5px 10px;
    border-radius: 5px;
    background: var(--surface-subtle);
    border: 1px solid var(--border);
    color: var(--text);
    font-size: 11px;
    font-weight: 600;
    text-decoration: none;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.preview-empty {
    color: var(--text-faint);
    font-size: 12px;
    padding: 6px 0;
}

.action-row {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    margin-top: 10px;
}

.feedback {
    font-size: 11px;
    font-weight: 500;
    color: var(--text-muted);
    min-height: 16px;
    margin-top: 6px;
    overflow-wrap: anywhere;
}

.feedback[data-tone="ok"] {
    color: var(--success);
}

.feedback[data-tone="error"] {
    color: var(--danger);
}

.field-group {
    display: flex;
    flex-direction: column;
    gap: 10px;
}

.field-row {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
}

.field-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(128px, 1fr));
    gap: 8px;
}

.field-label-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    flex-wrap: wrap;
}

.field-label {
    font-size: 12px;
    font-weight: 600;
    color: var(--text);
}

.env-badge {
    font-size: 10px;
    font-weight: 700;
    padding: 1px 6px;
    border-radius: 999px;
    background: var(--warning-soft);
    color: var(--warning);
}

.input, .select {
    width: 100%;
    padding: 6px 8px;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--input-bg);
    color: var(--text);
    font-family: inherit;
    font-size: 12px;
}

.input:focus, .select:focus {
    outline: 2px solid var(--accent-soft);
    border-color: var(--accent);
}

.input:disabled, .select:disabled {
    opacity: 0.55;
    cursor: not-allowed;
}

.toggle-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 8px;
    border-radius: 6px;
    background: var(--surface-subtle);
    border: 1px solid var(--border);
}

.toggle-row.is-disabled {
    opacity: 0.6;
}

.toggle-meta {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
}

.toggle-hint {
    font-size: 11px;
    color: var(--text-faint);
}

.segmented {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 4px;
    background: var(--surface-subtle);
    border: 1px solid var(--border);
    border-radius: 7px;
    padding: 3px;
}

.segmented-btn {
    appearance: none;
    border: 0;
    background: transparent;
    color: var(--text-muted);
    font-family: inherit;
    font-size: 11px;
    font-weight: 600;
    padding: 5px 6px;
    border-radius: 5px;
    cursor: pointer;
    text-transform: capitalize;
}

.segmented-btn.is-active {
    background: var(--accent);
    color: #ffffff;
}

.hint-banner {
    padding: 8px 10px;
    border-radius: 6px;
    background: var(--warning-soft);
    color: var(--warning);
    font-size: 11px;
    font-weight: 600;
    margin-bottom: 8px;
}

.scope-hint {
    font-size: 11px;
    color: var(--text-faint);
    overflow-wrap: anywhere;
}

.diag-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(110px, 1fr));
    gap: 8px;
    margin-bottom: 10px;
}

.diag-item {
    padding: 7px 8px;
    border-radius: 6px;
    background: var(--surface-subtle);
    border: 1px solid var(--border);
    min-width: 0;
}

.diag-label {
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--text-faint);
}

.diag-value {
    font-size: 12px;
    font-weight: 700;
    color: var(--text);
    margin-top: 2px;
    overflow-wrap: anywhere;
}

.breaker-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin-bottom: 10px;
}

.breaker-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 11px;
    padding: 5px 8px;
    border-radius: 6px;
    background: var(--surface-subtle);
    border: 1px solid var(--border);
}

.logs-details {
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--mono-bg);
}

.logs-summary {
    cursor: pointer;
    padding: 7px 10px;
    font-size: 12px;
    font-weight: 600;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    user-select: none;
}

.logs-toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 10px;
    border-top: 1px solid var(--border);
    border-bottom: 1px solid var(--border);
    background: var(--surface-subtle);
}

.logs-output {
    margin: 0;
    padding: 8px 10px;
    max-height: 220px;
    overflow: auto;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 11px;
    line-height: 1.4;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    color: var(--text-muted);
}

.hidden {
    display: none !important;
}
</style>
</head>
<body>
<main class="app">
    <header class="panel">
        <div class="header-bar">
            <div class="brand-group">
                <h1 class="brand-title">Antigravity Presence</h1>
                <span id="header-version" class="version-badge">v${escapedVersion}</span>
            </div>
            <div class="header-controls">
                <span id="connection-pill" class="status-pill" data-tone="disconnected">
                    <span class="status-dot"></span>
                    <span id="connection-text">Disconnected</span>
                </span>
                <button id="btn-refresh-all" type="button" class="btn btn-sm">Refresh</button>
            </div>
        </div>
    </header>

    <section class="panel" aria-label="Live Discord Card Preview">
        <div class="panel-header">
            <h2 class="panel-title">Live Discord Preview</h2>
            <span id="preview-status-badge" class="version-badge">IDLE</span>
        </div>
        <div class="discord-card">
            <div class="discord-card-kicker">
                <span>Rich Presence</span>
                <span id="preview-profile-tag">balanced</span>
            </div>
            <div id="preview-active" class="hidden">
                <div class="discord-body">
                    <div class="icon-stack">
                        <div class="icon-large">
                            <img id="preview-large-img" alt="Large activity icon" class="hidden">
                            <span id="preview-large-fallback" class="icon-fallback">A</span>
                        </div>
                        <div id="preview-small-wrap" class="icon-small hidden">
                            <img id="preview-small-img" alt="Small activity badge" class="hidden">
                            <span id="preview-small-fallback" class="icon-fallback">*</span>
                        </div>
                    </div>
                    <div class="discord-meta">
                        <div class="discord-app-name">Antigravity</div>
                        <div id="preview-details" class="discord-line"></div>
                        <div id="preview-state" class="discord-line"></div>
                        <div id="preview-elapsed" class="discord-timer hidden"></div>
                        <div id="preview-party" class="party-badge hidden"></div>
                    </div>
                </div>
                <div id="preview-buttons" class="preview-buttons hidden"></div>
            </div>
            <div id="preview-empty" class="preview-empty">No active Discord presence.</div>
        </div>
        <div class="action-row">
            <button id="btn-reconnect" type="button" class="btn">Force Reconnect</button>
            <button id="btn-clear" type="button" class="btn btn-danger">Clear Presence</button>
        </div>
        <div id="action-feedback" class="feedback" role="status" aria-live="polite"></div>
    </section>

    <section class="panel" aria-label="Settings Editor">
        <div class="panel-header">
            <h2 class="panel-title">Settings</h2>
            <span id="config-dirty-indicator" class="env-badge hidden">Unsaved changes</span>
        </div>
        <div class="field-group">
            <div class="field-row">
                <label class="field-label" for="scope-select">Scope</label>
                <select id="scope-select" class="select">
                    <option value="global">Global</option>
                </select>
                <div id="scope-hint" class="scope-hint">Applies globally unless overridden by a workspace or env var.</div>
            </div>

            <div class="field-row">
                <div class="field-label-row">
                    <span class="field-label">Privacy Profile</span>
                    <span id="env-badge-privacyProfile" class="env-badge hidden">Overridden by env</span>
                </div>
                <div class="segmented" role="radiogroup" aria-label="Privacy Profile">
                    <button type="button" class="segmented-btn" data-profile="stealth">stealth</button>
                    <button type="button" class="segmented-btn is-active" data-profile="balanced">balanced</button>
                    <button type="button" class="segmented-btn" data-profile="showcase">showcase</button>
                </div>
            </div>

            <div class="toggle-row">
                <div class="toggle-meta">
                    <label class="field-label" for="cfg-showRepoButton">Show Repo Button (showRepoButton)</label>
                    <span id="env-badge-showRepoButton" class="env-badge hidden">Overridden by env</span>
                </div>
                <input id="cfg-showRepoButton" type="checkbox">
            </div>

            <div class="toggle-row">
                <div class="toggle-meta">
                    <label class="field-label" for="cfg-showBranchUrl">Show Branch URL (showBranchUrl)</label>
                    <span id="env-badge-showBranchUrl" class="env-badge hidden">Overridden by env</span>
                </div>
                <input id="cfg-showBranchUrl" type="checkbox">
            </div>

            <div class="field-grid">
                <div class="field-row">
                    <div class="field-label-row">
                        <label class="field-label" for="cfg-techStackIcons">Tech Stack Icons (techStackIcons)</label>
                        <span id="env-badge-techStackIcons" class="env-badge hidden">Overridden by env</span>
                    </div>
                    <select id="cfg-techStackIcons" class="select">
                        <option value="auto">auto</option>
                        <option value="true">true</option>
                        <option value="false">false</option>
                    </select>
                </div>
                <div class="field-row">
                    <div class="field-label-row">
                        <label class="field-label" for="cfg-techStackIconSlot">Icon Slot (techStackIconSlot)</label>
                        <span id="env-badge-techStackIconSlot" class="env-badge hidden">Overridden by env</span>
                    </div>
                    <select id="cfg-techStackIconSlot" class="select">
                        <option value="small">small</option>
                        <option value="large">large</option>
                    </select>
                </div>
            </div>

            <div class="field-grid">
                <div class="field-row">
                    <div class="field-label-row">
                        <label class="field-label" for="cfg-customButtonLabel">Custom Button Label (customButtonLabel)</label>
                        <span id="env-badge-customButtonLabel" class="env-badge hidden">Overridden by env</span>
                    </div>
                    <input id="cfg-customButtonLabel" class="input" type="text" maxlength="32" placeholder="Optional label">
                </div>
                <div class="field-row">
                    <div class="field-label-row">
                        <label class="field-label" for="cfg-customButtonUrl">Custom Button URL (customButtonUrl)</label>
                        <span id="env-badge-customButtonUrl" class="env-badge hidden">Overridden by env</span>
                    </div>
                    <input id="cfg-customButtonUrl" class="input" type="text" placeholder="Optional URL">
                </div>
            </div>

            <div class="field-grid">
                <div class="field-row">
                    <div class="field-label-row">
                        <label class="field-label" for="cfg-idleTimeoutSeconds">Idle Timeout sec (idleTimeoutSeconds)</label>
                        <span id="env-badge-idleTimeoutSeconds" class="env-badge hidden">Overridden by env</span>
                    </div>
                    <input id="cfg-idleTimeoutSeconds" class="input" type="number" min="1" step="1">
                </div>
                <div class="field-row">
                    <div class="field-label-row">
                        <label class="field-label" for="cfg-notifyMinSeconds">Notify Min sec (notifyMinSeconds)</label>
                        <span id="env-badge-notifyMinSeconds" class="env-badge hidden">Overridden by env</span>
                    </div>
                    <input id="cfg-notifyMinSeconds" class="input" type="number" min="1" step="1">
                </div>
            </div>

            <div id="row-logEnabled" class="toggle-row">
                <div class="toggle-meta">
                    <label class="field-label" for="cfg-logEnabled">File Logging (logEnabled)</label>
                    <span id="log-scope-hint" class="toggle-hint">Global scope only</span>
                    <span id="env-badge-logEnabled" class="env-badge hidden">Overridden by env</span>
                </div>
                <input id="cfg-logEnabled" type="checkbox">
            </div>

            <div class="action-row">
                <button id="btn-save-config" type="button" class="btn btn-primary">Save Config</button>
                <button id="btn-reset-config" type="button" class="btn">Discard Edits</button>
            </div>
            <div id="config-feedback" class="feedback" role="status" aria-live="polite"></div>
        </div>
    </section>

    <section class="panel" aria-label="Webhook Studio">
        <div class="panel-header">
            <h2 class="panel-title">Webhook Studio</h2>
            <span id="webhook-status-pill" class="status-pill">Not configured</span>
        </div>
        <div id="webhook-scope-banner" class="hint-banner hidden">Webhook settings are Global only. Switch Scope to Global to edit or test.</div>
        <div class="field-group">
            <div class="field-row">
                <div class="field-label-row">
                    <label class="field-label" for="webhook-url-input">Discord Webhook URL (write-only)</label>
                    <span id="env-badge-webhookUrl" class="env-badge hidden">Overridden by env</span>
                </div>
                <input id="webhook-url-input" class="input" type="password" autocomplete="new-password" placeholder="discord.com/api/webhooks/...">
            </div>
            <div class="action-row">
                <button id="btn-webhook-save" type="button" class="btn btn-primary">Save</button>
                <button id="btn-webhook-test" type="button" class="btn">Test Webhook</button>
                <button id="btn-webhook-remove" type="button" class="btn btn-danger">Remove</button>
            </div>
            <div id="webhook-feedback" class="feedback" role="status" aria-live="polite"></div>
        </div>
    </section>

    <section class="panel" aria-label="Diagnostics and Logs">
        <div class="panel-header">
            <h2 class="panel-title">Diagnostics &amp; Logs</h2>
        </div>
        <div class="diag-grid">
            <div class="diag-item">
                <div class="diag-label">Version</div>
                <div id="diag-version" class="diag-value">v${escapedVersion}</div>
            </div>
            <div class="diag-item">
                <div class="diag-label">PID</div>
                <div id="diag-pid" class="diag-value">-</div>
            </div>
            <div class="diag-item">
                <div class="diag-label">Uptime</div>
                <div id="diag-uptime" class="diag-value">-</div>
            </div>
            <div class="diag-item">
                <div class="diag-label">Workspaces</div>
                <div id="diag-workspaces" class="diag-value">0</div>
            </div>
            <div class="diag-item">
                <div class="diag-label">Subagents</div>
                <div id="diag-subagents" class="diag-value">0</div>
            </div>
        </div>
        <div class="field-label" style="margin-bottom:6px;">Circuit Breakers</div>
        <div id="breaker-list" class="breaker-list"></div>
        <details id="logs-details" class="logs-details">
            <summary class="logs-summary">
                <span>Recent Logs (Sanitized)</span>
                <span id="logs-status-hint" class="toggle-hint">Collapsed</span>
            </summary>
            <div class="logs-toolbar">
                <span id="logs-meta" class="toggle-hint">Ready</span>
                <button id="btn-refresh-logs" type="button" class="btn btn-sm">Refresh</button>
            </div>
            <pre id="logs-output" class="logs-output">Expand to load logs...</pre>
        </details>
    </section>
</main>
<script>
(() => {
    "use strict";

    const STATE_POLL_MS = 2000;
    const LOGS_POLL_MS = 4000;
    const TIMER_TICK_MS = 1000;
    const ASSET_KEY_RE = /^[a-z0-9_]+$/;

    const csrfMeta = document.querySelector('meta[name="agy-csrf"]');
    const csrfToken = csrfMeta ? (csrfMeta.getAttribute("content") || "") : "";

    const el = {
        headerVersion: document.getElementById("header-version"),
        connectionPill: document.getElementById("connection-pill"),
        connectionText: document.getElementById("connection-text"),
        btnRefreshAll: document.getElementById("btn-refresh-all"),
        previewStatusBadge: document.getElementById("preview-status-badge"),
        previewProfileTag: document.getElementById("preview-profile-tag"),
        previewActive: document.getElementById("preview-active"),
        previewEmpty: document.getElementById("preview-empty"),
        previewLargeImg: document.getElementById("preview-large-img"),
        previewLargeFallback: document.getElementById("preview-large-fallback"),
        previewSmallWrap: document.getElementById("preview-small-wrap"),
        previewSmallImg: document.getElementById("preview-small-img"),
        previewSmallFallback: document.getElementById("preview-small-fallback"),
        previewDetails: document.getElementById("preview-details"),
        previewState: document.getElementById("preview-state"),
        previewElapsed: document.getElementById("preview-elapsed"),
        previewParty: document.getElementById("preview-party"),
        previewButtons: document.getElementById("preview-buttons"),
        btnReconnect: document.getElementById("btn-reconnect"),
        btnClear: document.getElementById("btn-clear"),
        actionFeedback: document.getElementById("action-feedback"),
        scopeSelect: document.getElementById("scope-select"),
        scopeHint: document.getElementById("scope-hint"),
        configDirtyIndicator: document.getElementById("config-dirty-indicator"),
        profileButtons: Array.from(document.querySelectorAll(".segmented-btn[data-profile]")),
        cfgShowRepoButton: document.getElementById("cfg-showRepoButton"),
        cfgShowBranchUrl: document.getElementById("cfg-showBranchUrl"),
        cfgTechStackIcons: document.getElementById("cfg-techStackIcons"),
        cfgTechStackIconSlot: document.getElementById("cfg-techStackIconSlot"),
        cfgCustomButtonLabel: document.getElementById("cfg-customButtonLabel"),
        cfgCustomButtonUrl: document.getElementById("cfg-customButtonUrl"),
        cfgIdleTimeoutSeconds: document.getElementById("cfg-idleTimeoutSeconds"),
        cfgNotifyMinSeconds: document.getElementById("cfg-notifyMinSeconds"),
        cfgLogEnabled: document.getElementById("cfg-logEnabled"),
        rowLogEnabled: document.getElementById("row-logEnabled"),
        btnSaveConfig: document.getElementById("btn-save-config"),
        btnResetConfig: document.getElementById("btn-reset-config"),
        configFeedback: document.getElementById("config-feedback"),
        webhookStatusPill: document.getElementById("webhook-status-pill"),
        webhookScopeBanner: document.getElementById("webhook-scope-banner"),
        webhookUrlInput: document.getElementById("webhook-url-input"),
        btnWebhookSave: document.getElementById("btn-webhook-save"),
        btnWebhookTest: document.getElementById("btn-webhook-test"),
        btnWebhookRemove: document.getElementById("btn-webhook-remove"),
        webhookFeedback: document.getElementById("webhook-feedback"),
        diagVersion: document.getElementById("diag-version"),
        diagPid: document.getElementById("diag-pid"),
        diagUptime: document.getElementById("diag-uptime"),
        diagWorkspaces: document.getElementById("diag-workspaces"),
        diagSubagents: document.getElementById("diag-subagents"),
        breakerList: document.getElementById("breaker-list"),
        logsDetails: document.getElementById("logs-details"),
        logsStatusHint: document.getElementById("logs-status-hint"),
        logsMeta: document.getElementById("logs-meta"),
        logsOutput: document.getElementById("logs-output"),
        btnRefreshLogs: document.getElementById("btn-refresh-logs")
    };

    const envBadges = {
        privacyProfile: document.getElementById("env-badge-privacyProfile"),
        showRepoButton: document.getElementById("env-badge-showRepoButton"),
        showBranchUrl: document.getElementById("env-badge-showBranchUrl"),
        techStackIcons: document.getElementById("env-badge-techStackIcons"),
        techStackIconSlot: document.getElementById("env-badge-techStackIconSlot"),
        customButtonLabel: document.getElementById("env-badge-customButtonLabel"),
        customButtonUrl: document.getElementById("env-badge-customButtonUrl"),
        idleTimeoutSeconds: document.getElementById("env-badge-idleTimeoutSeconds"),
        notifyMinSeconds: document.getElementById("env-badge-notifyMinSeconds"),
        logEnabled: document.getElementById("env-badge-logEnabled"),
        webhookUrl: document.getElementById("env-badge-webhookUrl")
    };

    let latestSnapshot = null;
    let selectedScope = "global";
    let selectedWorkspaceKey = "";
    let selectedProfile = "balanced";
    let isConfigDirty = false;
    let initialFormValues = null;
    const dirtyKeys = new Set();
    let activeStartTimestamp = null;
    let inFlightState = false;
    let inFlightLogs = false;
    let stateTimer = null;
    let logsTimer = null;
    let tickTimer = null;

    function setFeedback(target, message, tone) {
        if (!target) return;
        target.textContent = message || "";
        if (tone) {
            target.setAttribute("data-tone", tone);
        } else {
            target.removeAttribute("data-tone");
        }
    }

    function formatUptime(seconds) {
        if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) {
            return "-";
        }
        const total = Math.floor(seconds);
        const h = Math.floor(total / 3600);
        const m = Math.floor((total % 3600) / 60);
        const s = total % 60;
        if (h > 0) return h + "h " + m + "m " + s + "s";
        if (m > 0) return m + "m " + s + "s";
        return s + "s";
    }

    function formatElapsed(startTs) {
        if (typeof startTs !== "number" || !Number.isFinite(startTs) || startTs <= 0) {
            return "";
        }
        const startMs = startTs < 1e12 ? startTs * 1000 : startTs;
        const diffSec = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
        const h = Math.floor(diffSec / 3600);
        const m = Math.floor((diffSec % 3600) / 60);
        const s = diffSec % 60;
        const pad = (n) => (n < 10 ? "0" + n : String(n));
        if (h > 0) {
            return h + ":" + pad(m) + ":" + pad(s) + " elapsed";
        }
        return pad(m) + ":" + pad(s) + " elapsed";
    }

    function isSafeHttpUrl(raw) {
        if (typeof raw !== "string" || !raw) return false;
        try {
            const parsed = new URL(raw);
            return parsed.protocol === "https:" || parsed.protocol === "http:";
        } catch {
            return false;
        }
    }

    function applyAssetImage(imgEl, fallbackEl, key, label, defaultGlyph) {
        const glyph = (typeof label === "string" && label.trim().length > 0)
            ? label.trim().charAt(0).toUpperCase()
            : defaultGlyph;
        fallbackEl.textContent = glyph;

        if (typeof key === "string" && ASSET_KEY_RE.test(key)) {
            const nextSrc = "assets/" + key + ".png";
            imgEl.alt = typeof label === "string" && label ? label : key;
            imgEl.title = typeof label === "string" ? label : "";
            imgEl.onerror = () => {
                imgEl.classList.add("hidden");
                fallbackEl.classList.remove("hidden");
            };
            imgEl.onload = () => {
                imgEl.classList.remove("hidden");
                fallbackEl.classList.add("hidden");
            };
            if (imgEl.getAttribute("data-asset-key") !== key) {
                imgEl.setAttribute("data-asset-key", key);
                imgEl.src = nextSrc;
            }
            if (!imgEl.complete || imgEl.naturalWidth === 0) {
                fallbackEl.classList.remove("hidden");
                imgEl.classList.add("hidden");
            } else {
                imgEl.classList.remove("hidden");
                fallbackEl.classList.add("hidden");
            }
        } else {
            imgEl.removeAttribute("src");
            imgEl.removeAttribute("data-asset-key");
            imgEl.classList.add("hidden");
            fallbackEl.classList.remove("hidden");
        }
    }

    function updateElapsedText() {
        if (activeStartTimestamp !== null) {
            el.previewElapsed.textContent = formatElapsed(activeStartTimestamp);
            el.previewElapsed.classList.remove("hidden");
        } else {
            el.previewElapsed.textContent = "";
            el.previewElapsed.classList.add("hidden");
        }
    }

    function setDirty(dirty) {
        isConfigDirty = Boolean(dirty);
        if (isConfigDirty) {
            el.configDirtyIndicator.classList.remove("hidden");
        } else {
            el.configDirtyIndicator.classList.add("hidden");
        }
    }

    function readCurrentFormValues() {
        const techRaw = el.cfgTechStackIcons.value;
        const techVal = techRaw === "true" ? true : (techRaw === "false" ? false : "auto");
        return {
            privacyProfile: selectedProfile,
            showRepoButton: Boolean(el.cfgShowRepoButton.checked),
            showBranchUrl: Boolean(el.cfgShowBranchUrl.checked),
            techStackIcons: techVal,
            techStackIconSlot: el.cfgTechStackIconSlot.value === "large" ? "large" : "small",
            customButtonLabel: el.cfgCustomButtonLabel.value.trim(),
            customButtonUrl: el.cfgCustomButtonUrl.value.trim(),
            idleTimeoutSeconds: el.cfgIdleTimeoutSeconds.value.trim(),
            notifyMinSeconds: el.cfgNotifyMinSeconds.value.trim(),
            logEnabled: Boolean(el.cfgLogEnabled.checked)
        };
    }

    function clearDirtyState() {
        dirtyKeys.clear();
        setDirty(false);
    }

    function syncDirtyState() {
        dirtyKeys.clear();
        if (initialFormValues) {
            const current = readCurrentFormValues();
            const keys = selectedScope === "global"
                ? Object.keys(current)
                : Object.keys(current).filter((key) => key !== "logEnabled");
            for (const key of keys) {
                if (current[key] !== initialFormValues[key]) {
                    dirtyKeys.add(key);
                }
            }
        }
        setDirty(dirtyKeys.size > 0);
    }

    function setSelectedProfile(profile) {
        const normalized = (profile === "stealth" || profile === "balanced" || profile === "showcase")
            ? profile
            : "balanced";
        selectedProfile = normalized;
        for (const btn of el.profileButtons) {
            const isMatch = btn.getAttribute("data-profile") === normalized;
            btn.classList.toggle("is-active", isMatch);
            btn.setAttribute("aria-pressed", isMatch ? "true" : "false");
        }
    }

    function getActiveWorkspace(snapshot) {
        if (!snapshot || !Array.isArray(snapshot.workspaces) || selectedScope !== "workspace") {
            return null;
        }
        return snapshot.workspaces.find((ws) => ws.key === selectedWorkspaceKey) || null;
    }

    function syncScopeSelect(snapshot) {
        const workspaces = Array.isArray(snapshot.workspaces) ? snapshot.workspaces : [];
        const wasWorkspaceScope = selectedScope === "workspace" && Boolean(selectedWorkspaceKey);
        const previousVal = wasWorkspaceScope ? "ws:" + selectedWorkspaceKey : "global";

        const options = [];
        const globalOpt = document.createElement("option");
        globalOpt.value = "global";
        globalOpt.textContent = "Global";
        options.push(globalOpt);

        let foundSelectedWs = false;
        for (const ws of workspaces) {
            const opt = document.createElement("option");
            opt.value = "ws:" + ws.key;
            const suffix = ws.hasWorkspaceConfig ? " (override)" : "";
            opt.textContent = "Workspace: " + ws.name + suffix;
            if (opt.value === previousVal) {
                foundSelectedWs = true;
            }
            options.push(opt);
        }

        el.scopeSelect.replaceChildren(...options);

        if (foundSelectedWs) {
            el.scopeSelect.value = previousVal;
            return false;
        }

        selectedScope = "global";
        selectedWorkspaceKey = "";
        el.scopeSelect.value = "global";
        return wasWorkspaceScope;
    }

    function syncEnvBadges(snapshot) {
        const overridden = new Set(Array.isArray(snapshot.envOverriddenKeys) ? snapshot.envOverriddenKeys : []);
        for (const [key, badge] of Object.entries(envBadges)) {
            if (!badge) continue;
            const active = key === "privacyProfile"
                ? (overridden.has("privacyProfile") || overridden.has("privacyMode"))
                : overridden.has(key);
            badge.classList.toggle("hidden", !active);
        }
    }

    function populateSettingsForm(snapshot) {
        if (!snapshot) return;
        const globalCfg = snapshot.globalConfig || {};
        const effectiveCfg = snapshot.effectiveConfig || {};
        const ws = getActiveWorkspace(snapshot);
        const wsOverrides = ws && ws.workspaceOverrides ? ws.workspaceOverrides : {};

        const readField = (key, fallback) => {
            if (ws) {
                if (wsOverrides[key] !== undefined) return wsOverrides[key];
                if (globalCfg[key] !== undefined) return globalCfg[key];
            } else if (globalCfg[key] !== undefined) {
                return globalCfg[key];
            }
            return effectiveCfg[key] !== undefined ? effectiveCfg[key] : fallback;
        };

        setSelectedProfile(readField("privacyProfile", "balanced"));
        el.cfgShowRepoButton.checked = readField("showRepoButton", true) !== false;
        el.cfgShowBranchUrl.checked = readField("showBranchUrl", true) !== false;

        const techIconsVal = readField("techStackIcons", "auto");
        el.cfgTechStackIcons.value = techIconsVal === true ? "true" : (techIconsVal === false ? "false" : "auto");

        const slotVal = readField("techStackIconSlot", "small");
        el.cfgTechStackIconSlot.value = slotVal === "large" ? "large" : "small";

        const labelVal = readField("customButtonLabel", "");
        el.cfgCustomButtonLabel.value = typeof labelVal === "string" ? labelVal : "";

        const urlVal = readField("customButtonUrl", "");
        el.cfgCustomButtonUrl.value = typeof urlVal === "string" ? urlVal : "";

        const idleVal = readField("idleTimeoutSeconds", 300);
        el.cfgIdleTimeoutSeconds.value = typeof idleVal === "number" ? String(idleVal) : "300";

        const notifyVal = readField("notifyMinSeconds", 180);
        el.cfgNotifyMinSeconds.value = typeof notifyVal === "number" ? String(notifyVal) : "180";

        el.cfgLogEnabled.checked = (globalCfg.logEnabled !== undefined ? globalCfg.logEnabled : snapshot.daemon.logEnabled) !== false;

        const isGlobal = selectedScope === "global";
        el.cfgLogEnabled.disabled = !isGlobal;
        el.rowLogEnabled.classList.toggle("is-disabled", !isGlobal);

        if (ws) {
            const branchInfo = ws.branch ? " (" + ws.branch + ")" : "";
            el.scopeHint.textContent = "Editing workspace " + ws.displayPath + branchInfo;
        } else {
            el.scopeHint.textContent = "Applies globally unless overridden by a workspace or env var.";
        }

        // Webhook Studio Global-only state
        el.webhookScopeBanner.classList.toggle("hidden", isGlobal);
        el.webhookUrlInput.disabled = !isGlobal;
        el.btnWebhookSave.disabled = !isGlobal;
        el.btnWebhookTest.disabled = !isGlobal;
        el.btnWebhookRemove.disabled = !isGlobal;

        initialFormValues = readCurrentFormValues();
    }

    function renderPreview(snapshot) {
        const daemon = snapshot.daemon;
        const preview = snapshot.preview;

        el.previewStatusBadge.textContent = daemon.status || "IDLE";
        el.previewProfileTag.textContent = daemon.effectivePrivacyProfile || "balanced";

        if (!preview) {
            activeStartTimestamp = null;
            el.previewActive.classList.add("hidden");
            el.previewEmpty.classList.remove("hidden");
            updateElapsedText();
            return;
        }

        el.previewEmpty.classList.add("hidden");
        el.previewActive.classList.remove("hidden");

        applyAssetImage(el.previewLargeImg, el.previewLargeFallback, preview.largeImageKey, preview.largeImageText || "Antigravity", "A");

        if (preview.smallImageKey) {
            el.previewSmallWrap.classList.remove("hidden");
            applyAssetImage(el.previewSmallImg, el.previewSmallFallback, preview.smallImageKey, preview.smallImageText || "", "*");
        } else {
            el.previewSmallWrap.classList.add("hidden");
        }

        el.previewDetails.textContent = preview.details || "";
        el.previewState.textContent = preview.state || "";

        activeStartTimestamp = typeof preview.startTimestamp === "number" ? preview.startTimestamp : null;
        updateElapsedText();

        if (preview.party && Array.isArray(preview.party.size) && preview.party.size.length === 2) {
            el.previewParty.textContent = "Agents (" + preview.party.size[0] + " of " + preview.party.size[1] + ")";
            el.previewParty.classList.remove("hidden");
        } else {
            el.previewParty.textContent = "";
            el.previewParty.classList.add("hidden");
        }

        const buttons = Array.isArray(preview.buttons) ? preview.buttons : [];
        if (buttons.length > 0) {
            const nodes = [];
            for (const btn of buttons) {
                if (!btn || typeof btn.label !== "string") continue;
                if (isSafeHttpUrl(btn.url)) {
                    const a = document.createElement("a");
                    a.className = "preview-btn";
                    a.href = btn.url;
                    a.target = "_blank";
                    a.rel = "noopener noreferrer";
                    a.textContent = btn.label;
                    nodes.push(a);
                } else {
                    const span = document.createElement("span");
                    span.className = "preview-btn";
                    span.textContent = btn.label;
                    nodes.push(span);
                }
            }
            el.previewButtons.replaceChildren(...nodes);
            el.previewButtons.classList.toggle("hidden", nodes.length === 0);
        } else {
            el.previewButtons.replaceChildren();
            el.previewButtons.classList.add("hidden");
        }
    }

    function renderDiagnostics(snapshot) {
        const daemon = snapshot.daemon;
        if (daemon.version) {
            el.headerVersion.textContent = "v" + daemon.version;
            el.diagVersion.textContent = "v" + daemon.version;
        }
        el.diagPid.textContent = typeof daemon.pid === "number" ? String(daemon.pid) : "-";
        el.diagUptime.textContent = formatUptime(daemon.uptimeSeconds);
        el.diagWorkspaces.textContent = String(daemon.activeWorkspaces ?? 0);
        el.diagSubagents.textContent = String(daemon.activeSubagents ?? 0);

        const items = [];
        const workspaces = Array.isArray(snapshot.workspaces) ? snapshot.workspaces : [];
        for (const ws of workspaces) {
            if (ws.gitBreaker) {
                items.push({
                    label: "Git: " + ws.name,
                    breaker: ws.gitBreaker
                });
            }
        }
        const webhookBreakers = Array.isArray(snapshot.webhookBreakers) ? snapshot.webhookBreakers : [];
        for (const wb of webhookBreakers) {
            items.push({
                label: "Webhook: " + wb.id,
                breaker: wb
            });
        }

        if (items.length === 0) {
            const healthyRow = document.createElement("div");
            healthyRow.className = "breaker-item";
            const nameSpan = document.createElement("span");
            nameSpan.textContent = "All circuit breakers";
            const stateSpan = document.createElement("span");
            stateSpan.textContent = "Healthy";
            healthyRow.append(nameSpan, stateSpan);
            el.breakerList.replaceChildren(healthyRow);
            return;
        }

        const rows = items.map((entry) => {
            const row = document.createElement("div");
            row.className = "breaker-item";
            const left = document.createElement("span");
            left.textContent = entry.label;
            const right = document.createElement("span");
            if (entry.breaker.open) {
                const remSec = Math.ceil((entry.breaker.remainingMs || 0) / 1000);
                right.textContent = "Open (" + remSec + "s, fails: " + entry.breaker.failCount + ")";
            } else if (entry.breaker.failCount > 0) {
                right.textContent = "Healthy (fails: " + entry.breaker.failCount + ")";
            } else {
                right.textContent = "Healthy";
            }
            row.append(left, right);
            return row;
        });
        el.breakerList.replaceChildren(...rows);
    }

    function renderSnapshot(snapshot) {
        if (!snapshot || !snapshot.daemon) return;
        latestSnapshot = snapshot;

        const daemon = snapshot.daemon;
        if (daemon.discordConnected) {
            el.connectionPill.setAttribute("data-tone", "connected");
            el.connectionText.textContent = daemon.connectedPipe
                ? "Connected \xB7 " + daemon.connectedPipe
                : "Connected";
        } else if (daemon.reconnectAttempt > 0) {
            el.connectionPill.setAttribute("data-tone", "reconnecting");
            el.connectionText.textContent = "Reconnecting";
        } else {
            el.connectionPill.setAttribute("data-tone", "disconnected");
            el.connectionText.textContent = "Disconnected";
        }

        renderPreview(snapshot);
        const workspaceDisappeared = syncScopeSelect(snapshot);
        syncEnvBadges(snapshot);
        if (workspaceDisappeared) {
            clearDirtyState();
            populateSettingsForm(snapshot);
            setFeedback(el.configFeedback, "Active workspace closed; switched back to Global scope.", "");
        } else if (!isConfigDirty) {
            populateSettingsForm(snapshot);
        } else {
            const isGlobal = selectedScope === "global";
            el.webhookScopeBanner.classList.toggle("hidden", isGlobal);
            el.webhookUrlInput.disabled = !isGlobal;
            el.btnWebhookSave.disabled = !isGlobal;
            el.btnWebhookTest.disabled = !isGlobal;
            el.btnWebhookRemove.disabled = !isGlobal;
        }

        if (snapshot.webhook && snapshot.webhook.configured) {
            el.webhookStatusPill.setAttribute("data-tone", "connected");
            el.webhookStatusPill.textContent = snapshot.webhook.host
                ? "Configured \xB7 " + snapshot.webhook.host
                : "Configured";
        } else {
            el.webhookStatusPill.removeAttribute("data-tone");
            el.webhookStatusPill.textContent = "Not configured";
        }

        renderDiagnostics(snapshot);
    }

    async function apiGet(url) {
        const res = await fetch(url, {
            method: "GET",
            cache: "no-store"
        });
        if (!res.ok) {
            throw new Error("HTTP " + res.status);
        }
        return res.json();
    }

    async function apiPost(url, body) {
        const res = await fetch(url, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "X-Agy-Csrf-Token": csrfToken
            },
            body: JSON.stringify(body || {})
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            const errMsg = data && typeof data.error === "string" ? data.error : ("HTTP " + res.status);
            throw new Error(errMsg);
        }
        return data;
    }

    async function refreshState() {
        if (inFlightState) return;
        inFlightState = true;
        try {
            const snapshot = await apiGet("api/state");
            renderSnapshot(snapshot);
        } catch (err) {
            setFeedback(el.actionFeedback, "State sync failed: " + (err && err.message ? err.message : "error"), "error");
        } finally {
            inFlightState = false;
        }
    }

    async function refreshLogs() {
        if (inFlightLogs) return;
        inFlightLogs = true;
        try {
            const payload = await apiGet("api/logs?limit=100");
            const lines = Array.isArray(payload.lines) ? payload.lines : [];
            if (lines.length === 0) {
                el.logsOutput.textContent = payload.logEnabled === false
                    ? "File logging is currently disabled."
                    : "No log lines recorded yet.";
            } else {
                el.logsOutput.textContent = lines.join("\\n");
            }
            el.logsMeta.textContent = lines.length + " lines";
        } catch (err) {
            el.logsMeta.textContent = "Failed: " + (err && err.message ? err.message : "error");
        } finally {
            inFlightLogs = false;
        }
    }

    function syncPolling() {
        const visible = document.visibilityState === "visible";

        if (visible) {
            if (!stateTimer) {
                stateTimer = setInterval(() => {
                    if (document.visibilityState === "visible") {
                        void refreshState();
                    }
                }, STATE_POLL_MS);
            }
            if (!tickTimer) {
                tickTimer = setInterval(() => {
                    if (document.visibilityState === "visible") {
                        updateElapsedText();
                    }
                }, TIMER_TICK_MS);
            }
            if (el.logsDetails.open) {
                if (!logsTimer) {
                    logsTimer = setInterval(() => {
                        if (document.visibilityState === "visible" && el.logsDetails.open) {
                            void refreshLogs();
                        }
                    }, LOGS_POLL_MS);
                }
            } else if (logsTimer) {
                clearInterval(logsTimer);
                logsTimer = null;
            }
        } else {
            if (stateTimer) {
                clearInterval(stateTimer);
                stateTimer = null;
            }
            if (logsTimer) {
                clearInterval(logsTimer);
                logsTimer = null;
            }
            if (tickTimer) {
                clearInterval(tickTimer);
                tickTimer = null;
            }
        }
    }

    // Event bindings
    el.btnRefreshAll.addEventListener("click", () => {
        void refreshState();
        if (el.logsDetails.open) {
            void refreshLogs();
        }
    });

    el.btnReconnect.addEventListener("click", async () => {
        el.btnReconnect.disabled = true;
        setFeedback(el.actionFeedback, "Reconnecting to Discord IPC...", "");
        try {
            const result = await apiPost("api/actions/reconnect", {});
            if (result && result.discordConnected) {
                setFeedback(
                    el.actionFeedback,
                    result.connectedPipe ? "Reconnected (" + result.connectedPipe + ")" : "Reconnected",
                    "ok"
                );
            } else {
                setFeedback(el.actionFeedback, "Reconnect triggered (waiting for Discord client)", "");
            }
            await refreshState();
        } catch (err) {
            setFeedback(el.actionFeedback, "Reconnect failed: " + (err && err.message ? err.message : "error"), "error");
        } finally {
            el.btnReconnect.disabled = false;
        }
    });

    el.btnClear.addEventListener("click", async () => {
        el.btnClear.disabled = true;
        setFeedback(el.actionFeedback, "Clearing Discord presence...", "");
        try {
            await apiPost("api/actions/clear", {});
            setFeedback(el.actionFeedback, "Presence cleared", "ok");
            await refreshState();
        } catch (err) {
            setFeedback(el.actionFeedback, "Clear failed: " + (err && err.message ? err.message : "error"), "error");
        } finally {
            el.btnClear.disabled = false;
        }
    });

    el.scopeSelect.addEventListener("change", () => {
        const val = el.scopeSelect.value;
        if (val.startsWith("ws:")) {
            selectedScope = "workspace";
            selectedWorkspaceKey = val.slice(3);
        } else {
            selectedScope = "global";
            selectedWorkspaceKey = "";
        }
        clearDirtyState();
        setFeedback(el.configFeedback, "", "");
        if (latestSnapshot) {
            populateSettingsForm(latestSnapshot);
        }
    });

    for (const btn of el.profileButtons) {
        btn.addEventListener("click", () => {
            setSelectedProfile(btn.getAttribute("data-profile"));
            syncDirtyState();
        });
    }

    const dirtyInputs = [
        el.cfgShowRepoButton,
        el.cfgShowBranchUrl,
        el.cfgTechStackIcons,
        el.cfgTechStackIconSlot,
        el.cfgCustomButtonLabel,
        el.cfgCustomButtonUrl,
        el.cfgIdleTimeoutSeconds,
        el.cfgNotifyMinSeconds,
        el.cfgLogEnabled
    ];
    for (const input of dirtyInputs) {
        input.addEventListener("change", () => syncDirtyState());
        input.addEventListener("input", () => syncDirtyState());
    }

    el.btnResetConfig.addEventListener("click", () => {
        clearDirtyState();
        setFeedback(el.configFeedback, "Edits discarded", "");
        if (latestSnapshot) {
            populateSettingsForm(latestSnapshot);
        }
    });

    el.btnSaveConfig.addEventListener("click", async () => {
        syncDirtyState();
        if (dirtyKeys.size === 0) {
            setFeedback(el.configFeedback, "No changes to save.", "");
            return;
        }

        const updates = {};
        const removeKeys = [];

        if (dirtyKeys.has("privacyProfile")) {
            updates.privacyProfile = selectedProfile;
            updates.privacyMode = selectedProfile === "stealth";
        }
        if (dirtyKeys.has("showRepoButton")) {
            updates.showRepoButton = Boolean(el.cfgShowRepoButton.checked);
        }
        if (dirtyKeys.has("showBranchUrl")) {
            updates.showBranchUrl = Boolean(el.cfgShowBranchUrl.checked);
        }
        if (dirtyKeys.has("techStackIcons")) {
            const techRaw = el.cfgTechStackIcons.value;
            updates.techStackIcons = techRaw === "true" ? true : (techRaw === "false" ? false : "auto");
        }
        if (dirtyKeys.has("techStackIconSlot")) {
            updates.techStackIconSlot = el.cfgTechStackIconSlot.value === "large" ? "large" : "small";
        }
        if (dirtyKeys.has("idleTimeoutSeconds")) {
            const rawIdle = el.cfgIdleTimeoutSeconds.value.trim();
            const idleSec = /^\\d+$/.test(rawIdle) ? Number.parseInt(rawIdle, 10) : NaN;
            if (!Number.isInteger(idleSec) || idleSec <= 0) {
                setFeedback(el.configFeedback, "idleTimeoutSeconds must be a positive integer", "error");
                return;
            }
            updates.idleTimeoutSeconds = idleSec;
        }
        if (dirtyKeys.has("notifyMinSeconds")) {
            const rawNotify = el.cfgNotifyMinSeconds.value.trim();
            const notifySec = /^\\d+$/.test(rawNotify) ? Number.parseInt(rawNotify, 10) : NaN;
            if (!Number.isInteger(notifySec) || notifySec <= 0) {
                setFeedback(el.configFeedback, "notifyMinSeconds must be a positive integer", "error");
                return;
            }
            updates.notifyMinSeconds = notifySec;
        }
        if (dirtyKeys.has("customButtonLabel")) {
            const customLabel = el.cfgCustomButtonLabel.value.trim();
            if (customLabel) {
                updates.customButtonLabel = customLabel;
            } else {
                removeKeys.push("customButtonLabel");
            }
        }
        if (dirtyKeys.has("customButtonUrl")) {
            const customUrl = el.cfgCustomButtonUrl.value.trim();
            if (customUrl) {
                updates.customButtonUrl = customUrl;
            } else {
                removeKeys.push("customButtonUrl");
            }
        }
        if (selectedScope === "global" && dirtyKeys.has("logEnabled")) {
            updates.logEnabled = Boolean(el.cfgLogEnabled.checked);
        }

        const payload = {
            scope: selectedScope,
            updates
        };
        if (selectedScope === "workspace" && selectedWorkspaceKey) {
            payload.workspaceKey = selectedWorkspaceKey;
        }
        if (removeKeys.length > 0) {
            payload.removeKeys = removeKeys;
        }

        el.btnSaveConfig.disabled = true;
        setFeedback(el.configFeedback, "Saving configuration...", "");
        try {
            const result = await apiPost("api/config", payload);
            clearDirtyState();
            setFeedback(el.configFeedback, "Configuration saved", "ok");
            if (result && result.state) {
                renderSnapshot(result.state);
            } else {
                await refreshState();
            }
        } catch (err) {
            setFeedback(el.configFeedback, "Save failed: " + (err && err.message ? err.message : "error"), "error");
        } finally {
            el.btnSaveConfig.disabled = false;
        }
    });

    el.btnWebhookSave.addEventListener("click", async () => {
        if (selectedScope !== "global") return;
        const url = el.webhookUrlInput.value.trim();
        if (!url) {
            setFeedback(el.webhookFeedback, "Enter a Discord webhook URL first", "error");
            return;
        }
        el.btnWebhookSave.disabled = true;
        setFeedback(el.webhookFeedback, "Saving webhook...", "");
        try {
            const result = await apiPost("api/config", {
                scope: "global",
                updates: { webhookUrl: url }
            });
            el.webhookUrlInput.value = "";
            setFeedback(el.webhookFeedback, "Webhook saved", "ok");
            if (result && result.state) {
                renderSnapshot(result.state);
            } else {
                await refreshState();
            }
        } catch (err) {
            setFeedback(el.webhookFeedback, "Webhook save failed: " + (err && err.message ? err.message : "error"), "error");
        } finally {
            el.btnWebhookSave.disabled = selectedScope !== "global";
        }
    });

    el.btnWebhookTest.addEventListener("click", async () => {
        if (selectedScope !== "global") return;
        el.btnWebhookTest.disabled = true;
        setFeedback(el.webhookFeedback, "Sending test webhook...", "");
        try {
            const res = await apiPost("api/actions/test-webhook", {});
            if (res && res.ok) {
                setFeedback(el.webhookFeedback, "Test webhook delivered (HTTP " + (res.statusCode || 204) + ")", "ok");
            } else {
                const detail = res && res.reason ? res.reason : "delivery_failed";
                setFeedback(el.webhookFeedback, "Test failed: " + detail, "error");
            }
            await refreshState();
        } catch (err) {
            setFeedback(el.webhookFeedback, "Test failed: " + (err && err.message ? err.message : "error"), "error");
        } finally {
            el.btnWebhookTest.disabled = selectedScope !== "global";
        }
    });

    el.btnWebhookRemove.addEventListener("click", async () => {
        if (selectedScope !== "global") return;
        el.btnWebhookRemove.disabled = true;
        setFeedback(el.webhookFeedback, "Removing webhook...", "");
        try {
            const result = await apiPost("api/config", {
                scope: "global",
                updates: {},
                removeKeys: ["webhookUrl"]
            });
            el.webhookUrlInput.value = "";
            setFeedback(el.webhookFeedback, "Webhook removed", "ok");
            if (result && result.state) {
                renderSnapshot(result.state);
            } else {
                await refreshState();
            }
        } catch (err) {
            setFeedback(el.webhookFeedback, "Remove failed: " + (err && err.message ? err.message : "error"), "error");
        } finally {
            el.btnWebhookRemove.disabled = selectedScope !== "global";
        }
    });

    el.logsDetails.addEventListener("toggle", () => {
        el.logsStatusHint.textContent = el.logsDetails.open ? "Live (4s)" : "Collapsed";
        if (el.logsDetails.open && document.visibilityState === "visible") {
            void refreshLogs();
        }
        syncPolling();
    });

    el.btnRefreshLogs.addEventListener("click", () => {
        void refreshLogs();
    });

    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") {
            void refreshState();
            if (el.logsDetails.open) {
                void refreshLogs();
            }
        }
        syncPolling();
    });

    // Initial boot
    if (document.visibilityState === "visible") {
        void refreshState();
    }
    syncPolling();
})();
</script>
</body>
</html>
`;
}

// src/web-ui-server.ts
var LOOPBACK_HOST = "127.0.0.1";
var MAX_BODY_BYTES = 16384;
var DEFAULT_LOG_LIMIT = 100;
var MIN_LOG_LIMIT = 1;
var MAX_LOG_LIMIT = 200;
var ALLOWED_HOST_RE = /^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i;
var ASSET_NAME_RE = /^[a-z0-9_]+\.png$/;
var CSRF_HEADER = "x-agy-csrf-token";
var HTML_CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'";
var noop = () => {
};
function redactText(value) {
  return sanitizeHomeDirPaths(sanitizeSecretText(value));
}
function stripWebhookUrl(obj) {
  if (!("webhookUrl" in obj)) {
    return obj;
  }
  const copy = { ...obj };
  delete copy.webhookUrl;
  return copy;
}
function sanitizeControlCenterSnapshot(snapshot) {
  const daemon = {
    ...snapshot.daemon,
    ipcPath: redactText(snapshot.daemon.ipcPath),
    ...snapshot.daemon.connectedPipe !== void 0 ? { connectedPipe: redactText(snapshot.daemon.connectedPipe) } : {},
    ...snapshot.daemon.currentDetails !== void 0 ? { currentDetails: redactText(snapshot.daemon.currentDetails) } : {},
    ...snapshot.daemon.currentState !== void 0 ? { currentState: redactText(snapshot.daemon.currentState) } : {}
  };
  const preview = snapshot.preview ? {
    ...snapshot.preview,
    ...snapshot.preview.details !== void 0 ? { details: redactText(snapshot.preview.details) } : {},
    ...snapshot.preview.state !== void 0 ? { state: redactText(snapshot.preview.state) } : {}
  } : null;
  const workspaces = Array.isArray(snapshot.workspaces) ? snapshot.workspaces.map((ws) => ({
    ...ws,
    displayPath: redactText(ws.displayPath),
    workspaceOverrides: stripWebhookUrl(ws.workspaceOverrides ?? {})
  })) : snapshot.workspaces;
  return {
    ...snapshot,
    daemon,
    preview,
    workspaces,
    globalConfig: stripWebhookUrl(snapshot.globalConfig),
    effectiveConfig: stripWebhookUrl(snapshot.effectiveConfig)
  };
}
function parseLogLimit(rawSearch) {
  const query = rawSearch.startsWith("?") ? rawSearch.slice(1) : rawSearch;
  if (!query) {
    return DEFAULT_LOG_LIMIT;
  }
  const params = new URLSearchParams(query);
  const rawLimit = params.get("limit");
  if (rawLimit === null || rawLimit.trim() === "") {
    return DEFAULT_LOG_LIMIT;
  }
  const parsed = Number.parseInt(rawLimit, 10);
  if (!Number.isFinite(parsed)) {
    return DEFAULT_LOG_LIMIT;
  }
  return Math.min(MAX_LOG_LIMIT, Math.max(MIN_LOG_LIMIT, parsed));
}
function getMediaType(contentTypeHeader) {
  if (typeof contentTypeHeader !== "string") {
    return "";
  }
  return contentTypeHeader.split(";", 1)[0].trim().toLowerCase();
}
function splitRequestUrl(rawUrl) {
  const queryIdx = rawUrl.indexOf("?");
  const hashIdx = rawUrl.indexOf("#");
  const cutIdx = queryIdx === -1 ? hashIdx : hashIdx === -1 ? queryIdx : Math.min(queryIdx, hashIdx);
  const rawPath = cutIdx === -1 ? rawUrl : rawUrl.slice(0, cutIdx);
  const rawSearch = queryIdx === -1 ? "" : rawUrl.slice(queryIdx, hashIdx === -1 ? void 0 : hashIdx);
  return { rawPath, rawSearch };
}
function isPlainObject2(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
var WebUiServer = class {
  csrfToken;
  requestedPort;
  version;
  assetsDir;
  handler;
  onWarning;
  server = null;
  boundPort = null;
  constructor(options) {
    if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) {
      throw new RangeError(`Invalid Web UI port: ${String(options.port)}`);
    }
    this.requestedPort = options.port;
    this.version = options.version;
    this.assetsDir = path11.resolve(options.assetsDir);
    this.handler = options.handler;
    this.onWarning = options.onWarning;
    this.csrfToken = typeof options.csrfToken === "string" && options.csrfToken.length > 0 ? options.csrfToken : crypto6.randomBytes(32).toString("hex");
  }
  get port() {
    return this.boundPort;
  }
  async start() {
    if (this.server && this.boundPort !== null) {
      return this.boundPort;
    }
    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res).catch((err) => {
        const detail = err instanceof Error ? err.message : String(err ?? "unknown error");
        this.onWarning?.(`Web UI request error: ${redactText(detail)}`);
        if (!res.headersSent) {
          this.applyBaseHeaders(res);
          this.sendJson(res, 500, { ok: false, error: "internal_error" });
        } else if (!res.writableEnded) {
          res.end();
        }
      });
    });
    await new Promise((resolve, reject) => {
      const onError = (err) => {
        server.removeListener("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(this.requestedPort, LOOPBACK_HOST);
    });
    const address = server.address();
    if (!address || typeof address !== "object" || typeof address.port !== "number") {
      await new Promise((resolve) => server.close(() => resolve()));
      throw new Error("Failed to determine bound Web UI loopback port");
    }
    server.on("error", (err) => {
      this.onWarning?.(`Web UI server error: ${redactText(err.message)}`);
    });
    this.server = server;
    this.boundPort = address.port;
    return address.port;
  }
  async stop() {
    const server = this.server;
    this.server = null;
    this.boundPort = null;
    if (!server) {
      return;
    }
    await new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }
  applyBaseHeaders(res) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
  }
  sendJson(res, status, payload) {
    const body = Buffer.from(JSON.stringify(payload), "utf8");
    res.statusCode = status;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Content-Length", String(body.length));
    res.end(body);
  }
  sendPayloadTooLarge(req, res) {
    if (!req.listeners("error").includes(noop)) {
      req.on("error", noop);
    }
    req.pause();
    let destroyed = false;
    const destroyReq = () => {
      if (destroyed) return;
      destroyed = true;
      res.removeListener("finish", destroyReq);
      res.removeListener("close", destroyReq);
      req.destroy();
    };
    res.once("finish", destroyReq);
    res.once("close", destroyReq);
    res.setHeader("Connection", "close");
    this.sendJson(res, 413, { ok: false, error: "payload_too_large" });
  }
  sendMethodNotAllowed(res, allow) {
    res.setHeader("Allow", allow);
    this.sendJson(res, 405, { ok: false, error: "method_not_allowed" });
  }
  isAllowedHost(hostHeader) {
    return typeof hostHeader === "string" && ALLOWED_HOST_RE.test(hostHeader);
  }
  isAllowedOrigin(originHeader) {
    if (!originHeader || typeof originHeader !== "string") {
      return true;
    }
    const trimmed = originHeader.trim();
    const lower = trimmed.toLowerCase();
    if (!lower.startsWith("http://") && !lower.startsWith("https://")) {
      return true;
    }
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      return false;
    }
    return parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  }
  isCrossSiteFetch(headerValue) {
    if (typeof headerValue === "string") {
      return headerValue.trim().toLowerCase() === "cross-site";
    }
    if (Array.isArray(headerValue)) {
      return headerValue.some((val) => val.trim().toLowerCase() === "cross-site");
    }
    return false;
  }
  isValidCsrfToken(headerValue) {
    if (typeof headerValue !== "string") {
      return false;
    }
    const provided = Buffer.from(headerValue, "utf8");
    const expected = Buffer.from(this.csrfToken, "utf8");
    if (provided.length !== expected.length) {
      return false;
    }
    return crypto6.timingSafeEqual(provided, expected);
  }
  readBody(req) {
    const rawContentLength = req.headers["content-length"];
    if (typeof rawContentLength === "string") {
      const parsedLength = Number.parseInt(rawContentLength, 10);
      if (Number.isFinite(parsedLength) && parsedLength > MAX_BODY_BYTES) {
        if (!req.listeners("error").includes(noop)) {
          req.on("error", noop);
        }
        req.pause();
        return Promise.resolve({ ok: false, status: 413, error: "payload_too_large" });
      }
    }
    return new Promise((resolve) => {
      const chunks = [];
      let totalBytes = 0;
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        req.removeListener("data", onData);
        req.removeListener("end", onEnd);
        if (!req.listeners("error").includes(noop)) {
          req.on("error", noop);
        }
        req.removeListener("error", onError);
        resolve(result);
      };
      const onData = (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
        totalBytes += buf.length;
        if (totalBytes > MAX_BODY_BYTES) {
          req.pause();
          finish({ ok: false, status: 413, error: "payload_too_large" });
          return;
        }
        chunks.push(buf);
      };
      const onEnd = () => {
        finish({ ok: true, body: Buffer.concat(chunks, totalBytes) });
      };
      const onError = () => {
        finish({ ok: false, status: 400, error: "invalid_body" });
      };
      req.on("data", onData);
      req.on("end", onEnd);
      req.on("error", onError);
    });
  }
  async handleRequest(req, res) {
    this.applyBaseHeaders(res);
    if (!this.isAllowedHost(req.headers.host)) {
      this.sendJson(res, 403, { ok: false, error: "forbidden_host" });
      return;
    }
    if (!this.isAllowedOrigin(req.headers.origin)) {
      this.sendJson(res, 403, { ok: false, error: "forbidden_origin" });
      return;
    }
    if (this.isCrossSiteFetch(req.headers["sec-fetch-site"])) {
      this.sendJson(res, 403, { ok: false, error: "forbidden_fetch_site" });
      return;
    }
    const method = (req.method ?? "GET").toUpperCase();
    if (method === "POST" && !this.isValidCsrfToken(req.headers[CSRF_HEADER])) {
      this.sendJson(res, 403, { ok: false, error: "invalid_csrf_token" });
      return;
    }
    const { rawPath, rawSearch } = splitRequestUrl(req.url ?? "/");
    if (rawPath === "/") {
      if (method !== "GET") {
        this.sendMethodNotAllowed(res, "GET");
        return;
      }
      const html = Buffer.from(
        renderControlCenterHtml({ csrfToken: this.csrfToken, version: this.version }),
        "utf8"
      );
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Content-Security-Policy", HTML_CSP);
      res.setHeader("Content-Length", String(html.length));
      res.end(html);
      return;
    }
    if (rawPath.startsWith("/assets/")) {
      if (method !== "GET") {
        this.sendMethodNotAllowed(res, "GET");
        return;
      }
      await this.handleAssetRequest(rawPath, res);
      return;
    }
    if (rawPath === "/api/state") {
      if (method !== "GET") {
        this.sendMethodNotAllowed(res, "GET");
        return;
      }
      const snapshot = sanitizeControlCenterSnapshot(this.handler.getControlCenterState());
      this.sendJson(res, 200, snapshot);
      return;
    }
    if (rawPath === "/api/logs") {
      if (method !== "GET") {
        this.sendMethodNotAllowed(res, "GET");
        return;
      }
      const limit = parseLogLimit(rawSearch);
      const logs = this.handler.getRecentLogs(limit);
      this.sendJson(res, 200, {
        lines: logs.lines.map((line) => redactText(line)),
        logEnabled: logs.logEnabled
      });
      return;
    }
    if (rawPath === "/api/config") {
      if (method !== "POST") {
        this.sendMethodNotAllowed(res, "POST");
        return;
      }
      await this.handleSaveConfig(req, res);
      return;
    }
    if (rawPath === "/api/actions/reconnect") {
      if (method !== "POST") {
        this.sendMethodNotAllowed(res, "POST");
        return;
      }
      const bodyRes = await this.readOptionalActionBody(req, res);
      if (!bodyRes) return;
      const result = await this.handler.forceReconnect();
      this.sendJson(res, 200, {
        ...result,
        ...result.connectedPipe !== void 0 ? { connectedPipe: redactText(result.connectedPipe) } : {}
      });
      return;
    }
    if (rawPath === "/api/actions/clear") {
      if (method !== "POST") {
        this.sendMethodNotAllowed(res, "POST");
        return;
      }
      const bodyRes = await this.readOptionalActionBody(req, res);
      if (!bodyRes) return;
      const result = await this.handler.clearPresenceNow();
      this.sendJson(res, 200, result);
      return;
    }
    if (rawPath === "/api/actions/test-webhook") {
      if (method !== "POST") {
        this.sendMethodNotAllowed(res, "POST");
        return;
      }
      const bodyRes = await this.readOptionalActionBody(req, res);
      if (!bodyRes) return;
      const result = await this.handler.testWebhookNow();
      this.sendJson(res, 200, result);
      return;
    }
    this.sendJson(res, 404, { ok: false, error: "not_found" });
  }
  async handleAssetRequest(rawPath, res) {
    const lowerRawPath = rawPath.toLowerCase();
    if (rawPath.includes("..") || rawPath.includes("\\") || lowerRawPath.includes("%2f") || lowerRawPath.includes("%5c") || lowerRawPath.includes("%00")) {
      this.sendJson(res, 400, { ok: false, error: "invalid_asset_name" });
      return;
    }
    const name = rawPath.slice("/assets/".length);
    if (!ASSET_NAME_RE.test(name)) {
      this.sendJson(res, 400, { ok: false, error: "invalid_asset_name" });
      return;
    }
    const assetPath = path11.resolve(this.assetsDir, name);
    const rel = path11.relative(this.assetsDir, assetPath);
    if (!rel || rel === ".." || rel.startsWith(`..${path11.sep}`) || path11.isAbsolute(rel)) {
      this.sendJson(res, 400, { ok: false, error: "invalid_asset_name" });
      return;
    }
    let safeAssetPath;
    try {
      safeAssetPath = assertNoSymlinkInChainSync(assetPath, {
        expectDir: false,
        stopRoot: this.assetsDir
      });
    } catch {
      this.sendJson(res, 404, { ok: false, error: "not_found" });
      return;
    }
    let data;
    try {
      data = await fs9.promises.readFile(safeAssetPath);
    } catch {
      this.sendJson(res, 404, { ok: false, error: "not_found" });
      return;
    }
    res.statusCode = 200;
    res.setHeader("Content-Type", "image/png");
    res.setHeader("Content-Length", String(data.length));
    res.end(data);
  }
  async handleSaveConfig(req, res) {
    if (getMediaType(req.headers["content-type"]) !== "application/json") {
      this.sendJson(res, 415, { ok: false, error: "unsupported_media_type" });
      return;
    }
    const bodyResult = await this.readBody(req);
    if (!bodyResult.ok) {
      if (bodyResult.status === 413) {
        this.sendPayloadTooLarge(req, res);
      } else {
        this.sendJson(res, bodyResult.status, { ok: false, error: bodyResult.error });
      }
      return;
    }
    const rawText = bodyResult.body.toString("utf8").trim();
    if (!rawText) {
      this.sendJson(res, 400, { ok: false, error: "invalid_json" });
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      this.sendJson(res, 400, { ok: false, error: "invalid_json" });
      return;
    }
    if (!isPlainObject2(parsed)) {
      this.sendJson(res, 400, { ok: false, error: "invalid_json" });
      return;
    }
    const result = this.handler.saveConfigFromUi(parsed);
    if (!result.ok) {
      this.sendJson(res, result.status, { ok: false, error: redactText(result.error) });
      return;
    }
    this.sendJson(res, 200, {
      ok: true,
      state: sanitizeControlCenterSnapshot(result.state)
    });
  }
  async readOptionalActionBody(req, res) {
    const bodyResult = await this.readBody(req);
    if (!bodyResult.ok) {
      if (bodyResult.status === 413) {
        this.sendPayloadTooLarge(req, res);
      } else {
        this.sendJson(res, bodyResult.status, { ok: false, error: bodyResult.error });
      }
      return false;
    }
    const rawText = bodyResult.body.toString("utf8").trim();
    if (rawText.length > 0 && getMediaType(req.headers["content-type"]) === "application/json") {
      try {
        JSON.parse(rawText);
      } catch {
        this.sendJson(res, 400, { ok: false, error: "invalid_json" });
        return false;
      }
    }
    return true;
  }
};

// src/daemon.ts
var MAX_WEBHOOK_BREAKERS = 16;
var DEFAULT_FALLBACK_VERSION = "2.0.0";
var MAX_VERSION_WALK_DEPTH = 5;
var WORKSPACE_OVERRIDE_KEY_SET2 = new Set(WORKSPACE_OVERRIDE_KEYS);
var OPTIONAL_STRING_CONFIG_KEYS = /* @__PURE__ */ new Set([
  "webhookUrl",
  "customButtonLabel",
  "customButtonUrl"
]);
var TAKEOVER_STATUS_TIMEOUT_MS = 250;
var TAKEOVER_COMMAND_TIMEOUT_MS = 300;
var TAKEOVER_POLL_INTERVAL_MS = 100;
var TAKEOVER_POLL_TIMEOUT_MS = 1500;
function resolveSidecarWebPort(env) {
  const raw = env.ANTIGRAVITY_SIDECAR_WEB_PORT?.trim();
  if (!raw || !/^\d+$/.test(raw)) {
    return void 0;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    return void 0;
  }
  return parsed;
}
var DaemonAlreadyRunningError = class extends Error {
  existingPid;
  constructor(existingPid, message) {
    super(
      message ?? (existingPid !== void 0 ? `RPC daemon is already running (PID ${existingPid})` : "RPC daemon is already running")
    );
    this.name = "DaemonAlreadyRunningError";
    this.existingPid = existingPid;
    Object.setPrototypeOf(this, new.target.prototype);
  }
};
var PluginDisabledError = class extends Error {
  constructor(message = "Plugin is disabled in host config") {
    super(message);
    this.name = "PluginDisabledError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
};
function resolvePackageVersion(startDir) {
  let currentDir;
  if (startDir === void 0) {
    currentDir = path12.dirname(fileURLToPath2(import.meta.url));
  } else if (startDir.startsWith("file://")) {
    try {
      currentDir = path12.dirname(fileURLToPath2(startDir));
    } catch {
      return DEFAULT_FALLBACK_VERSION;
    }
  } else {
    currentDir = path12.resolve(startDir);
  }
  for (let depth = 0; depth <= MAX_VERSION_WALK_DEPTH; depth++) {
    const candidate = path12.join(currentDir, "package.json");
    try {
      const parsed = JSON.parse(fs10.readFileSync(candidate, "utf8"));
      if (parsed && typeof parsed === "object" && typeof parsed.version === "string") {
        const version = parsed.version.trim();
        if (version.length > 0) {
          return version;
        }
      }
    } catch {
    }
    const parentDir = path12.dirname(currentDir);
    if (parentDir === currentDir) {
      break;
    }
    currentDir = parentDir;
  }
  return DEFAULT_FALLBACK_VERSION;
}
var RpcDaemon = class {
  config;
  stateMachine;
  ipcServer;
  throttleMs;
  reconnectBaseMs;
  reconnectMaxMs;
  watchdogMs;
  activeWatchdogMs;
  onWatchdogExit;
  clientFactory;
  hasCustomClient;
  webhookFetch;
  webhookTimeoutMs;
  logger;
  hasConfiguredLogger;
  pidLock;
  globalConfigPath;
  enableGlobalConfigWatch;
  sidecarMode;
  enableWebUi;
  webUiPort;
  enableHostConfigCheck;
  hostConfigPath;
  hostConfigPollMs;
  pluginDirName;
  onHostDisabledExit;
  onYieldExit;
  version;
  envOverrides;
  webhookBreakers = /* @__PURE__ */ new Map();
  rpcClient;
  webUiServer = null;
  globalConfigWatcher = null;
  hostConfigPollTimer = null;
  startedAt = Date.now();
  ownsPidLock = false;
  isBooting = false;
  yieldShutdownTriggered = false;
  liveIpcConversationsDuringBoot = null;
  hookChain = Promise.resolve();
  connectPromise = null;
  presenceChain = Promise.resolve();
  _isConnected = false;
  isConnecting = false;
  isStopping = false;
  lastUpdateTime = 0;
  throttleTimer = null;
  pendingActivity = void 0;
  idleTimer = null;
  reconnectTimer = null;
  reconnectAttempt = 0;
  watchdogTimer = null;
  subagentReaperTimer = null;
  lastSentSignature = void 0;
  constructor(config = DEFAULT_CONFIG, options = {}) {
    this.config = config;
    this.webhookFetch = options.webhookFetch;
    this.webhookTimeoutMs = options.webhookTimeoutMs;
    this.envOverrides = options.env ? toPluginOverrides(parseConfigOverridesFromEnv(options.env)) : {};
    const trimmedLogFile = options.logFile?.trim();
    this.hasConfiguredLogger = Boolean(options.logger || trimmedLogFile);
    this.globalConfigPath = options.globalConfigPath ?? getGlobalConfigPath();
    this.enableGlobalConfigWatch = Boolean(options.enableGlobalConfigWatch);
    this.sidecarMode = Boolean(options.sidecarMode);
    this.enableWebUi = options.enableWebUi ?? (options.webUiPort !== void 0 || this.sidecarMode);
    this.webUiPort = this.enableWebUi && typeof options.webUiPort === "number" && Number.isInteger(options.webUiPort) && options.webUiPort >= 0 && options.webUiPort <= 65535 ? options.webUiPort : void 0;
    this.enableHostConfigCheck = Boolean(options.enableHostConfigCheck);
    this.hostConfigPath = options.hostConfigPath;
    this.hostConfigPollMs = options.hostConfigPollMs ?? 5e3;
    this.pluginDirName = options.pluginDirName;
    this.onHostDisabledExit = options.onHostDisabledExit;
    this.onYieldExit = options.onYieldExit;
    this.version = options.version ?? resolvePackageVersion();
    const trimmedPidFile = options.pidFile?.trim();
    this.pidLock = trimmedPidFile ? new PidLockManager({ pidFile: trimmedPidFile }) : null;
    const initialLogEnabled = this.envOverrides.logEnabled ?? options.globalConfig?.logEnabled ?? config.logEnabled ?? DEFAULT_CONFIG.logEnabled ?? true;
    this.logger = options.logger ? options.logger : trimmedLogFile ? new DaemonLogger({ logFile: trimmedLogFile, silent: !initialLogEnabled }) : new DaemonLogger({ silent: true });
    this.stateMachine = new PresenceStateMachine(this.config, {
      subagentTtlMs: options.subagentTtlMs,
      env: options.env,
      globalConfig: options.globalConfig,
      enableWorkspaceConfig: options.enableWorkspaceConfig,
      onGitCircuitOpen: (workspaceKey) => {
        this.logger.warn(
          `Git probe circuit breaker opened for workspace ${workspaceKey}; cooling down`
        );
      },
      onTurnCompleted: (summary) => {
        if (this.isStopping || !summary.webhookUrl) {
          return;
        }
        void this.dispatchWebhook(summary);
      }
    });
    this.ipcServer = new IpcServer(options.ipcPath);
    this.throttleMs = options.throttleMs ?? 2e3;
    this.reconnectBaseMs = options.reconnectBaseMs ?? 2e3;
    this.reconnectMaxMs = options.reconnectMaxMs ?? 3e4;
    this.watchdogMs = options.watchdogMs ?? 18e5;
    this.activeWatchdogMs = options.activeWatchdogMs ?? 144e5;
    this.onWatchdogExit = options.onWatchdogExit;
    this.clientFactory = options.clientFactory;
    this.hasCustomClient = Boolean(options.rpcClient);
    this.rpcClient = options.rpcClient ?? this.createNewClient();
    this.setupRpcClientEvents();
  }
  get isConnected() {
    return this._isConnected;
  }
  get boundWebUiPort() {
    return this.webUiServer?.port ?? null;
  }
  /**
   * Returns a sanitized snapshot of daemon runtime metadata and presence state
   * suitable for IPC `__query: "status"` responses.
   */
  getStatusSnapshot() {
    const connectedPipe = this.rpcClient?.connectedPipe;
    return {
      ...this.stateMachine.getStatusSnapshot(),
      version: this.version,
      pid: process.pid,
      uptimeSeconds: Math.max(0, Math.floor((Date.now() - this.startedAt) / 1e3)),
      sidecarMode: this.sidecarMode,
      discordConnected: this._isConnected,
      reconnectAttempt: this.reconnectAttempt,
      ipcPath: this.ipcServer.path,
      logEnabled: !this.logger.isSilent(),
      webhookConfigured: Boolean(this.stateMachine.getEffectiveWebhookUrl()),
      ...connectedPipe ? { connectedPipe } : {},
      webUiEnabled: Boolean(this.webUiServer && this.webUiServer.port !== null)
    };
  }
  /**
   * Returns a sanitized snapshot of daemon, preview, workspace, config, and breaker state
   * for the Control Center Web UI (never exposing raw webhookUrl tokens or unredacted home paths).
   */
  getControlCenterState() {
    const rawWebhookUrl = this.stateMachine.getEffectiveWebhookUrl();
    const validWebhookUrl = validateDiscordWebhookUrl(rawWebhookUrl);
    const webhook = validWebhookUrl ? { configured: true, host: new URL(validWebhookUrl).hostname } : { configured: false };
    const effectiveConfig = { ...this.stateMachine.config };
    delete effectiveConfig.webhookUrl;
    const webhookBreakers = Array.from(this.webhookBreakers.entries()).map(([urlHash, breaker]) => {
      const snap = breaker.getSnapshot();
      return {
        id: urlHash.slice(0, 12),
        open: snap.open,
        failCount: snap.failCount,
        remainingMs: snap.remainingMs
      };
    });
    return {
      daemon: this.getStatusSnapshot(),
      preview: this.stateMachine.getCurrentActivity(),
      workspaces: this.stateMachine.getControlCenterWorkspaceSnapshots(),
      globalConfig: this.stateMachine.getGlobalConfigSnapshot(),
      effectiveConfig,
      envOverriddenKeys: this.stateMachine.getEnvOverriddenKeys(),
      webhook,
      webhookBreakers
    };
  }
  /**
   * Returns recent redacted daemon log lines and current logging enabled state.
   */
  getRecentLogs(limit) {
    return {
      lines: this.logger.getRecentLines(limit),
      logEnabled: !this.logger.isSilent()
    };
  }
  /**
   * Forces a fresh Discord IPC reconnect and re-syncs current presence if connected.
   */
  async forceReconnect() {
    if (this.isStopping) {
      return { ok: false, discordConnected: false };
    }
    this.clearReconnectTimer();
    this.reconnectAttempt = 0;
    const prevConnect = this.connectPromise;
    if (prevConnect) {
      await prevConnect.catch(() => {
      });
    }
    if (!this.hasCustomClient) {
      const oldClient = this.rpcClient;
      this.detachRpcClientEvents(oldClient);
      this._isConnected = false;
      this.lastSentSignature = void 0;
      try {
        await oldClient?.destroy?.();
      } catch {
      }
      this.rpcClient = this.createNewClient();
      this.setupRpcClientEvents();
    } else {
      this._isConnected = false;
      this.lastSentSignature = void 0;
      try {
        await this.rpcClient?.destroy?.();
      } catch {
      }
    }
    await this.connectDiscord();
    if (this._isConnected) {
      await this.reSyncPresence();
    }
    const connectedPipe = this.rpcClient?.connectedPipe;
    return {
      ok: this._isConnected,
      discordConnected: this._isConnected,
      ...connectedPipe ? { connectedPipe } : {}
    };
  }
  /**
   * Clears Discord Rich Presence immediately on a best-effort basis and resets dedup cache.
   */
  async clearPresenceNow() {
    this.clearThrottleTimer();
    this.lastSentSignature = void 0;
    if (this._isConnected && this.rpcClient.user?.clearActivity) {
      try {
        await this.rpcClient.user.clearActivity();
      } catch {
      }
    }
    return { ok: true };
  }
  /**
   * Sends a diagnostic test embed to the effective global/env Discord webhook.
   */
  async testWebhookNow() {
    return sendTestWebhook(this.stateMachine.getEffectiveWebhookUrl(), {
      fetchImpl: this.webhookFetch,
      timeoutMs: this.webhookTimeoutMs
    });
  }
  isMalformedConfigError(err) {
    return err instanceof Error && err.message.includes("malformed JSON");
  }
  /**
   * Validates and atomically persists global or tracked-workspace config updates from the Control Center UI.
   */
  saveConfigFromUi(request) {
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      return { ok: false, status: 400, error: "Invalid configuration save request." };
    }
    if (request.scope !== "global" && request.scope !== "workspace") {
      return { ok: false, status: 400, error: "Invalid configuration scope." };
    }
    if (!request.updates || typeof request.updates !== "object" || Array.isArray(request.updates)) {
      return { ok: false, status: 400, error: "Configuration updates must be a JSON object." };
    }
    const removeKeys = request.removeKeys;
    if (removeKeys !== void 0 && (!Array.isArray(removeKeys) || removeKeys.some((key) => typeof key !== "string"))) {
      return { ok: false, status: 400, error: "removeKeys must be an array of strings." };
    }
    const updateKeys = Object.keys(request.updates);
    const touchedKeys = [...updateKeys, ...removeKeys ?? []];
    for (const key of touchedKeys) {
      if (!Object.prototype.hasOwnProperty.call(CONFIG_SCHEMA, key)) {
        return { ok: false, status: 400, error: "Unknown configuration key." };
      }
      if (request.scope === "workspace" && !WORKSPACE_OVERRIDE_KEY_SET2.has(key)) {
        return {
          ok: false,
          status: 400,
          error: "Configuration key is not allowed in workspace scope."
        };
      }
    }
    const parsedUpdates = {};
    for (const key of updateKeys) {
      const rawValue = request.updates[key];
      if (key === "webhookUrl") {
        if (typeof rawValue !== "string") {
          return { ok: false, status: 400, error: "Invalid webhookUrl value." };
        }
        const trimmed = rawValue.trim();
        if (trimmed.length > 0 && !validateDiscordWebhookUrl(trimmed)) {
          return {
            ok: false,
            status: 400,
            error: "Invalid Discord webhook URL. Expected an https://discord.com/api/webhooks/<id>/<token> URL."
          };
        }
        if (trimmed.length > 0) {
          parsedUpdates.webhookUrl = trimmed;
        }
        continue;
      }
      if (key === "customButtonUrl") {
        if (typeof rawValue !== "string") {
          return { ok: false, status: 400, error: "Invalid customButtonUrl value." };
        }
        const trimmed = rawValue.trim();
        if (trimmed.length > 0 && !validateRpcButtonUrl(trimmed)) {
          return {
            ok: false,
            status: 400,
            error: "Invalid customButtonUrl. Expected an http:// or https:// URL (max 512 chars)."
          };
        }
        if (trimmed.length > 0) {
          parsedUpdates.customButtonUrl = trimmed;
        }
        continue;
      }
      if (OPTIONAL_STRING_CONFIG_KEYS.has(key)) {
        if (typeof rawValue !== "string") {
          return { ok: false, status: 400, error: `Invalid value for ${key}.` };
        }
        const trimmed = rawValue.trim();
        if (trimmed.length > 0) {
          parsedUpdates[key] = trimmed;
        }
        continue;
      }
      const entry = CONFIG_SCHEMA[key];
      const parsed = entry.parseJson(rawValue);
      if (parsed === void 0) {
        return { ok: false, status: 400, error: `Invalid value for ${key}.` };
      }
      parsedUpdates[key] = parsed;
    }
    if (request.scope === "workspace") {
      const workspaceKey = typeof request.workspaceKey === "string" ? request.workspaceKey : "";
      const cwd = this.stateMachine.getWorkspaceCwd(workspaceKey);
      if (!cwd) {
        return { ok: false, status: 400, error: "Unknown or inactive workspace key." };
      }
      try {
        writeWorkspaceConfigAtomic(cwd, parsedUpdates, {
          removeKeys
        });
      } catch (err) {
        if (this.isMalformedConfigError(err)) {
          return {
            ok: false,
            status: 400,
            error: "Existing config file contains malformed JSON; fix it manually before saving."
          };
        }
        return { ok: false, status: 500, error: "Failed to save workspace configuration." };
      }
      this.stateMachine.invalidateWorkspaceConfigCache(workspaceKey);
      const refreshed2 = this.stateMachine.getCurrentActivity();
      this.schedulePresenceUpdate(refreshed2);
      return { ok: true, state: this.getControlCenterState() };
    }
    let merged;
    try {
      merged = writeGlobalConfigAtomic(this.globalConfigPath, parsedUpdates, {
        removeKeys
      });
    } catch (err) {
      if (this.isMalformedConfigError(err)) {
        return {
          ok: false,
          status: 400,
          error: "Existing config file contains malformed JSON; fix it manually before saving."
        };
      }
      return { ok: false, status: 500, error: "Failed to save global configuration." };
    }
    this.globalConfigWatcher?.markSelfWrite(merged);
    const effectiveLogEnabled = this.envOverrides.logEnabled ?? merged.logEnabled ?? DEFAULT_CONFIG.logEnabled ?? true;
    if (this.hasConfiguredLogger) {
      this.logger.setSilent(!effectiveLogEnabled);
    }
    const refreshed = this.stateMachine.updateGlobalConfig(merged);
    if (this.stateMachine.getCurrentStatus() === "WAITING_REVIEW" /* WAITING_REVIEW */) {
      this.resetIdleTimer();
    }
    this.schedulePresenceUpdate(refreshed);
    return { ok: true, state: this.getControlCenterState() };
  }
  createNewClient() {
    if (this.clientFactory) {
      return this.clientFactory();
    }
    return new NativeDiscordIpcClient({ clientId: this.config.clientId });
  }
  detachRpcClientEvents(client) {
    if (!client) return;
    try {
      if (typeof client.removeAllListeners === "function") {
        client.removeAllListeners();
      }
      if (typeof client.on === "function") {
        client.on("error", () => {
        });
      }
    } catch {
    }
    try {
      if (client.transport) {
        if (typeof client.transport.removeAllListeners === "function") {
          client.transport.removeAllListeners();
        }
        if (typeof client.transport.on === "function") {
          client.transport.on("error", () => {
          });
        }
      }
    } catch {
    }
  }
  setupRpcClientEvents() {
    if (!this.rpcClient) return;
    const client = this.rpcClient;
    const onConnect = () => {
      if (this.rpcClient !== client) return;
      const wasDisconnected = !this._isConnected;
      this._isConnected = true;
      this.reconnectAttempt = 0;
      this.clearReconnectTimer();
      if (wasDisconnected) {
        this.logger.info("Connected to Discord RPC");
      }
    };
    const onDisconnect = (err) => {
      if (this.rpcClient !== client) return;
      const wasConnected = this._isConnected;
      this._isConnected = false;
      this.lastSentSignature = void 0;
      if (!this.isStopping) {
        if (wasConnected) {
          const detail = err instanceof Error ? `: ${err.message}` : "";
          this.logger.warn(`Disconnected from Discord RPC${detail}; scheduling reconnect`);
        }
        this.scheduleReconnect();
      }
    };
    if (typeof client.on === "function") {
      client.on("ready", onConnect);
      client.on("connected", onConnect);
      client.on("disconnected", onDisconnect);
      client.on("error", onDisconnect);
    }
    if (client.transport && typeof client.transport.on === "function") {
      client.transport.on("error", onDisconnect);
      client.transport.on("close", onDisconnect);
    }
  }
  /**
   * Connects to local Discord RPC socket defensively.
   */
  connectDiscord() {
    if (this._isConnected || this.isStopping) {
      return Promise.resolve();
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }
    this.isConnecting = true;
    this.clearReconnectTimer();
    this.connectPromise = (async () => {
      try {
        const wasReconnect = this.reconnectAttempt > 0;
        if (!this.hasCustomClient && this.reconnectAttempt > 0) {
          this.detachRpcClientEvents(this.rpcClient);
          try {
            if (this.rpcClient?.destroy) {
              await this.rpcClient.destroy();
            }
          } catch {
          }
          this.rpcClient = this.createNewClient();
          this.setupRpcClientEvents();
        }
        await this.rpcClient.login();
        if (this.isStopping) {
          try {
            await this.rpcClient.destroy?.();
          } catch {
          }
          return;
        }
        this._isConnected = true;
        this.reconnectAttempt = 0;
        this.clearReconnectTimer();
        this.logger.info(wasReconnect ? "Reconnected to Discord RPC" : "Connected to Discord RPC");
      } catch (err) {
        this._isConnected = false;
        const errMsg = err instanceof Error ? err.message : String(err ?? "unknown error");
        this.logger.warn(`Discord RPC login failed: ${errMsg}`);
        this.scheduleReconnect();
      } finally {
        this.isConnecting = false;
        this.connectPromise = null;
      }
    })();
    return this.connectPromise;
  }
  scheduleReconnect() {
    if (this.isStopping || this._isConnected || this.reconnectTimer) return;
    const delay = Math.min(
      this.reconnectMaxMs,
      this.reconnectBaseMs * Math.pow(2, this.reconnectAttempt)
    );
    this.reconnectAttempt++;
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (this.isStopping || this._isConnected) return;
      await this.connectDiscord();
      if (this._isConnected) {
        await this.reSyncPresence();
      }
    }, delay);
    this.reconnectTimer.unref();
  }
  clearReconnectTimer() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
  async reSyncPresence() {
    if (this.isStopping || !this._isConnected) return;
    const currentStatus = this.stateMachine.getCurrentStatus();
    if (currentStatus !== "STOPPED" /* STOPPED */) {
      const currentActivity = this.stateMachine.getCurrentActivity();
      await this.sendPresenceToDiscord(currentActivity);
    }
  }
  getWebhookBreaker(urlHash) {
    const existing = this.webhookBreakers.get(urlHash);
    if (existing) {
      this.webhookBreakers.delete(urlHash);
      this.webhookBreakers.set(urlHash, existing);
      return existing;
    }
    if (this.webhookBreakers.size >= MAX_WEBHOOK_BREAKERS) {
      const oldestKey = this.webhookBreakers.keys().next().value;
      if (oldestKey !== void 0) {
        this.webhookBreakers.delete(oldestKey);
      }
    }
    const breaker = new CircuitBreaker();
    this.webhookBreakers.set(urlHash, breaker);
    return breaker;
  }
  async dispatchWebhook(summary) {
    const webhookUrl = summary.webhookUrl?.trim();
    if (!webhookUrl || this.isStopping) {
      return;
    }
    const urlHash = crypto7.createHash("sha256").update(webhookUrl, "utf8").digest("hex");
    const shortHash = urlHash.slice(0, 12);
    const breaker = this.getWebhookBreaker(urlHash);
    if (!breaker.canAttempt()) {
      this.logger.info(`Skipping webhook delivery (${shortHash}): circuit breaker open`);
      return;
    }
    try {
      const result = await sendTaskCompletedWebhookDetailed(summary, {
        fetchImpl: this.webhookFetch,
        timeoutMs: this.webhookTimeoutMs
      });
      if (result.ok) {
        breaker.recordSuccess();
        return;
      }
      const wasOpen = breaker.getSnapshot().open;
      breaker.recordFailure(result.reason ?? "http_error");
      const snapshot = breaker.getSnapshot();
      const statusText = result.statusCode !== void 0 ? ` status=${result.statusCode}` : "";
      const openText = !wasOpen && snapshot.open ? `; circuit opened for ${Math.ceil(snapshot.remainingMs / 1e3)}s` : "";
      this.logger.warn(
        `Webhook delivery failed (${shortHash}): reason=${result.reason ?? "unknown"}${statusText} failures=${snapshot.failCount}${openText}`
      );
    } catch {
      breaker.recordFailure("network_error");
      this.logger.warn(`Webhook delivery failed (${shortHash}): reason=network_error`);
    }
  }
  isAddrInUseError(err) {
    if (!err || typeof err !== "object") {
      return false;
    }
    const code = err.code;
    const message = err.message;
    return code === "EADDRINUSE" || typeof message === "string" && message.includes("EADDRINUSE");
  }
  async forwardInitialPayloadAndYield(initialPayload, existingPid, reasonDetail) {
    if (initialPayload) {
      try {
        await sendIpcMessage(initialPayload, 200, this.ipcServer.path);
      } catch {
      }
    }
    const pidLabel = existingPid !== void 0 ? `PID ${existingPid}` : "active IPC owner";
    const suffix = reasonDetail ? ` (${reasonDetail})` : "";
    this.logger.info(
      `[boot] Another RPC daemon is already running (${pidLabel})${suffix}; yielding.`
    );
    await this.logger.flushAsync();
    this.logger.flush();
    throw new DaemonAlreadyRunningError(existingPid);
  }
  async triggerYieldShutdown() {
    if (this.yieldShutdownTriggered) {
      return;
    }
    this.yieldShutdownTriggered = true;
    this.logger.info("Yielding ownership to incoming sidecar daemon");
    try {
      await this.stop();
    } catch {
    }
    try {
      this.onYieldExit?.();
    } catch {
    }
  }
  async attemptSidecarTakeover(existingPid) {
    if (!this.pidLock) {
      return false;
    }
    const statusRes = await sendIpcRequest(
      { __query: "status" },
      TAKEOVER_STATUS_TIMEOUT_MS,
      this.ipcServer.path
    );
    if (statusRes?.ok && !statusRes.data) {
      this.logger.warn(
        "Detected legacy pre-v1.6.0 RPC daemon holding IPC pipe (no status/yield support); stop the old node bin/daemon.js process and restart Antigravity."
      );
      return false;
    }
    if (!statusRes?.ok || !statusRes.data) {
      return false;
    }
    const owner = statusRes.data;
    const ownerPidLabel = existingPid ?? owner.pid ?? "unknown";
    const isHeadlessHook = owner.sidecarMode === false;
    const isLegacySidecar = owner.sidecarMode === true && !owner.webUiEnabled;
    if (!isHeadlessHook && !isLegacySidecar) {
      return false;
    }
    const yieldRes = await sendIpcRequest(
      { __command: "yield_to_sidecar" },
      TAKEOVER_COMMAND_TIMEOUT_MS,
      this.ipcServer.path
    );
    if (isLegacySidecar && yieldRes?.ok === false && yieldRes.error === "unsupported_command") {
      this.logger.warn(
        "Existing sidecar predates v2.0.0 Web UI (unsupported_command for yield_to_sidecar); restart Antigravity or the sidecar once after upgrading to v2.0.0."
      );
      return false;
    }
    if (!yieldRes?.ok) {
      return false;
    }
    const deadline = Date.now() + TAKEOVER_POLL_TIMEOUT_MS;
    while (Date.now() <= deadline) {
      await new Promise((resolve) => setTimeout(resolve, TAKEOVER_POLL_INTERVAL_MS));
      const retry = await this.pidLock.claimOwnership({
        probeIpc: () => probeSocketActive(this.ipcServer.path, 50)
      });
      if (retry.reason === "security_error") {
        this.logger.error("Refusing to start RPC daemon due to unsafe PID lock path");
        this.logger.flush();
        throw new Error(`Refusing unsafe PID lockfile path: ${this.pidLock.pidFile}`);
      }
      if (retry.acquired) {
        this.ownsPidLock = true;
        try {
          await this.ipcServer.start();
          this.logger.info("Took over ownership from existing daemon");
          return true;
        } catch (err) {
          this.pidLock.releaseOwnership();
          this.ownsPidLock = false;
          if (!this.isAddrInUseError(err)) {
            throw err;
          }
        }
      } else if (retry.reason === "unresponsive_pid") {
        try {
          await this.ipcServer.start();
        } catch (err) {
          if (!this.isAddrInUseError(err)) {
            throw err;
          }
          continue;
        }
        const forced = await this.pidLock.claimOwnership({ forceOverwriteStale: true });
        if (!forced.acquired) {
          await this.ipcServer.stop();
          this.logger.error("Refusing to start RPC daemon due to unsafe PID lock path");
          this.logger.flush();
          throw new Error(`Refusing unsafe PID lockfile path: ${this.pidLock.pidFile}`);
        }
        this.ownsPidLock = true;
        this.logger.info("Took over ownership from existing daemon");
        return true;
      }
    }
    if (isLegacySidecar) {
      this.logger.warn(
        `Existing sidecar (PID ${ownerPidLabel}) predates v2.0.0 Web UI and did not yield; restart Antigravity or the sidecar once after upgrading to v2.0.0.`
      );
    } else {
      this.logger.warn(
        `Timed out waiting for existing daemon (PID ${ownerPidLabel}) to yield ownership`
      );
    }
    return false;
  }
  async claimLockAndBindIpc(initialPayload) {
    this.ipcServer.onMessage = async (payload) => {
      if (this.liveIpcConversationsDuringBoot) {
        this.liveIpcConversationsDuringBoot.add(payload.conversationId || "default");
      }
      const task = this.handlePayload(payload);
      if (!this.isBooting) {
        await task;
      } else {
        task.catch((err) => {
          const msg = err instanceof Error ? err.message : String(err ?? "unknown error");
          this.logger.warn(`Failed to handle boot IPC payload: ${msg}`);
        });
      }
    };
    this.ipcServer.onQuery = () => this.getStatusSnapshot();
    this.ipcServer.onCommand = (cmd) => {
      if (cmd.__command === "yield_to_sidecar") {
        if (this.sidecarMode === false) {
          setImmediate(() => {
            void this.triggerYieldShutdown();
          });
          return true;
        }
        return false;
      }
      return false;
    };
    if (!this.pidLock) {
      await this.ipcServer.start();
      return;
    }
    const claim = await this.pidLock.claimOwnership({
      probeIpc: () => probeSocketActive(this.ipcServer.path, 50)
    });
    if (claim.reason === "security_error") {
      this.logger.error("Refusing to start RPC daemon due to unsafe PID lock path");
      this.logger.flush();
      throw new Error(`Refusing unsafe PID lockfile path: ${this.pidLock.pidFile}`);
    }
    if (claim.reason === "already_running") {
      if (this.sidecarMode && this.webUiPort !== void 0) {
        const tookOver = await this.attemptSidecarTakeover(claim.existingPid);
        if (tookOver) {
          return;
        }
      }
      await this.forwardInitialPayloadAndYield(initialPayload, claim.existingPid);
    }
    if (claim.reason === "unresponsive_pid") {
      try {
        await this.ipcServer.start();
      } catch (err) {
        if (this.isAddrInUseError(err)) {
          if (this.sidecarMode && this.webUiPort !== void 0) {
            const tookOver = await this.attemptSidecarTakeover(claim.existingPid);
            if (tookOver) {
              return;
            }
          }
          await this.forwardInitialPayloadAndYield(
            initialPayload,
            claim.existingPid,
            "IPC arbitration"
          );
        }
        throw err;
      }
      this.logger.warn(
        `Reclaiming stale PID lock from unresponsive PID ${claim.existingPid ?? "unknown"} after binding IPC`
      );
      const forced = await this.pidLock.claimOwnership({ forceOverwriteStale: true });
      if (!forced.acquired) {
        await this.ipcServer.stop();
        this.logger.error("Refusing to start RPC daemon due to unsafe PID lock path");
        this.logger.flush();
        throw new Error(`Refusing unsafe PID lockfile path: ${this.pidLock.pidFile}`);
      }
      this.ownsPidLock = true;
      return;
    }
    this.ownsPidLock = true;
    try {
      await this.ipcServer.start();
    } catch (err) {
      this.pidLock.releaseOwnership();
      this.ownsPidLock = false;
      if (this.isAddrInUseError(err)) {
        if (this.sidecarMode && this.webUiPort !== void 0) {
          const tookOver = await this.attemptSidecarTakeover();
          if (tookOver) {
            return;
          }
        }
        await this.forwardInitialPayloadAndYield(
          initialPayload,
          void 0,
          "concurrent bind race"
        );
      }
      throw err;
    }
  }
  startGlobalConfigWatcher() {
    if (!this.enableGlobalConfigWatch || this.isStopping) {
      return;
    }
    this.stopGlobalConfigWatcher();
    this.globalConfigWatcher = new GlobalConfigWatcher({
      globalConfigPath: this.globalConfigPath,
      onChange: (newGlobal) => {
        if (this.isStopping) {
          return;
        }
        const effectiveLogEnabled = this.envOverrides.logEnabled ?? newGlobal.logEnabled ?? DEFAULT_CONFIG.logEnabled ?? true;
        if (this.hasConfiguredLogger) {
          this.logger.setSilent(!effectiveLogEnabled);
        }
        const refreshed = this.stateMachine.updateGlobalConfig(newGlobal);
        if (this.stateMachine.getCurrentStatus() === "WAITING_REVIEW" /* WAITING_REVIEW */) {
          this.resetIdleTimer();
        }
        this.logger.info("Reloaded global configuration");
        this.schedulePresenceUpdate(refreshed);
      },
      onWarning: (message) => {
        this.logger.warn(message);
      }
    });
    this.globalConfigWatcher.start();
  }
  stopGlobalConfigWatcher() {
    if (this.globalConfigWatcher) {
      this.globalConfigWatcher.stop();
      this.globalConfigWatcher = null;
    }
  }
  startHostConfigWatcher() {
    if (!this.enableHostConfigCheck || !Number.isFinite(this.hostConfigPollMs) || this.hostConfigPollMs <= 0 || this.isStopping) {
      return;
    }
    this.stopHostConfigWatcher();
    this.hostConfigPollTimer = setInterval(() => {
      if (this.isStopping) {
        this.stopHostConfigWatcher();
        return;
      }
      if (!isPluginEnabledInHostConfig({
        configPath: this.hostConfigPath,
        pluginDirName: this.pluginDirName
      })) {
        this.stopHostConfigWatcher();
        this.logger.warn("Plugin disabled in host config; clearing presence and shutting down");
        void (async () => {
          try {
            await this.stop();
          } catch {
          }
          try {
            this.onHostDisabledExit?.();
          } catch {
          }
        })();
      }
    }, this.hostConfigPollMs);
    this.hostConfigPollTimer.unref();
  }
  stopHostConfigWatcher() {
    if (this.hostConfigPollTimer) {
      clearInterval(this.hostConfigPollTimer);
      this.hostConfigPollTimer = null;
    }
  }
  enqueueHookTask(task) {
    const run = this.hookChain.then(task, task);
    this.hookChain = run.then(
      () => void 0,
      () => void 0
    );
    return run;
  }
  async startWebUiServer() {
    if (this.webUiPort === void 0 || !this.enableWebUi || this.isStopping) {
      return;
    }
    const assetsDir = path12.resolve(
      path12.dirname(fileURLToPath2(import.meta.url)),
      "..",
      "assets",
      "discord-rpc"
    );
    const server = new WebUiServer({
      port: this.webUiPort,
      version: this.version,
      assetsDir,
      handler: {
        getControlCenterState: () => this.getControlCenterState(),
        getRecentLogs: (limit) => this.getRecentLogs(limit),
        saveConfigFromUi: (req) => this.saveConfigFromUi(req),
        forceReconnect: () => this.forceReconnect(),
        clearPresenceNow: () => this.clearPresenceNow(),
        testWebhookNow: () => this.testWebhookNow()
      },
      onWarning: (msg) => {
        this.logger.warn(msg);
      }
    });
    try {
      const boundPort = await server.start();
      if (this.isStopping) {
        await server.stop();
        return;
      }
      this.webUiServer = server;
      this.logger.info(`Control Center Web UI listening on http://127.0.0.1:${boundPort}`);
    } catch (err) {
      try {
        await server.stop();
      } catch {
      }
      const errMsg = err instanceof Error ? err.message : String(err ?? "unknown error");
      this.logger.warn(
        `Failed to start Control Center Web UI on 127.0.0.1:${this.webUiPort}: ${errMsg}`
      );
    }
  }
  /**
   * Starts the IPC server and connects to Discord RPC.
   */
  async start() {
    this.startedAt = Date.now();
    this.isStopping = false;
    this.ownsPidLock = false;
    this.isBooting = true;
    const rawInitialPayload = process.env.AGY_INITIAL_PAYLOAD;
    delete process.env.AGY_INITIAL_PAYLOAD;
    const initialPayload = decodeInitialPayload(rawInitialPayload);
    try {
      if (this.enableHostConfigCheck && !isPluginEnabledInHostConfig({
        configPath: this.hostConfigPath,
        pluginDirName: this.pluginDirName
      })) {
        this.logger.info("[boot] Plugin disabled in host config; exiting cleanly");
        await this.logger.flushAsync();
        this.logger.flush();
        throw new PluginDisabledError();
      }
      this.liveIpcConversationsDuringBoot = /* @__PURE__ */ new Set();
      try {
        await this.claimLockAndBindIpc(initialPayload);
        if (this.isStopping) {
          await this.ipcServer.stop();
          if (this.ownsPidLock) {
            this.pidLock?.releaseOwnership();
            this.ownsPidLock = false;
          }
          return;
        }
        this.logger.info("[boot] Starting RPC daemon");
        if (this.webUiPort !== void 0 && this.enableWebUi) {
          await this.startWebUiServer();
        }
        try {
          await this.enqueueHookTask(
            () => this.stateMachine.handleHook({ event: "Init", isSubagent: true, conversationId: "__init__" })
          );
        } catch {
        }
        if (this.isStopping) {
          return;
        }
        if (initialPayload) {
          const convKey = initialPayload.conversationId || "default";
          if (!this.liveIpcConversationsDuringBoot.has(convKey)) {
            await this.applyHookToState(initialPayload);
          }
        } else if (this.liveIpcConversationsDuringBoot.size === 0) {
          this.resetWatchdogTimer(this.stateMachine.getCurrentStatus());
        }
      } finally {
        this.liveIpcConversationsDuringBoot = null;
      }
      if (this.isStopping) {
        return;
      }
      await this.connectDiscord();
      await this.hookChain;
      await this.presenceChain;
      if (!this.isStopping && this._isConnected && this.stateMachine.getCurrentStatus() !== "STOPPED" /* STOPPED */) {
        const currentActivity = this.stateMachine.getCurrentActivity();
        if (this.computeSignature(currentActivity) !== this.lastSentSignature) {
          this.lastUpdateTime = Date.now();
          await this.sendPresenceToDiscord(currentActivity);
        }
      }
      this.startGlobalConfigWatcher();
      this.startHostConfigWatcher();
    } finally {
      this.isBooting = false;
    }
  }
  /**
   * Gracefully stops the daemon, clears Discord Rich Presence, and shuts down IPC.
   */
  async stop() {
    const alreadyStopping = this.isStopping;
    this.isStopping = true;
    if (!alreadyStopping) {
      this.logger.info("Stopping RPC daemon");
    }
    this.stopGlobalConfigWatcher();
    this.stopHostConfigWatcher();
    this.clearWatchdogTimer();
    this.clearReconnectTimer();
    this.clearIdleTimer();
    this.clearThrottleTimer();
    this.clearSubagentReaperTimer();
    if (this.webUiServer) {
      const webUi = this.webUiServer;
      this.webUiServer = null;
      try {
        await webUi.stop();
      } catch {
      }
    }
    if (this._isConnected && this.rpcClient.user?.clearActivity) {
      try {
        await this.rpcClient.user.clearActivity();
      } catch {
      }
    }
    this.detachRpcClientEvents(this.rpcClient);
    if (this.rpcClient.destroy) {
      try {
        await this.rpcClient.destroy();
      } catch {
      }
    }
    this._isConnected = false;
    this.lastSentSignature = void 0;
    await this.ipcServer.stop();
    if (this.ownsPidLock) {
      this.pidLock?.releaseOwnership();
      this.ownsPidLock = false;
    }
    if (this.hasConfiguredLogger) {
      await this.logger.flushAsync();
      this.logger.flush();
    }
  }
  syncLifecycleTimers(status) {
    if (status === "WAITING_REVIEW" /* WAITING_REVIEW */) {
      this.resetIdleTimer();
    } else if (status === "STOPPED" /* STOPPED */) {
      this.clearIdleTimer();
    }
    this.resetWatchdogTimer(status);
  }
  /**
   * Applies an incoming Antigravity lifecycle hook event to internal state and watchdog timers.
   */
  applyHookToState(payload) {
    return this.enqueueHookTask(async () => {
      if (payload.event === "PreInvocation" || payload.event === "PreToolUse") {
        this.clearIdleTimer();
      }
      const activity = await this.stateMachine.handleHook(payload);
      const currentStatus = this.stateMachine.getCurrentStatus();
      this.syncLifecycleTimers(currentStatus);
      this.resetSubagentReaperTimer();
      return activity;
    });
  }
  /**
   * Processes an incoming Antigravity lifecycle hook event.
   */
  async handlePayload(payload) {
    const activity = await this.applyHookToState(payload);
    this.schedulePresenceUpdate(activity);
  }
  computeSignature(activity) {
    if (activity === null) {
      return "CLEARED";
    }
    return JSON.stringify({
      details: activity.details,
      state: activity.state,
      largeImageKey: activity.largeImageKey,
      largeImageText: activity.largeImageText,
      smallImageKey: activity.smallImageKey,
      smallImageText: activity.smallImageText,
      buttons: activity.buttons,
      party: activity.party
    });
  }
  /**
   * Schedules a throttled presence update to Discord to adhere to the 2-second rate limit.
   */
  schedulePresenceUpdate(activity) {
    const now = Date.now();
    const elapsed = now - this.lastUpdateTime;
    if (this.throttleMs === 0 || elapsed >= this.throttleMs && !this.throttleTimer) {
      this.lastUpdateTime = now;
      this.sendPresenceToDiscord(activity).catch(() => {
      });
      return;
    }
    this.pendingActivity = activity;
    if (!this.throttleTimer) {
      const delay = Math.max(0, this.throttleMs - elapsed);
      this.throttleTimer = setTimeout(() => {
        this.throttleTimer = null;
        if (this.pendingActivity !== void 0) {
          const act = this.pendingActivity;
          this.pendingActivity = void 0;
          this.lastUpdateTime = Date.now();
          this.sendPresenceToDiscord(act).catch(() => {
          });
        }
      }, delay);
      this.throttleTimer.unref();
    }
  }
  /**
   * Sends the formatted presence payload to Discord RPC client.
   */
  sendPresenceToDiscord(activity) {
    const run = this.presenceChain.then(
      () => this.sendPresenceToDiscordNow(activity),
      () => this.sendPresenceToDiscordNow(activity)
    );
    this.presenceChain = run.then(
      () => void 0,
      () => void 0
    );
    return run;
  }
  async sendPresenceToDiscordNow(activity) {
    if (this.isStopping) {
      return;
    }
    if (!this._isConnected) {
      await this.connectDiscord();
      if (this.isStopping || !this._isConnected) return;
    }
    const signature = this.computeSignature(activity);
    if (this._isConnected && signature === this.lastSentSignature) {
      return;
    }
    try {
      if (activity === null) {
        if (this.rpcClient.user?.clearActivity) {
          await this.rpcClient.user.clearActivity();
        }
      } else if (this.rpcClient.user?.setActivity) {
        const presencePayload = {
          details: activity.details,
          state: activity.state,
          startTimestamp: activity.startTimestamp,
          largeImageKey: activity.largeImageKey,
          largeImageText: activity.largeImageText,
          smallImageKey: activity.smallImageKey,
          smallImageText: activity.smallImageText
        };
        if (activity.buttons && activity.buttons.length > 0) {
          presencePayload.buttons = activity.buttons;
        }
        if (activity.party) {
          presencePayload.partyId = activity.party.id;
          presencePayload.partySize = activity.party.size[0];
          presencePayload.partyMax = activity.party.size[1];
        }
        await this.rpcClient.user.setActivity(presencePayload);
      }
      this.lastUpdateTime = Date.now();
      this.lastSentSignature = signature;
    } catch (err) {
      this._isConnected = false;
      this.lastSentSignature = void 0;
      const errMsg = err instanceof Error ? err.message : String(err ?? "unknown error");
      this.logger.warn(`Failed to update Discord Rich Presence: ${errMsg}`);
      this.scheduleReconnect();
    }
  }
  resetWatchdogTimer(status) {
    this.clearWatchdogTimer();
    if (this.isStopping) return;
    const timeoutMs = status === "IDLE" /* IDLE */ || status === "STOPPED" /* STOPPED */ ? this.watchdogMs : this.activeWatchdogMs;
    this.watchdogTimer = setTimeout(async () => {
      this.watchdogTimer = null;
      if (this.isStopping) return;
      if (this.sidecarMode) {
        const currentStatus = this.stateMachine.getCurrentStatus();
        if ((currentStatus === "IDLE" /* IDLE */ || currentStatus === "STOPPED" /* STOPPED */) && this._isConnected) {
          this.logger.info("Inactivity watchdog triggered in sidecar mode; clearing presence");
          this.schedulePresenceUpdate(null);
        }
        return;
      }
      this.logger.info("Inactivity watchdog triggered; shutting down daemon");
      try {
        await this.stop();
      } catch {
      }
      try {
        this.onWatchdogExit?.();
      } catch {
      }
    }, timeoutMs);
    this.watchdogTimer.unref();
  }
  clearWatchdogTimer() {
    if (this.watchdogTimer) {
      clearTimeout(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }
  resetIdleTimer() {
    this.clearIdleTimer();
    const timeoutSeconds = this.stateMachine.getActiveIdleTimeoutSeconds();
    const ms = Math.max(10, (timeoutSeconds ?? 300) * 1e3);
    this.idleTimer = setTimeout(() => {
      try {
        const idleActivity = this.stateMachine.handleIdleTimeout();
        if (idleActivity) {
          this.schedulePresenceUpdate(idleActivity);
        }
        this.resetWatchdogTimer(this.stateMachine.getCurrentStatus());
      } catch {
      }
    }, ms);
    this.idleTimer.unref();
  }
  clearIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }
  clearThrottleTimer() {
    if (this.throttleTimer) {
      clearTimeout(this.throttleTimer);
      this.throttleTimer = null;
    }
    this.pendingActivity = void 0;
  }
  clearSubagentReaperTimer() {
    if (this.subagentReaperTimer) {
      clearTimeout(this.subagentReaperTimer);
      this.subagentReaperTimer = null;
    }
  }
  resetSubagentReaperTimer() {
    this.clearSubagentReaperTimer();
    if (this.isStopping) return;
    const nextExpiryMs = this.stateMachine.getNextSubagentExpiryMs();
    if (nextExpiryMs === null) return;
    const delay = Math.min(nextExpiryMs, 2147483647);
    this.subagentReaperTimer = setTimeout(() => {
      this.subagentReaperTimer = null;
      if (this.isStopping) return;
      try {
        const { prunedCount, status, activity } = this.stateMachine.reapStaleSubagents();
        if (prunedCount > 0) {
          this.syncLifecycleTimers(status);
          this.schedulePresenceUpdate(activity);
        }
      } catch {
      } finally {
        this.resetSubagentReaperTimer();
      }
    }, delay);
    this.subagentReaperTimer.unref();
  }
};
async function runStandaloneDaemon(options) {
  const argv = options?.argv ?? process.argv;
  const env = options?.env ?? process.env;
  const sidecarMode = Boolean(options?.sidecarMode || argv.includes("--sidecar"));
  const enableHostConfigCheck = env.AGY_DISABLE_HOST_CONFIG_CHECK !== "1";
  const globalConfigPath = getGlobalConfigPath();
  const loaded = loadDaemonConfig({ env, globalConfigPath });
  const pidFile = resolveDefaultPidFilePath({ env });
  const logFile = resolveDefaultLogFilePath({ env });
  const webUiPort = sidecarMode ? resolveSidecarWebPort(env) : void 0;
  const daemon = new RpcDaemon(loaded.config, {
    watchdogMs: loaded.watchdogMs,
    subagentTtlMs: loaded.subagentTtlMs,
    env,
    globalConfig: loaded.globalConfig,
    pidFile,
    logFile,
    globalConfigPath,
    enableGlobalConfigWatch: true,
    sidecarMode,
    webUiPort,
    enableHostConfigCheck,
    onWatchdogExit: () => process.exit(0),
    onHostDisabledExit: () => process.exit(0),
    onYieldExit: () => process.exit(0)
  });
  let disposeSignals = () => {
  };
  let isShuttingDown = false;
  const shutdown = async () => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    disposeSignals();
    await daemon.stop();
    process.exit(0);
  };
  disposeSignals = registerDaemonShutdownSignals(shutdown);
  try {
    await daemon.start();
  } catch (err) {
    disposeSignals();
    if (err instanceof DaemonAlreadyRunningError || err instanceof PluginDisabledError) {
      process.exit(0);
      return;
    }
    console.error("Failed to start RPC daemon:", err);
    process.exit(1);
  }
}
var isDirectRun = Boolean(
  process.argv[1] && (process.argv[1].endsWith("daemon.js") || process.argv[1].endsWith("daemon.ts")) && !process.argv[1].includes("test")
);
if (isDirectRun) {
  void runStandaloneDaemon();
}
export {
  DaemonAlreadyRunningError,
  PluginDisabledError,
  RpcDaemon,
  resolvePackageVersion,
  resolveSidecarWebPort,
  runStandaloneDaemon
};
