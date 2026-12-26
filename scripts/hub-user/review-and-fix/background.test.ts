import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

test("the supervised deadline retries only the unfinished reviewer and retains the completed report", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "review-background-test-"));
    const work = join(scratch, "work");
    const bin = join(scratch, "bin");
    mkdirSync(work);
    mkdirSync(bin);
    const env = { ...process.env, TMPDIR: scratch, PATH: bin + ":" + process.env.PATH };
    const relative = (file: string) => fileURLToPath(new URL(file, import.meta.url));
    const run = (file: string, ...args: string[]) => execFileSync(process.execPath,
        [relative(file), ...args], { cwd: work, env, encoding: "utf8" });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: work, env });
    try {
        const tracked = join(work, "example.ts");
        git("init", "-q");
        writeFileSync(tracked, "export const limit = 1;\n");
        git("add", "example.ts");
        git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base");
        writeFileSync(tracked, "export const limit = 2;\n");
        const { snapshot, sha256 } = JSON.parse(run("./snapshot.ts", "capture", "HEAD", "--", "example.ts"));
        const brief = join(scratch, "brief.md");
        const report = join(scratch, "glm.md");
        writeFileSync(brief, "Fixture-only review.\n");
        writeFileSync(report, "GLM completed.\n");
        run("./checkpoint.ts", "open", snapshot, "review", "1", brief, "patch-glm", "patch-deepseek");
        run("./checkpoint.ts", "record", snapshot, "patch-glm", report);
        const directory = join(snapshot, "..");
        const fake = join(scratch, "fake-claude.mjs");
        const calls = join(scratch, "calls");
        writeFileSync(fake, `import fs from "node:fs";
const previous = fs.existsSync(${JSON.stringify(calls)});
const prompt = process.argv.at(-1);
if (!prompt.includes("patch-deepseek") || !prompt.includes(${JSON.stringify(sha256)})) process.exit(3);
fs.appendFileSync(${JSON.stringify(calls)}, "deepseek\\n");
if (!previous) await new Promise(resolve => setTimeout(resolve, 10000));
console.log(JSON.stringify({message:{content:[{type:"tool_use",name:"Agent",id:"task",input:{subagent_type:"patch-deepseek",prompt}}]}}));
console.log(JSON.stringify({subtype:"task_notification",status:"completed",tool_use_id:"task",summary:"DeepSeek completed."}));`);
        writeFileSync(join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`, { mode: 0o700 });
        const owner = join(directory, "background.active.json");
        writeFileSync(owner, JSON.stringify({ token: "fixture", sha256, pending: ["patch-deepseek"] }));
        const result = JSON.parse(run("./background.ts", "work", snapshot, "fixture", "1", "7"));
        assert.equal(result.sha256, sha256);
        assert.deepEqual(result.deadlines, { first: 1, deepseekRetry: 7 });
        assert.deepEqual(result.attempts.map((attempt: { deadline: number }) => attempt.deadline), [1, 7]);
        assert.throws(() => run("./background.ts", "start", snapshot, "--deepseek-retry-seconds", "1801"),
            /Deadlines must be integer seconds/);
        assert.throws(() => run("./background.ts", "start", snapshot, "--deepseek-retry-seconds"),
            /Usage:/);
        assert.deepEqual(result.pending, []);
        assert.deepEqual(result.attempts.map((item: { reviewer: string; timedOut: boolean; completed: boolean }) =>
            [item.reviewer, item.timedOut, item.completed]), [
            ["patch-deepseek", true, false], ["patch-deepseek", false, true],
        ]);
        assert.equal(readFileSync(calls, "utf8"), "deepseek\ndeepseek\n");
        assert.equal(readFileSync(join(directory, "patch-glm.report.md"), "utf8"), "GLM completed.\n");
        assert.equal(existsSync(owner), false);

        const second = JSON.parse(run("./snapshot.ts", "capture", "HEAD", "--", "example.ts"));
        run("./checkpoint.ts", "open", second.snapshot, "review", "1", brief, "patch-deepseek");
        const secondOwner = join(second.snapshot, "..", "background.active.json");
        writeFileSync(secondOwner, JSON.stringify({ token: "failed", sha256, pending: ["patch-deepseek"] }));
        writeFileSync(fake, `const prompt = process.argv.at(-1);
console.log(JSON.stringify({message:{content:[{type:"tool_use",name:"Agent",id:"task",input:{subagent_type:"patch-deepseek",prompt}}]}}));
console.log(JSON.stringify({subtype:"task_notification",status:"failed",tool_use_id:"task"}));
await new Promise(resolve => setTimeout(resolve, 10000));`);
        assert.throws(() => run("./background.ts", "work", second.snapshot, "failed", "1"), /Command failed/);
        const failure = JSON.parse(readFileSync(join(second.snapshot, "..", "background-result-failed.json"), "utf8"));
        assert.equal(failure.attempts.length, 1);
        assert.equal(failure.attempts[0].timedOut, false);
        assert.match(failure.attempts[0].error, /failed/);
        assert.deepEqual(failure.pending, ["patch-deepseek"]);

        const running = join(scratch, "reviewer-running");
        writeFileSync(fake, `import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(running)}, "");
await new Promise(resolve => setTimeout(resolve, 10000));`);
        writeFileSync(secondOwner, JSON.stringify({ token: "stopped", sha256, pending: ["patch-deepseek"] }));
        const worker = spawn(process.execPath, [relative("./background.ts"), "work", second.snapshot, "stopped", "8"],
            { cwd: work, env, stdio: "ignore" });
        const closed = new Promise(resolve => worker.once("close", resolve));
        for (let i = 0; i < 50 && !existsSync(running); i++) await delay(20);
        const started = existsSync(running);
        worker.kill("SIGTERM");
        await closed;
        assert.ok(started);
        const cancelled = JSON.parse(readFileSync(join(second.snapshot, "..", "background-result-stopped.json"), "utf8"));
        assert.equal(cancelled.cancelled, true);
        assert.equal(cancelled.attempts.length, 1);
        assert.equal(cancelled.attempts[0].timedOut, false);
        assert.deepEqual(cancelled.pending, ["patch-deepseek"]);
    } finally {
        rmSync(scratch, { recursive: true, force: true });
    }
});
