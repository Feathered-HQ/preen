import assert from "node:assert/strict"
import test from "node:test"
import type {
	DependencyGraph,
	DependencyKind,
	UnresolvedImport,
} from "../src/graph/graph-types.js"
import { analyzeImpact } from "../src/review/impact.js"

type EdgeInput = {
	from: string
	to: string
	kind?: DependencyKind
}

const makeGraph = (
	files: Array<{ id: string; slice: string }>,
	edges: EdgeInput[] = [],
	unresolvedImports: UnresolvedImport[] = [],
): DependencyGraph => {
	const sliceIds = [...new Set(files.map((file) => file.slice))].sort()
	return {
		schemaVersion: 1,
		slices: sliceIds.map((id) => ({ id, root: `packages/${id}` })),
		files,
		edges: edges.map((edge) => ({
			from: edge.from,
			to: edge.to,
			kind: edge.kind ?? "runtime",
		})),
		unresolvedImports,
	}
}

test("only new edges inside a runtime cycle group are regressions", () => {
	const files = ["a", "b", "c"].map(id => ({ id, slice: "one" }))
	const original = [{ from: "a", to: "b" }, { from: "b", to: "a" },
		{ from: "b", to: "c" }, { from: "c", to: "b" }]
	const base = makeGraph(files, original)
	const split = makeGraph(files, original.slice(0, 2))
	const expanded = makeGraph(files, [...original, { from: "c", to: "a" }])
	assert.deepEqual(analyzeImpact(base, split, []).newCycles, [])
	assert.deepEqual(analyzeImpact(base, expanded, []).newCycles, [["a", "b", "c"]])
})

test("body-only change reports impact without dependency or cycle regressions", () => {
	const files = [
		{ id: "pkg/a/target.ts", slice: "a" },
		{ id: "pkg/a/direct.ts", slice: "a" },
		{ id: "pkg/b/indirect.ts", slice: "b" },
	]
	const edges: EdgeInput[] = [
		{ from: "pkg/a/direct.ts", to: "pkg/a/target.ts" },
		{ from: "pkg/b/indirect.ts", to: "pkg/a/direct.ts", kind: "type" },
	]
	const base = makeGraph(files, edges)
	const head = makeGraph(files, edges)

	assert.deepEqual(analyzeImpact(base, head, [{ path: "pkg/a/target.ts" }]), {
		impact: [
			{
				path: "pkg/a/target.ts",
				direct: [
					{
						path: "pkg/a/direct.ts",
						kind: "runtime",
						slice: "a",
						changed: false,
						test: false,
					},
				],
				indirectCount: 1,
			},
		],
		dependencies: [],
		newCycles: [],
		unresolved: [],
	})
})

test("rename preserves impact identity and avoids false regressions", () => {
	const base = makeGraph(
		[
			{ id: "pkg/a/old.ts", slice: "a" },
			{ id: "pkg/b/consumer.ts", slice: "b" },
		],
		[
			{ from: "pkg/b/consumer.ts", to: "pkg/a/old.ts" },
			{ from: "pkg/a/old.ts", to: "pkg/b/consumer.ts" },
		],
		[{ from: "pkg/a/old.ts", specifier: "./missing" }],
	)
	const head = makeGraph(
		[
			{ id: "pkg/a/new.ts", slice: "a" },
			{ id: "pkg/b/consumer.ts", slice: "b" },
		],
		[
			{ from: "pkg/b/consumer.ts", to: "pkg/a/new.ts" },
			{ from: "pkg/a/new.ts", to: "pkg/b/consumer.ts" },
		],
		[{ from: "pkg/a/new.ts", specifier: "./missing" }],
	)

	assert.deepEqual(
		analyzeImpact(base, head, [
			{ path: "pkg/a/new.ts", previousPath: "pkg/a/old.ts" },
		]),
		{
			impact: [
				{
					path: "pkg/a/new.ts",
					direct: [
						{
							path: "pkg/b/consumer.ts",
							kind: "runtime",
							slice: "b",
							changed: false,
							test: false,
						},
					],
					indirectCount: 0,
				},
			],
			dependencies: [],
			newCycles: [],
			unresolved: [],
		},
	)
})

test("delete keeps base importers and reports lost cross-package dependency", () => {
	const base = makeGraph(
		[
			{ id: "pkg/a/gone.ts", slice: "a" },
			{ id: "pkg/b/importer.ts", slice: "b" },
			{ id: "pkg/b/transitive.ts", slice: "b" },
		],
		[
			{ from: "pkg/b/importer.ts", to: "pkg/a/gone.ts" },
			{ from: "pkg/b/transitive.ts", to: "pkg/b/importer.ts" },
		],
	)
	const head = makeGraph(
		[
			{ id: "pkg/b/importer.ts", slice: "b" },
			{ id: "pkg/b/transitive.ts", slice: "b" },
		],
		[{ from: "pkg/b/transitive.ts", to: "pkg/b/importer.ts" }],
	)

	assert.deepEqual(analyzeImpact(base, head, [{ path: "pkg/a/gone.ts" }]), {
		impact: [
			{
				path: "pkg/a/gone.ts",
				direct: [
					{
						path: "pkg/b/importer.ts",
						kind: "runtime",
						slice: "b",
						changed: false,
						test: false,
					},
				],
				indirectCount: 1,
			},
		],
		dependencies: [
			{ from: "b", to: "a", kind: "runtime", before: 1, after: 0 },
		],
		newCycles: [],
		unresolved: [],
	})
})

test("type-only dependencies prefer runtime on duplicates and never create runtime cycles", () => {
	const base = makeGraph(
		[
			{ id: "pkg/a/target.ts", slice: "a" },
			{ id: "pkg/b/both.ts", slice: "b" },
			{ id: "pkg/b/typed.ts", slice: "b" },
		],
		[
			{ from: "pkg/b/typed.ts", to: "pkg/a/target.ts", kind: "type" },
			{ from: "pkg/b/both.ts", to: "pkg/a/target.ts", kind: "type" },
			{ from: "pkg/a/target.ts", to: "pkg/a/target.ts" },
		],
	)
	const head = makeGraph(
		[
			{ id: "pkg/a/target.ts", slice: "a" },
			{ id: "pkg/b/both.ts", slice: "b" },
			{ id: "pkg/b/typed.ts", slice: "b" },
		],
		[
			{ from: "pkg/b/typed.ts", to: "pkg/a/target.ts", kind: "type" },
			{ from: "pkg/b/both.ts", to: "pkg/a/target.ts", kind: "type" },
			{ from: "pkg/b/both.ts", to: "pkg/a/target.ts", kind: "runtime" },
			{ from: "pkg/a/target.ts", to: "pkg/b/both.ts", kind: "type" },
			{ from: "pkg/a/target.ts", to: "pkg/a/target.ts" },
		],
	)

	assert.deepEqual(analyzeImpact(base, head, [{ path: "pkg/a/target.ts" }]), {
		impact: [
			{
				path: "pkg/a/target.ts",
				direct: [
					{
						path: "pkg/b/both.ts",
						kind: "runtime",
						slice: "b",
						changed: false,
						test: false,
					},
					{
						path: "pkg/b/typed.ts",
						kind: "type",
						slice: "b",
						changed: false,
						test: false,
					},
				],
				indirectCount: 0,
			},
		],
		dependencies: [
			{ from: "a", to: "b", kind: "type", before: 0, after: 1 },
			{ from: "b", to: "a", kind: "runtime", before: 0, after: 1 },
		],
		newCycles: [],
		unresolved: [],
	})
})

test("new runtime cycle and newly unresolved import are reported without old ones", () => {
	const base = makeGraph(
		[
			{ id: "pkg/a/a.ts", slice: "a" },
			{ id: "pkg/a/b.ts", slice: "a" },
		],
		[{ from: "pkg/a/a.ts", to: "pkg/a/b.ts" }],
		[{ from: "pkg/a/a.ts", specifier: "./existing" }],
	)
	const head = makeGraph(
		[
			{ id: "pkg/a/a.ts", slice: "a" },
			{ id: "pkg/a/b.ts", slice: "a" },
		],
		[
			{ from: "pkg/a/a.ts", to: "pkg/a/b.ts" },
			{ from: "pkg/a/b.ts", to: "pkg/a/a.ts" },
		],
		[
			{ from: "pkg/a/a.ts", specifier: "./existing" },
			{ from: "pkg/a/a.ts", specifier: "./new" },
		],
	)

	assert.deepEqual(analyzeImpact(base, head, [{ path: "pkg/a/b.ts" }]), {
		impact: [
			{
				path: "pkg/a/b.ts",
				direct: [
					{
						path: "pkg/a/a.ts",
						kind: "runtime",
						slice: "a",
						changed: false,
						test: false,
					},
				],
				indirectCount: 0,
			},
		],
		dependencies: [],
		newCycles: [["pkg/a/a.ts", "pkg/a/b.ts"]],
		unresolved: [{ from: "pkg/a/a.ts", specifier: "./new" }],
	})
})

test("cross-package dependency changes include existing relationships whose count changed", () => {
	const base = makeGraph(
		[
			{ id: "pkg/a/one.ts", slice: "a" },
			{ id: "pkg/a/two.ts", slice: "a" },
			{ id: "pkg/b/client.ts", slice: "b" },
		],
		[
			{ from: "pkg/b/client.ts", to: "pkg/a/one.ts" },
			{ from: "pkg/a/one.ts", to: "pkg/b/client.ts", kind: "type" },
		],
	)
	const head = makeGraph(
		[
			{ id: "pkg/a/one.ts", slice: "a" },
			{ id: "pkg/a/two.ts", slice: "a" },
			{ id: "pkg/b/client.ts", slice: "b" },
		],
		[
			{ from: "pkg/b/client.ts", to: "pkg/a/one.ts" },
			{ from: "pkg/b/client.ts", to: "pkg/a/two.ts" },
			{ from: "pkg/a/one.ts", to: "pkg/b/client.ts", kind: "type" },
		],
	)

	const result = analyzeImpact(base, head, [{ path: "pkg/b/client.ts" }])
	assert.deepEqual(result.dependencies, [
		{ from: "b", to: "a", kind: "runtime", before: 1, after: 2 },
	])
})

test("impact ranks by distinct direct importers, breaks ties by path, and marks changed importers", () => {
	const files = [
		{ id: "pkg/a/x.ts", slice: "a" },
		{ id: "pkg/a/y.ts", slice: "a" },
		{ id: "pkg/a/z.ts", slice: "a" },
		{ id: "pkg/b/i1.ts", slice: "b" },
		{ id: "pkg/b/i2.ts", slice: "b" },
	]
	const base = makeGraph(files, [
		{ from: "pkg/b/i1.ts", to: "pkg/a/x.ts" },
		{ from: "pkg/b/i2.ts", to: "pkg/a/x.ts", kind: "type" },
		{ from: "pkg/b/i1.ts", to: "pkg/a/y.ts" },
		{ from: "pkg/b/i2.ts", to: "pkg/a/z.ts" },
	])
	const head = makeGraph(files, [
		{ from: "pkg/b/i1.ts", to: "pkg/a/x.ts", kind: "type" },
		{ from: "pkg/b/i2.ts", to: "pkg/a/x.ts", kind: "type" },
		{ from: "pkg/b/i1.ts", to: "pkg/a/y.ts" },
		{ from: "pkg/b/i2.ts", to: "pkg/a/z.ts" },
	])

	const result = analyzeImpact(base, head, [
		{ path: "pkg/a/x.ts" },
		{ path: "pkg/a/y.ts" },
		{ path: "pkg/a/z.ts" },
		{ path: "pkg/b/i1.ts" },
	])

	assert.deepEqual(result.impact, [
		{
			path: "pkg/a/x.ts",
			direct: [
				{
					path: "pkg/b/i1.ts",
					kind: "runtime",
					slice: "b",
					changed: true,
					test: false,
				},
				{
					path: "pkg/b/i2.ts",
					kind: "type",
					slice: "b",
					changed: false,
					test: false,
				},
			],
			indirectCount: 0,
		},
		{
			path: "pkg/a/y.ts",
			direct: [
				{
					path: "pkg/b/i1.ts",
					kind: "runtime",
					slice: "b",
					changed: true,
					test: false,
				},
			],
			indirectCount: 0,
		},
		{
			path: "pkg/a/z.ts",
			direct: [
				{
					path: "pkg/b/i2.ts",
					kind: "runtime",
					slice: "b",
					changed: false,
					test: false,
				},
			],
			indirectCount: 0,
		},
		{
			path: "pkg/b/i1.ts",
			direct: [],
			indirectCount: 0,
		},
	])
})

test("indirect reach does not mix base-only and head-only edges", () => {
	const files = [
		{ id: "pkg/a/a.ts", slice: "a" },
		{ id: "pkg/a/b.ts", slice: "a" },
		{ id: "pkg/a/c.ts", slice: "a" },
	]
	const base = makeGraph(files, [
		{ from: "pkg/a/a.ts", to: "pkg/a/b.ts" },
	])
	const head = makeGraph(files, [
		{ from: "pkg/a/b.ts", to: "pkg/a/c.ts" },
	])

	assert.deepEqual(analyzeImpact(base, head, [{ path: "pkg/a/c.ts" }]).impact, [
		{
			path: "pkg/a/c.ts",
			direct: [
				{
					path: "pkg/a/b.ts",
					kind: "runtime",
					slice: "a",
					changed: false,
					test: false,
				},
			],
			indirectCount: 0,
		},
	])
})

test("distinguishes test and production direct importers", () => {
	const files = [
		{ id: "pkg/a/target.ts", slice: "a" },
		{ id: "pkg/b/prod.ts", slice: "b" },
		{ id: "pkg/b/thing.test.ts", slice: "b" },
		{ id: "pkg/b/other.spec.tsx", slice: "b" },
		{ id: "pkg/b/tests/helper.ts", slice: "b" },
		{ id: "pkg/b/__tests__/helper.ts", slice: "b" },
		{ id: "pkg/b/tests.ts", slice: "b" },
	]
	const graph = makeGraph(
		files,
		files.slice(1).map((file) => ({ from: file.id, to: "pkg/a/target.ts" })),
	)

	const impact = analyzeImpact(graph, graph, [{ path: "pkg/a/target.ts" }])
		.impact[0]!
	const testByPath = Object.fromEntries(
		impact.direct.map((item) => [item.path, item.test]),
	)

	assert.deepEqual(testByPath, {
		"pkg/b/prod.ts": false,
		"pkg/b/thing.test.ts": true,
		"pkg/b/other.spec.tsx": true,
		"pkg/b/tests/helper.ts": true,
		"pkg/b/__tests__/helper.ts": true,
		"pkg/b/tests.ts": false,
	})
})
