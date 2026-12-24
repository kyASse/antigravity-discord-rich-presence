"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const INSTALL_MANIFEST_FILENAME = "install-manifest.json";
const INSTALL_MANIFEST_SCHEMA_VERSION = 1;
const DEFAULT_PLUGIN_DIR_NAME = "antigravity-discord-presence";
const MANAGED_ROOT_FILES = Object.freeze([
    "plugin.json",
    "hooks.json",
    "package.json",
    "README.md"
]);
const MANAGED_SUBDIRS = Object.freeze(["bin", "sidecars", "skills", "assets"]);
const PROTECTED_USER_PATHS = Object.freeze([
    "config.json",
    "antigravity-discord-rpc.json",
    "daemon.pid",
    "daemon.log",
    "daemon.log.1",
    "install-manifest.json",
    ".user-data/"
]);
const DEFAULT_OBSOLETE_PATHS = Object.freeze([]);
const ATOMIC_RETRY_BACKOFFS_MS = Object.freeze([100, 250, 500]);

const REQUIRED_BUNDLES = Object.freeze([
    "bin/daemon.js",
    "bin/dispatch.js",
    "bin/cli.js"
]);
const TRANSIENT_RENAME_ERRORS = new Set(["EBUSY", "EPERM", "EACCES"]);
const SKIPPED_SOURCE_NAMES = new Set([".DS_Store", "Thumbs.db"]);

function isEnoent(err) {
    return Boolean(err && err.code === "ENOENT");
}

function sleepSync(ms) {
    if (!Number.isFinite(ms) || ms <= 0) {
        return;
    }
    const sab = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(sab), 0, 0, Math.floor(ms));
}

function stripBom(text) {
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function tryRealpathSync(targetPath) {
    try {
        return fs.realpathSync(targetPath);
    } catch {
        return targetPath;
    }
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
    if (explicitStopRoot !== undefined) {
        const resolvedStop = path.resolve(explicitStopRoot);
        const relFromResolved = relativeIfWithin(resolved, resolvedStop);
        if (relFromResolved !== null) {
            return { stopRoot: resolvedStop, checkTarget: resolved, rel: relFromResolved };
        }
        const realStop = tryRealpathSync(resolvedStop);
        const relFromReal = relativeIfWithin(resolved, realStop);
        if (relFromReal !== null) {
            return { stopRoot: realStop, checkTarget: resolved, rel: relFromReal };
        }
        throw new Error(`Path ${resolved} is outside stopRoot ${resolvedStop}`);
    }

    // Check tmpdir before homedir: on Windows os.tmpdir() lives inside os.homedir().
    for (const candidateRoot of [os.tmpdir(), os.homedir()]) {
        const resolvedBase = path.resolve(candidateRoot);
        const realBase = tryRealpathSync(resolvedBase);

        const relFromReal = relativeIfWithin(resolved, realBase);
        if (relFromReal !== null) {
            return { stopRoot: realBase, checkTarget: resolved, rel: relFromReal };
        }

        const relFromRaw = relativeIfWithin(resolved, resolvedBase);
        if (relFromRaw !== null) {
            // Map OS-managed aliases (e.g. macOS /var -> /private/var) onto realBase.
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

function isSafeManagedRelPath(relPath) {
    if (typeof relPath !== "string" || relPath.length === 0 || relPath.trim().length === 0) {
        return false;
    }
    if (relPath.includes("\0")) {
        return false;
    }
    if (/^[a-zA-Z]:/.test(relPath)) {
        return false;
    }
    if (relPath.startsWith("/") || relPath.startsWith("\\")) {
        return false;
    }
    if (path.posix.isAbsolute(relPath) || path.win32.isAbsolute(relPath)) {
        return false;
    }
    const normalized = relPath.replace(/\\/g, "/");
    if (normalized.startsWith("/") || normalized.endsWith("/")) {
        return false;
    }
    const segments = normalized.split("/");
    if (segments.length === 0) {
        return false;
    }
    for (const seg of segments) {
        if (seg === "" || seg === "." || seg === "..") {
            return false;
        }
    }
    if (path.isAbsolute(normalized)) {
        return false;
    }
    return true;
}

function normalizeForProtectedMatch(relPath) {
    let norm = relPath.replace(/\\/g, "/");
    norm = path.posix.normalize(norm);
    while (norm.startsWith("./")) {
        norm = norm.slice(2);
    }
    return norm.toLowerCase();
}

function isProtectedUserPath(relPath, protectedPaths = PROTECTED_USER_PATHS) {
    if (typeof relPath !== "string" || relPath.length === 0) {
        return false;
    }
    const candidate = normalizeForProtectedMatch(relPath);
    for (const rawRule of protectedPaths) {
        if (typeof rawRule !== "string" || rawRule.length === 0) {
            continue;
        }
        const rule = normalizeForProtectedMatch(rawRule);
        if (rule.endsWith("/")) {
            const prefix = rule.slice(0, -1);
            if (candidate === prefix || candidate.startsWith(rule)) {
                return true;
            }
        } else if (candidate === rule) {
            return true;
        }
    }
    return false;
}

function assertNoSymlinkPath(absPath, stopRoot) {
    const resolved = path.resolve(absPath);
    const { stopRoot: effectiveStop, checkTarget, rel } = resolveTrustedChainTarget(resolved, stopRoot);

    const segments = rel.length > 0 ? rel.split(path.sep).filter(Boolean) : [];
    let cur = effectiveStop;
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
    if (finalStats.isFile() && finalStats.nlink > 1) {
        throw new Error(`Refusing hardlinked file (nlink=${finalStats.nlink}) at ${checkTarget}`);
    }

    return checkTarget;
}

function assertRegularSourceFile(filePath, label) {
    let stats;
    try {
        stats = fs.lstatSync(filePath);
    } catch (err) {
        if (isEnoent(err)) {
            return null;
        }
        throw err;
    }
    if (stats.isSymbolicLink()) {
        throw new Error(`Refusing symbolic link in source ${label}: ${filePath}`);
    }
    if (!stats.isFile()) {
        throw new Error(`Expected regular file in source ${label}: ${filePath}`);
    }
    return stats;
}

function computeFileSha256(filePath) {
    const data = fs.readFileSync(filePath);
    return crypto.createHash("sha256").update(data).digest("hex");
}

function normalizeRelPath(relPath) {
    return relPath.replace(/\\/g, "/");
}

function isSkippedSourceName(name) {
    return (
        SKIPPED_SOURCE_NAMES.has(name) ||
        name.startsWith(".staging-") ||
        name.startsWith(".rollback-") ||
        name.endsWith(".tmp")
    );
}

function collectSourceFiles(sourceDir) {
    const resolvedSource = path.resolve(sourceDir);
    let sourceStats;
    try {
        sourceStats = fs.lstatSync(resolvedSource);
    } catch (err) {
        throw new Error(`Source directory does not exist: ${resolvedSource}`, { cause: err });
    }
    if (sourceStats.isSymbolicLink()) {
        throw new Error(`Refusing symbolic link for sourceDir: ${resolvedSource}`);
    }
    if (!sourceStats.isDirectory()) {
        throw new Error(`Source path is not a directory: ${resolvedSource}`);
    }

    for (const reqRel of REQUIRED_BUNDLES) {
        const reqAbs = path.join(resolvedSource, ...reqRel.split("/"));
        const stats = assertRegularSourceFile(reqAbs, reqRel);
        if (!stats) {
            throw new Error(`Missing built bundle ${reqRel}. Run npm run build first.`);
        }
    }

    const collected = new Map();

    const addFile = (relRaw, absPath) => {
        const relPath = normalizeRelPath(relRaw);
        if (!isSafeManagedRelPath(relPath)) {
            throw new Error(`Unsafe managed relative path: ${relPath}`);
        }
        if (isProtectedUserPath(relPath)) {
            return;
        }
        const stats = assertRegularSourceFile(absPath, relPath);
        if (!stats) {
            return;
        }
        collected.set(relPath, { relPath, srcPath: absPath, size: stats.size });
    };

    for (const rootFile of MANAGED_ROOT_FILES) {
        const absPath = path.join(resolvedSource, rootFile);
        addFile(rootFile, absPath);
    }

    const walkSubdir = (absDir, relPrefix) => {
        const dirStats = fs.lstatSync(absDir);
        if (dirStats.isSymbolicLink()) {
            throw new Error(`Refusing symbolic link in source directory: ${absDir}`);
        }
        if (!dirStats.isDirectory()) {
            return;
        }
        const entries = fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
            if (isSkippedSourceName(entry.name)) {
                continue;
            }
            const childAbs = path.join(absDir, entry.name);
            const childRel = `${relPrefix}/${entry.name}`;
            const childStats = fs.lstatSync(childAbs);
            if (childStats.isSymbolicLink()) {
                throw new Error(`Refusing symbolic link in source: ${childAbs}`);
            }
            if (childStats.isDirectory()) {
                walkSubdir(childAbs, childRel);
            } else if (childStats.isFile()) {
                addFile(childRel, childAbs);
            }
        }
    };

    for (const subdir of MANAGED_SUBDIRS) {
        const absSubdir = path.join(resolvedSource, subdir);
        try {
            const stats = fs.lstatSync(absSubdir);
            if (stats.isSymbolicLink()) {
                throw new Error(`Refusing symbolic link in source directory: ${absSubdir}`);
            }
            if (stats.isDirectory()) {
                walkSubdir(absSubdir, subdir);
            }
        } catch (err) {
            if (isEnoent(err)) {
                continue;
            }
            throw err;
        }
    }

    const sortedRelPaths = Array.from(collected.keys()).sort();
    return sortedRelPaths.map((relPath) => collected.get(relPath));
}

function readPluginVersion(sourceDir) {
    for (const manifestName of ["plugin.json", "package.json"]) {
        const filePath = path.join(sourceDir, manifestName);
        try {
            const raw = stripBom(fs.readFileSync(filePath, "utf8"));
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed.version === "string" && parsed.version.trim().length > 0) {
                return parsed.version.trim();
            }
        } catch {
            // Try next fallback file.
        }
    }
    return "0.0.0";
}

function readExistingManifest(targetDir) {
    const manifestPath = path.join(targetDir, INSTALL_MANIFEST_FILENAME);
    assertNoSymlinkPath(manifestPath, targetDir);
    let raw;
    try {
        raw = fs.readFileSync(manifestPath, "utf8");
    } catch (err) {
        if (isEnoent(err)) {
            return null;
        }
        throw err;
    }
    try {
        const parsed = JSON.parse(stripBom(raw));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return null;
        }
        return parsed;
    } catch {
        return null;
    }
}

function renameWithRetry(fromPath, toPath, retryBackoffsMs) {
    const backoffs = Array.isArray(retryBackoffsMs) ? retryBackoffsMs : ATOMIC_RETRY_BACKOFFS_MS;
    for (let attempt = 0; ; attempt++) {
        try {
            fs.renameSync(fromPath, toPath);
            return;
        } catch (err) {
            const code = err && err.code;
            if (code && TRANSIENT_RENAME_ERRORS.has(code) && attempt < backoffs.length) {
                sleepSync(backoffs[attempt]);
                continue;
            }
            throw err;
        }
    }
}

function ensureSafeParentDirs(destPath, targetRoot, createdDirs) {
    const rel = relativeIfWithin(path.dirname(destPath), targetRoot);
    if (rel === null) {
        throw new Error(`Destination path ${destPath} is outside targetDir ${targetRoot}`);
    }
    if (rel === "") {
        return;
    }
    const segments = rel.split(path.sep).filter(Boolean);
    let cur = targetRoot;
    for (const seg of segments) {
        cur = path.join(cur, seg);
        let stats;
        try {
            stats = fs.lstatSync(cur);
        } catch (err) {
            if (isEnoent(err)) {
                fs.mkdirSync(cur);
                if (createdDirs) {
                    createdDirs.add(cur);
                }
                continue;
            }
            throw err;
        }
        if (stats.isSymbolicLink()) {
            throw new Error(`Refusing symbolic link in path: ${cur}`);
        }
        if (!stats.isDirectory()) {
            throw new Error(`Expected directory at ${cur}`);
        }
    }
}

function writeManifestAtomic(manifestPath, targetRoot, payload, retryBackoffsMs) {
    assertNoSymlinkPath(manifestPath, targetRoot);
    const randomHex = crypto.randomBytes(6).toString("hex");
    const tmpPath = path.join(targetRoot, `.${INSTALL_MANIFEST_FILENAME}.${process.pid}.${randomHex}.tmp`);
    const data = Buffer.from(JSON.stringify(payload, null, 2) + "\n", "utf8");
    let fd;
    try {
        fd = fs.openSync(tmpPath, "wx", 0o600);
        let offset = 0;
        while (offset < data.length) {
            offset += fs.writeSync(fd, data, offset, data.length - offset);
        }
        try {
            fs.fsyncSync(fd);
        } catch {
            // Best-effort fsync.
        }
        try {
            fs.chmodSync(tmpPath, 0o600);
        } catch {
            // Best-effort chmod on Windows/virtual filesystems.
        }
        fs.closeSync(fd);
        fd = undefined;

        assertNoSymlinkPath(manifestPath, targetRoot);
        renameWithRetry(tmpPath, manifestPath, retryBackoffsMs);
    } catch (err) {
        if (fd !== undefined) {
            try {
                fs.closeSync(fd);
            } catch {
                // Ignore close errors during cleanup.
            }
        }
        try {
            fs.unlinkSync(tmpPath);
        } catch {
            // Ignore unlink errors during cleanup.
        }
        throw err;
    }
}

function assertExistingTargetDirsSafe(targetDir) {
    let targetStats;
    try {
        targetStats = fs.lstatSync(targetDir);
    } catch (err) {
        if (isEnoent(err)) {
            return false;
        }
        throw err;
    }
    if (targetStats.isSymbolicLink()) {
        throw new Error(`Refusing symbolic link in path: ${targetDir}`);
    }
    if (!targetStats.isDirectory()) {
        throw new Error(`Target path is not a directory: ${targetDir}`);
    }
    for (const subdir of MANAGED_SUBDIRS) {
        const subAbs = path.join(targetDir, subdir);
        assertNoSymlinkPath(subAbs, targetDir);
    }
    return true;
}

function assertSafeCleanupTree(absPath, relPath, targetRoot, protectedPaths, newManagedSet) {
    const rel = normalizeRelPath(relPath);
    if (isProtectedUserPath(rel, protectedPaths)) {
        return;
    }
    if (newManagedSet && newManagedSet.has(rel)) {
        return;
    }
    assertNoSymlinkPath(absPath, targetRoot);
    let stats;
    try {
        stats = fs.lstatSync(absPath);
    } catch (err) {
        if (isEnoent(err)) {
            return;
        }
        throw err;
    }
    if (stats.isDirectory()) {
        const children = fs.readdirSync(absPath).sort();
        for (const child of children) {
            assertSafeCleanupTree(
                path.join(absPath, child),
                `${rel}/${child}`,
                targetRoot,
                protectedPaths,
                newManagedSet
            );
        }
    }
}

function removeSafeEntry(absPath, relPath, targetRoot, protectedPaths, newManagedSet, removedFiles, skippedProtected) {
    const rel = normalizeRelPath(relPath);
    if (isProtectedUserPath(rel, protectedPaths)) {
        if (!skippedProtected.includes(rel)) {
            skippedProtected.push(rel);
        }
        return;
    }
    if (newManagedSet && newManagedSet.has(rel)) {
        return;
    }
    assertNoSymlinkPath(absPath, targetRoot);
    let stats;
    try {
        stats = fs.lstatSync(absPath);
    } catch (err) {
        if (isEnoent(err)) {
            return;
        }
        throw err;
    }
    if (stats.isFile()) {
        fs.unlinkSync(absPath);
        removedFiles.push(rel);
        return;
    }
    if (stats.isDirectory()) {
        const children = fs.readdirSync(absPath).sort();
        for (const child of children) {
            removeSafeEntry(
                path.join(absPath, child),
                `${rel}/${child}`,
                targetRoot,
                protectedPaths,
                newManagedSet,
                removedFiles,
                skippedProtected
            );
        }
        try {
            if (fs.readdirSync(absPath).length === 0) {
                fs.rmdirSync(absPath);
            }
        } catch {
            // Leave non-empty or already removed directory.
        }
    }
}

function pruneEmptyDirTree(absDir, relDir, protectedPaths) {
    if (isProtectedUserPath(relDir, protectedPaths)) {
        return;
    }
    let stats;
    try {
        stats = fs.lstatSync(absDir);
    } catch (err) {
        if (isEnoent(err)) {
            return;
        }
        throw err;
    }
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
        return;
    }
    for (const child of fs.readdirSync(absDir)) {
        const childAbs = path.join(absDir, child);
        let childStats;
        try {
            childStats = fs.lstatSync(childAbs);
        } catch {
            continue;
        }
        if (!childStats.isSymbolicLink() && childStats.isDirectory()) {
            pruneEmptyDirTree(childAbs, `${relDir}/${child}`, protectedPaths);
        }
    }
    try {
        if (fs.readdirSync(absDir).length === 0) {
            fs.rmdirSync(absDir);
        }
    } catch {
        // Ignore non-empty or race errors.
    }
}

function pruneEmptyManagedSubdirs(targetRoot, protectedPaths) {
    for (const subdir of MANAGED_SUBDIRS) {
        pruneEmptyDirTree(path.join(targetRoot, subdir), subdir, protectedPaths);
    }
}

function removeTempDirSafe(dirPath) {
    try {
        const stats = fs.lstatSync(dirPath);
        if (stats.isSymbolicLink()) {
            return;
        }
        fs.rmSync(dirPath, { recursive: true, force: true });
    } catch {
        // Ignore missing/unremovable temp dirs during cleanup.
    }
}

function buildCleanupPlan(newManagedSet, obsoletePaths, previousManifest) {
    const skippedProtected = [];
    const seenSkipped = new Set();
    const cleanupRelPaths = [];
    const seenCleanup = new Set();

    const addSkipped = (rel) => {
        if (!seenSkipped.has(rel)) {
            seenSkipped.add(rel);
            skippedProtected.push(rel);
        }
    };

    const considerCandidate = (rawRel) => {
        if (typeof rawRel !== "string") {
            return;
        }
        let rel = normalizeRelPath(rawRel);
        if (rel.endsWith("/") && rel.length > 1) {
            rel = rel.replace(/\/+$/, "");
        }
        if (isProtectedUserPath(rel)) {
            addSkipped(rel);
            return;
        }
        if (!isSafeManagedRelPath(rel)) {
            return;
        }
        if (newManagedSet.has(rel) || seenCleanup.has(rel)) {
            return;
        }
        seenCleanup.add(rel);
        cleanupRelPaths.push(rel);
    };

    if (Array.isArray(obsoletePaths)) {
        for (const obsolete of obsoletePaths) {
            considerCandidate(obsolete);
        }
    }

    if (previousManifest && previousManifest.files && typeof previousManifest.files === "object") {
        for (const prevRel of Object.keys(previousManifest.files)) {
            if (!newManagedSet.has(normalizeRelPath(prevRel))) {
                considerCandidate(prevRel);
            }
        }
    }

    return { cleanupRelPaths, skippedProtected };
}

function executeAtomicInstall(options) {
    const {
        sourceDir,
        targetDir,
        dryRun = false,
        obsoletePaths = DEFAULT_OBSOLETE_PATHS,
        retryBackoffsMs = ATOMIC_RETRY_BACKOFFS_MS,
        beforeSwapHook,
        beforeManifestWriteHook
    } = options || {};

    if (!sourceDir || !targetDir) {
        throw new Error("Both sourceDir and targetDir are required.");
    }

    const resolvedSource = path.resolve(sourceDir);
    const resolvedTarget = path.resolve(targetDir);

    const sourceFiles = collectSourceFiles(resolvedSource);
    const pluginVersion = readPluginVersion(resolvedSource);
    const newManagedSet = new Set(sourceFiles.map((f) => f.relPath));

    assertNoSymlinkPath(resolvedTarget);
    const targetExisted = assertExistingTargetDirsSafe(resolvedTarget);

    // Pre-check every destination path inside targetDir before mutating anything.
    const entries = sourceFiles.map((item) => {
        const destPath = path.join(resolvedTarget, ...item.relPath.split("/"));
        let existed = false;
        if (targetExisted) {
            assertNoSymlinkPath(destPath, resolvedTarget);
            try {
                const destStats = fs.lstatSync(destPath);
                if (!destStats.isFile()) {
                    throw new Error(`Refusing non-regular file at destination: ${destPath}`);
                }
                existed = true;
            } catch (err) {
                if (!isEnoent(err)) {
                    throw err;
                }
            }
        }
        return {
            relPath: item.relPath,
            srcPath: item.srcPath,
            destPath,
            size: item.size,
            sha256: computeFileSha256(item.srcPath),
            existed,
            stagedPath: "",
            backupPath: ""
        };
    });

    const previousManifest = targetExisted ? readExistingManifest(resolvedTarget) : null;
    const { cleanupRelPaths, skippedProtected } = buildCleanupPlan(
        newManagedSet,
        obsoletePaths,
        previousManifest
    );

    if (targetExisted) {
        for (const rel of cleanupRelPaths) {
            assertSafeCleanupTree(
                path.join(resolvedTarget, ...rel.split("/")),
                rel,
                resolvedTarget,
                PROTECTED_USER_PATHS,
                newManagedSet
            );
        }
    }

    if (dryRun) {
        const filesSummary = entries.map((e) => ({
            relPath: e.relPath,
            size: e.size,
            sha256: e.sha256,
            action: e.existed ? "replace" : "create"
        }));
        return {
            dryRun: true,
            sourceDir: resolvedSource,
            targetDir: resolvedTarget,
            pluginVersion,
            plannedCount: filesSummary.length,
            files: filesSummary,
            removedFiles: cleanupRelPaths,
            skippedProtected
        };
    }

    fs.mkdirSync(resolvedTarget, { recursive: true });
    assertNoSymlinkPath(resolvedTarget);
    assertExistingTargetDirsSafe(resolvedTarget);

    const runId = `${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
    const stagingDir = path.join(resolvedTarget, `.staging-${runId}`);
    const rollbackDir = path.join(resolvedTarget, `.rollback-${runId}`);
    const createdDirs = new Set();
    const swappedEntries = [];
    const removedFiles = [];

    try {
        // Phase 1: Stage & SHA-256 verify
        fs.mkdirSync(stagingDir, { recursive: false });
        for (const entry of entries) {
            const stagedPath = path.join(stagingDir, ...entry.relPath.split("/"));
            fs.mkdirSync(path.dirname(stagedPath), { recursive: true });
            fs.copyFileSync(entry.srcPath, stagedPath);
            const stagedSha = computeFileSha256(stagedPath);
            if (stagedSha !== entry.sha256) {
                throw new Error(`SHA-256 verification failed for staged file ${entry.relPath}`);
            }
            entry.stagedPath = stagedPath;
        }

        // Phase 2: Rollback snapshot
        fs.mkdirSync(rollbackDir, { recursive: false });
        for (const entry of entries) {
            assertNoSymlinkPath(entry.destPath, resolvedTarget);
            let destStats;
            try {
                destStats = fs.lstatSync(entry.destPath);
            } catch (err) {
                if (isEnoent(err)) {
                    entry.existed = false;
                    continue;
                }
                throw err;
            }
            if (!destStats.isFile()) {
                throw new Error(`Refusing non-regular file at destination: ${entry.destPath}`);
            }
            const backupPath = path.join(rollbackDir, ...entry.relPath.split("/"));
            fs.mkdirSync(path.dirname(backupPath), { recursive: true });
            fs.copyFileSync(entry.destPath, backupPath);
            entry.existed = true;
            entry.backupPath = backupPath;
        }

        // Phase 3: Atomic swap & manifest write with bounded retry backoff and full rollback on failure
        const manifestPath = path.join(resolvedTarget, INSTALL_MANIFEST_FILENAME);
        try {
            for (let index = 0; index < entries.length; index++) {
                const entry = entries[index];
                if (typeof beforeSwapHook === "function") {
                    beforeSwapHook(entry.relPath, index);
                }
                assertNoSymlinkPath(entry.destPath, resolvedTarget);
                ensureSafeParentDirs(entry.destPath, resolvedTarget, createdDirs);
                renameWithRetry(entry.stagedPath, entry.destPath, retryBackoffsMs);
                swappedEntries.push(entry);
            }

            const manifestFiles = {};
            for (const entry of entries) {
                manifestFiles[entry.relPath] = {
                    sha256: entry.sha256,
                    size: entry.size
                };
            }
            const manifestPayload = {
                schemaVersion: INSTALL_MANIFEST_SCHEMA_VERSION,
                pluginVersion,
                installedAt: new Date().toISOString(),
                protectedUserPaths: [...PROTECTED_USER_PATHS],
                files: manifestFiles
            };
            if (typeof beforeManifestWriteHook === "function") {
                beforeManifestWriteHook(manifestPath);
            }
            writeManifestAtomic(manifestPath, resolvedTarget, manifestPayload, retryBackoffsMs);
        } catch (swapErr) {
            const rollbackErrors = [];
            for (let i = swappedEntries.length - 1; i >= 0; i--) {
                const entry = swappedEntries[i];
                try {
                    if (entry.existed) {
                        ensureSafeParentDirs(entry.destPath, resolvedTarget, null);
                        try {
                            renameWithRetry(entry.backupPath, entry.destPath, retryBackoffsMs);
                        } catch {
                            assertNoSymlinkPath(entry.destPath, resolvedTarget);
                            fs.copyFileSync(entry.backupPath, entry.destPath);
                        }
                    } else {
                        fs.rmSync(entry.destPath, { force: true });
                    }
                } catch (rbErr) {
                    rollbackErrors.push(`${entry.relPath}: ${rbErr && rbErr.message ? rbErr.message : String(rbErr)}`);
                }
            }
            const sortedCreatedDirs = Array.from(createdDirs).sort((a, b) => b.length - a.length);
            for (const dir of sortedCreatedDirs) {
                try {
                    if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) {
                        fs.rmdirSync(dir);
                    }
                } catch {
                    // Best-effort cleanup of newly created empty dirs.
                }
            }
            if (rollbackErrors.length > 0) {
                throw new Error(
                    `${swapErr && swapErr.message ? swapErr.message : String(swapErr)} (rollback errors: ${rollbackErrors.join("; ")})`,
                    { cause: swapErr }
                );
            }
            throw swapErr;
        }

        // Phase 4: Safe obsolete cleanup and empty dir prune
        for (const rel of cleanupRelPaths) {
            const absPath = path.join(resolvedTarget, ...rel.split("/"));
            removeSafeEntry(absPath, rel, resolvedTarget, PROTECTED_USER_PATHS, newManagedSet, removedFiles, skippedProtected);
        }

        pruneEmptyManagedSubdirs(resolvedTarget, PROTECTED_USER_PATHS);

        const filesSummary = entries.map((e) => ({
            relPath: e.relPath,
            size: e.size,
            sha256: e.sha256,
            action: e.existed ? "replace" : "create"
        }));

        return {
            dryRun: false,
            sourceDir: resolvedSource,
            targetDir: resolvedTarget,
            pluginVersion,
            manifestPath,
            installedCount: filesSummary.length,
            files: filesSummary,
            removedFiles,
            skippedProtected
        };
    } finally {
        removeTempDirSafe(stagingDir);
        removeTempDirSafe(rollbackDir);
    }
}

function executeUninstall(options) {
    const { targetDir, dryRun = false } = options || {};
    if (!targetDir) {
        throw new Error("targetDir is required.");
    }

    const resolvedTarget = path.resolve(targetDir);
    assertNoSymlinkPath(resolvedTarget);
    const targetExists = assertExistingTargetDirsSafe(resolvedTarget);
    if (!targetExists) {
        return {
            dryRun: Boolean(dryRun),
            targetDir: resolvedTarget,
            removedFiles: [],
            skippedProtected: [],
            manifestRemoved: false
        };
    }

    const manifestPath = path.join(resolvedTarget, INSTALL_MANIFEST_FILENAME);
    assertNoSymlinkPath(manifestPath, resolvedTarget);
    const manifest = readExistingManifest(resolvedTarget);
    if (!manifest || !manifest.files || typeof manifest.files !== "object") {
        return {
            dryRun: Boolean(dryRun),
            targetDir: resolvedTarget,
            removedFiles: [],
            skippedProtected: [],
            manifestRemoved: false
        };
    }

    const protectedFloor = new Set(PROTECTED_USER_PATHS);
    if (Array.isArray(manifest.protectedUserPaths)) {
        for (const entry of manifest.protectedUserPaths) {
            if (typeof entry === "string" && entry.length > 0) {
                protectedFloor.add(entry);
            }
        }
    }
    const protectedList = Array.from(protectedFloor);

    const removedFiles = [];
    const skippedProtected = [];
    const filesToRemove = [];

    // Pre-check all safe non-protected manifest entries before deleting anything.
    for (const rawRel of Object.keys(manifest.files).sort()) {
        const rel = normalizeRelPath(rawRel);
        if (!isSafeManagedRelPath(rel)) {
            continue;
        }
        if (isProtectedUserPath(rel, protectedList)) {
            skippedProtected.push(rel);
            continue;
        }
        const absPath = path.join(resolvedTarget, ...rel.split("/"));
        assertNoSymlinkPath(absPath, resolvedTarget);
        let stats;
        try {
            stats = fs.lstatSync(absPath);
        } catch (err) {
            if (isEnoent(err)) {
                continue;
            }
            throw err;
        }
        if (stats.isFile()) {
            filesToRemove.push({ rel, absPath });
        }
    }

    for (const entry of filesToRemove) {
        if (!dryRun) {
            fs.unlinkSync(entry.absPath);
        }
        removedFiles.push(entry.rel);
    }

    if (!dryRun) {
        assertNoSymlinkPath(manifestPath, resolvedTarget);
        fs.unlinkSync(manifestPath);
        pruneEmptyManagedSubdirs(resolvedTarget, protectedList);
    }

    return {
        dryRun: Boolean(dryRun),
        targetDir: resolvedTarget,
        removedFiles,
        skippedProtected,
        manifestRemoved: !dryRun
    };
}

module.exports = {
    INSTALL_MANIFEST_FILENAME,
    INSTALL_MANIFEST_SCHEMA_VERSION,
    DEFAULT_PLUGIN_DIR_NAME,
    MANAGED_ROOT_FILES,
    MANAGED_SUBDIRS,
    PROTECTED_USER_PATHS,
    DEFAULT_OBSOLETE_PATHS,
    ATOMIC_RETRY_BACKOFFS_MS,
    isSafeManagedRelPath,
    isProtectedUserPath,
    assertNoSymlinkPath,
    computeFileSha256,
    executeAtomicInstall,
    executeUninstall
};
