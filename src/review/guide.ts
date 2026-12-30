import { createHash } from "node:crypto"
import type { ReviewReport } from "./compare.js"
import { label } from "./label.js"

const MAX_COMMENT_LENGTH = 60_000
const MAX_STARTING_FILES = 10
const MAX_LISTED = 10
const WIDELY_USED = 5

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`

const cell = (value: string) => value.replaceAll("|", "\\|")

const table = (header: string[], rows: string[][]) => [
	`| ${header.join(" | ")} |`,
	`|${header.map(() => "---").join("|")}|`,
	...rows.map(row => `| ${row.map(cell).join(" | ")} |`),
].join("\n")

const createLinks = (report: ReviewReport, pullRequestUrl?: string) => {
	if (pullRequestUrl === undefined) return label
	const match = /^(https:\/\/[^/\s()]+\/[\w.-]+\/[\w.-]+)\/pull\/\d+$/.exec(pullRequestUrl)
	if (!match) throw new Error(`invalid pull request URL: ${pullRequestUrl}`)
	const changed = new Set(report.files.map(file => file.path))
	return (file: string) => {
		const text = label(file)
		if (changed.has(file)) {
			const anchor = createHash("sha256").update(file).digest("hex")
			return `[${text}](${pullRequestUrl}/files#diff-${anchor})`
		}
		const encoded = file.split("/").map(encodeURIComponent).join("/")
		return `[${text}](${match[1]}/blob/${report.head}/${encoded})`
	}
}

const summarizeConsumers = (report: ReviewReport) => {
	const packages = new Map(report.files.map(file => [file.path, file.headSlice ?? file.baseSlice]))
	return report.impact.files.map(file => {
		const unchanged = file.direct.filter(importer => !importer.changed && !importer.test)
		const otherPackages = new Set(unchanged.map(importer => importer.slice)
			.filter(slice => slice !== packages.get(file.path)))
		const runtimeCount = unchanged.filter(importer => importer.kind === "runtime").length
		return { path: file.path, unchanged, runtimeCount, otherPackages }
	}).filter(file => file.unchanged.length >= WIDELY_USED || file.otherPackages.size > 0)
		.sort((left, right) => right.runtimeCount - left.runtimeCount || right.unchanged.length - left.unchanged.length)
}

const rankStartingFiles = (report: ReviewReport, consumers: ReturnType<typeof summarizeConsumers>) => {
	const reasons = new Map<string, { priority: number; reasons: Set<string> }>()
	const add = (file: string, priority: number, reason: string) => {
		const entry = reasons.get(file) ?? { priority, reasons: new Set<string>() }
		entry.priority = Math.min(entry.priority, priority)
		entry.reasons.add(reason)
		reasons.set(file, entry)
	}
	for (const row of report.dependencies.packages) {
		if (row.status !== "new" && row.status !== "new-runtime") continue
		const reason = row.status === "new"
			? `first dependency of ${label(row.from)} on ${label(row.to)}`
			: `first runtime dependency of ${label(row.from)} on ${label(row.to)}`
		for (const file of row.addedIn) add(file, 0, reason)
	}
	for (const { path, unchanged, runtimeCount, otherPackages } of consumers) {
		const typeOnly = unchanged.length - runtimeCount
		const scope = otherPackages.size ? `, in ${plural(otherPackages.size, "other package")}` : ""
		add(path, 1, `used by ${plural(unchanged.length, "file")} this PR does not change${scope}${typeOnly ? ` (${typeOnly} type-only)` : ""}`)
	}
	const consumerRank = new Map(consumers.map((file, index) => [file.path, index]))
	return [...reasons].map(([path, entry]) => ({ path, ...entry })).sort((left, right) =>
		left.priority - right.priority ||
		(consumerRank.get(left.path) ?? consumers.length) - (consumerRank.get(right.path) ?? consumers.length) ||
		left.path.localeCompare(right.path))
}

const packageStatus = { new: "new", "new-runtime": "now at runtime", removed: "removed" }

const describeRuleChanges = ({ coverage, diagnostics, policy, policyChanges }: ReviewReport) => {
	if (!policy.changed && !coverage.lostCoverage.length) return undefined
	const packages = policyChanges.length
		? ` for ${plural(policyChanges.length, "package")}: ${policyChanges.slice(0, MAX_LISTED).map(label).join(", ")}${policyChanges.length > MAX_LISTED ? ", ..." : ""}`
		: ""
	const loosened = [
		...(diagnostics.noLongerDetected.length ? [`${plural(diagnostics.noLongerDetected.length, "violation")} no longer reported`] : []),
		...(coverage.lostCoverage.length ? [`${plural(coverage.lostCoverage.length, "file")} no longer checked`] : []),
	]
	return `**Architecture rules changed**${packages}.${loosened.length ? ` Without a code fix: ${loosened.join(", ")}.` : ""}`
}

export const renderReviewGuide = (report: ReviewReport, options: { pullRequestUrl?: string } = {}): string => {
	const link = createLinks(report, options.pullRequestUrl)
	const consumers = summarizeConsumers(report)
	const starting = rankStartingFiles(report, consumers)
	const packages = report.dependencies.packages.flatMap(({ from, to, status }) =>
		status === "changed" ? [] : [`${label(from)} → ${label(to)} (${packageStatus[status]})`])
	const ruleChanges = describeRuleChanges(report)
	const sections: string[] = []

	if (starting.length) {
		const rows = starting.slice(0, MAX_STARTING_FILES).map(file => [link(file.path), [...file.reasons].join("; ")])
		const rest = starting.length - rows.length
		sections.push(`${table(["Start with", "Why"], rows)}${rest ? `\n\nand ${plural(rest, "more file")} in the full report` : ""}`)
	}
	if (packages.length) {
		const rest = packages.length - MAX_LISTED
		sections.push(`**Package dependencies:** ${packages.slice(0, MAX_LISTED).join(", ")}${rest > 0 ? `, and ${rest} more in the full report` : ""}`)
	}
	if (ruleChanges) sections.push(ruleChanges)
	if (!sections.length) {
		sections.push(report.coverage.analyzed
			? "No wider impact found in static imports."
			: "This PR changes no files that Preen analyzes.")
	}

	const footer = `<sub>Commit ${label(report.head.slice(0, 12))}. Based on static imports, not SQL or runtime behavior.</sub>`
	const blocks = ["### Review guide", ...sections]
	let length = [...blocks, footer].join("\n\n").length
	for (const file of consumers.slice(0, MAX_STARTING_FILES)) {
		const rest = file.unchanged.length - MAX_LISTED
		const importers = [
			...file.unchanged.slice(0, MAX_LISTED).map(importer => `- ${link(importer.path)}${importer.kind === "type" ? " (type-only)" : ""}`),
			...(rest > 0 ? [`- and ${rest} more in the full report`] : []),
		].join("\n")
		const block = `<details>\n<summary>Files that use <code>${escapeHtml(file.path)}</code> and are not in this PR (${file.unchanged.length})</summary>\n\n${importers}\n\n</details>`
		if (length + block.length + 2 > MAX_COMMENT_LENGTH) break
		blocks.push(block)
		length += block.length + 2
	}
	return [...blocks, footer].join("\n\n")
}

const escapeHtml = (value: string) =>
	label(value).slice(1, -1).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
