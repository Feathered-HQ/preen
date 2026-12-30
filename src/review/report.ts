import { compareDiagnostics, type ReviewSnapshot } from "./baseline.js"
import type { ReviewChange } from "./changes.js"
import { analyzeImpact } from "./impact.js"

const policyInput = /(?:^|\/)(?:preen\.(?:workspace|config)\.[cm]?[jt]s|package\.json|tsconfig(?:\.[^/]+)?\.json)$/

export const compareReviews = (
	base: ReviewSnapshot,
	head: ReviewSnapshot,
	changes: readonly ReviewChange[],
) => {
	const before = new Map(base.graph.files.map(file => [file.id, file.slice]))
	const after = new Map(head.graph.files.map(file => [file.id, file.slice]))
	const files = changes.map(change => ({
		...change,
		baseSlice: before.get(change.previousPath ?? change.path) ?? null,
		headSlice: after.get(change.path) ?? null,
	}))
	const unscanned = files.filter(file => file.status === "deleted" ? !file.baseSlice : !file.headSlice)
	const prior = new Map(base.policies?.map(policy => [policy.slice, policy.digest]))
	const current = new Map(head.policies?.map(policy => [policy.slice, policy.digest]))
	const policyChanges = [...new Set([...prior.keys(), ...current.keys()])]
		.filter(slice => prior.get(slice) !== current.get(slice)).sort()
	const policyFiles = files.filter(file => policyInput.test(file.path) ||
		(file.previousPath && policyInput.test(file.previousPath))).map(file => file.path)
	const renamed = new Map(files.filter(file => file.previousPath).map(file => [file.previousPath, file.path]))
	const deleted = new Set(files.filter(file => file.status === "deleted").map(file => file.path))
	const lostCoverage = [...before.keys()].map(file => renamed.get(file) ?? file)
		.filter(file => !after.has(file) && !deleted.has(file)).sort()
	return {
		schemaVersion: 1 as const,
		base: base.revision,
		head: head.revision,
		files,
		coverage: {
			analyzed: files.length - unscanned.length,
			outsideGraph: unscanned.map(file => file.path),
			lostCoverage,
			baseFiles: before.size,
			headFiles: after.size,
		},
		policyFiles,
		policyChanges,
		diagnostics: compareDiagnostics(base.diagnostics, head.diagnostics, changes),
		...analyzeImpact(base.graph, head.graph, changes),
	}
}

export type ReviewReport = ReturnType<typeof compareReviews>

const label = (value: string): string =>
	"`" + value.replace(/[\x00-\x1f\x7f`\u202a-\u202e\u2066-\u2069]/g, " ").slice(0, 220) + "`"

export const renderReview = (report: ReviewReport): string => {
	const { coverage, diagnostics } = report
	const lines = [
		`**Preen** ${label(report.base.slice(0, 12))} to ${label(report.head.slice(0, 12))} | ${coverage.analyzed}/${report.files.length} changed files in graph | ${diagnostics.introduced.length} new, ${diagnostics.resolved.length} resolved, ${diagnostics.existingCount} pre-existing diagnostics`,
	]
	const section = <T>(title: string, items: T[], render: (item: T) => string) => {
		if (!items.length) return
		lines.push("", `**${title} (${items.length})**`, "", ...items.slice(0, 5).map(item => `- ${render(item)}`))
		if (items.length > 5) lines.push(`- ${items.length - 5} more in JSON`)
	}
	section("New diagnostics", diagnostics.introduced, item =>
		`${label(item.filePath + (item.range ? `:${item.range.start.line}` : ""))} ${label(item.ruleId)} ${label(item.message)}`)
	section("Changed enforcement configurations", report.policyChanges, label)
	section("Configuration or manifest edits", report.policyFiles, label)
	section("Files no longer in graph", coverage.lostCoverage, label)
	section("New runtime cycle groups", report.newCycles, cycle => label(cycle.join(", ")))
	section("New unresolved relative or absolute imports", report.unresolved, item =>
		`${label(item.from)} imports ${label(item.specifier)}`)
	section("Potential impact, direct importers in either revision", report.impact.filter(item => item.direct.length), item => {
		const unchanged = item.direct.filter(importer => !importer.changed && !importer.test)
		const tests = item.direct.filter(importer => importer.test).length
		const example = unchanged[0] ? `, e.g. ${label(unchanged[0].path)}` : ""
		return `${label(item.path)}: ${item.direct.length} direct (${tests} tests), ${unchanged.length} unchanged non-test${example}`
	})
	section("Cross-package import counts", report.dependencies, edge =>
		`${label(edge.from)} to ${label(edge.to)} (${edge.kind}): ${edge.before} to ${edge.after}`)
	section("Changed files outside graph", coverage.outsideGraph, label)
	if (report.files.length) lines.push("", "Static imports only. Dynamic loading, SQL and unresolved aliases may be missing.")
	return lines.join("\n")
}

export const reviewFailed = (report: ReviewReport, gates = ""): boolean => {
	const checks = new Map([
		["new-errors", report.diagnostics.introduced.some(item => item.severity === "error")],
		["new-cycles", report.newCycles.length > 0],
		["new-unresolved-imports", report.unresolved.length > 0],
		["lost-coverage", report.coverage.lostCoverage.length > 0],
	])
	const requested = gates ? gates.split(",") : []
	for (const gate of requested) {
		if (!checks.has(gate)) throw new Error(`unsupported review gate: ${gate}`)
	}
	return requested.some(gate => checks.get(gate))
}
