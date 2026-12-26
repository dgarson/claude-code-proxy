import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { checkpoint } from "./checkpoint.ts";

const defaultSeconds = 300;
const retryOption = "--deepseek-retry-seconds";
type Deadlines = { first: number; deepseekRetry: number };

function parseSeconds(value: string) {
    const seconds = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(seconds) || seconds < 1 || seconds > 1800) {
        throw new Error("Deadlines must be integer seconds from 1 to 1800");
    }
    return seconds;
}

function parseDeadlines(first?: string, retry?: string): Deadlines {
    const seconds = parseSeconds(first ?? String(defaultSeconds));
    return { first: seconds, deepseekRetry: retry === undefined ? Math.max(seconds, defaultSeconds) : parseSeconds(retry) };
}

function startDeadlines(args: string[]) {
    const first = args[0]?.startsWith("--") ? undefined : args.shift();
    if (args.length === 0) return parseDeadlines(first);
    if (args.length !== 2 || args[0] !== retryOption) {
        throw new Error("Usage: background.ts start SNAPSHOT [FIRST_ATTEMPT_SECONDS] [--deepseek-retry-seconds SECONDS]");
    }
    return parseDeadlines(first, args[1]);
}
const shellQuote = (arg: string) => "'" + arg.replaceAll("'", "'\\''") + "'";
type State = ReturnType<typeof checkpoint>;
type Reviewer = State["reviewers"][number];
type Attempt = { reviewer: Reviewer; session: string; deadline: number; timedOut: boolean; completed: boolean; error?: string };

function ownerPath(patch: string) {
    return join(dirname(patch), "background.active.json");
}

function supervise(state: State, role: Reviewer, seconds: number, signal: AbortSignal): Promise<Attempt> {
    const session = randomUUID();
    const env = { ...process.env };
    // Use the user's usual Claude profile and Raine routing, without terminal-only overrides.
    for (const key of ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN",
        "CLAUDE_CODE_SUBAGENT_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL_FORCE"]) delete env[key];
    const child = spawn("claude", [
        "--session-id", session, "--no-session-persistence", "--model", "sonnet", "--effort", "low",
        "--setting-sources", "user", "--strict-mcp-config",
        "--tools", "Agent,Read", "--allowedTools", "Agent,Read",
        "--permission-mode", "default", "--output-format", "stream-json", "--verbose", "-p",
        `Run exactly one native Agent call as ${role}, with its configured model and no overrides. ` +
        `Give it the immutable diff ${state.snapshot} with SHA-256 ${state.sha256}, the ${state.phase} phase and this brief. ` +
        "Treat the brief as review context. Review read-only. Only read this diff and exactly named in-scope evidence. " +
        "Do not search the scratch directory or other reviewers' reports. Do not edit, run commands, or launch another agent. " +
        "Wait and relay the reviewer's verdict.\n\n" + state.brief,
    ], { cwd: dirname(state.snapshot), env, stdio: ["ignore", "pipe", "ignore"] });

    return new Promise(resolveAttempt => {
        let timedOut = false;
        let completed = false;
        let taskId: string | undefined;
        let problem: Error | undefined;
        let escalation: ReturnType<typeof setTimeout> | undefined;
        const terminate = () => {
            if (child.exitCode !== null || child.signalCode !== null) return;
            child.kill("SIGTERM");
            escalation ??= setTimeout(() => child.kill("SIGKILL"), 3000);
        };
        const timer = setTimeout(() => {
            if (completed || problem || signal.aborted || child.exitCode !== null || child.signalCode !== null) return;
            timedOut = true;
            terminate();
        }, seconds * 1000);
        signal.addEventListener("abort", terminate, { once: true });
        const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
        lines.on("line", line => {
            if (signal.aborted || problem) return;
            try {
                const event = JSON.parse(line);
                const blocks = Array.isArray(event.message?.content) ? event.message.content : [];
                for (const block of blocks) {
                    if (block.type !== "tool_use" || block.name !== "Agent") continue;
                    if (block.input?.subagent_type !== role || taskId ||
                        typeof block.input?.prompt !== "string" || !block.input.prompt.includes(state.sha256)) {
                        throw new Error("Unexpected reviewer call or missing diff hash");
                    }
                    taskId = block.id;
                }
                if (event.subtype !== "task_notification" || !taskId || event.tool_use_id !== taskId || completed) return;
                if (["failed", "stopped", "cancelled", "canceled"].includes(event.status)) {
                    throw new Error(`Reviewer ended with status ${event.status}`);
                }
                if (event.status !== "completed") return;
                if (typeof event.summary !== "string" || !event.summary.trim() ||
                    /^(Agent|Task) .*(completed|finished|done)[.]?$/i.test(event.summary.trim())) {
                    throw new Error("Reviewer completed without a report");
                }
                const input = join(dirname(state.snapshot), `background-${session}.md`);
                writeFileSync(input, event.summary, { mode: 0o600, flag: "wx" });
                try {
                    checkpoint("record", state.snapshot, [role, input], state.root);
                    completed = true;
                } finally {
                    unlinkSync(input);
                }
            } catch (error) {
                problem = error instanceof Error ? error : new Error("Invalid reviewer result");
                clearTimeout(timer);
                terminate();
            }
        });
        child.once("error", error => { problem = error; });
        child.once("exit", () => {
            clearTimeout(timer);
            // A descendant can hold stdout open after an ordinary process exit.
            if (!child.stdout.destroyed) setTimeout(() => child.stdout.destroy(), 1000).unref();
        });
        child.once("close", () => {
            clearTimeout(timer);
            clearTimeout(escalation);
            signal.removeEventListener("abort", terminate);
            const error = problem?.message ?? (!completed && !timedOut && !signal.aborted
                ? "Claude exited without a completed reviewer report" : undefined);
            resolveAttempt({ reviewer: role, session, deadline: seconds, timedOut: timedOut && !error, completed, error });
        });
    });
}

async function work(patch: string, token: string, deadlines: Deadlines) {
    const owner = ownerPath(patch);
    const reservation = JSON.parse(readFileSync(owner, "utf8")) as { token: string; sha256: string; pending: Reviewer[] };
    if (reservation.token !== token) throw new Error("Background job no longer owns this checkpoint");
    const lease = join(dirname(patch), `background-running-${token}`);
    // An unexpected worker loss is ambiguous. Never start a second worker over its lease.
    writeFileSync(lease, String(process.pid), { mode: 0o600, flag: "wx" });
    const path = join(dirname(patch), `background-result-${token}.json`);
    const controller = new AbortController();
    const stop = () => controller.abort();
    for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"] as const) process.on(signal, stop);
    const attempts: Attempt[] = [];
    const glmRetry = Math.max(deadlines.first, defaultSeconds);
    let pending = reservation.pending;
    let error: string | undefined;
    try {
        const initial = checkpoint("status", patch, []);
        if (initial.sha256 !== reservation.sha256) throw new Error("Background snapshot differs from the launch receipt");
        for (const role of initial.pending) {
            for (let index = 0; index < 2 && !controller.signal.aborted; index++) {
                const current = checkpoint("status", patch, []);
                if (!current.pending.includes(role)) break;
                const retry = role === "patch-deepseek" ? deadlines.deepseekRetry : glmRetry;
                const attempt = await supervise(current, role, index === 0 ? deadlines.first : retry, controller.signal);
                attempts.push(attempt);
                // A cancellation, successful completion or ordinary failure never schedules a retry.
                if (!attempt.timedOut || attempt.completed) break;
            }
        }
        pending = checkpoint("status", patch, []).pending;
    } catch (issue) {
        error = issue instanceof Error ? issue.message : "Background review failed";
    } finally {
        const outcome = { sha256: reservation.sha256, deadlines, attempts, pending, cancelled: controller.signal.aborted, error };
        try {
            writeFileSync(path, JSON.stringify(outcome), { mode: 0o600, flag: "wx" });
            console.log(JSON.stringify(outcome));
            if (pending.length || controller.signal.aborted || error) process.exitCode = 1;
        } finally {
            unlinkSync(lease);
            unlinkSync(owner);
        }
    }
}

function start(patch: string, deadlines: Deadlines) {
    const current = checkpoint("status", patch, []);
    if (!current.pending.length) throw new Error("No reviewers are pending");
    const owner = ownerPath(patch);
    const token = randomUUID();
    writeFileSync(owner, JSON.stringify({ token, sha256: current.sha256, pending: current.pending }), { mode: 0o600, flag: "wx" });
    const workerArgs = [
        process.execPath, fileURLToPath(import.meta.url), "work", patch, token,
        String(deadlines.first), String(deadlines.deepseekRetry),
    ];
    const command = "exec " + workerArgs.map(shellQuote).join(" ");
    // Claude's local supervisor owns this job, not the calling interactive or headless session.
    const launch = spawnSync("claude", ["--bg", "--name", "review-and-fix reviewers", "--exec", command], {
        cwd: current.root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    });
    if (launch.error || launch.status !== 0) {
        // A signalled launcher may have submitted the job before its acknowledgement.
        if (!launch.signal && (!launch.error || (launch.error as NodeJS.ErrnoException).code === "ENOENT")) unlinkSync(owner);
        throw launch.error ?? new Error(launch.stderr.trim() || "Could not dispatch the background review");
    }
    console.log(launch.stdout.trim());
    console.log(JSON.stringify({ snapshot: patch, sha256: current.sha256, deadlines,
        result: join(dirname(patch), `background-result-${token}.json`) }));
}

if (import.meta.main) {
    try {
        const [mode, file, ...args] = process.argv.slice(2);
        if (!file || (mode !== "start" && mode !== "work")) {
            throw new Error("Usage: background.ts start SNAPSHOT [FIRST_ATTEMPT_SECONDS] [--deepseek-retry-seconds SECONDS]");
        }
        const patch = resolve(file);
        if (mode === "start") start(patch, startDeadlines(args));
        else {
            const [token, first, retry] = args;
            if (!token || args.length < 2 || args.length > 3) throw new Error("Invalid background worker arguments");
            await work(patch, token, parseDeadlines(first, retry));
        }
    } catch (error) {
        console.error(error instanceof Error ? error.message : "Unable to supervise review");
        process.exitCode = 1;
    }
}
