import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { analyze, captureReviewSnapshot, parseReviewSnapshot } from "./baseline.js"
import { reviewChanges } from "./changes.js"
import { compare } from "./compare.js"

type Checkout = { directory: string; revision: string }
export type ReviewOptions = {
	cwd?: string
	base?: string | Checkout
	head?: string | Checkout
	baseSource?: string
}

const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", args, { cwd, encoding: "utf8" }).trim()

const revision = (cwd: string, ref: string) =>
	git(cwd, "rev-parse", "--verify", "--end-of-options", ref + "^{commit}")

const cache = (cwd: string, sha: string) =>
	path.resolve(cwd, git(cwd, "rev-parse", "--git-path", "preen/" + sha + ".json"))

const assertRoot = (cwd: string) => {
	if (git(cwd, "rev-parse", "--show-prefix")) throw new Error("run review from the Git root")
}

const assertClean = (cwd: string, sha: string) => {
	assertRoot(cwd)
	if (revision(cwd, "HEAD") !== sha || reviewChanges(cwd, sha).length) {
		throw new Error("review snapshot requires a clean checkout of " + sha + ", including untracked files")
	}
}

export const cleanSnapshot = async (cwd: string, ref = "HEAD") => {
	const sha = revision(cwd, ref)
	assertClean(cwd, sha)
	const snapshot = await captureReviewSnapshot(cwd, sha)
	assertClean(cwd, sha)
	return { file: cache(cwd, sha), snapshot }
}

const load = async (cwd: string, reference: string | Checkout) => {
	if (typeof reference !== "string") {
		return (await cleanSnapshot(path.resolve(cwd, reference.directory), reference.revision)).snapshot
	}
	const file = path.resolve(cwd, reference)
	const explicit = fs.existsSync(file) && fs.statSync(file).isFile()
	const sha = explicit ? undefined : revision(cwd, reference)
	const source = sha ? cache(cwd, sha) : file
	if (!fs.existsSync(source)) {
		throw new Error(`no review baseline for ${reference}; run preen review snapshot on that clean revision first`)
	}
	const snapshot = parseReviewSnapshot(fs.readFileSync(source, "utf8"))
	if (sha && snapshot.revision !== sha) throw new Error(`snapshot revision does not match ${sha}`)
	return snapshot
}

export const review = async (options: ReviewOptions = {}) => {
	const root = path.resolve(options.cwd ?? process.cwd())
	const cwd = typeof options.head === "object" ? path.resolve(root, options.head.directory) : root
	assertRoot(cwd)
	const base = options.base ?? (options.baseSource ? { directory: options.baseSource, revision: "HEAD" } : "HEAD")
	const original = await load(root, base)
	const current = options.head ? await load(root, options.head) : await captureReviewSnapshot(cwd, "working-tree")
	const changes = reviewChanges(cwd, original.revision, options.head ? current.revision : undefined)
	const directory = typeof base === "object" ? base.directory : options.baseSource
	let baseline = original
	if (current.policy && original.policy?.fingerprint !== current.policy.fingerprint && directory) {
		const source = path.resolve(root, directory)
		assertClean(source, original.revision)
		baseline = await analyze({ source, revision: original.revision, policy: current.policy, mode: "baseline" })
		assertClean(source, original.revision)
	}
	return compare({ original, baseline, current, changes })
}
