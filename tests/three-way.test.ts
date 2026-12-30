import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { analyze, captureReviewSnapshot, compare, evaluateReview, loadPolicy, parseReviewSnapshot, renderReview, reviewFailed } from "../src/index.js"

const writeWorkspace = (root: string, rules: { bannedPatterns?: string[]; ignorePatterns?: string[] }, settings = {}) => {
	fs.mkdirSync(path.join(root, "src"), { recursive: true })
	fs.writeFileSync(path.join(root, "preen.workspace.ts"), `export default ${JSON.stringify({ projects: ["preen.config.ts"], review: settings })}`)
	fs.writeFileSync(path.join(root, "preen.config.ts"), `export default ${JSON.stringify({ ...rules, graph: { sliceId: "library" } })}`)
	fs.writeFileSync(path.join(root, "src", "old.ts"), "export const value = 1")
	fs.writeFileSync(path.join(root, "src", "caller.ts"), 'import { value } from "./old"; export const result = value')
}

test("policy replay separates pre-existing violations and imports from genuine regressions under trusted settings", async context => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "preen-three-"))
	context.after(() => fs.rmSync(root, { force: true, recursive: true }))
	const source = path.join(root, "base")
	const head = path.join(root, "head")
	writeWorkspace(source, { ignorePatterns: ["src/old.ts"] }, { regressions: "error" })
	writeWorkspace(head, { bannedPatterns: ["src/{old,new}.ts"] }, { regressions: "info" })
	fs.writeFileSync(path.join(head, "src", "new.ts"), 'import { value } from "./old"; export const added = value')
	const original = await captureReviewSnapshot(source, "before")
	const current = parseReviewSnapshot(JSON.stringify(await captureReviewSnapshot(head, "after")))
	const policy = await loadPolicy({ cwd: head })
	assert.equal(policy.fingerprint, current.policy?.fingerprint)
	assert.ok(!JSON.stringify(policy).includes(head))
	const baseline = await analyze({ source, revision: "before", policy })
	const report = compare({ original, baseline, current, changes: [
		{ path: "preen.config.ts", status: "modified" },
		{ path: "src/new.ts", status: "added" },
	] })
	assert.deepEqual(report.diagnostics.newlyDetected.map(item => item.filePath), ["src/old.ts"])
	assert.deepEqual(report.diagnostics.regressions.map(item => item.filePath), ["src/new.ts"])
	assert.deepEqual(report.dependencies.newlyObserved.map(edge => edge.from), ["src/caller.ts"])
	assert.deepEqual(report.dependencies.added.map(edge => edge.from), ["src/new.ts"])
	assert.deepEqual(report.coverage.gained, ["src/old.ts"])
	assert.equal(evaluateReview(report).passed, false)
	assert.equal(evaluateReview(report, { newlyDetected: "warning" }).warnings[0]?.count, 1)
	assert.match(renderReview(report), /1 newly detected/)
	assert.throws(() => compare({ original, baseline: current, current, changes: [] }), /original source/)
	assert.throws(() => compare({ original, baseline: original, current, changes: [] }), /current policy/)
	const reverse = compare({
		original: current,
		baseline: await analyze({ source: head, revision: "after", policy: original.policy! }),
		current: original,
		changes: [{ path: "src/new.ts", status: "deleted" }, { path: "preen.config.ts", status: "modified" }],
	})
	assert.equal(reverse.diagnostics.noLongerDetected.length, 2)
	assert.equal(reverse.diagnostics.resolved.length, 0)
	assert.deepEqual(reverse.coverage.lostCoverage, ["src/old.ts"])
	assert.equal(reviewFailed(reverse, "lost-coverage"), true)
	assert.deepEqual(reverse.policyChanges, ["library"])
	assert.deepEqual(reverse.policyFiles, ["preen.config.ts"])
})

test("an added project has no prior source; its violations belong to the change", async context => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "preen-added-"))
	context.after(() => fs.rmSync(root, { force: true, recursive: true }))
	const source = path.join(root, "base")
	const head = path.join(root, "head")
	writeWorkspace(source, {})
	writeWorkspace(head, {})
	fs.writeFileSync(path.join(head, "preen.workspace.ts"), 'export default { projects: ["preen.config.ts", "extra/preen.config.ts"] }')
	fs.mkdirSync(path.join(head, "extra", "src"), { recursive: true })
	fs.writeFileSync(path.join(head, "extra", "preen.config.ts"), 'export default { bannedPatterns: ["src/**"] }')
	fs.writeFileSync(path.join(head, "extra", "src", "new.ts"), "export const value = 1")
	const original = await captureReviewSnapshot(source, "before")
	const current = await captureReviewSnapshot(head, "after")
	const baseline = await analyze({ source, policy: current.policy!, revision: "before", mode: "baseline" })
	const report = compare({ original, baseline, current, changes: [{ path: "extra/src/new.ts", status: "added" }] })
	assert.deepEqual(report.coverage.absentBaseProjects, ["extra"])
	assert.deepEqual(report.diagnostics.regressions.map(item => item.filePath), ["extra/src/new.ts"])
	assert.equal(report.diagnostics.newlyDetected.length, 0)
	await assert.rejects(analyze({ source, policy: current.policy! }), /missing policy projects/)
})
