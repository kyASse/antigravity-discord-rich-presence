import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Resvg } from "@resvg/resvg-js";

const ROOT_DIR = path.resolve(import.meta.dirname, "..");
const OUTPUT_DIR = path.join(ROOT_DIR, "assets", "discord-rpc");

const ICON_SIZE = 512;
const DEVICON_BASE = "https://cdn.jsdelivr.net/gh/devicons/devicon@latest/icons";
const TABLER_BASE = "https://cdn.jsdelivr.net/npm/@tabler/icons@latest/icons/outline";

const TABLER_CORE_ICONS = [
    { key: "brain", file: "brain.svg", color: "#A78BFA" },
    { key: "gear", file: "settings.svg", color: "#38BDF8" },
    { key: "hourglass", file: "hourglass.svg", color: "#FBBF24" },
    { key: "zzz", file: "zzz.svg", color: "#94A3B8" }
];

const DEVICON_TECH_STACK_ICONS = [
    { key: "typescript", path: "typescript/typescript-original.svg" },
    { key: "javascript", path: "javascript/javascript-original.svg" },
    { key: "python", path: "python/python-original.svg" },
    { key: "rust", path: "rust/rust-original.svg", defaultFill: "#F46623" },
    { key: "go", path: "go/go-original.svg" },
    { key: "java", path: "java/java-original.svg" },
    { key: "kotlin", path: "kotlin/kotlin-original.svg" },
    { key: "dart", path: "dart/dart-original.svg" },
    { key: "csharp", path: "csharp/csharp-original.svg" },
    { key: "cpp", path: "cplusplus/cplusplus-original.svg" },
    { key: "c_lang", path: "c/c-original.svg" },
    { key: "ruby", path: "ruby/ruby-original.svg" },
    { key: "php", path: "php/php-original.svg" },
    { key: "swift", path: "swift/swift-original.svg" },
    { key: "html", path: "html5/html5-original.svg" },
    { key: "css", path: "css3/css3-original.svg" },
    { key: "vue", path: "vuejs/vuejs-original.svg" },
    { key: "svelte", path: "svelte/svelte-original.svg" },
    { key: "json", path: "json/json-original.svg" },
    { key: "yaml", path: "yaml/yaml-original.svg", defaultFill: "#F8FAFC" },
    {
        key: "markdown",
        path: "markdown/markdown-original.svg",
        defaultFill: "#E2E8F0",
        transformSvg: (svg) =>
            svg
                .replace(/fill\s*:\s*#000(?:000)?/gi, "fill:#E2E8F0")
                .replace(/fill\s*=\s*["']#000(?:000)?["']/gi, 'fill="#E2E8F0"')
    },
    {
        key: "shell",
        path: "bash/bash-original.svg",
        transformSvg: (svg) => svg.replace(/#293138/gi, "#334155")
    },
    { key: "sql", path: "azuresqldatabase/azuresqldatabase-original.svg" },
    { key: "docker", path: "docker/docker-original.svg" }
];

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function validatePng512(filePath) {
    const buf = fs.readFileSync(filePath);
    if (buf.length < 24) {
        throw new Error(`Invalid PNG (too short): ${filePath}`);
    }
    if (!buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
        throw new Error(`Invalid PNG signature: ${filePath}`);
    }
    if (buf.toString("ascii", 12, 16) !== "IHDR") {
        throw new Error(`Missing IHDR chunk: ${filePath}`);
    }
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width !== ICON_SIZE || height !== ICON_SIZE) {
        throw new Error(`Unexpected PNG dimensions ${width}x${height} in ${filePath} (expected ${ICON_SIZE}x${ICON_SIZE})`);
    }
}

function prepareInnerSvg(rawSvg, { boxSize, offset, defaultFill }) {
    const cleaned = rawSvg
        .replace(/<\?xml[\s\S]*?\?>/gi, "")
        .replace(/<!--[\s\S]*?-->/g, "")
        .trim();

    const openTagMatch = cleaned.match(/<svg\b([^>]*)>/i);
    if (!openTagMatch) {
        throw new Error("Could not find <svg> root tag in fetched icon");
    }

    let attrs = openTagMatch[1]
        .replace(/\s+(?:width|height|x|y|class)\s*=\s*(?:"[^"]*"|'[^']*')/gi, "")
        .replace(/^\s*(?:width|height|x|y|class)\s*=\s*(?:"[^"]*"|'[^']*')\s*/gi, "")
        .trim();

    if (!/\bxmlns\s*=/i.test(attrs)) {
        attrs = `xmlns="http://www.w3.org/2000/svg" ${attrs}`.trim();
    }
    if (defaultFill) {
        attrs = attrs.replace(/\s+fill\s*=\s*(?:"[^"]*"|'[^']*')/gi, "");
        attrs = `${attrs} fill="${defaultFill}"`.trim();
    }

    const replacementOpenTag = `<svg ${attrs} x="${offset}" y="${offset}" width="${boxSize}" height="${boxSize}">`;
    return cleaned.replace(openTagMatch[0], replacementOpenTag);
}

function wrapSvgInSquircle(rawSvg, { boxSize, defaultFill }) {
    const offset = Math.round((ICON_SIZE - boxSize) / 2);
    const inner = prepareInnerSvg(rawSvg, { boxSize, offset, defaultFill });
    const body = defaultFill ? `<g fill="${defaultFill}">${inner}</g>` : inner;

    return [
        `<svg xmlns="http://www.w3.org/2000/svg" width="${ICON_SIZE}" height="${ICON_SIZE}" viewBox="0 0 ${ICON_SIZE} ${ICON_SIZE}">`,
        `<rect x="20" y="20" width="472" height="472" rx="108" fill="#18191C" stroke="#2F323A" stroke-width="6"/>`,
        body,
        `</svg>`
    ].join("");
}

async function fetchText(url) {
    const res = await fetch(url);
    if (!res.ok) {
        throw new Error(`Failed to fetch ${url}: HTTP ${res.status} ${res.statusText}`);
    }
    return res.text();
}

function renderAndWritePng(filePath, svgMarkup) {
    const resvg = new Resvg(svgMarkup, {
        fitTo: { mode: "width", value: ICON_SIZE }
    });
    const pngBuffer = resvg.render().asPng();
    fs.writeFileSync(filePath, pngBuffer);
    validatePng512(filePath);
}

function writeAntigravityCoreAsset(destPath) {
    try {
        const pngBytes = execFileSync("git", ["show", "main:assets/antigravity-white-squircle.png"], {
            cwd: ROOT_DIR,
            maxBuffer: 5 * 1024 * 1024
        });
        fs.writeFileSync(destPath, pngBytes);
    } catch (err) {
        if (!fs.existsSync(destPath)) {
            throw new Error(`Failed to extract antigravity.png from git main branch: ${err.message}`);
        }
    }
    validatePng512(destPath);
}

async function main() {
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });

    writeAntigravityCoreAsset(path.join(OUTPUT_DIR, "antigravity.png"));

    const coreTasks = TABLER_CORE_ICONS.map(async ({ key, file, color }) => {
        const raw = await fetchText(`${TABLER_BASE}/${file}`);
        const tinted = raw.replace(/currentColor/gi, color);
        const wrapped = wrapSvgInSquircle(tinted, { boxSize: 296 });
        renderAndWritePng(path.join(OUTPUT_DIR, `${key}.png`), wrapped);
    });

    const techStackTasks = DEVICON_TECH_STACK_ICONS.map(async ({ key, path: svgPath, defaultFill, transformSvg }) => {
        let raw = await fetchText(`${DEVICON_BASE}/${svgPath}`);
        if (transformSvg) {
            raw = transformSvg(raw);
        }
        const wrapped = wrapSvgInSquircle(raw, { boxSize: 320, defaultFill });
        renderAndWritePng(path.join(OUTPUT_DIR, `${key}.png`), wrapped);
    });

    await Promise.all([...coreTasks, ...techStackTasks]);

    const totalCount = 1 + TABLER_CORE_ICONS.length + DEVICON_TECH_STACK_ICONS.length;
    console.log(`Generated and verified ${totalCount} Discord RPC PNG assets (512x512) in assets/discord-rpc`);
}

main().catch((err) => {
    console.error("Asset generation failed:", err);
    process.exit(1);
});
