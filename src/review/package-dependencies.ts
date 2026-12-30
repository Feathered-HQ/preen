import type { DependencyGraph, DependencyKind, GraphEdge } from "../graph/graph-types.js"
import { isTestPath } from "./impact.js"

type EdgeChanges = { added: readonly GraphEdge[]; removed: readonly GraphEdge[] }

export type PackageDependencyChange = {
	from: string
	to: string
	status: "new" | "new-runtime" | "removed" | "changed"
	runtime: { before: number; after: number }
	type: { before: number; after: number }
	addedIn: string[]
	removedIn: string[]
}

const statusOrder = { new: 0, "new-runtime": 1, removed: 2, changed: 3 }

export const comparePackageDependencies = (
	base: DependencyGraph,
	head: DependencyGraph,
	changes: EdgeChanges,
	renames: ReadonlyMap<string, string>,
): PackageDependencyChange[] => {
	const baseSlices = new Map(base.files.flatMap(file =>
		[[file.id, file.slice] as const, [renames.get(file.id) ?? file.id, file.slice] as const]))
	const headSlices = new Map(head.files.map(file => [file.id, file.slice]))
	const pairs = new Map<string, Omit<PackageDependencyChange, "status">>()
	const visit = (
		edges: readonly GraphEdge[],
		slices: ReadonlyMap<string, string>,
		record: (pair: Omit<PackageDependencyChange, "status">, edge: { from: string; kind: DependencyKind }) => void,
	) => {
		for (const edge of edges) {
			const from = slices.get(edge.from)
			const to = slices.get(edge.to)
			if (from === undefined || to === undefined || from === to || isTestPath(edge.from)) continue
			const key = from + "\0" + to
			const pair = pairs.get(key) ?? {
				from, to, runtime: { before: 0, after: 0 }, type: { before: 0, after: 0 }, addedIn: [], removedIn: [],
			}
			pairs.set(key, pair)
			record(pair, edge)
		}
	}
	visit(base.edges, baseSlices, (pair, edge) => { pair[edge.kind].before += 1 })
	visit(head.edges, headSlices, (pair, edge) => { pair[edge.kind].after += 1 })
	visit(changes.added, headSlices, (pair, edge) => {
		if (!pair.addedIn.includes(edge.from)) pair.addedIn.push(edge.from)
	})
	visit(changes.removed, baseSlices, (pair, edge) => {
		if (!pair.removedIn.includes(edge.from)) pair.removedIn.push(edge.from)
	})
	const statusOf = ({ runtime, type }: Omit<PackageDependencyChange, "status">): PackageDependencyChange["status"] => {
		if (runtime.before + type.before === 0) return "new"
		if (runtime.after + type.after === 0) return "removed"
		return runtime.before === 0 && runtime.after > 0 ? "new-runtime" : "changed"
	}
	const magnitude = ({ runtime, type }: PackageDependencyChange) =>
		Math.abs(runtime.after - runtime.before) + Math.abs(type.after - type.before)
	return [...pairs.values()]
		.filter(({ runtime, type }) => runtime.before !== runtime.after || type.before !== type.after)
		.map(pair => ({ ...pair, status: statusOf(pair) }))
		.sort((left, right) => statusOrder[left.status] - statusOrder[right.status] ||
			magnitude(right) - magnitude(left) ||
			left.from.localeCompare(right.from) || left.to.localeCompare(right.to))
}
