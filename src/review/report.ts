import type { ReviewReport } from "./compare.js"
import { reviewSettingsSchema, type ReviewSettings } from "../workspace/workspace-schema.js"

export { compareReviews, type ReviewReport } from "./compare.js"

const label = (value: string): string =>
	"`" + value.replace(/[\x00-\x1f\x7f`\u202a-\u202e\u2066-\u2069]/g, " ").slice(0, 220) + "`"

export const renderReview = (report: ReviewReport, options: {
	format?: "markdown" | "text" | "json"
	detail?: "summary" | "full"
} = {}): string => {
	if (options.format === "json") return JSON.stringify(report, null, 2)
	const limit = options.detail === "full" ? Infinity : 5
	const { coverage, diagnostics } = report
	const lines = [
		`**Preen** ${label(report.base.slice(0, 12))} to ${label(report.head.slice(0, 12))} | ${coverage.analyzed}/${report.files.length} changed files in graph | ${diagnostics.regressions.length} code regressions, ${diagnostics.resolved.length} resolved, ${diagnostics.existingCount} unchanged under current rules`,
	]
	const section = <T>(title: string, items: T[], render: (item: T) => string) => {
		if (!items.length) return
		lines.push("", `**${title} (${items.length})**`, "", ...items.slice(0, limit).map(item => `- ${render(item)}`))
		if (items.length > limit) lines.push(`- ${items.length - limit} more in JSON`)
	}
	if (report.policy.changed) {
		const { newlyDetected, noLongerDetected } = diagnostics
		const { newlyObserved, noLongerObserved } = report.dependencies
		lines.push("", "**Policy effects on unchanged base source**", "",
			`- Diagnostics: ${newlyDetected.length} newly detected, ${noLongerDetected.length} no longer detected`,
			`- Graph: ${coverage.baseFiles} to ${coverage.baselineFiles} files; ${newlyObserved.length} newly observed imports, ${noLongerObserved.length} no longer observed`)
		section("Newly observed runtime cycle groups", report.dependencies.cycles.newlyObserved, cycle => label(cycle.join(", ")))
		if (report.policy.settingsChanged) lines.push("- Enforcement settings changed. This review uses the base settings.")
		const counts = new Map<string, number>()
		for (const item of newlyDetected) counts.set(item.ruleId, (counts.get(item.ruleId) ?? 0) + 1)
		section("Newly detected debt by rule", [...counts].sort((a, b) => b[1] - a[1]), ([rule, count]) => label(rule) + ": " + count)
	}
	const evaluation = evaluateReview(report)
	for (const item of [...evaluation.errors, ...evaluation.warnings]) {
		lines.push("", item.level + ": " + item.category + " (" + item.count + ")")
	}
	section("Projects absent in the base checkout", coverage.absentBaseProjects, label)
	section("Code regressions", diagnostics.regressions, item =>
		`${label(item.filePath + (item.range ? `:${item.range.start.line}` : ""))} ${label(item.ruleId)} ${label(item.message)}`)
	section("Changed enforcement configurations", report.policyChanges, label)
	section("Configuration or manifest edits", report.policyFiles, label)
	section("Files no longer in graph", coverage.lostCoverage, label)
	section("New runtime cycle groups", report.dependencies.cycles.introduced, cycle => label(cycle.join(", ")))
	section("New unresolved relative or absolute imports", report.dependencies.unresolvedImports.introduced, item =>
		`${label(item.from)} imports ${label(item.specifier)}`)
	section("Potential impact, direct importers in either revision", report.impact.files.filter(item => item.direct.length), item => {
		const unchanged = item.direct.filter(importer => !importer.changed && !importer.test)
		const tests = item.direct.filter(importer => importer.test).length
		const example = unchanged[0] ? `, e.g. ${label(unchanged[0].path)}` : ""
		return `${label(item.path)}: ${item.direct.length} direct (${tests} tests), ${unchanged.length} unchanged non-test${example}`
	})
	section("Cross-package import counts", report.dependencies.counts, edge =>
		`${label(edge.from)} to ${label(edge.to)} (${edge.kind}): ${edge.before} to ${edge.after}`)
	section("Changed files outside graph", coverage.outsideGraph, label)
	if (report.files.length) lines.push("", "Static imports only. Dynamic loading, SQL and unresolved aliases may be missing.")
	return options.format === "text" ? lines.join("\n").replace(/\*\*|`/g, "") : lines.join("\n")
}

export const evaluateReview = (report: ReviewReport, settings: ReviewSettings = report.settings) => {
	const levels = reviewSettingsSchema.parse(settings)
	const counts = {
		regressions: report.diagnostics.regressions.length,
		newCycles: report.dependencies.cycles.introduced.length,
		unresolvedImports: report.dependencies.unresolvedImports.introduced.length,
		lostCoverage: report.coverage.lostCoverage.length,
		policyChanges: Number(report.policy.changed),
		newlyDetected: report.diagnostics.newlyDetected.length,
	}
	const findings = (Object.keys(counts) as (keyof ReviewSettings)[])
		.filter(category => counts[category] > 0)
		.map(category => ({ category, count: counts[category], level: levels[category] ?? "info" }))
	const errors = findings.filter(item => item.level === "error")
	return {
		passed: errors.length === 0,
		errors,
		warnings: findings.filter(item => item.level === "warning"),
		info: findings.filter(item => item.level === "info"),
	}
}

export const reviewFailed = (report: ReviewReport, gates = ""): boolean => {
	const checks = new Map([
		["new-errors", report.diagnostics.introduced.some(item => item.severity === "error")],
		["new-cycles", report.dependencies.cycles.introduced.length > 0],
		["new-unresolved-imports", report.dependencies.unresolvedImports.introduced.length > 0],
		["lost-coverage", report.coverage.lostCoverage.length > 0],
	])
	const requested = gates ? gates.split(",") : []
	for (const gate of requested) {
		if (!checks.has(gate)) throw new Error(`unsupported review gate: ${gate}`)
	}
	return !evaluateReview(report).passed || requested.some(gate => checks.get(gate))
}
