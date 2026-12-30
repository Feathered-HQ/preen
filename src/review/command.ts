import fs from "node:fs"
import path from "node:path"
import { renderReviewGuide } from "./guide.js"
import { renderReview, reviewFailed } from "./report.js"
import { cleanSnapshot, review } from "./review.js"

type Options = {
	base?: string
	baseSource?: string
	head?: string
	format?: string
	output?: string
	summary?: string
	comment?: string
	pullRequestUrl?: string
	failOn?: string
	json?: boolean
}

export const runReview = async (
	cwd: string,
	positional: string[],
	options: Options,
): Promise<number> => {
	const save = (file: string, value: string) => {
		const target = path.resolve(cwd, file)
		fs.mkdirSync(path.dirname(target), { recursive: true })
		fs.writeFileSync(target, `${value}\n`)
	}
	if (positional.length === 1 && positional[0] === "snapshot") {
		const { snapshot, file } = await cleanSnapshot(cwd)
		save(options.output ?? file, JSON.stringify(snapshot))
		return 0
	}
	if (positional.length) throw new Error("expected review [snapshot]")
	const format = options.json ? "json" : options.format ?? "markdown"
	if (format !== "json" && format !== "markdown" && format !== "text") throw new Error("unsupported review format: " + format)
	const report = await review({ cwd, base: options.base, head: options.head, baseSource: options.baseSource })
	const failed = reviewFailed(report, options.failOn)
	const result = renderReview(report, { format })
	if (options.summary) save(options.summary, renderReview(report))
	if (options.comment) save(options.comment, renderReviewGuide(report, { pullRequestUrl: options.pullRequestUrl }))
	if (options.output) save(options.output, result)
	else process.stdout.write(result + "\n")
	return failed ? 1 : 0
}
