import type { ReviewChange } from "./changes.js"
import { compareDiagnostics, type ReviewSnapshot } from "./baseline.js"
import { analyzeImpact } from "./impact.js"
import { comparePackageDependencies } from "./package-dependencies.js"
import type { DependencyGraph } from "../graph/graph-types.js"

const policyInput = /(?:^|\/)(?:preen\.(?:workspace|config)\.[cm]?[jt]s|package\.json|tsconfig(?:\.[^/]+)?\.json)$/

const edgeDelta = (before: DependencyGraph, after: DependencyGraph, renames: Map<string, string>) => {
	const key = (edge: DependencyGraph["edges"][number]) => `${edge.from}\0${edge.to}\0${edge.kind}`
	const previous = before.edges.map(edge => ({
		...edge,
		from: renames.get(edge.from) ?? edge.from,
		to: renames.get(edge.to) ?? edge.to,
	}))
	const oldKeys = new Set(previous.map(key))
	const newKeys = new Set(after.edges.map(key))
	return {
		added: after.edges.filter(edge => !oldKeys.has(key(edge))),
		removed: previous.filter(edge => !newKeys.has(key(edge))),
	}
}

type Comparison = {
	original: ReviewSnapshot
	baseline: ReviewSnapshot
	current: ReviewSnapshot
	changes: readonly ReviewChange[]
}

export const compare = ({ original, baseline, current, changes }: Comparison) => {
	if (original.revision !== baseline.revision) throw new Error("baseline must use the original source revision")
	if (!current.policy || !original.policy || !baseline.policy) {
		throw new Error("review snapshot lacks portable policy; regenerate both snapshots with preen review snapshot")
	}
	if (baseline.policy.fingerprint !== current.policy.fingerprint) {
		throw new Error("baseline must use the current policy; supply --base-source pointing to the clean base checkout")
	}
	const before = new Map(original.graph.files.map(file => [file.id, file.slice]))
	const underPolicy = new Map(baseline.graph.files.map(file => [file.id, file.slice]))
	const after = new Map(current.graph.files.map(file => [file.id, file.slice]))
	const files = changes.map(change => ({
		...change,
		baseSlice: before.get(change.previousPath ?? change.path) ?? null,
		headSlice: after.get(change.path) ?? null,
	}))
	const unscanned = files.filter(file => file.status === "deleted" ? !file.baseSlice : !file.headSlice)
	const prior = new Map(original.policies?.map(policy => [policy.slice, policy.digest]))
	const next = new Map(current.policies?.map(policy => [policy.slice, policy.digest]))
	const policyChanges = [...new Set([...prior.keys(), ...next.keys()])]
		.filter(slice => prior.get(slice) !== next.get(slice)).sort()
	const policyFiles = files.filter(file => policyInput.test(file.path) ||
		(file.previousPath && policyInput.test(file.previousPath))).map(file => file.path)
	const renamed = new Map(changes.flatMap(file => file.previousPath ? [[file.previousPath, file.path] as const] : []))
	const deleted = new Set(files.filter(file => file.status === "deleted").map(file => file.path))
	const lostCoverage = [...before.keys()].map(file => renamed.get(file) ?? file)
		.filter(file => !after.has(file) && !deleted.has(file)).sort()
	const detected = compareDiagnostics(original.diagnostics, baseline.diagnostics, [])
	const code = compareDiagnostics(baseline.diagnostics, current.diagnostics, changes)
	const policy = original === baseline ? undefined : analyzeImpact(original.graph, baseline.graph, [])
	const impact = analyzeImpact(baseline.graph, current.graph, changes)
	const observed = original === baseline ? { added: [], removed: [] } : edgeDelta(original.graph, baseline.graph, new Map())
	const edges = edgeDelta(baseline.graph, current.graph, renamed)
	const reverse = analyzeImpact(current.graph, baseline.graph, changes.flatMap(file => file.previousPath ?
		[{ path: file.previousPath, previousPath: file.path }] : []))
	return {
		schemaVersion: 2 as const,
		base: original.revision,
		head: current.revision,
		files,
		coverage: {
			analyzed: files.length - unscanned.length,
			outsideGraph: unscanned.map(file => file.path),
			lostCoverage,
			gained: [...underPolicy.keys()].filter(file => !before.has(file)),
			lost: [...before.keys()].filter(file => !underPolicy.has(file)),
			baseFiles: before.size,
			baselineFiles: underPolicy.size,
			headFiles: after.size,
			absentBaseProjects: baseline.missingProjects ?? [],
		},
		policyFiles,
		policyChanges,
		policy: {
			changed: original.policy.fingerprint !== current.policy.fingerprint,
			changes: policyChanges,
			settingsChanged: JSON.stringify(original.policy.review) !== JSON.stringify(current.policy.review),
			analysisChanged: JSON.stringify(original.policy.analysis) !== JSON.stringify(current.policy.analysis),
		},
		settings: original.policy.review ?? {},
		diagnostics: {
			...code,
			regressions: code.introduced,
			newlyDetected: detected.introduced,
			noLongerDetected: detected.resolved,
		},
		dependencies: {
			...edges,
			newlyObserved: observed.added,
			noLongerObserved: observed.removed,
			packages: comparePackageDependencies(baseline.graph, current.graph, edges, renamed),
			counts: impact.dependencies,
			policyCounts: policy?.dependencies ?? [],
			cycles: { introduced: impact.newCycles, resolved: reverse.newCycles, newlyObserved: policy?.newCycles ?? [] },
			unresolvedImports: { introduced: impact.unresolved, resolved: reverse.unresolved, newlyObserved: policy?.unresolved ?? [] },
		},
		impact: { files: impact.impact },
	}
}

export type ReviewReport = ReturnType<typeof compare>

export const compareReviews = (base: ReviewSnapshot, head: ReviewSnapshot, changes: readonly ReviewChange[]) =>
	compare({ original: base, baseline: base, current: head, changes })
