#!/usr/bin/env node
import { createRequire as __createRequire } from "node:module";
const require = __createRequire(import.meta.url);


// src/cli.ts
import fs4 from "node:fs";
import os5 from "node:os";
import path6 from "node:path";
import { fileURLToPath as fileURLToPath2, pathToFileURL } from "node:url";

// src/config.ts
import fs2 from "node:fs";
import os2 from "node:os";
import path2 from "node:path";

// src/fs-atomic.ts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
function isEnoent(err) {
  return err?.code === "ENOENT";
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

// src/config-schema.ts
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

// src/config.ts
var ALL_CONFIG_KEYS = new Set(Object.keys(CONFIG_SCHEMA));
var WORKSPACE_OVERRIDE_KEY_SET = new Set(WORKSPACE_OVERRIDE_KEYS);
function isEnoent2(err) {
  return err?.code === "ENOENT";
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

// src/host-config.ts
import fs3 from "node:fs";
import os3 from "node:os";
import path3 from "node:path";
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
  return path3.join(home, ".gemini", "config", "config.json");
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
  const resolvedPath = path3.resolve(configPath);
  const maxBytes = typeof options?.maxBytes === "number" && Number.isFinite(options.maxBytes) && options.maxBytes >= 0 ? options.maxBytes : DEFAULT_MAX_BYTES;
  let st;
  try {
    st = fs3.statSync(resolvedPath);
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
    let raw = fs3.readFileSync(resolvedPath, "utf8");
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
import net from "node:net";
function getIpcAddress() {
  if (process.env.AGY_IPC_PATH) {
    return process.env.AGY_IPC_PATH;
  }
  if (process.env.AGY_DISCORD_RPC_PIPE) {
    return process.env.AGY_DISCORD_RPC_PIPE;
  }
  return process.platform === "win32" ? "\\\\.\\pipe\\agy-discord-rpc" : "/tmp/agy-discord-rpc.sock";
}
function sendIpcRequest(payload, timeoutMs = 1e3, socketPath) {
  return new Promise((resolve) => {
    const targetPath = socketPath || getIpcAddress();
    let settled = false;
    let buffer = "";
    let client;
    try {
      client = net.createConnection(targetPath);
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
      client = net.createConnection(socketPath);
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
import path4 from "node:path";

// src/sanitizer.ts
import os4 from "node:os";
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

// src/logger.ts
function resolveDefaultLogFilePath(options) {
  const env = options?.env ?? process.env;
  const raw = env.AGY_DISCORD_LOG_FILE?.trim();
  if (raw && raw.length > 0) {
    return path4.resolve(raw);
  }
  return path4.join(resolvePluginDataDir(options), "daemon.log");
}

// src/pid-lock.ts
import path5 from "node:path";
function resolveDefaultPidFilePath(options) {
  const env = options?.env ?? process.env;
  const raw = env.AGY_DISCORD_PID_FILE?.trim();
  if (raw && raw.length > 0) {
    return path5.resolve(raw);
  }
  return path5.join(resolvePluginDataDir(options), "daemon.pid");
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

// src/webhook.ts
var DEFAULT_WEBHOOK_TIMEOUT_MS = 2500;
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

// src/cli.ts
var DISCORD_IPC_PROBE_TIMEOUT_MS = 30;
var STATUS_QUERY_TIMEOUT_MS = 500;
var USAGE_TEXT = [
  "Antigravity Discord Rich Presence CLI",
  "",
  "Usage:",
  "  antigravity-discord-rpc --status [--json]",
  "  antigravity-discord-rpc --doctor [--json] [--cwd <dir>]",
  "  antigravity-discord-rpc --test-webhook [--json]",
  "  antigravity-discord-rpc --help | -h",
  "",
  "Options:",
  "  --status        Query live daemon status over IPC",
  "  --doctor        Run 6 read-only environment and safety diagnostics",
  "  --test-webhook  Send a test embed to the global/env Discord webhook",
  "  --json          Emit machine-readable JSON output",
  "  --cwd <dir>     Workspace directory for --doctor workspace config check",
  "  --help, -h      Show this usage message"
].join("\n");
function sanitizeText(value, homedir) {
  return sanitizeHomeDirPaths(sanitizeSecretText(value), homedir);
}
function formatUptime(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return "0s";
  }
  const total = Math.floor(seconds);
  if (total < 60) {
    return `${total}s`;
  }
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total % 3600 / 60);
  const secs = total % 60;
  if (hours > 0) {
    return `${hours}h ${minutes}m ${secs}s (${total}s)`;
  }
  return `${minutes}m ${secs}s (${total}s)`;
}
function parseNodeMajorVersion(raw) {
  const match = /^v?(\d+)(?:\.\d+)?(?:\.\d+)?/i.exec(raw.trim());
  if (!match) {
    return null;
  }
  const major = Number.parseInt(match[1], 10);
  return Number.isFinite(major) ? major : null;
}
function resolveIpcPath(env, hasCustomEnv) {
  const ipc = env.AGY_IPC_PATH?.trim();
  if (ipc) {
    return ipc;
  }
  const pipe = env.AGY_DISCORD_RPC_PIPE?.trim();
  if (pipe) {
    return pipe;
  }
  if (hasCustomEnv) {
    return process.platform === "win32" ? "\\\\.\\pipe\\agy-discord-rpc" : "/tmp/agy-discord-rpc.sock";
  }
  return getIpcAddress();
}
function parseCliArgs(argv) {
  const primaryModes = /* @__PURE__ */ new Set();
  let help = false;
  let json = false;
  let cwd;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--status") {
      primaryModes.add("status");
      continue;
    }
    if (arg === "--doctor") {
      primaryModes.add("doctor");
      continue;
    }
    if (arg === "--test-webhook") {
      primaryModes.add("test-webhook");
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--cwd") {
      const next = argv[i + 1];
      if (!next || next.trim().length === 0 || next.startsWith("--") || next === "-h") {
        return {
          command: "help",
          json,
          error: "Missing value for --cwd."
        };
      }
      cwd = next;
      i++;
      continue;
    }
    if (arg.startsWith("--cwd=")) {
      const value = arg.slice("--cwd=".length);
      if (!value || value.trim().length === 0) {
        return {
          command: "help",
          json,
          error: "Missing value for --cwd."
        };
      }
      cwd = value;
      continue;
    }
    return {
      command: "help",
      json,
      error: `Unknown argument: ${arg}`
    };
  }
  if (primaryModes.size > 1) {
    return {
      command: "help",
      json,
      error: "Flags --status, --doctor, and --test-webhook are mutually exclusive; specify only one."
    };
  }
  if (help || primaryModes.size === 0) {
    return { command: "help", json, cwd };
  }
  const [command] = primaryModes;
  return { command, json, cwd };
}
function getUnixDiscordCandidatePaths(env) {
  const baseDirs = /* @__PURE__ */ new Set();
  for (const raw of [env.XDG_RUNTIME_DIR, env.TMPDIR, env.TMP, env.TEMP, "/tmp"]) {
    const trimmed = raw?.trim();
    if (trimmed) {
      baseDirs.add(trimmed);
    }
  }
  const scanDirs = /* @__PURE__ */ new Set();
  for (const base of baseDirs) {
    scanDirs.add(base);
    scanDirs.add(path6.join(base, "snap.discord"));
    scanDirs.add(path6.join(base, "app", "com.discordapp.Discord"));
  }
  const candidates = /* @__PURE__ */ new Set();
  for (const dir of scanDirs) {
    for (let i = 0; i <= 9; i++) {
      candidates.add(path6.join(dir, `discord-ipc-${i}`));
    }
  }
  return Array.from(candidates);
}
async function defaultProbeDiscordIpc(env) {
  const candidates = process.platform === "win32" ? Array.from({ length: 10 }, (_, i) => `\\\\.\\pipe\\discord-ipc-${i}`) : getUnixDiscordCandidatePaths(env).filter((candidate) => {
    try {
      return fs4.existsSync(candidate);
    } catch {
      return false;
    }
  });
  const results = await Promise.all(
    candidates.map(async (candidate) => {
      try {
        const active = await probeSocketActive(candidate, DISCORD_IPC_PROBE_TIMEOUT_MS);
        return active ? candidate : null;
      } catch {
        return null;
      }
    })
  );
  return results.filter((item) => item !== null);
}
var LEGACY_DAEMON_MESSAGE = "Legacy pre-v1.6.0 daemon is holding the IPC pipe (no status/yield support). Stop the old node bin/daemon.js process and restart Antigravity.";
async function defaultQueryDaemonStatusDetailed(ipcPath) {
  const res = await sendIpcRequest(
    { __query: "status" },
    STATUS_QUERY_TIMEOUT_MS,
    ipcPath
  );
  if (res?.ok && res.data) {
    return { kind: "running", snapshot: res.data };
  }
  if (res?.ok && !res.data) {
    return { kind: "legacy" };
  }
  return { kind: "stopped" };
}
function isEnoent3(err) {
  return err?.code === "ENOENT";
}
function inspectRuntimePathSafety(filePath) {
  try {
    assertNoSymlinkInChainSync(filePath, { expectDir: false });
    return { safe: true };
  } catch (err) {
    if (isEnoent3(err)) {
      return { safe: true };
    }
    return {
      safe: false,
      error: err instanceof Error ? err.message : String(err)
    };
  }
}
function describePidFile(pidFile, displayPid) {
  let stats;
  try {
    stats = fs4.lstatSync(pidFile);
  } catch (err) {
    if (isEnoent3(err)) {
      return `pidFile: ${displayPid} (absent)`;
    }
    return `pidFile: ${displayPid} (unreadable)`;
  }
  if (!stats.isFile()) {
    return `pidFile: ${displayPid} (non-regular)`;
  }
  try {
    const parsed = JSON.parse(fs4.readFileSync(pidFile, "utf8"));
    if (typeof parsed?.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      const alive = isPidAlive(parsed.pid);
      return `pidFile: ${displayPid} (pid=${parsed.pid}, ${alive ? "alive" : "stale"})`;
    }
  } catch {
  }
  return `pidFile: ${displayPid} (present)`;
}
function describeLogFile(logFile, displayLog) {
  let stats;
  try {
    stats = fs4.lstatSync(logFile);
  } catch (err) {
    if (isEnoent3(err)) {
      return `log: ${displayLog} (not created yet)`;
    }
    return `log: ${displayLog} (unreadable)`;
  }
  if (!stats.isFile()) {
    return `log: ${displayLog} (non-regular)`;
  }
  return `log: ${displayLog} (${stats.size} bytes)`;
}
async function handleStatus(params) {
  const { json, ipcPath, homedir, queryDaemonStatus } = params;
  const safeIpcPath = sanitizeText(ipcPath, homedir);
  let result;
  try {
    result = await queryDaemonStatus(ipcPath);
  } catch {
    result = { kind: "stopped" };
  }
  if (result.kind === "legacy") {
    if (json) {
      return {
        exitCode: 1,
        output: JSON.stringify(
          {
            running: true,
            legacy: true,
            ipcPath: safeIpcPath,
            message: LEGACY_DAEMON_MESSAGE
          },
          null,
          2
        )
      };
    }
    return {
      exitCode: 1,
      output: [
        "Status: RUNNING (legacy pre-v1.6.0 daemon)",
        `IPC: ${safeIpcPath}`,
        LEGACY_DAEMON_MESSAGE
      ].join("\n")
    };
  }
  if (result.kind === "stopped") {
    if (json) {
      return {
        exitCode: 1,
        output: JSON.stringify(
          {
            running: false,
            ipcPath: safeIpcPath,
            message: "Daemon is not running"
          },
          null,
          2
        )
      };
    }
    return {
      exitCode: 1,
      output: [
        "Status: STOPPED",
        `IPC: ${safeIpcPath}`,
        "Daemon is not running."
      ].join("\n")
    };
  }
  const snapshot = result.snapshot;
  const mode = snapshot.sidecarMode ? "sidecar" : "hook";
  const sanitizedSnapshot = {
    running: true,
    version: sanitizeText(String(snapshot.version ?? ""), homedir),
    pid: snapshot.pid,
    mode,
    sidecarMode: Boolean(snapshot.sidecarMode),
    uptimeSeconds: snapshot.uptimeSeconds,
    discordConnected: Boolean(snapshot.discordConnected),
    reconnectAttempt: snapshot.reconnectAttempt,
    status: sanitizeText(String(snapshot.status ?? ""), homedir),
    activeWorkspaces: snapshot.activeWorkspaces,
    activeSubagents: snapshot.activeSubagents,
    ...snapshot.activeWorkspaceName !== void 0 ? { activeWorkspaceName: sanitizeText(snapshot.activeWorkspaceName, homedir) } : {},
    effectivePrivacyProfile: sanitizeText(String(snapshot.effectivePrivacyProfile ?? ""), homedir),
    ...snapshot.currentDetails !== void 0 ? { currentDetails: sanitizeText(snapshot.currentDetails, homedir) } : {},
    ...snapshot.currentState !== void 0 ? { currentState: sanitizeText(snapshot.currentState, homedir) } : {},
    ipcPath: sanitizeText(String(snapshot.ipcPath || ipcPath), homedir),
    logEnabled: Boolean(snapshot.logEnabled),
    webhookConfigured: Boolean(snapshot.webhookConfigured),
    ...typeof snapshot.connectedPipe === "string" && snapshot.connectedPipe.length > 0 ? { connectedPipe: sanitizeText(snapshot.connectedPipe, homedir) } : {},
    ...typeof snapshot.webUiEnabled === "boolean" ? { webUiEnabled: snapshot.webUiEnabled } : {}
  };
  if (json) {
    return {
      exitCode: 0,
      output: JSON.stringify(sanitizedSnapshot, null, 2)
    };
  }
  const discordLabel = sanitizedSnapshot.discordConnected ? "connected" : sanitizedSnapshot.reconnectAttempt > 0 ? `disconnected (reconnect attempt ${sanitizedSnapshot.reconnectAttempt})` : "disconnected";
  const lines = [
    "Status: RUNNING",
    `Version: ${sanitizedSnapshot.version}`,
    `PID: ${sanitizedSnapshot.pid}`,
    `Mode: ${sanitizedSnapshot.mode}`,
    `Uptime: ${formatUptime(sanitizedSnapshot.uptimeSeconds)}`,
    `Discord: ${discordLabel}`
  ];
  if (sanitizedSnapshot.connectedPipe !== void 0) {
    lines.push(`Connected Pipe: ${sanitizedSnapshot.connectedPipe}`);
  }
  lines.push(`Presence: ${sanitizedSnapshot.status}`);
  if (sanitizedSnapshot.activeWorkspaceName !== void 0) {
    lines.push(`Workspace: ${sanitizedSnapshot.activeWorkspaceName}`);
  }
  if (sanitizedSnapshot.currentDetails !== void 0) {
    lines.push(`Details: ${sanitizedSnapshot.currentDetails}`);
  }
  if (sanitizedSnapshot.currentState !== void 0) {
    lines.push(`State: ${sanitizedSnapshot.currentState}`);
  }
  lines.push(
    `Workspaces: ${sanitizedSnapshot.activeWorkspaces}`,
    `Subagents: ${sanitizedSnapshot.activeSubagents}`,
    `Privacy: ${sanitizedSnapshot.effectivePrivacyProfile}`,
    `Logging: ${sanitizedSnapshot.logEnabled ? "enabled" : "disabled"}`,
    `Webhook configured: ${sanitizedSnapshot.webhookConfigured ? "yes" : "no"}`,
    `IPC: ${sanitizedSnapshot.ipcPath}`
  );
  if (sanitizedSnapshot.webUiEnabled !== void 0) {
    lines.push(`Web UI: ${sanitizedSnapshot.webUiEnabled ? "enabled" : "disabled"}`);
  }
  return {
    exitCode: 0,
    output: lines.join("\n")
  };
}
async function handleDoctor(params) {
  const {
    json,
    env,
    cwd,
    homedir,
    nodeVersion,
    ipcPath,
    globalConfigPath,
    hostConfigPath,
    pidFile,
    logFile,
    probeDiscordIpc,
    queryDaemonStatus
  } = params;
  const checks = [];
  const major = parseNodeMajorVersion(nodeVersion);
  const displayNodeVersion = sanitizeText(nodeVersion, homedir);
  checks.push({
    id: "node",
    label: "Node.js Runtime",
    level: major !== null && major >= 20 ? "PASS" : "FAIL",
    message: major !== null && major >= 20 ? `Node.js ${displayNodeVersion} (>= 20.0.0 required)` : `Node.js ${displayNodeVersion} is unsupported (>= 20.0.0 required)`
  });
  let endpoints = [];
  try {
    endpoints = await probeDiscordIpc();
  } catch {
    endpoints = [];
  }
  const sanitizedEndpoints = endpoints.map((ep) => sanitizeText(ep, homedir));
  checks.push({
    id: "discord-ipc",
    label: "Discord IPC Endpoints",
    level: sanitizedEndpoints.length >= 1 ? "PASS" : "WARN",
    message: sanitizedEndpoints.length >= 1 ? `Found ${sanitizedEndpoints.length} active endpoint(s): ${sanitizedEndpoints.join(", ")}` : "No active discord-ipc-0..9 endpoints found. Start Discord (Stable, PTB, or Canary) to enable Rich Presence."
  });
  const displayGlobalPath = sanitizeText(globalConfigPath, homedir);
  const globalStrict = loadConfigFileStrict(globalConfigPath);
  checks.push({
    id: "global-config",
    label: "Global Config",
    level: globalStrict.missing || globalStrict.ok ? "PASS" : "FAIL",
    message: globalStrict.missing ? `${displayGlobalPath} not present (using defaults)` : globalStrict.ok ? `${displayGlobalPath} is valid JSON` : `${displayGlobalPath} is malformed, empty, non-object, or unreadable`
  });
  const workspaceConfigPath = getWorkspaceConfigPath(cwd);
  const displayWorkspacePath = sanitizeText(workspaceConfigPath, homedir);
  const workspaceStrict = loadConfigFileStrict(workspaceConfigPath);
  checks.push({
    id: "workspace-config",
    label: "Workspace Config",
    level: workspaceStrict.missing || workspaceStrict.ok ? "PASS" : "FAIL",
    message: workspaceStrict.missing ? `${displayWorkspacePath} not present (optional)` : workspaceStrict.ok ? `${displayWorkspacePath} is valid JSON` : `${displayWorkspacePath} is malformed, empty, non-object, or unreadable`
  });
  const displayHostPath = sanitizeText(hostConfigPath, homedir);
  const hostEnabled = isPluginEnabledInHostConfig({ configPath: hostConfigPath });
  checks.push({
    id: "host-toggle",
    label: "Host Plugin Toggle",
    level: hostEnabled ? "PASS" : "WARN",
    message: hostEnabled ? `Plugin is enabled in ${displayHostPath} (or no explicit disable entry found)` : `Plugin is explicitly disabled in ${displayHostPath}`
  });
  const displayPid = sanitizeText(pidFile, homedir);
  const displayLog = sanitizeText(logFile, homedir);
  const safeIpcPath = sanitizeText(ipcPath, homedir);
  const pidSafety = inspectRuntimePathSafety(pidFile);
  const logSafety = inspectRuntimePathSafety(logFile);
  const safetyIssues = [];
  if (!pidSafety.safe) {
    safetyIssues.push(`PID file safety check failed: ${sanitizeText(pidSafety.error ?? displayPid, homedir)}`);
  }
  if (!logSafety.safe) {
    safetyIssues.push(`Log file safety check failed: ${sanitizeText(logSafety.error ?? displayLog, homedir)}`);
  }
  const pidDesc = pidSafety.safe ? describePidFile(pidFile, displayPid) : `pidFile: ${displayPid} (unsafe)`;
  const logDesc = logSafety.safe ? describeLogFile(logFile, displayLog) : `log: ${displayLog} (unsafe)`;
  let statusResult;
  try {
    statusResult = await queryDaemonStatus(ipcPath);
  } catch {
    statusResult = { kind: "stopped" };
  }
  let runtimeLevel;
  let runtimeMessage;
  if (safetyIssues.length > 0) {
    runtimeLevel = "FAIL";
    const daemonSummary = statusResult.kind === "running" ? `daemon running (PID ${statusResult.snapshot.pid})` : statusResult.kind === "legacy" ? `legacy pre-v1.6.0 daemon running (${safeIpcPath})` : `daemon stopped (${safeIpcPath})`;
    runtimeMessage = `${safetyIssues.join("; ")}; ${daemonSummary}; ${pidDesc}; ${logDesc}`;
  } else if (statusResult.kind === "running") {
    const snapshot = statusResult.snapshot;
    runtimeLevel = "PASS";
    const mode = snapshot.sidecarMode ? "sidecar" : "hook";
    const discordState = snapshot.discordConnected ? "connected" : "disconnected";
    runtimeMessage = `Daemon running (PID ${snapshot.pid}, mode=${mode}, discord=${discordState}); ${pidDesc}; ${logDesc}`;
  } else if (statusResult.kind === "legacy") {
    runtimeLevel = "WARN";
    runtimeMessage = `${LEGACY_DAEMON_MESSAGE} (ipc=${safeIpcPath}); ${pidDesc}; ${logDesc}`;
  } else {
    runtimeLevel = "WARN";
    runtimeMessage = `Daemon is not running (ipc=${safeIpcPath}); ${pidDesc}; ${logDesc}`;
  }
  checks.push({
    id: "daemon-runtime",
    label: "Daemon & Runtime Files",
    level: runtimeLevel,
    message: sanitizeText(runtimeMessage, homedir)
  });
  const loaded = loadDaemonConfig({ env, globalConfigPath });
  const rawWebhookUrl = loaded.config.webhookUrl;
  const webhookUrlStatus = typeof rawWebhookUrl === "string" && rawWebhookUrl.length > 0 ? validateDiscordWebhookUrl(rawWebhookUrl) ? "configured (redacted)" : "configured (invalid format, redacted)" : "not configured";
  const effectiveConfig = {
    clientId: sanitizeText(loaded.config.clientId, homedir),
    privacyProfile: loaded.config.privacyProfile,
    privacyMode: loaded.config.privacyMode,
    idleTimeoutSeconds: loaded.config.idleTimeoutSeconds,
    showRepoButton: loaded.config.showRepoButton,
    showBranchUrl: loaded.config.showBranchUrl,
    techStackIcons: loaded.config.techStackIcons,
    techStackIconSlot: loaded.config.techStackIconSlot,
    notifyMinSeconds: loaded.config.notifyMinSeconds,
    logEnabled: loaded.config.logEnabled,
    watchdogTimeoutSeconds: Math.round(loaded.watchdogMs / 1e3),
    subagentTtlSeconds: Math.round(loaded.subagentTtlMs / 1e3),
    ...loaded.config.customButtonLabel !== void 0 ? { customButtonLabel: sanitizeText(loaded.config.customButtonLabel, homedir) } : {},
    ...loaded.config.customButtonUrl !== void 0 ? { customButtonUrl: sanitizeText(loaded.config.customButtonUrl, homedir) } : {},
    webhookUrl: webhookUrlStatus
  };
  const failCount = checks.filter((c) => c.level === "FAIL").length;
  const warnCount = checks.filter((c) => c.level === "WARN").length;
  const passCount = checks.filter((c) => c.level === "PASS").length;
  const ok = failCount === 0;
  if (json) {
    return {
      exitCode: ok ? 0 : 1,
      output: JSON.stringify({ ok, checks, effectiveConfig }, null, 2)
    };
  }
  const lines = ["Antigravity Discord RPC Doctor", ""];
  for (const check of checks) {
    lines.push(`[${check.level}] ${check.label}: ${check.message}`);
  }
  lines.push("", "Effective Config (global + env):");
  for (const [key, value] of Object.entries(effectiveConfig)) {
    lines.push(`  ${key}: ${String(value)}`);
  }
  lines.push("", `Summary: ${passCount} PASS, ${warnCount} WARN, ${failCount} FAIL`);
  return {
    exitCode: ok ? 0 : 1,
    output: lines.join("\n")
  };
}
async function handleTestWebhook(params) {
  const { json, env, homedir, globalConfigPath, fetchImpl } = params;
  const loaded = loadDaemonConfig({ env, globalConfigPath });
  const rawWebhookUrl = loaded.config.webhookUrl;
  const displayGlobalPath = sanitizeText(globalConfigPath, homedir);
  if (!rawWebhookUrl) {
    const message2 = `No global webhookUrl configured. Set webhookUrl in ${displayGlobalPath} or AGY_DISCORD_WEBHOOK_URL.`;
    return {
      exitCode: 1,
      output: json ? JSON.stringify({ ok: false, reason: "not_configured", message: message2 }, null, 2) : `Webhook test failed: ${message2}`
    };
  }
  const validatedUrl = validateDiscordWebhookUrl(rawWebhookUrl);
  if (!validatedUrl) {
    const message2 = "Configured global webhookUrl is invalid. Expected an https://discord.com/api/webhooks/<id>/<token> URL.";
    return {
      exitCode: 1,
      output: json ? JSON.stringify({ ok: false, reason: "invalid_url", message: message2 }, null, 2) : `Webhook test failed: ${message2}`
    };
  }
  let delivery;
  try {
    delivery = await sendTestWebhook(validatedUrl, { fetchImpl });
  } catch {
    delivery = { ok: false, reason: "network_error" };
  }
  if (delivery.ok) {
    const statusPart = delivery.statusCode !== void 0 ? ` (HTTP ${delivery.statusCode})` : "";
    const message2 = `Test webhook delivered successfully${statusPart}.`;
    return {
      exitCode: 0,
      output: json ? JSON.stringify(
        {
          ok: true,
          ...delivery.statusCode !== void 0 ? { statusCode: delivery.statusCode } : {},
          message: message2
        },
        null,
        2
      ) : message2
    };
  }
  const reason = delivery.reason ?? "network_error";
  const statusSuffix = delivery.statusCode !== void 0 ? `, HTTP ${delivery.statusCode}` : "";
  const message = `Test webhook delivery failed (reason: ${reason}${statusSuffix}).`;
  return {
    exitCode: 1,
    output: json ? JSON.stringify(
      {
        ok: false,
        reason,
        ...delivery.statusCode !== void 0 ? { statusCode: delivery.statusCode } : {},
        message
      },
      null,
      2
    ) : message
  };
}
async function runCli(argv, options) {
  const hasCustomEnv = options?.env !== void 0;
  const env = options?.env ?? process.env;
  const homedir = options?.homedir ?? os5.homedir();
  const parsed = parseCliArgs(argv);
  if (parsed.error) {
    const message = sanitizeText(parsed.error, homedir);
    return {
      exitCode: 1,
      output: parsed.json ? JSON.stringify({ ok: false, error: message }, null, 2) : `Error: ${message}

${USAGE_TEXT}`
    };
  }
  if (parsed.command === "help") {
    return {
      exitCode: 0,
      output: USAGE_TEXT
    };
  }
  const cwd = parsed.cwd ?? options?.cwd ?? process.cwd();
  const ipcPath = resolveIpcPath(env, hasCustomEnv);
  const globalConfigPath = options?.globalConfigPath ?? getGlobalConfigPath(homedir);
  const hostConfigPath = options?.hostConfigPath ?? getHostConfigPath(homedir);
  const pidFile = options?.pidFile ?? resolveDefaultPidFilePath({ env, homedir });
  const logFile = options?.logFile ?? resolveDefaultLogFilePath({ env, homedir });
  const injectedQuery = options?.queryDaemonStatus;
  const queryDaemonStatus = injectedQuery ? async (targetPath) => {
    const snapshot = await injectedQuery(targetPath);
    return snapshot ? { kind: "running", snapshot } : { kind: "stopped" };
  } : defaultQueryDaemonStatusDetailed;
  const probeDiscordIpc = options?.probeDiscordIpc ?? (() => defaultProbeDiscordIpc(env));
  const nodeVersion = options?.nodeVersion ?? process.version;
  switch (parsed.command) {
    case "status":
      return handleStatus({
        json: parsed.json,
        ipcPath,
        homedir,
        queryDaemonStatus
      });
    case "doctor":
      return handleDoctor({
        json: parsed.json,
        env,
        cwd,
        homedir,
        nodeVersion,
        ipcPath,
        globalConfigPath,
        hostConfigPath,
        pidFile,
        logFile,
        probeDiscordIpc,
        queryDaemonStatus
      });
    case "test-webhook":
      return handleTestWebhook({
        json: parsed.json,
        env,
        homedir,
        globalConfigPath,
        fetchImpl: options?.fetchImpl
      });
  }
}
function isDirectExecution(argv1, moduleUrl) {
  if (!argv1) {
    return false;
  }
  try {
    const resolvedArgv = pathToFileURL(fs4.realpathSync(argv1)).href;
    const resolvedModule = pathToFileURL(fs4.realpathSync(fileURLToPath2(moduleUrl))).href;
    return resolvedArgv === resolvedModule;
  } catch {
    return false;
  }
}
if (isDirectExecution(process.argv[1], import.meta.url)) {
  runCli(process.argv.slice(2)).then((result) => {
    process.stdout.write(result.output + "\n");
    process.exitCode = result.exitCode;
  }).catch(() => {
    process.stderr.write("Unexpected CLI error.\n");
    process.exitCode = 1;
  });
}
export {
  isDirectExecution,
  runCli
};
