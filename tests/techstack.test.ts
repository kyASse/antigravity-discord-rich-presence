// tests/techstack.test.ts
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_CONFIG } from "../src/types";
import {
    TECH_STACK_ASSETS,
    extractToolFilePath,
    detectTechStackFromFilePath,
    detectWorkspaceTechStack,
    shouldUseTechStackIcons
} from "../src/techstack";

describe("Tech Stack Detector", () => {
    it("extracts tool file paths from Path, path, filePath, and file_path while ignoring blank or non-string values", () => {
        assert.equal(extractToolFilePath(undefined), undefined);
        assert.equal(extractToolFilePath({}), undefined);
        assert.equal(extractToolFilePath({ Path: "   " }), undefined);
        assert.equal(extractToolFilePath({ path: 123 }), undefined);
        assert.equal(extractToolFilePath({ filePath: null }), undefined);
        assert.equal(extractToolFilePath({ file_path: false }), undefined);

        assert.equal(extractToolFilePath({ Path: "  src/index.ts  " }), "src/index.ts");
        assert.equal(extractToolFilePath({ path: "src/app.py" }), "src/app.py");
        assert.equal(extractToolFilePath({ filePath: "cmd/main.go" }), "cmd/main.go");
        assert.equal(extractToolFilePath({ file_path: "Cargo.toml" }), "Cargo.toml");
        assert.equal(extractToolFilePath({ Path: "first.ts", path: "second.js" }), "first.ts");
    });

    it("enforces Discord RPC limits and uniqueness across all 24 curated TECH_STACK_ASSETS", () => {
        assert.equal(TECH_STACK_ASSETS.length, 24);
        const seenKeys = new Set<string>();

        for (const entry of TECH_STACK_ASSETS) {
            assert.match(entry.assetKey, /^[a-z0-9_]{2,32}$/);
            assert.ok(entry.label.length >= 2 && entry.label.length <= 128, `Invalid label length for ${entry.assetKey}`);
            assert.equal(seenKeys.has(entry.assetKey), false, `Duplicate assetKey: ${entry.assetKey}`);
            seenKeys.add(entry.assetKey);
        }
    });

    it("maps all 24 curated languages/ecosystems from file paths case-insensitively across Windows and Unix paths", () => {
        const cases: Array<[string, string, string]> = [
            // TypeScript
            ["src/index.ts", "typescript", "TypeScript"],
            ["C:\\repo\\App.TSX", "typescript", "TypeScript"],
            ["mod.mts", "typescript", "TypeScript"],
            ["mod.cts", "typescript", "TypeScript"],
            // JavaScript
            ["index.js", "javascript", "JavaScript"],
            ["App.jsx", "javascript", "JavaScript"],
            ["server.mjs", "javascript", "JavaScript"],
            ["config.cjs", "javascript", "JavaScript"],
            // Python
            ["/app/main.py", "python", "Python"],
            ["script.pyw", "python", "Python"],
            ["stubs.pyi", "python", "Python"],
            // Rust
            ["src/lib.rs", "rust", "Rust"],
            // Go
            ["main.go", "go", "Go"],
            // Java
            ["Main.java", "java", "Java"],
            // Kotlin
            ["App.kt", "kotlin", "Kotlin"],
            ["build.gradle.kts", "kotlin", "Kotlin"],
            // Dart
            ["lib/main.dart", "dart", "Dart"],
            // C#
            ["Program.cs", "csharp", "C#"],
            // C++
            ["main.cpp", "cpp", "C++"],
            ["util.cc", "cpp", "C++"],
            ["engine.cxx", "cpp", "C++"],
            ["header.hpp", "cpp", "C++"],
            ["header.hh", "cpp", "C++"],
            ["header.hxx", "cpp", "C++"],
            // C Language (2+ chars for Discord RPC minimum)
            ["kernel.c", "c_lang", "C Language"],
            ["include/defs.h", "c_lang", "C Language"],
            // Ruby
            ["app.rb", "ruby", "Ruby"],
            ["tasks.rake", "ruby", "Ruby"],
            // PHP
            ["index.php", "php", "PHP"],
            // Swift
            ["Package.swift", "swift", "Swift"],
            // HTML
            ["index.html", "html", "HTML"],
            ["page.htm", "html", "HTML"],
            // CSS
            ["styles.css", "css", "CSS"],
            ["theme.scss", "css", "CSS"],
            ["base.sass", "css", "CSS"],
            ["vars.less", "css", "CSS"],
            // Vue
            ["App.vue", "vue", "Vue"],
            // Svelte
            ["Widget.svelte", "svelte", "Svelte"],
            // JSON
            ["package.json", "json", "JSON"],
            ["tsconfig.jsonc", "json", "JSON"],
            ["data.json5", "json", "JSON"],
            // YAML
            [".github/workflows/ci.yml", "yaml", "YAML"],
            ["config.YAML", "yaml", "YAML"],
            // Markdown
            ["README.MD", "markdown", "Markdown"],
            ["docs/guide.mdx", "markdown", "Markdown"],
            // Shell
            ["scripts/deploy.sh", "shell", "Shell"],
            ["init.bash", "shell", "Shell"],
            ["env.zsh", "shell", "Shell"],
            ["C:\\scripts\\setup.ps1", "shell", "Shell"],
            ["helpers.psm1", "shell", "Shell"],
            ["build.bat", "shell", "Shell"],
            ["run.cmd", "shell", "Shell"],
            // SQL
            ["migrations/001.sql", "sql", "SQL"],
            // Docker
            ["Dockerfile", "docker", "Docker"],
            [".dockerfile", "docker", "Docker"],
            ["/srv/app/dockerfile", "docker", "Docker"],
            ["C:\\app\\Dockerfile.prod", "docker", "Docker"],
            ["app.dockerfile", "docker", "Docker"],
            ["docker-compose.yml", "docker", "Docker"],
            ["docker-compose.yaml", "docker", "Docker"],
            ["compose.yml", "docker", "Docker"],
            ["compose.yaml", "docker", "Docker"]
        ];

        for (const [filePath, expectedKey, expectedLabel] of cases) {
            const detected = detectTechStackFromFilePath(filePath);
            assert.deepEqual(
                detected,
                { assetKey: expectedKey, label: expectedLabel },
                `Failed for path: ${filePath}`
            );
        }

        assert.equal(detectTechStackFromFilePath(undefined), undefined);
        assert.equal(detectTechStackFromFilePath("   "), undefined);
        assert.equal(detectTechStackFromFilePath("README"), undefined);
        assert.equal(detectTechStackFromFilePath("archive.tar.gz"), undefined);
    });

    it("returns undefined for sensitive filenames", () => {
        const sensitivePaths = [
            ".env",
            "/repo/.env.local",
            "C:\\keys\\id_rsa",
            "certs/cert.pem",
            "config/secrets.json",
            "credentials.yaml"
        ];

        for (const filePath of sensitivePaths) {
            assert.equal(detectTechStackFromFilePath(filePath), undefined, `Expected undefined for ${filePath}`);
        }
    });

    it("detects workspace tech stack according to exact manifest priority and handles missing directories safely", () => {
        assert.equal(detectWorkspaceTechStack(undefined), undefined);
        assert.equal(detectWorkspaceTechStack("   "), undefined);
        assert.equal(detectWorkspaceTechStack(path.join(os.tmpdir(), "nonexistent-techstack-dir-12345")), undefined);

        const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "techstack-manifest-"));
        try {
            const emptyDir = path.join(tmpBase, "empty");
            fs.mkdirSync(emptyDir);
            assert.equal(detectWorkspaceTechStack(emptyDir), undefined);

            // Reverse priority order: verify each higher-priority manifest wins over lower ones
            const layeredDir = path.join(tmpBase, "layered");
            fs.mkdirSync(layeredDir);

            const writeManifest = (filename: string) => {
                fs.writeFileSync(path.join(layeredDir, filename), "");
            };

            writeManifest("docker-compose.yaml");
            assert.deepEqual(detectWorkspaceTechStack(layeredDir), { assetKey: "docker", label: "Docker" });

            writeManifest("package.json");
            assert.deepEqual(detectWorkspaceTechStack(layeredDir), { assetKey: "javascript", label: "JavaScript" });

            writeManifest("tsconfig.json");
            assert.deepEqual(detectWorkspaceTechStack(layeredDir), { assetKey: "typescript", label: "TypeScript" });

            writeManifest("CMakeLists.txt");
            assert.deepEqual(detectWorkspaceTechStack(layeredDir), { assetKey: "cpp", label: "C++" });

            writeManifest("composer.json");
            assert.deepEqual(detectWorkspaceTechStack(layeredDir), { assetKey: "php", label: "PHP" });

            writeManifest("Gemfile");
            assert.deepEqual(detectWorkspaceTechStack(layeredDir), { assetKey: "ruby", label: "Ruby" });

            writeManifest("Package.swift");
            assert.deepEqual(detectWorkspaceTechStack(layeredDir), { assetKey: "swift", label: "Swift" });

            writeManifest("build.gradle");
            assert.deepEqual(detectWorkspaceTechStack(layeredDir), { assetKey: "java", label: "Java" });

            writeManifest("pom.xml");
            assert.deepEqual(detectWorkspaceTechStack(layeredDir), { assetKey: "java", label: "Java" });

            writeManifest("build.gradle.kts");
            assert.deepEqual(detectWorkspaceTechStack(layeredDir), { assetKey: "kotlin", label: "Kotlin" });

            writeManifest("pubspec.yaml");
            assert.deepEqual(detectWorkspaceTechStack(layeredDir), { assetKey: "dart", label: "Dart" });

            writeManifest("setup.py");
            assert.deepEqual(detectWorkspaceTechStack(layeredDir), { assetKey: "python", label: "Python" });

            writeManifest("go.mod");
            assert.deepEqual(detectWorkspaceTechStack(layeredDir), { assetKey: "go", label: "Go" });

            writeManifest("Cargo.toml");
            assert.deepEqual(detectWorkspaceTechStack(layeredDir), { assetKey: "rust", label: "Rust" });

            // Check individual secondary manifests
            for (const [manifest, expected] of [
                ["pyproject.toml", { assetKey: "python", label: "Python" }],
                ["requirements.txt", { assetKey: "python", label: "Python" }],
                ["Pipfile", { assetKey: "python", label: "Python" }],
                ["Dockerfile", { assetKey: "docker", label: "Docker" }],
                ["docker-compose.yml", { assetKey: "docker", label: "Docker" }]
            ] as const) {
                const sub = path.join(tmpBase, `single-${manifest}`);
                fs.mkdirSync(sub);
                fs.writeFileSync(path.join(sub, manifest), "");
                assert.deepEqual(detectWorkspaceTechStack(sub), expected);
            }
        } finally {
            fs.rmSync(tmpBase, { recursive: true, force: true });
        }
    });

    it("gates tech stack icons by privacy profile, techStackIcons setting, and clientId", () => {
        const defaultClient = DEFAULT_CONFIG.clientId;
        const customClient = "999999999999999999";

        assert.equal(shouldUseTechStackIcons({ clientId: defaultClient, techStackIcons: "auto" }, "stealth"), false);
        assert.equal(shouldUseTechStackIcons({ clientId: defaultClient, techStackIcons: true }, "stealth"), false);

        assert.equal(shouldUseTechStackIcons({ clientId: defaultClient, techStackIcons: "auto" }, "balanced"), true);
        assert.equal(shouldUseTechStackIcons({ clientId: defaultClient, techStackIcons: "auto" }, "showcase"), true);
        assert.equal(shouldUseTechStackIcons({ clientId: defaultClient, techStackIcons: undefined }, "balanced"), true);

        assert.equal(shouldUseTechStackIcons({ clientId: customClient, techStackIcons: "auto" }, "balanced"), false);
        assert.equal(shouldUseTechStackIcons({ clientId: customClient, techStackIcons: "auto" }, "showcase"), false);

        assert.equal(shouldUseTechStackIcons({ clientId: customClient, techStackIcons: true }, "balanced"), true);
        assert.equal(shouldUseTechStackIcons({ clientId: customClient, techStackIcons: true }, "showcase"), true);

        assert.equal(shouldUseTechStackIcons({ clientId: defaultClient, techStackIcons: false }, "balanced"), false);
        assert.equal(shouldUseTechStackIcons({ clientId: defaultClient, techStackIcons: false }, "showcase"), false);
    });
});
