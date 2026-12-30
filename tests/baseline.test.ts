import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import type {
	Diagnostic,
	DiagnosticRange,
} from "../src/diagnostics/diagnostic.js"
import {
	captureReviewSnapshot,
	compareDiagnostics,
	parseReviewSnapshot,
} from "../src/review/baseline.js"

const fixtureRoot = path.resolve("tests/fixtures/graph-workspace")

const rangeAtLine = (line: number): DiagnosticRange => ({
	start: { line, column: 1, offset: 0 },
	end: { line, column: 10, offset: 9 },
})

const diagnostic = (
	overrides: Partial<Diagnostic> = {},
): Diagnostic => ({
	ruleId: "folder-structure/disallowed-entry",
	severity: "error",
	message: 'unexpected file "x.ts"; allowed here: nothing',
	filePath: "src/a.ts",
	...overrides,
})

const writeTestProject = (
	root: string,
	options: {
		projectName: string
		sliceId?: string
		bannedPattern?: string
	},
): { projectRoot: string; sourcePath: string } => {
	const projectRoot = path.join(root, "apps", options.projectName)
	const sourcePath = path.join(projectRoot, "src", "a.ts")
	fs.mkdirSync(path.dirname(sourcePath), { recursive: true })
	fs.writeFileSync(sourcePath, "export const value = 1\n")
	fs.writeFileSync(
		path.join(root, "preen.workspace.ts"),
		`export default ${JSON.stringify({
			projects: ["apps/*/preen.config.ts"],
			graph: { snapshot: ".preen/graph.json" },
		})}\n`,
	)
	const reason = `see ${sourcePath} and ${sourcePath.replaceAll("\\", "/")}`
	fs.writeFileSync(
		path.join(projectRoot, "preen.config.ts"),
		`export default ${JSON.stringify({
			include: ["src/**/*.ts"],
			graph: { sliceId: options.sliceId ?? options.projectName },
			bannedPatterns: [{ pattern: options.bannedPattern ?? "src/**", reason }],
		})}\n`,
	)
	return { projectRoot, sourcePath }
}

test("captureReviewSnapshot captures graph, revision, policies, and normalized diagnostics for configured projects only", async () => {
	const temporaryRoot = fs.mkdtempSync(
		path.join(os.tmpdir(), "preen-review-baseline-"),
	)
	try {
		const { sourcePath } = writeTestProject(temporaryRoot, {
			projectName: "alpha",
		})
		const unconfiguredSource = path.join(
			temporaryRoot,
			"apps",
			"unconfigured",
			"src",
			"b.ts",
		)
		fs.mkdirSync(path.dirname(unconfiguredSource), { recursive: true })
		fs.writeFileSync(unconfiguredSource, "export const beta = 2\n")

		const snapshot = await captureReviewSnapshot(temporaryRoot, "abc123")

		assert.equal(snapshot.schemaVersion, 1)
		assert.equal(snapshot.revision, "abc123")
		assert.deepEqual(snapshot.graph.files, [
			{ id: "apps/alpha/src/a.ts", slice: "alpha" },
		])
		assert.equal(snapshot.diagnostics.length, 1)
		const [item] = snapshot.diagnostics
		assert.equal(item!.filePath, "apps/alpha/src/a.ts")
		assert.equal(
			item!.message,
			'path matches banned pattern "src/**" — see apps/alpha/src/a.ts and apps/alpha/src/a.ts',
		)
		assert.equal(item!.message.includes(temporaryRoot), false)
		assert.equal(
			item!.message.includes(temporaryRoot.replaceAll("\\", "/")),
			false,
		)
		assert.equal(
			snapshot.diagnostics.some((entry) =>
				entry.filePath.includes("unconfigured"),
			),
			false,
		)
		assert.deepEqual(
			snapshot.policies?.map((policy) => policy.slice),
			["alpha"],
		)
		assert.match(snapshot.policies?.[0]?.digest ?? "", /^[a-f0-9]{64}$/)
		assert.equal(sourcePath.endsWith("a.ts"), true)
	} finally {
		fs.rmSync(temporaryRoot, { recursive: true, force: true })
	}
})

test("captureReviewSnapshot builds the full dependency graph from the workspace fixture", async () => {
	const snapshot = await captureReviewSnapshot(fixtureRoot, "fixture-revision")

	assert.equal(snapshot.revision, "fixture-revision")
	assert.deepEqual(
		snapshot.graph.files.map((file) => file.id),
		[
			"common/src/util.ts",
			"slices/auth/src/login.ts",
			"slices/auth/src/user.ts",
		],
	)
	assert.deepEqual(
		snapshot.graph.edges.map((edge) => `${edge.from}->${edge.to}:${edge.kind}`),
		[
			"slices/auth/src/login.ts->common/src/util.ts:runtime",
			"slices/auth/src/login.ts->slices/auth/src/user.ts:type",
		],
	)
})

test("captureReviewSnapshot policies are stable across workspace locations, sorted, and change with policy", async () => {
	const firstRoot = fs.mkdtempSync(
		path.join(os.tmpdir(), "preen-review-policy-"),
	)
	const secondRoot = fs.mkdtempSync(
		path.join(os.tmpdir(), "preen-review-policy-"),
	)
	try {
		for (const root of [firstRoot, secondRoot]) {
			writeTestProject(root, { projectName: "first", sliceId: "zeta" })
			writeTestProject(root, { projectName: "second", sliceId: "alpha" })
		}

		const first = await captureReviewSnapshot(firstRoot, "rev-1")
		const second = await captureReviewSnapshot(secondRoot, "rev-1")

		assert.deepEqual(
			first.policies?.map((policy) => policy.slice),
			["alpha", "zeta"],
		)
		assert.deepEqual(first.policies, second.policies)
		assert.equal(first.policy?.fingerprint, second.policy?.fingerprint)
		assert.deepEqual(first.policy, second.policy)

		writeTestProject(firstRoot, {
			projectName: "first",
			sliceId: "zeta",
			bannedPattern: "src/a.ts",
		})
		const changed = await captureReviewSnapshot(firstRoot, "rev-2")
		const digestFor = (
			policies: typeof first.policies,
			slice: string,
		): string | undefined =>
			policies?.find((policy) => policy.slice === slice)?.digest

		assert.notEqual(
			digestFor(changed.policies, "zeta"),
			digestFor(first.policies, "zeta"),
		)
		assert.equal(
			digestFor(changed.policies, "alpha"),
			digestFor(first.policies, "alpha"),
		)
	} finally {
		fs.rmSync(firstRoot, { recursive: true, force: true })
		fs.rmSync(secondRoot, { recursive: true, force: true })
	}
})

test("parseReviewSnapshot round-trips a valid snapshot, accepts missing policies, and rejects invalid data", async () => {
	const snapshot = await captureReviewSnapshot(fixtureRoot, "rev-1")
	const parsed = parseReviewSnapshot(JSON.stringify(snapshot))
	assert.deepEqual(parsed, snapshot)

	const { policies: _policies, ...withoutPolicies } = snapshot
	const parsedWithoutPolicies = parseReviewSnapshot(
		JSON.stringify(withoutPolicies),
	)
	assert.deepEqual(parsedWithoutPolicies, withoutPolicies)
	assert.equal("policies" in parsedWithoutPolicies, false)

	assert.throws(
		() => parseReviewSnapshot("not json"),
		/invalid review snapshot/,
	)
	assert.throws(
		() => parseReviewSnapshot(JSON.stringify({ ...snapshot, schemaVersion: 2 })),
		/unsupported review snapshot schema version: 2/,
	)
	assert.throws(
		() => parseReviewSnapshot(JSON.stringify({ ...snapshot, revision: 1 })),
		/invalid review snapshot/,
	)
	assert.throws(
		() =>
			parseReviewSnapshot(
				JSON.stringify({
					...snapshot,
					diagnostics: [{ ...diagnostic(), severity: "info" }],
				}),
			),
		/invalid review snapshot/,
	)
	assert.throws(
		() =>
			parseReviewSnapshot(
				JSON.stringify({
					...snapshot,
					diagnostics: [{ ...diagnostic(), ruleId: "unknown/rule" }],
				}),
			),
		/invalid review snapshot/,
	)
	assert.throws(
		() =>
			parseReviewSnapshot(
				JSON.stringify({
					...snapshot,
					policies: [{ slice: "alpha", digest: 1 }],
				}),
			),
		/invalid review snapshot/,
	)
	assert.throws(
		() =>
			parseReviewSnapshot(
				JSON.stringify({
					...snapshot,
					graph: { ...snapshot.graph, schemaVersion: 2 },
				}),
			),
		/invalid review snapshot: graph.schemaVersion/,
	)
	assert.throws(
		() => parseReviewSnapshot(JSON.stringify({ ...snapshot, graph: undefined })),
		/invalid review snapshot/,
	)
})

test("compareDiagnostics ignores line number shifts and includes severity in identity", () => {
	const moved = compareDiagnostics(
		[diagnostic({ range: rangeAtLine(2) })],
		[diagnostic({ range: rangeAtLine(40) })],
		[],
	)
	assert.deepEqual(moved, { introduced: [], resolved: [], existingCount: 1 })

	const severityChanged = compareDiagnostics(
		[diagnostic({ severity: "error" })],
		[diagnostic({ severity: "warning" })],
		[],
	)
	assert.equal(severityChanged.existingCount, 0)
	assert.equal(severityChanged.introduced.length, 1)
	assert.equal(severityChanged.introduced[0]!.severity, "warning")
	assert.equal(severityChanged.resolved.length, 1)
	assert.equal(severityChanged.resolved[0]!.severity, "error")
})

test("compareDiagnostics matches semantic identities rather than aggregate counts", () => {
	const base = [
		diagnostic({ message: "first violation" }),
		diagnostic({ message: "second violation" }),
	]
	const head = [
		diagnostic({ message: "second violation" }),
		diagnostic({ message: "third violation" }),
	]

	const comparison = compareDiagnostics(base, head, [])

	assert.equal(comparison.existingCount, 1)
	assert.deepEqual(
		comparison.introduced.map((item) => item.message),
		["third violation"],
	)
	assert.deepEqual(
		comparison.resolved.map((item) => item.message),
		["first violation"],
	)
})

test("compareDiagnostics handles duplicate violations as a multiset", () => {
	const base = [
		diagnostic({ range: rangeAtLine(1) }),
		diagnostic({ range: rangeAtLine(5) }),
		diagnostic({ range: rangeAtLine(9) }),
	]
	const head = [
		diagnostic({ range: rangeAtLine(20) }),
		diagnostic({ range: rangeAtLine(30) }),
	]

	const comparison = compareDiagnostics(base, head, [])

	assert.equal(comparison.existingCount, 2)
	assert.equal(comparison.introduced.length, 0)
	assert.deepEqual(comparison.resolved.map(item => item.range?.start.line), [9])
})

test("compareDiagnostics matches renamed files and normalizes path separators", () => {
	const base = [
		diagnostic({
			filePath: ".\\src\\old.ts",
			message: "problem at src/old.ts",
			range: rangeAtLine(1),
		}),
		diagnostic({
			filePath: "src/old.ts",
			message: 'unexpected file "x.ts"; allowed here: nothing',
			range: rangeAtLine(4),
		}),
	]
	const head = [
		diagnostic({
			filePath: "src/new.ts",
			message: "problem at src/new.ts",
			range: rangeAtLine(10),
		}),
		diagnostic({
			filePath: "./src/new.ts",
			message: 'unexpected file "x.ts"; allowed here: nothing',
			range: rangeAtLine(14),
		}),
	]
	const changes = [{ path: "src/new.ts", previousPath: "src/old.ts" }]

	const comparison = compareDiagnostics(base, head, changes)

	assert.equal(comparison.existingCount, 2)
	assert.equal(comparison.introduced.length, 0)
	assert.equal(comparison.resolved.length, 0)
})

test("compareDiagnostics applies rename changes as a single simultaneous hop", () => {
	const chained = compareDiagnostics(
		[diagnostic({ filePath: "src/a.ts" })],
		[diagnostic({ filePath: "src/c.ts" })],
		[
			{ path: "src/b.ts", previousPath: "src/a.ts" },
			{ path: "src/c.ts", previousPath: "src/b.ts" },
		],
	)
	assert.equal(chained.existingCount, 0)
	assert.equal(chained.introduced.length, 1)
	assert.equal(chained.resolved.length, 1)

	const swapped = compareDiagnostics(
		[diagnostic({ filePath: "src/a.ts" })],
		[diagnostic({ filePath: "src/b.ts" })],
		[
			{ path: "src/b.ts", previousPath: "src/a.ts" },
			{ path: "src/a.ts", previousPath: "src/b.ts" },
		],
	)
	assert.equal(swapped.existingCount, 1)
	assert.equal(swapped.introduced.length, 0)
	assert.equal(swapped.resolved.length, 0)
})
