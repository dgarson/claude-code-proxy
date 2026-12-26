import { createHash, randomUUID } from "node:crypto";
import { existsSync, linkSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { snapshot } from "./snapshot.ts";

const reviewerNames = ["patch-glm", "patch-deepseek"] as const;
type Reviewer = typeof reviewerNames[number];
type Phase = "review" | "verify";
type PhaseRecord = { phase: Phase; round: 1 | 2; reviewers: Reviewer[]; brief: string };

function text(path: string) {
    const value = readFileSync(path, "utf8");
    if (value.trim() === "") throw new Error("A checkpoint brief or report cannot be empty");
    return value;
}

function writeOnce(path: string, value: string, idempotent = true) {
    const temporary = join(dirname(path), `.checkpoint-${randomUUID()}`);
    writeFileSync(temporary, value, { mode: 0o400, flag: "wx", flush: true });
    try {
        linkSync(temporary, path);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (!idempotent || readFileSync(path, "utf8") !== value) {
            throw new Error(`Checkpoint entry already exists: ${basename(path)}`);
        }
    } finally {
        unlinkSync(temporary);
    }
}

function reviewer(value: string): Reviewer {
    const name = reviewerNames.find(name => name === value);
    if (!name) throw new Error(`Unknown reviewer: ${value}`);
    return name;
}

export function checkpoint(command: string, patchPath: string, arguments_: string[], cwd = process.cwd()) {
    const patch = resolve(patchPath);
    if (basename(patch) !== "review.diff") throw new Error("Use the review.diff path from snapshot capture");
    const directory = dirname(patch);
    const identity = JSON.parse(readFileSync(join(directory, "snapshot.json"), "utf8")) as {
        root: string; head: string; base: string; paths: string[]; sha256: string; omittedUntracked: string[];
    };
    const hash = createHash("sha256").update(readFileSync(patch)).digest("hex");
    if (hash !== identity.sha256) throw new Error("Saved diff hash changed");
    const current = snapshot(identity.base, identity.paths, cwd);
    if (current.root !== identity.root || current.head !== identity.head || current.sha256 !== hash) {
        throw new Error("Worktree HEAD or scoped diff changed. Recapture and review it before continuing");
    }

    if (JSON.stringify(current.omittedUntracked) !== JSON.stringify(identity.omittedUntracked)) {
        throw new Error("Untracked file inventory changed. Check the intended scope and recapture before continuing");
    }

    const phasePath = join(directory, "phase.json");
    const repairPath = join(directory, "repair-authorization.md");
    if (command === "open") {
        const [phase, roundText, briefPath, ...roles] = arguments_;
        const round = Number(roundText);
        if ((phase !== "review" && phase !== "verify") || !briefPath || !roles.length ||
            (round !== 1 && round !== 2) || (phase === "review" && round !== 1)) {
            throw new Error("open requires review|verify ROUND(1|2) BRIEF_FILE REVIEWER ...");
        }
        const reviewers = roles.map(reviewer);
        if (new Set(reviewers).size !== reviewers.length) throw new Error("Duplicate reviewer");
        const record = { phase, round, reviewers, brief: text(briefPath) } satisfies PhaseRecord;
        writeOnce(phasePath, JSON.stringify(record));
    }

    const record = JSON.parse(readFileSync(phasePath, "utf8")) as PhaseRecord;
    const reportPath = (name: Reviewer) => join(directory, `${name}.report.md`);
    if (command === "record") {
        const [role, file] = arguments_;
        const name = reviewer(role);
        if (arguments_.length !== 2 || !record.reviewers.includes(name)) {
            throw new Error("record requires one selected reviewer and its completed report file");
        }
        writeOnce(reportPath(name), text(file));
    }

    const completed = record.reviewers.filter(name => existsSync(reportPath(name)));
    const pending = record.reviewers.filter(name => !completed.includes(name));
    if (command === "start-repair") {
        if (arguments_.length !== 1) throw new Error("start-repair requires the repair evidence file");
        if (pending.length) throw new Error("Wait for every selected reviewer before starting repair");
        if (record.round === 2) throw new Error("The additional repair round has already been used");
        writeOnce(repairPath, text(arguments_[0]), false);
    }
    return {
        ...identity,
        snapshot: patch,
        backgroundActive: existsSync(join(directory, "background.active.json")),
        phase: record.phase,
        round: record.round,
        repairEvidence: existsSync(repairPath) ? repairPath : null,
        brief: record.brief,
        reviewers: record.reviewers,
        completed: completed.map(name => ({ name, report: reportPath(name) })),
        pending,
    };
}

if (import.meta.main) {
    try {
        const [command, file, ...args] = process.argv.slice(2);
        if (!file || !["open", "record", "status", "start-repair"].includes(command) || (command === "status" && args.length)) {
            throw new Error("Usage: checkpoint.ts open|record|status|start-repair SNAPSHOT [ARGUMENTS]");
        }
        console.log(JSON.stringify(checkpoint(command, file, args)));
    } catch (error) {
        console.error(error instanceof Error ? error.message : "Unable to update review checkpoint");
        process.exitCode = 1;
    }
}
