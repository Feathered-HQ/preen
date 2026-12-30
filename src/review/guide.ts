import { createHash } from "node:crypto"
import type { ReviewReport } from "./compare.js"
import { label } from "./label.js"

const MAX_COMMENT_LENGTH = 60_000
const MAX_STARTING_FILES = 10
const MAX_PACKAGE_ROWS = 15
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
	if (pullRequestUrl === undefined) return (file: string, line?: number) => label(line ? `${file}:${line}` : file)
	const match = /^(https:\/\/[^/\s()]+\/[\w.-]+\/[\w.-]+)\/pull\/\d+$/.exec(pullRequestUrl)
	if (!match) throw new Error(`invalid pull request URL: ${pullRequestUrl}`)
	const changed = new Set(report.files.map(file => file.path))
	return (file: string, line?: number) => {
		const text = label(line ? `${file}:${line}` : file)
		if (changed.has(file)) {
			const anchor = createHash("sha256").update(file).digest("hex")
			return `[${text}](${pullRequestUrl}/files#diff-${anchor}${line ? `R${line}` : ""})`
		}
		const encoded = file.split("/").map(encodeURIComponent).join("/")
		return `[${text}](${match[1]}/blob/${report.head}/${encoded}${line ? `#L${line}` : ""})`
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
	const violations = new Map<string, number>()
	for (const item of report.diagnostics.regressions) {
		violations.set(item.filePath, (violations.get(item.filePath) ?? 0) + 1)
	}
	for (const [file, count] of violations) add(file, 0, `${count} new architecture ${count === 1 ? "violation" : "violations"}`)
	for (const cycle of report.dependencies.cycles.introduced) {
		const members = new Set(cycle)
		for (const edge of report.dependencies.added) {
			if (edge.kind === "runtime" && members.has(edge.from) && members.has(edge.to)) {
				add(edge.from, 0, "adds an import that is part of a runtime cycle")
			}
		}
	}
	for (const item of report.dependencies.unresolvedImports.introduced) add(item.from, 0, "has an import that does not resolve")
	for (const row of report.dependencies.packages) {
		if (row.status !== "new" && row.status !== "new-runtime") continue
		const reason = row.status === "new"
			? `first dependency of ${label(row.from)} on ${label(row.to)}`
			: `first runtime dependency of ${label(row.from)} on ${label(row.to)}`
		for (const file of row.addedIn) add(file, 1, reason)
	}
	for (const { path, unchanged, runtimeCount, otherPackages } of consumers) {
		const typeOnly = unchanged.length - runtimeCount
		const scope = otherPackages.size ? `, reaching ${plural(otherPackages.size, "other package")}` : ""
		add(path, 2, `used by ${plural(unchanged.length, "file")} this PR does not change${scope}${typeOnly ? ` (${typeOnly} type-only)` : ""}`)
	}
	const consumerRank = new Map(consumers.map((file, index) => [file.path, index]))
	return [...reasons].map(([path, entry]) => ({ path, ...entry })).sort((left, right) =>
		left.priority - right.priority ||
		(consumerRank.get(left.path) ?? consumers.length) - (consumerRank.get(right.path) ?? consumers.length) ||
		left.path.localeCompare(right.path))
}

const statusText = {
	new: "**New dependency**",
	"new-runtime": "**Now a runtime dependency**",
	removed: "Removed",
	changed: "Changed",
}

export const renderReviewGuide = (report: ReviewReport, options: { pullRequestUrl?: string } = {}): string => {
	const link = createLinks(report, options.pullRequestUrl)
	const { coverage, diagnostics, dependencies, policy } = report
	const list = <T>(items: readonly T[], render: (item: T) => string, limit = MAX_LISTED) => [
		...items.slice(0, limit).map(item => `- ${render(item)}`),
		...(items.length > limit ? [`- and ${items.length - limit} more in the full report`] : []),
	].join("\n")
	const details = (title: string, body: string) =>
		`<details>\n<summary>${title}</summary>\n\n${body}\n\n</details>`

	const consumers = summarizeConsumers(report)
	const starting = rankStartingFiles(report, consumers)
	const sections: string[] = []

	if (starting.length) {
		const rows = starting.slice(0, MAX_STARTING_FILES).map(file => [link(file.path), [...file.reasons].join("; ")])
		const rest = starting.length - rows.length
		sections.push(`#### Where to start\n\n${table(["File", "Why"], rows)}${rest ? `\n\nand ${plural(rest, "more file")} in the full report` : ""}`)
	}

	const concerns = [
		...diagnostics.regressions.map(item => `${link(item.filePath, item.range?.start.line || undefined)} ${label(item.message)}`),
		...dependencies.cycles.introduced.map(cycle =>
			`Runtime cycle across ${plural(cycle.length, "file")}: ${cycle.slice(0, 4).map(file => link(file)).join(", ")}${cycle.length > 4 ? ", ..." : ""}`),
		...dependencies.unresolvedImports.introduced.map(item => `${link(item.from)} imports ${label(item.specifier)}, which does not resolve`),
	]
	if (concerns.length) sections.push(`#### New problems\n\n${list(concerns, item => item)}`)

	if (dependencies.packages.length) {
		const rows = dependencies.packages.slice(0, MAX_PACKAGE_ROWS).map(row => {
			const files = [...new Set([...row.addedIn, ...row.removedIn])]
			const more = files.length > 3 ? `, and ${files.length - 3} more` : ""
			return [
				`${label(row.from)} → ${label(row.to)}`,
				statusText[row.status],
				`${row.runtime.before} → ${row.runtime.after}`,
				`${row.type.before} → ${row.type.after}`,
				files.slice(0, 3).map(file => link(file)).join(", ") + more,
			]
		})
		const rest = dependencies.packages.length - rows.length
		sections.push(`#### Dependencies between packages\n\n${table(["Packages", "Change", "Runtime imports", "Type imports", "Where"], rows)}${rest ? `\n\nand ${rest} more in the full report` : ""}`)
	}

	const policyNotes = [
		...(report.policyChanges.length ? [`Rules changed for ${plural(report.policyChanges.length, "package")}: ${report.policyChanges.slice(0, MAX_LISTED).map(label).join(", ")}${report.policyChanges.length > MAX_LISTED ? ", ..." : ""}`] : []),
		...(policy.analysisChanged ? [`The set of analyzed files changed: the base now covers ${coverage.baselineFiles} files instead of ${coverage.baseFiles}`] : []),
		...(policy.settingsChanged ? ["Enforcement settings changed; this review used the settings from the base branch"] : []),
		...(diagnostics.newlyDetected.length ? [`${plural(diagnostics.newlyDetected.length, "existing violation")} now reported by the new rules, not caused by code in this PR`] : []),
		...(diagnostics.noLongerDetected.length ? [`**${plural(diagnostics.noLongerDetected.length, "violation")} no longer reported** because the rules changed, not because the code was fixed`] : []),
		...(coverage.lostCoverage.length ? [`**${plural(coverage.lostCoverage.length, "file")} no longer analyzed**: ${coverage.lostCoverage.slice(0, 3).map(file => link(file)).join(", ")}${coverage.lostCoverage.length > 3 ? ", ..." : ""}`] : []),
	]
	if (policyNotes.length) sections.push(`#### Architecture rules\n\n${list(policyNotes, item => item)}`)

	const optional = [
		...consumers.slice(0, MAX_STARTING_FILES).map(file => details(
			`Files that use <code>${escapeHtml(file.path)}</code> and are not in this PR (${file.unchanged.length})`,
			list(file.unchanged, importer => `${link(importer.path)}${importer.kind === "type" ? " (type-only)" : ""}`),
		)),
		...(coverage.outsideGraph.length ? [details(
			`Changed files Preen did not analyze (${coverage.outsideGraph.length})`,
			list(coverage.outsideGraph, file => link(file), 30),
		)] : []),
	]

	const resolved = diagnostics.resolved.length ? `, ${plural(diagnostics.resolved.length, "violation")} fixed` : ""
	const headline = `${sections.length ? "" : "No architectural changes to review. "}${plural(report.files.length, "changed file")}, ${coverage.analyzed} analyzed${resolved}.`
	const footer = `<sub>Commit ${label(report.head.slice(0, 12))}. Static imports only: SQL, dynamic loading and runtime behavior are not checked.</sub>`
	const blocks = [`### Architecture review\n\n${headline}`, ...sections]
	let length = [...blocks, footer].join("\n\n").length
	for (const block of optional) {
		if (length + block.length + 2 > MAX_COMMENT_LENGTH) break
		blocks.push(block)
		length += block.length + 2
	}
	return [...blocks, footer].join("\n\n")
}

const escapeHtml = (value: string) =>
	label(value).slice(1, -1).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
