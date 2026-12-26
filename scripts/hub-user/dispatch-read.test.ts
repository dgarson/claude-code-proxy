import { equal, deepEqual, rejects } from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { createReader, timestampAge } from "./dispatch-read.ts";

test("uses full timestamps and never infers a freshness window", () => {
    const now = Date.parse("2026-12-25T20:40:00Z");
    const sameDay = "2026-12-25T14:39:00-06:00";
    equal(timestampAge(sameDay, undefined, now).age_seconds, 60);
    equal(timestampAge(sameDay, 60, now).freshness, "within_window");
    equal(timestampAge(sameDay, 59, now).freshness, "outside_window");
    equal(timestampAge(sameDay, undefined, now).freshness, "no_window");
    equal(timestampAge("2026-12-25", 60, now).freshness, "unknown_timestamp");
    equal(timestampAge("2026-12-25T20:41:00Z", 60, now).freshness, "future_timestamp");
    equal(timestampAge(null, 60, now).age_seconds, null);
});

test("reads selected state, avoids other fields, and refuses redirects and writes", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "dispatch-read-"));
    const tokenPath = join(scratch, "token");
    await writeFile(tokenPath, "synthetic", { mode: 0o600 });
    const calls: string[] = [];
    const sensor = {
        entity_id: "sensor.fixture_temperature", state: "19",
        last_reported: "2026-01-01T00:00:00Z",
        last_updated: "2026-01-01T01:00:00Z",
        attributes: { friendly_name: "Fixture temperature", unit_of_measurement: "°C", ignored: "private" },
    };
    const server = createServer((request, response) => {
        calls.push(`${request.method} ${request.url}`);
        equal(request.headers.authorization, "Bearer synthetic");
        if (request.url === "/api/states/sensor.redirect") {
            response.writeHead(307, { Location: "/never" }).end();
        } else if (request.url === "/api/states") {
            response.end(JSON.stringify([sensor, { entity_id: "sensor.unrelated", attributes: {} }]));
        } else {
            response.end(JSON.stringify(sensor));
        }
    });
    try {
        await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Missing fixture address");
        const read = createReader(`http://127.0.0.1:${address.port}`, tokenPath);
        const result = await read("ha_state", { entity_id: sensor.entity_id, max_age_seconds: 60 });
        equal(result.freshness, "outside_window");
        equal("timestamp_source" in result && result.timestamp_source, "last_reported");
        equal("attributes" in result, false);
        deepEqual(await read("ha_find", { query: "fixture temp" }), {
            matches: [{ entity_id: sensor.entity_id, name: "Fixture temperature" }], truncated: false,
        });
        await rejects(read("ha_state", { entity_id: "../../services" }));
        await rejects(read("ha_state", { entity_id: "sensor.redirect" }));
        await rejects(read("ha_write", { entity_id: sensor.entity_id }));
        deepEqual(calls, ["GET /api/states/sensor.fixture_temperature", "GET /api/states", "GET /api/states/sensor.redirect"]);
    } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
        await rm(scratch, { recursive: true, force: true });
    }
});
