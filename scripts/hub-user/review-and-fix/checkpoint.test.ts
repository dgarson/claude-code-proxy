import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

test("a fresh process resumes only unfinished reviewers on the same verified patch", () => {
    const scratch = mkdtempSync(join(tmpdir(), "review-checkpoint-test-"));
    const work = join(scratch, "work");
    mkdirSync(work);
    const tracked = join(work, "fixture.ts");
    const brief = join(scratch, "brief.md");
    const report = join(scratch, "report.md");
    const env = { ...process.env, TMPDIR: scratch };
    const git = (...args: string[]) => execFileSync("git", args, { cwd: work, env, encoding: "utf8" });
    const run = (file: string, ...args: string[]) => JSON.parse(execFileSync(
        process.execPath, [fileURLToPath(new URL(file, import.meta.url)), ...args],
        { cwd: work, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ));
    const checkpoint = (action: string, patch: string, ...args: string[]) =>
        run("./checkpoint.ts", action, patch, ...args);
    try {
        git("init", "-q");
        writeFileSync(tracked, "export const answer = 0;\n");
        git("add", "fixture.ts");
        git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base");
        const content = "export const answer = 42;\n";
        writeFileSync(tracked, content);
        writeFileSync(brief, "Fixture-only verification.\n");
        writeFileSync(report, "GLM completed: fixture verified.\n");
        // Keep the test's checkpoint scratch outside the captured worktree inventory.
        const original = run("./snapshot.ts", "capture", "HEAD");
        const patch = original.snapshot;
        assert.deepEqual(checkpoint("open", patch, "verify", "1", brief, "patch-glm", "patch-deepseek").pending,
            ["patch-glm", "patch-deepseek"]);
        assert.throws(() => checkpoint("start-repair", patch, report), /every selected reviewer/);
        checkpoint("record", patch, "patch-glm", report);
        const resumed = checkpoint("status", patch);
        assert.equal(resumed.phase, "verify");
        assert.equal(resumed.sha256, original.sha256);
        assert.equal(resumed.snapshot, patch);
        assert.equal(resumed.brief, "Fixture-only verification.\n");
        assert.deepEqual(resumed.pending, ["patch-deepseek"]);
        assert.equal(readFileSync(resumed.completed[0].report, "utf8"), "GLM completed: fixture verified.\n");
        assert.throws(() => checkpoint("open", patch, "review", "1", brief, "patch-glm"));
        writeFileSync(report, "Different GLM report\n");
        assert.throws(() => checkpoint("record", patch, "patch-glm", report));
        const untracked = join(work, "new-file.ts");
        writeFileSync(untracked, "export const extra = true;\n");
        assert.throws(() => checkpoint("status", patch), /inventory changed/);
        rmSync(untracked);
        writeFileSync(tracked, "export const answer = 43;\n");
        assert.throws(() => checkpoint("status", patch), /scoped diff changed/);
        writeFileSync(tracked, content);
        checkpoint("record", patch, "patch-deepseek", report);
        assert.deepEqual(checkpoint("status", patch).pending, []);
        assert.ok(checkpoint("start-repair", patch, report).repairEvidence);
        assert.throws(() => checkpoint("start-repair", patch, report), /already exists/);

        const final = run("./snapshot.ts", "capture", "HEAD");
        checkpoint("open", final.snapshot, "verify", "2", brief, "patch-glm");
        checkpoint("record", final.snapshot, "patch-glm", report);
        assert.throws(() => checkpoint("start-repair", final.snapshot, report), /already been used/);
        rmSync(patch);
        writeFileSync(patch, "different byte content");
        assert.throws(() => checkpoint("status", patch), /Saved diff hash changed/);
    } finally {
        rmSync(scratch, { recursive: true, force: true });
    }
});
