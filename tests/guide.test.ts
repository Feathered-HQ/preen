import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import test from "node:test"
import type { Diagnostic } from "../src/diagnostics/diagnostic.js"
import type { GraphEdge } from "../src/graph/graph-types.js"
import { compare, compareReviews, renderReviewGuide, type ReviewChange, type ReviewSnapshot } from "../src/index.js"

const sliceOf = (file: string) => file.split("/")[0]!

const snapshot = (revision: string, files: string[], edges: GraphEdge[], diagnostics: Diagnostic[] = []): ReviewSnapshot => ({
	schemaVersion: 1,
	revision,
	graph: {
		schemaVersion: 1,
		slices: [...new Set(files.map(sliceOf))].map(id => ({ id, root: id })),
		files: files.map(id => ({ id, slice: sliceOf(id) })),
		edges,
		unresolvedImports: [],
	},
	policy: { schemaVersion: 1, projects: [], analysis: { includeTests: true }, review: undefined, fingerprint: "same" } as unknown as ReviewSnapshot["policy"],
	policies: [],
	diagnostics,
})

const runtime = (from: string, to: string): GraphEdge => ({ from, to, kind: "runtime" })
const type = (from: string, to: string): GraphEdge => ({ from, to, kind: "type" })
const modified = (...paths: string[]): ReviewChange[] => paths.map(path => ({ path, status: "modified" }))

const users = Array.from({ length: 6 }, (_, index) => `app/user${index}.ts`)
const files = ["app/page.ts", "app/page.test.ts", ...users, "billing/pay.ts", "common/table.ts"]

test("the guide ranks first package dependencies before widely used files and leaves violations to the check", () => {
	const shared = users.map(user => runtime(user, "common/table.ts"))
	const base = snapshot("a".repeat(40), files, shared)
	const violation: Diagnostic = {
		ruleId: "independent-modules/import-not-allowed",
		severity: "error",
		message: "import is not allowed",
		filePath: "billing/pay.ts",
		range: { start: { line: 7, column: 1, offset: 0 }, end: { line: 7, column: 2, offset: 1 } },
	}
	const head = snapshot("b".repeat(40), files, [
		...shared,
		runtime("app/page.ts", "billing/pay.ts"),
		runtime("app/page.test.ts", "common/table.ts"),
	], [violation])
	const report = compareReviews(base, head, modified("app/page.ts", "app/page.test.ts", "billing/pay.ts", "common/table.ts"))
	const guide = renderReviewGuide(report, { pullRequestUrl: "https://github.com/owner/repo/pull/12" })

	const rows = guide.split("\n").filter(line => line.startsWith("| [")).map(line => /`([^`]+)`/.exec(line)?.[1])
	assert.deepEqual(rows, ["app/page.ts", "common/table.ts"])
	assert.match(guide, /used by 6 files this PR does not change, in 1 other package/)
	assert.match(guide, /\*\*Package dependencies:\*\* `app` → `billing` \(new\)/)
	assert.equal(report.diagnostics.regressions.length, 1)
	assert.doesNotMatch(guide, /violation|import is not allowed/)

	const anchor = createHash("sha256").update("app/page.ts").digest("hex")
	assert.ok(guide.includes(`https://github.com/owner/repo/pull/12/files#diff-${anchor})`))
	assert.ok(guide.includes(`https://github.com/owner/repo/blob/${"b".repeat(40)}/app/user0.ts`))

	assert.deepEqual(report.dependencies.packages.map(({ from, to, status }) => [from, to, status]), [["app", "billing", "new"]])
})

test("package dependencies distinguish a type import becoming runtime, a removal and a renamed importer", () => {
	const base = snapshot("a".repeat(40), files, [
		type("app/page.ts", "billing/pay.ts"),
		runtime("billing/pay.ts", "common/table.ts"),
		runtime("app/user0.ts", "common/table.ts"),
	])
	const renamedFiles = files.map(file => file === "app/user0.ts" ? "app/renamed.ts" : file)
	const head = snapshot("b".repeat(40), renamedFiles, [
		runtime("app/page.ts", "billing/pay.ts"),
		runtime("app/renamed.ts", "common/table.ts"),
	])
	const report = compareReviews(base, head, [
		...modified("app/page.ts", "billing/pay.ts"),
		{ path: "app/renamed.ts", previousPath: "app/user0.ts", status: "renamed" },
	])
	assert.deepEqual(report.dependencies.packages.map(({ from, to, status }) => [from, to, status]), [
		["app", "billing", "new-runtime"],
		["billing", "common", "removed"],
	])
})

test("runtime consumers outrank a larger number of type-only consumers", () => {
	const all = [...files, "common/types.ts"]
	const base = snapshot("a".repeat(40), all, [
		...users.map(user => type(user, "common/types.ts")),
		runtime("app/user0.ts", "common/table.ts"),
	])
	const guide = renderReviewGuide(compareReviews(base, { ...base, revision: "b".repeat(40) }, modified("common/table.ts", "common/types.ts")))
	assert.ok(guide.indexOf("common/table.ts") < guide.indexOf("common/types.ts"))
	assert.match(guide, /used by 6 files this PR does not change, in 1 other package \(6 type-only\)/)
})

test("an isolated change produces one line without sections", () => {
	const base = snapshot("a".repeat(40), files, [])
	const guide = renderReviewGuide(compareReviews(base, { ...base, revision: "b".repeat(40) }, modified("app/page.ts")))
	assert.match(guide, /^### Review guide\n\nNo wider impact found in static imports\.\n\n<sub>/)
	assert.doesNotMatch(guide, /<details>/)
})

test("a pull request without analyzed files does not claim that its impact was checked", () => {
	const base = snapshot("a".repeat(40), files, [])
	const guide = renderReviewGuide(compareReviews(base, { ...base, revision: "b".repeat(40) }, modified("schema.sql")))
	assert.match(guide, /changes no files that Preen analyzes/)
	assert.doesNotMatch(guide, /No wider impact/)
})

test("a loosened rule is reported even when no source file changed", () => {
	const violation: Diagnostic = { ruleId: "independent-modules/import-not-allowed", severity: "error", message: "import is not allowed", filePath: "app/page.ts" }
	const original = { ...snapshot("a".repeat(40), files, [], [violation]), policies: [{ slice: "app", digest: "strict" }] }
	const loosePolicy = { ...original.policy!, fingerprint: "loose" }
	const baseline = { ...original, policy: loosePolicy, policies: [{ slice: "app", digest: "loose" }], diagnostics: [] }
	const current = { ...baseline, revision: "b".repeat(40) }
	const guide = renderReviewGuide(compare({ original, baseline, current, changes: modified("app/preen.config.ts") }))
	assert.match(guide, /\*\*Architecture rules changed\*\* for 1 package: `app`\. Without a code fix: 1 violation no longer reported\./)
	assert.doesNotMatch(guide, /changes no files/)
})

test("file names cannot inject markup and long lists stay within GitHub's comment limit", () => {
	const hostile = "common/a|b`<img src=x>@team.ts"
	const importers = Array.from({ length: 400 }, (_, index) => `app/${"long".repeat(40)}${index}.ts`)
	const targets = Array.from({ length: 30 }, (_, index) => `common/${"wide".repeat(40)}${index}.ts`)
	const all = [hostile, ...importers, ...targets]
	const edges = [hostile, ...targets].flatMap(target => importers.map(importer => runtime(importer, target)))
	const base = snapshot("a".repeat(40), all, edges)
	const guide = renderReviewGuide(compareReviews(base, { ...base, revision: "b".repeat(40) }, modified(hostile, ...targets)), {
		pullRequestUrl: "https://github.com/owner/repo/pull/12",
	})
	assert.ok(guide.length < 65_536)
	assert.match(guide, /<sub>Commit/)
	assert.ok(!guide.split("\n").filter(line => line.startsWith("<summary>")).some(line => line.includes("<img")))
	assert.throws(() => renderReviewGuide(compareReviews(base, base, []), { pullRequestUrl: "javascript:alert(1)" }), /invalid pull request URL/)
})
