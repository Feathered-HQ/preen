import type {
	DependencyGraph,
	DependencyKind,
	GraphEdge,
	UnresolvedImport,
} from "../graph/graph-types.js"
import { analyzeGraphHealth } from "../graph/analyze-graph-health.js"
import { diffProjectedGraphs } from "../graph/diff-graphs.js"
import { normalizeGraph } from "../graph/normalize-graph.js"
import { projectGraph } from "../graph/project-graph.js"

export type ImpactChange = {
	path: string
	previousPath?: string
}

export type ImpactDirectImporter = {
	path: string
	kind: DependencyKind
	slice: string
	changed: boolean
	test: boolean
}

export type ChangedFileImpact = {
	path: string
	direct: ImpactDirectImporter[]
	indirectCount: number
}

export type CrossPackageDependencyChange = {
	from: string
	to: string
	kind: DependencyKind
	before: number
	after: number
}

export type ImpactAnalysis = {
	impact: ChangedFileImpact[]
	dependencies: CrossPackageDependencyChange[]
	newCycles: string[][]
	unresolved: UnresolvedImport[]
}

const toPosixPath = (value: string): string => value.replaceAll("\\", "/")

const comparePaths = (left: string, right: string): number =>
	left.localeCompare(right)

const unresolvedKey = (item: UnresolvedImport): string =>
	`${item.from}\0${item.specifier}`

export const isTestPath = (filePath: string): boolean => {
	const fileName = filePath.slice(filePath.lastIndexOf("/") + 1)
	if (/\.(?:test|spec)\.[^/]+$/.test(fileName)) return true
	return filePath
		.split("/")
		.some((segment) => segment === "tests" || segment === "__tests__")
}

const preferRuntime = (
	current: DependencyKind | undefined,
	incoming: DependencyKind,
): DependencyKind =>
	current === "runtime" || incoming === "runtime" ? "runtime" : "type"

const renamePath = (
	value: string,
	renames: ReadonlyMap<string, string>,
): string => renames.get(value) ?? value

const remapRenamedPaths = (
	graph: DependencyGraph,
	renames: ReadonlyMap<string, string>,
): DependencyGraph => {
	if (renames.size === 0) return graph
	return {
		...graph,
		files: graph.files.map((file) => ({
			...file,
			id: renamePath(file.id, renames),
		})),
		edges: graph.edges.map((edge) => ({
			...edge,
			from: renamePath(edge.from, renames),
			to: renamePath(edge.to, renames),
		})),
		unresolvedImports: graph.unresolvedImports.map((item) => ({
			...item,
			from: renamePath(item.from, renames),
		})),
	}
}

const runtimeFileCycles = (graph: DependencyGraph): string[][] => {
	const projected = projectGraph(graph, {
		scope: { type: "all" },
		granularity: "file",
	})
	return analyzeGraphHealth({
		nodes: projected.nodes,
		edges: projected.edges.filter((edge) => edge.kind === "runtime"),
	}).cycles
}

const buildIncoming = (
	edges: readonly GraphEdge[],
): Map<string, Map<string, DependencyKind>> => {
	const incoming = new Map<string, Map<string, DependencyKind>>()
	for (const edge of edges) {
		if (edge.from === edge.to) continue
		const importers = incoming.get(edge.to) ?? new Map<string, DependencyKind>()
		importers.set(edge.from, preferRuntime(importers.get(edge.from), edge.kind))
		incoming.set(edge.to, importers)
	}
	return incoming
}

const reachableImporters = (
	incoming: ReadonlyMap<string, ReadonlyMap<string, DependencyKind>>,
	start: string,
): Set<string> => {
	const visited = new Set<string>()
	const queue = [start]
	for (let index = 0; index < queue.length; index += 1) {
		const current = queue[index]!
		for (const importer of incoming.get(current)?.keys() ?? []) {
			if (importer === start || visited.has(importer)) continue
			visited.add(importer)
			queue.push(importer)
		}
	}
	return visited
}

export const analyzeImpact = (
	baseInput: DependencyGraph,
	headInput: DependencyGraph,
	changes: readonly ImpactChange[],
): ImpactAnalysis => {
	const normalizedChanges = changes.map((change) => ({
		path: toPosixPath(change.path),
		previousPath:
			change.previousPath === undefined
				? undefined
				: toPosixPath(change.previousPath),
	}))

	const renameMap = new Map<string, string>()
	for (const change of normalizedChanges) {
		if (
			change.previousPath !== undefined &&
			change.previousPath !== change.path
		) {
			renameMap.set(change.previousPath, change.path)
		}
	}

	const base = remapRenamedPaths(normalizeGraph(baseInput), renameMap)
	const head = normalizeGraph(headInput)

	const fileSlices = new Map<string, string>()
	for (const file of base.files) fileSlices.set(file.id, file.slice)
	for (const file of head.files) fileSlices.set(file.id, file.slice)

	const changedPaths = [
		...new Set(normalizedChanges.map((change) => change.path)),
	].filter((filePath) => fileSlices.has(filePath))
	const changedSet = new Set(changedPaths)

	const baseIncoming = buildIncoming(base.edges)
	const headIncoming = buildIncoming(head.edges)

	const impact = changedPaths.map((filePath): ChangedFileImpact => {
		const importerKinds = new Map<string, DependencyKind>()
		for (const incoming of [baseIncoming, headIncoming]) {
			for (const [importerPath, kind] of incoming.get(filePath) ?? []) {
				importerKinds.set(
					importerPath,
					preferRuntime(importerKinds.get(importerPath), kind),
				)
			}
		}
		const directPaths = [...importerKinds.keys()].sort(comparePaths)
		const direct = directPaths.map((importerPath): ImpactDirectImporter => ({
			path: importerPath,
			kind: importerKinds.get(importerPath)!,
			slice: fileSlices.get(importerPath) ?? "",
			changed: changedSet.has(importerPath),
			test: isTestPath(importerPath),
		}))

		const reachable = reachableImporters(baseIncoming, filePath)
		for (const importerPath of reachableImporters(headIncoming, filePath)) {
			reachable.add(importerPath)
		}
		const directPathSet = new Set(directPaths)
		let indirectCount = 0
		for (const reachablePath of reachable) {
			if (!directPathSet.has(reachablePath)) indirectCount += 1
		}
		return { path: filePath, direct, indirectCount }
	})
	impact.sort(
		(left, right) =>
			right.direct.length - left.direct.length ||
			comparePaths(left.path, right.path),
	)

	const baseProjection = projectGraph(base, {
		scope: { type: "all" },
		granularity: "slice",
	})
	const headProjection = projectGraph(head, {
		scope: { type: "all" },
		granularity: "slice",
	})
	const dependencies = diffProjectedGraphs(baseProjection, headProjection)
		.edges.filter((edge) => edge.baseCount !== edge.currentCount)
		.map((edge): CrossPackageDependencyChange => ({
			from: edge.from,
			to: edge.to,
			kind: edge.kind,
			before: edge.baseCount,
			after: edge.currentCount,
		}))

	const oldEdges = new Set(base.edges.filter(edge => edge.kind === "runtime")
		.map(edge => edge.from + "\0" + edge.to))
	const cycles = runtimeFileCycles(head)
	const component = new Map(cycles.flatMap(group => group.map(file => [file, group] as const)))
	const changedGroups = new Set<string[]>()
	for (const edge of head.edges) {
		const group = component.get(edge.from)
		if (edge.kind === "runtime" && group && component.get(edge.to) === group &&
			!oldEdges.has(edge.from + "\0" + edge.to)) changedGroups.add(group)
	}
	const newCycles = cycles.filter(group => changedGroups.has(group))

	const baseUnresolved = new Set(
		base.unresolvedImports.map((item) => unresolvedKey(item)),
	)
	const seenUnresolved = new Set<string>()
	const unresolved = head.unresolvedImports
		.filter((item) => {
			const key = unresolvedKey(item)
			if (baseUnresolved.has(key) || seenUnresolved.has(key)) return false
			seenUnresolved.add(key)
			return true
		})
		.map((item) => ({ ...item }))

	return { impact, dependencies, newCycles, unresolved }
}
