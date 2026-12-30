import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"
import test from "node:test"
import { runReview } from "../src/review/command.js"
import { review } from "../src/review/review.js"
import { parseNameStatus, reviewChanges } from "../src/review/changes.js"

const createTempRepo = () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "preen-review-changes-"))
	const env = {
		...process.env,
		GIT_CONFIG_GLOBAL: path.join(root, ".gitconfig"),
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: "Test",
		GIT_AUTHOR_EMAIL: "test@example.com",
		GIT_COMMITTER_NAME: "Test",
		GIT_COMMITTER_EMAIL: "test@example.com",
	}
	const run = (args: string[]): string =>
		execFileSync("git", args, {
			cwd: root,
			encoding: "utf8",
			env,
			stdio: ["ignore", "pipe", "pipe"],
		}).trim()
	run(["init", "-q"])
	return {
		root,
		run,
		commit: (message: string): string => {
			run(["add", "-A"])
			run(["-c", "commit.gpgsign=false", "commit", "-qm", message])
			return run(["rev-parse", "HEAD"])
		},
		cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
	}
}

test("parseNameStatus parses NUL-delimited entries including renames and non-ascii paths", () => {
	const output = [
		"A",
		"added file.txt",
		"M",
		"src/café.ts",
		"D",
		"removed file.txt",
		"R100",
		"old name.ts",
		"new name.ts",
		"",
	].join("\0")
	assert.deepEqual(parseNameStatus(output), [
		{ path: "added file.txt", status: "added" },
		{ path: "src/café.ts", status: "modified" },
		{ path: "removed file.txt", status: "deleted" },
		{ path: "new name.ts", previousPath: "old name.ts", status: "renamed" },
	])
	assert.deepEqual(parseNameStatus(""), [])
	assert.throws(() => parseNameStatus("M\0"), /malformed/)
})

test("reviewChanges compares the exact base and head commits with renames and special paths", () => {
	const repo = createTempRepo()
	try {
		fs.mkdirSync(path.join(repo.root, "src"), { recursive: true })
		fs.writeFileSync(path.join(repo.root, "keep.txt"), "keep\n")
		fs.writeFileSync(path.join(repo.root, "modify me.txt"), "before\n")
		fs.writeFileSync(path.join(repo.root, "delete me.txt"), "delete\n")
		fs.writeFileSync(path.join(repo.root, "src", "rename source café.ts"), "rename content\n".repeat(10))
		const base = repo.commit("base")

		fs.writeFileSync(path.join(repo.root, "keep.txt"), "keep changed\n")
		fs.writeFileSync(path.join(repo.root, "modify me.txt"), "after\n")
		fs.rmSync(path.join(repo.root, "delete me.txt"))
		fs.renameSync(
			path.join(repo.root, "src", "rename source café.ts"),
			path.join(repo.root, "src", "rename target 日本.ts"),
		)
		fs.writeFileSync(path.join(repo.root, "added file.txt"), "added\n")
		const head = repo.commit("head")

		const changes = reviewChanges(repo.root, base, head)
		assert.deepEqual(changes, [
			{ path: "added file.txt", status: "added" },
			{ path: "delete me.txt", status: "deleted" },
			{ path: "keep.txt", status: "modified" },
			{ path: "modify me.txt", status: "modified" },
			{
				path: "src/rename target 日本.ts",
				previousPath: "src/rename source café.ts",
				status: "renamed",
			},
		])
		assert.deepEqual(reviewChanges(repo.root, base, head), changes)
	} finally {
		repo.cleanup()
	}
})

test("reviewChanges diffs the supplied commits directly without merge-base logic", () => {
	const repo = createTempRepo()
	try {
		fs.writeFileSync(path.join(repo.root, "root.txt"), "root\n")
		const rootCommit = repo.commit("root")
		repo.run(["checkout", "-q", "-b", "base-line"])
		fs.writeFileSync(path.join(repo.root, "base-only.txt"), "base\n")
		const base = repo.commit("base")
		repo.run(["checkout", "-q", "-b", "head-line", rootCommit])
		fs.writeFileSync(path.join(repo.root, "head-only.txt"), "head\n")
		const head = repo.commit("head")

		assert.deepEqual(reviewChanges(repo.root, base, head), [
			{ path: "base-only.txt", status: "deleted" },
			{ path: "head-only.txt", status: "added" },
		])
	} finally {
		repo.cleanup()
	}
})

test("reviewChanges without head includes staged, unstaged, deleted, and nonignored untracked files", () => {
	const repo = createTempRepo()
	try {
		fs.writeFileSync(path.join(repo.root, ".gitignore"), "ignored.log\n")
		fs.writeFileSync(path.join(repo.root, "staged.txt"), "before\n")
		fs.writeFileSync(path.join(repo.root, "unstaged.txt"), "before\n")
		fs.writeFileSync(path.join(repo.root, "removed.txt"), "before\n")
		fs.writeFileSync(path.join(repo.root, "unchanged.txt"), "same\n")
		const base = repo.commit("base")

		fs.writeFileSync(path.join(repo.root, "staged.txt"), "staged change\n")
		repo.run(["add", "staged.txt"])
		fs.writeFileSync(path.join(repo.root, "staged new.txt"), "staged new\n")
		repo.run(["add", "staged new.txt"])
		fs.writeFileSync(path.join(repo.root, "unstaged.txt"), "unstaged change\n")
		fs.rmSync(path.join(repo.root, "removed.txt"))
		fs.writeFileSync(path.join(repo.root, "untracked file café.txt"), "new\n")
		fs.writeFileSync(path.join(repo.root, "ignored.log"), "ignored\n")

		assert.deepEqual(reviewChanges(repo.root, base), [
			{ path: "removed.txt", status: "deleted" },
			{ path: "staged new.txt", status: "added" },
			{ path: "staged.txt", status: "modified" },
			{ path: "unstaged.txt", status: "modified" },
			{ path: "untracked file café.txt", status: "added" },
		])
	} finally {
		repo.cleanup()
	}
})

test("review identifies unchanged consumers, enforces new errors and rejects dirty baselines", async () => {
	const repo = createTempRepo()
	try {
		const write = (file: string, value: string) => fs.writeFileSync(path.join(repo.root, file), value)
		fs.mkdirSync(path.join(repo.root, "src"))
		write("preen.workspace.ts", 'export default { projects: ["preen.config.ts"] }')
		write("preen.config.ts", 'export default { bannedPatterns: ["src/blocked*.ts"] }')
		write("src/blockedOld.ts", "export const old = 1")
		write("src/data.ts", "export const data = 1")
		write("src/consumer.ts", 'import { data } from "./data"; export const result = data')
		const base = repo.commit("base")
		await runReview(repo.root, ["snapshot"], {})
		const checkout = { directory: repo.root, revision: base }
		const control = await review({ base: checkout, head: checkout })
		assert.equal(control.diagnostics.existingCount, 1)
		assert.equal(control.diagnostics.newlyDetected.length, 0)
		assert.equal(control.files.length, 0)
		write("src/data.ts", "export const data = 2")
		write("src/blockedNew.ts", "export const added = 1")
		write("notes.md", "outside graph")
		await assert.rejects(runReview(repo.root, ["snapshot"], {}), /clean checkout/)
		const output = ".git/report.json"
		const options = { output, json: true, summary: ".git/summary.md" }
		assert.equal(await runReview(repo.root, [], options), 0)
		const read = (file: string) => fs.readFileSync(path.join(repo.root, file), "utf8")
		const report = JSON.parse(read(output))
		assert.equal(report.base, base)
		assert.equal(report.head, "working-tree")
		assert.deepEqual(report.coverage.outsideGraph, ["notes.md"])
		assert.equal(report.diagnostics.existingCount, 1)
		assert.equal(report.diagnostics.introduced[0].filePath, "src/blockedNew.ts")
		assert.match(read(options.summary), /src\/consumer.ts/)
		write("preen.config.ts", 'export default { ignorePatterns: ["src/blocked*.ts"] }')
		await assert.rejects(runReview(repo.root, [], options), /--base-source/)
		await assert.rejects(runReview(repo.root, [], { ...options, baseSource: repo.root }), /clean checkout/)
		write("preen.config.ts", 'export default { bannedPatterns: ["src/blocked*.ts"] }')
		const head = repo.commit("change")
		await runReview(repo.root, ["snapshot"], { output: ".git/head-snapshot" })
		write("src/another.ts", "export const ignored = 1")
		const compare = { ...options, base, head: ".git/head-snapshot", failOn: "new-errors" }
		assert.equal(await runReview(repo.root, [], compare), 1)
		assert.deepEqual(JSON.parse(read(output)), { ...report, head })
		await assert.rejects(runReview(repo.root, [], { ...compare, failOn: "new-errors,typo" }), /unsupported review gate/)
	} finally {
		repo.cleanup()
	}
})

test("reviewChanges rejects revisions that are not full git SHAs", () => {
	const repo = createTempRepo()
	try {
		assert.throws(() => reviewChanges(repo.root, "HEAD"), /full git SHA/)
		assert.throws(() => reviewChanges(repo.root, "a".repeat(40), "--no-index"), /full git SHA/)
	} finally {
		repo.cleanup()
	}
})
