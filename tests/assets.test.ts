import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { TECH_STACK_ASSETS } from "../src/techstack.js";

const ASSETS_DIR = path.resolve("assets/discord-rpc");
const CORE_ASSETS = ["antigravity", "brain", "gear", "hourglass", "zzz"] as const;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe("Discord RPC Art Assets", () => {
    it("contains valid 512x512 PNGs for all 5 core and 24 tech stack asset keys without extras", () => {
        const expectedKeys = [...CORE_ASSETS, ...TECH_STACK_ASSETS.map((item) => item.assetKey)];
        assert.equal(expectedKeys.length, 29);

        const actualFiles = fs.readdirSync(ASSETS_DIR).filter((name) => name.endsWith(".png"));
        assert.equal(actualFiles.length, expectedKeys.length);

        for (const key of expectedKeys) {
            const fileName = `${key}.png`;
            assert.ok(actualFiles.includes(fileName), `Missing PNG asset for key "${key}"`);

            const buf = fs.readFileSync(path.join(ASSETS_DIR, fileName));
            assert.ok(buf.length > 1024, `Asset ${fileName} unexpectedly small (${buf.length} bytes)`);
            assert.ok(buf.subarray(0, 8).equals(PNG_SIGNATURE), `Asset ${fileName} has invalid PNG signature`);
            assert.equal(buf.toString("ascii", 12, 16), "IHDR", `Asset ${fileName} missing IHDR chunk`);
            assert.equal(buf.readUInt32BE(16), 512, `Asset ${fileName} width must be 512`);
            assert.equal(buf.readUInt32BE(20), 512, `Asset ${fileName} height must be 512`);
        }
    });
});
