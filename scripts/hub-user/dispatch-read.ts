import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const isoTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const entityId = /^[a-z0-9_]+\.[a-z0-9_]+$/;
const usage = "Expected a nonnegative integer number of seconds";
const windowSchema = { type: "integer", minimum: 0 };

const tools = [
    {
        name: "ha_find",
        description: "Find matching Home Assistant entity IDs and names. Use only when you lack the exact entity ID.",
        inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
    },
    {
        name: "ha_state",
        description: "Read one exact Home Assistant entity and compute the age of its HA report timestamp. Supply max_age_seconds only when the caller has a freshness window.",
        inputSchema: {
            type: "object", properties: { entity_id: { type: "string" }, max_age_seconds: windowSchema },
            required: ["entity_id"], additionalProperties: false,
        },
    },
    {
        name: "timestamp_age",
        description: "Compute the age of an ISO 8601 source timestamp using this host's UTC clock. Optionally compare against the caller's freshness window.",
        inputSchema: {
            type: "object", properties: { timestamp: { type: "string" }, max_age_seconds: windowSchema },
            required: ["timestamp"], additionalProperties: false,
        },
    },
];

export function timestampAge(timestamp: unknown, maxAgeSeconds: unknown, now = Date.now()) {
    if (maxAgeSeconds !== undefined &&
        (typeof maxAgeSeconds !== "number" || !Number.isSafeInteger(maxAgeSeconds) || maxAgeSeconds < 0)) {
        throw new Error(usage);
    }
    const milliseconds = typeof timestamp === "string" && isoTimestamp.test(timestamp) ? Date.parse(timestamp) : NaN;
    const age = Number.isFinite(milliseconds) ? (now - milliseconds) / 1000 : null;
    let freshness = "no_window";
    if (age === null) freshness = "unknown_timestamp";
    else if (age < 0) freshness = "future_timestamp";
    else if (typeof maxAgeSeconds === "number") freshness = age <= maxAgeSeconds ? "within_window" : "outside_window";
    return {
        timestamp: age === null ? null : timestamp,
        checked_at: new Date(now).toISOString(),
        age_seconds: age,
        max_age_seconds: maxAgeSeconds ?? null,
        freshness,
    };
}

type HaState = {
    entity_id: string;
    state: string;
    last_reported?: string;
    last_updated?: string;
    attributes?: { friendly_name?: string; unit_of_measurement?: string };
};

export function createReader(origin: string, credentialPath: string) {
    const url = new URL(origin);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
        throw new Error("Home Assistant origin must be an HTTP or HTTPS origin");
    }

    return async function call(name: string, args: Record<string, unknown>) {
        if (name === "timestamp_age") return timestampAge(args.timestamp, args.max_age_seconds);
        if (name !== "ha_find" && name !== "ha_state") throw new Error("Unknown read-only tool");
        const id = args.entity_id;
        if (name === "ha_state" && (typeof id !== "string" || id.length > 200 || !entityId.test(id))) {
            throw new Error("An exact Home Assistant entity ID is required");
        }
        const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
        if (name === "ha_find" && (query.length < 3 || query.length > 100)) {
            throw new Error("Use a specific entity name of 3 to 100 characters");
        }
        const token = await readFile(credentialPath, "utf8").then(value => value.trim()).catch(() => {
            throw new Error("Home Assistant credential file is unavailable on this host");
        });
        if (!token || /\s/.test(token)) throw new Error("Home Assistant credential file is invalid");
        const path = name === "ha_state" ? `/api/states/${id}` : "/api/states";
        const result = await fetch(new URL(path, url), {
            method: "GET",
            headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
            redirect: "error",
            signal: AbortSignal.timeout(5000),
        }).catch(() => { throw new Error("Home Assistant state API could not be reached"); });
        if (!result.ok) throw new Error(`Home Assistant state API returned HTTP ${result.status}`);

        if (name === "ha_find") {
            const states = await result.json() as HaState[];
            const terms = query.replaceAll("_", " ").split(/\s+/);
            const matches = states
                .filter(state => entityId.test(state.entity_id))
                .map(state => ({ entity_id: state.entity_id, name: state.attributes?.friendly_name ?? null }))
                .filter(state => terms.every(term =>
                    `${state.name ?? ""} ${state.entity_id.replaceAll("_", " ")}`.toLowerCase().includes(term)));
            return { matches: matches.slice(0, 8), truncated: matches.length > 8 };
        }

        const state = await result.json() as HaState;
        if (state.entity_id !== id || typeof state.state !== "string") throw new Error("Home Assistant returned a different entity or invalid state");
        const source = state.last_reported != null ? "last_reported" : "last_updated";
        return {
            entity_id: state.entity_id,
            name: state.attributes?.friendly_name ?? null,
            state: state.state,
            unit: state.attributes?.unit_of_measurement ?? null,
            available: !["unknown", "unavailable"].includes(state.state),
            timestamp_source: state[source] == null ? null : source,
            ...timestampAge(state[source], args.max_age_seconds),
        };
    };
}

async function serve(origin: string, credentialPath: string) {
    const call = createReader(origin, credentialPath);
    for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
        let request;
        try { request = JSON.parse(line); } catch { continue; }
        if (!request || !Object.hasOwn(request, "id")) continue;
        const respond = (reply: object) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, ...reply }) + "\n");
        switch (request.method) {
            case "initialize":
                respond({ result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "dispatch-read", version: "1.0.0" } } });
                break;
            case "ping":
                respond({ result: {} });
                break;
            case "tools/list":
                respond({ result: { tools } });
                break;
            case "tools/call":
                try {
                    const value = await call(request.params?.name, request.params?.arguments ?? {});
                    respond({ result: { content: [{ type: "text", text: JSON.stringify(value) }] } });
                } catch (error) {
                    const text = error instanceof Error && !(error instanceof SyntaxError) ? error.message : "Invalid Home Assistant response";
                    respond({ result: { isError: true, content: [{ type: "text", text }] } });
                }
                break;
            default:
                respond({ error: { code: -32601, message: "Method not found" } });
        }
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    await serve(process.argv[2], process.argv[3]);
}
