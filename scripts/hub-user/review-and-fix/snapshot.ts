import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

function git(cwd: string, args: string[], exitCodes = [0]) {
    const result = spawnSync("git", ["--literal-pathspecs", ...args], {
        cwd, encoding: "utf8", maxBuffer: 12 * 1024 * 1024,
    });
    if (result.error) throw result.error;
    if (result.status === null || !exitCodes.includes(result.status)) {
        throw new Error(result.stderr.trim() || "Git could not read the requested scope");
    }
    return result.stdout;
}

const sensitivePath = /(?:^|\/)(?:migrations?|policies|auth|permissions|locking|deploy)(?:\/|[._-])|(?:schema|credentials?|secrets?)[._-]/i;
const sensitiveChange = /\b(?:migration|authorization|credential|permissions?|mutex|semaphore|deadlock|transaction|idempotenc\w*|lease|atomic|rollback|concurren\w*)\b/i;
const nonProduction = /(?:^|\/)(?:docs?|test|tests|fixtures|__tests__)(?:\/|$)|\.(?:md|mdx|rst|txt)$|[._-](?:test|spec)\.[^/]+$/i;
const concerns = [
    ["time and expiry", /\b(?:Date\.parse|Date\.now|timestamp|timezone|dateTime|deadline|expires?At|duration|snooz\w*|dueAt|now)\b/i],
    ["ordering and pagination", /\b(?:sort|sorted|localeCompare|ordering|cursor|paginate|pagination|tieBreak)\b/i],
    ["defaults and boundary values", /\b(?:limit|offset|threshold|boundary|defaultValue|minValue|maxValue)\b|\?\?/i],
    ["failure and fallback", /\b(?:retry|fallback|timeout|backoff|AbortSignal|catch|race)\b/i],
] as const;

export function selectReviewers(patch: string) {
    const parts = patch.split(/(?=^diff --git )/m).filter(part => part.startsWith("diff --git "));
    const meaningful = parts.filter(part => {
        const header = part.slice(0, part.indexOf("\n"));
        const match = header.match(/\sb\/(.+)$/);
        return !match || !nonProduction.test(match[1].replace(/"$/, ""));
    });
    const code = meaningful.map(part => part.split("\n")
        .filter(line => /^[+-][^+-]/.test(line)).join("\n")).join("\n");
    const codeLines = code ? code.split("\n").length : 0;
    const changedLines = patch.split("\n").filter(line => /^[+-][^+-]/.test(line)).length;
    const risks = concerns.filter(([, pattern]) => pattern.test(code)).map(([name]) => name);
    const reasons: string[] = [];
    if (meaningful.some(part => sensitivePath.test(part.slice(0, part.indexOf("\n")))) ||
        sensitiveChange.test(code)) reasons.push("boundary or state-consistency change");
    if (risks.length >= 2) reasons.push(`multiple behavioral concerns (${risks.join(", ")})`);
    if (meaningful.length >= 5 || codeLines >= 180) reasons.push("broad implementation diff");
    if (reasons.length) return { reviewers: ["patch-glm", "patch-deepseek"], reasons, files: parts.length, changedLines };
    if (risks.length || meaningful.length >= 3 || codeLines >= 70 || parts.length >= 8 || changedLines >= 250) {
        return { reviewers: ["patch-deepseek"], reasons: risks.length ? risks : ["multi-file or medium-sized review"], files: parts.length, changedLines };
    }
    return { reviewers: ["patch-glm"], reasons: ["small, bounded diff"], files: parts.length, changedLines };
}

export function snapshot(base: string, paths: string[], cwd = process.cwd()) {
    const root = git(cwd, ["rev-parse", "--show-toplevel"]).trim();
    const head = git(root, ["rev-parse", "--verify", "HEAD"]).trim();
    const baseCommit = git(root, ["rev-parse", "--verify", "--end-of-options", `${base}^{commit}`]).trim();
    const scope = paths.map(path => {
        const full = resolve(root, path);
        if (full === root) return ".";
        if (!full.startsWith(root + sep)) throw new Error("Review paths must be inside the checkout");
        return full.slice(root.length + 1);
    });
    const diffOptions = ["--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "--src-prefix=a/", "--dst-prefix=b/"];
    const tracked = git(root, ["diff", ...diffOptions, baseCommit, "--", ...scope]);
    const untracked = git(root, ["ls-files", "--others", "--exclude-standard", "-z", "--", ...scope]).split("\0").filter(Boolean);
    const extra = (scope.length > 0 ? untracked : []).map(path =>
        git(root, ["diff", ...diffOptions, "--no-index", "--", "/dev/null", path], [0, 1])).join("");
    const patch = tracked + extra;
    return {
        patch, root, head, base: baseCommit, paths: scope,
        omittedUntracked: scope.length ? [] : untracked,
        sha256: createHash("sha256").update(patch).digest("hex"),
        binary: /^Binary files .* differ$/m.test(patch),
        ...selectReviewers(patch),
    };
}

if (import.meta.main) {
    try {
        const [mode, base, separator, ...paths] = process.argv.slice(2);
        if (!["capture", "check"].includes(mode) || !base || (separator && separator !== "--")) {
            throw new Error("Usage: snapshot.ts capture|check BASE [-- PATH ...]");
        }
        const { patch, ...result } = snapshot(base, paths);
        let location = null;
        if (mode === "capture") {
            const directory = mkdtempSync(join(tmpdir(), "review-and-fix-"));
            location = join(directory, "review.diff");
            writeFileSync(location, patch, { mode: 0o400, flag: "wx" });
            writeFileSync(join(directory, "snapshot.json"), JSON.stringify(result), { mode: 0o400, flag: "wx" });
        }
        console.log(JSON.stringify({ ...result, snapshot: location }));
    } catch (error) {
        console.error(error instanceof Error ? error.message : "Unable to capture review diff");
        process.exitCode = 1;
    }
}
