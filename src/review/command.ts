import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { captureReviewSnapshot, parseReviewSnapshot } from "./baseline.js"
import { reviewChanges } from "./changes.js"
import { compareReviews, renderReview, reviewFailed } from "./report.js"

type Options = {
	base?: string
	head?: string
	format?: string
	output?: string
	summary?: string
	failOn?: string
	json?: boolean
}

export const runReview = async (
	cwd: string,
	positional: string[],
	options: Options,
): Promise<number> => {
	const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()
	if (git("rev-parse", "--show-prefix")) throw new Error("run review from the Git root")
	const revision = (ref: string) => git("rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`)
	const cache = (sha: string) => path.resolve(cwd, git("rev-parse", "--git-path", `preen/${sha}.json`))
	const save = (file: string, value: string) => {
		const target = path.resolve(cwd, file)
		fs.mkdirSync(path.dirname(target), { recursive: true })
		fs.writeFileSync(target, `${value}\n`)
	}
	if (positional.length === 1 && positional[0] === "snapshot") {
		const sha = revision("HEAD")
		const assertClean = () => {
			if (revision("HEAD") !== sha || reviewChanges(cwd, sha).length) {
				throw new Error("review snapshot requires a clean checkout, including untracked files")
			}
		}
		assertClean()
		const snapshot = await captureReviewSnapshot(cwd, sha)
		assertClean()
		save(options.output ?? cache(sha), JSON.stringify(snapshot))
		return 0
	}
	if (positional.length) throw new Error("expected review [snapshot]")
	const format = options.json ? "json" : options.format ?? "markdown"
	if (!["json", "markdown", "text"].includes(format)) throw new Error(`unsupported review format: ${format}`)
	const load = (reference: string) => {
		const file = path.resolve(cwd, reference)
		const explicit = fs.existsSync(file) && fs.statSync(file).isFile()
		const sha = explicit ? undefined : revision(reference)
		const source = sha ? cache(sha) : file
		if (!fs.existsSync(source)) {
			throw new Error(`no review baseline for ${reference}; run preen review snapshot on that clean revision first`)
		}
		const snapshot = parseReviewSnapshot(fs.readFileSync(source, "utf8"))
		if (sha && snapshot.revision !== sha) throw new Error(`snapshot revision does not match ${sha}`)
		return snapshot
	}
	const base = load(options.base ?? "HEAD")
	const storedHead = options.head ? load(options.head) : undefined
	const changes = reviewChanges(cwd, base.revision, storedHead?.revision)
	const head = storedHead ?? await captureReviewSnapshot(cwd, "working-tree")
	const report = compareReviews(base, head, changes)
	const failed = reviewFailed(report, options.failOn)
	const summary = renderReview(report)
	const result = format === "json" ? JSON.stringify(report, null, 2) : summary
	if (options.summary) save(options.summary, summary)
	if (options.output) save(options.output, result)
	else process.stdout.write(`${result}\n`)
	return failed ? 1 : 0
}
