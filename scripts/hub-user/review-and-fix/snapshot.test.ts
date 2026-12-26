import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { selectReviewers, snapshot } from "./snapshot.ts";

function patch(file: string, lines: string[]) {
    return [`diff --git a/${file} b/${file}`, "--- a/old", "+++ b/new", ...lines.map(line => `+${line}`)].join("\n") + "\n";
}

test("selects reviewers by changed behavior and scope", () => {
    assert.deepEqual(selectReviewers(patch("docs/notes.md", ["describe transaction, order and Date.parse"])).reviewers, ["patch-glm"]);
    assert.deepEqual(selectReviewers(patch("src/clock.ts", ["return Date.parse(input);"])).reviewers, ["patch-deepseek"]);
    assert.deepEqual(selectReviewers(patch("src/reminders.ts", ["options.limit ?? 10", "Date.parse(dueAt)", "items.sort(compare)"])).reviewers, ["patch-glm", "patch-deepseek"]);
    assert.deepEqual(selectReviewers(patch("src/auth/check.ts", ["return allowed;"])).reviewers, ["patch-glm", "patch-deepseek"]);
});

test("captures the tracked union plus explicitly scoped new files without staging", () => {
    const root = mkdtempSync(join(tmpdir(), "review-and-fix-test-"));
    const run = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
    const write = (path: string, body: string) => writeFileSync(join(root, path), body + "\n");
    try {
        run("init", "-q");
        write("one.ts", "original");
        write("two.ts", "original");
        run("add", ".");
        run("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base");
        write("one.ts", "staged");
        run("add", "one.ts");
        write("two.ts", "unstaged");
        write("new file.ts", "untracked");
        const initial = snapshot("HEAD", [], root);
        assert.match(initial.patch, /\+staged/);
        assert.match(initial.patch, /\+unstaged/);
        assert.doesNotMatch(initial.patch, /\+untracked/);
        assert.deepEqual(initial.omittedUntracked, ["new file.ts"]);
        assert.match(snapshot("HEAD", ["new file.ts"], root).patch, /\+untracked/);
        assert.throws(() => snapshot("HEAD", ["../outside"], root), /inside/);
        assert.equal(snapshot(initial.base, [], root).sha256, initial.sha256);
        write("two.ts", "different");
        assert.notEqual(snapshot(initial.base, [], root).sha256, initial.sha256);
        assert.match(run("status", "--short"), /^M  one.ts\n M two.ts\n\?\? "new file.ts"/);
        run("restore", "--staged", "--worktree", "one.ts", "two.ts");
        const helper = new URL("./snapshot.ts", import.meta.url);
        const empty = JSON.parse(execFileSync(process.execPath, [helper.pathname, "capture", "HEAD"], {
            cwd: root, encoding: "utf8", env: { ...process.env, TMPDIR: root },
        }));
        assert.equal(empty.files, 0);
        assert.equal(readFileSync(empty.snapshot, "utf8"), "");
        assert.equal(empty.sha256, snapshot("HEAD", [], root).sha256);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
