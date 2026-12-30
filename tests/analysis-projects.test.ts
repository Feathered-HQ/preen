import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { buildDependencyGraph } from "../src/graph/index.js"
import { loadWorkspace } from "../src/workspace/index.js"

const writeFiles = (root: string, files: Record<string, string>): void => {
	for (const [relativePath, content] of Object.entries(files)) {
		const absolute = path.join(root, relativePath)
		fs.mkdirSync(path.dirname(absolute), { recursive: true })
		fs.writeFileSync(absolute, content)
	}
}

const createWorkspace = (files: Record<string, string>) => {
	const parent = fs.mkdtempSync(path.join(os.tmpdir(), "preen-analysis-"))
	const root = path.join(parent, "workspace")
	fs.mkdirSync(root, { recursive: true })
	writeFiles(root, files)
	return {
		parent,
		root,
		cleanup: () => fs.rmSync(parent, { recursive: true, force: true }),
	}
}

const workspaceConfig = (
	projects: string[],
	analysisProjects?: unknown[],
	graphOptions: Record<string, unknown> = {},
): string =>
	`export default ${JSON.stringify({
		projects,
		graph: {
			snapshot: ".preen/dependency-graph.snapshot.json",
			...graphOptions,
			...(analysisProjects === undefined ? {} : { analysisProjects }),
		},
	})}\n`

const packageConfig = (sliceId: string, extra: Record<string, unknown> = {}) =>
	`export default ${JSON.stringify({
		include: ["src/**/*.ts"],
		graph: { sliceId },
		...extra,
	})}\n`

const expectGraphError = async (
	files: Record<string, string>,
	pattern: RegExp,
	setup?: (root: string, parent: string) => void,
): Promise<void> => {
	const workspaceRoot = createWorkspace(files)
	try {
		setup?.(workspaceRoot.root, workspaceRoot.parent)
		const workspace = await loadWorkspace(workspaceRoot.root)
		await assert.rejects(() => buildDependencyGraph(workspace), pattern)
	} finally {
		workspaceRoot.cleanup()
	}
}

test("analysis projects override existing scanning filters and add graph-only slices", async () => {
	const workspaceRoot = createWorkspace({
		"preen.workspace.ts": workspaceConfig(
			["packages/*/preen.config.ts"],
			[
				{
					root: "packages/app",
					id: "app",
					include: ["src/**/*.ts", "tests/**/*.test.ts"],
				},
				{
					root: "tools/analyzer",
					id: "analyzer",
					include: ["src/**/*.ts", "tests/**/*.test.ts", "missing/**/*.ts"],
				},
			],
		),
		"packages/app/preen.config.ts": packageConfig("app", {
			ignorePatterns: ["**/*.test.ts"],
		}),
		"packages/app/tsconfig.json": "{}",
		"packages/app/src/main.ts":
			'import { util } from "../../shared/src/util.js"\nexport const main = util\n',
		"packages/app/tests/main.test.ts":
			'import { main } from "../src/main.js"\nexport const test = main\n',
		"packages/shared/preen.config.ts": packageConfig("shared"),
		"packages/shared/tsconfig.json": "{}",
		"packages/shared/src/util.ts": "export const util = 1\n",
		"tools/analyzer/src/index.ts":
			'import { util } from "../../../packages/shared/src/util.js"\nexport const analyze = util\n',
		"tools/analyzer/tests/index.test.ts":
			'import { analyze } from "../src/index.js"\nexport const test = analyze\n',
	})
	try {
		const workspace = await loadWorkspace(workspaceRoot.root)
		const graph = await buildDependencyGraph(workspace)

		assert.deepEqual(graph.slices, [
			{ id: "analyzer", root: "tools/analyzer" },
			{ id: "app", root: "packages/app" },
			{ id: "shared", root: "packages/shared" },
		])
		assert.deepEqual(graph.files, [
			{ id: "packages/app/src/main.ts", slice: "app" },
			{ id: "packages/app/tests/main.test.ts", slice: "app" },
			{ id: "packages/shared/src/util.ts", slice: "shared" },
			{ id: "tools/analyzer/src/index.ts", slice: "analyzer" },
			{ id: "tools/analyzer/tests/index.test.ts", slice: "analyzer" },
		])
		assert.deepEqual(graph.edges, [
			{
				from: "packages/app/src/main.ts",
				to: "packages/shared/src/util.ts",
				kind: "runtime",
			},
			{
				from: "packages/app/tests/main.test.ts",
				to: "packages/app/src/main.ts",
				kind: "runtime",
			},
			{
				from: "tools/analyzer/src/index.ts",
				to: "packages/shared/src/util.ts",
				kind: "runtime",
			},
			{
				from: "tools/analyzer/tests/index.test.ts",
				to: "tools/analyzer/src/index.ts",
				kind: "runtime",
			},
		])
		assert.deepEqual(graph.unresolvedImports, [])
		assert.deepEqual(
			workspace.projects.map((project) => project.config.ignorePatterns),
			[["**/*.test.ts"], []],
		)
		assert.deepEqual(
			workspace.projects.map((project) => project.config.include),
			[["src/**/*.ts"], ["src/**/*.ts"]],
		)
	} finally {
		workspaceRoot.cleanup()
	}
})

test("analysis projects reject id and root conflicts with existing slices", async () => {
	await expectGraphError(
		{
			"preen.workspace.ts": workspaceConfig(
				["packages/*/preen.config.ts"],
				[
					{
						root: "packages/b",
						id: "a",
						include: ["src/**/*.ts"],
					},
				],
			),
			"packages/a/preen.config.ts": packageConfig("a"),
			"packages/a/src/index.ts": "export const a = 1\n",
			"packages/b/preen.config.ts": packageConfig("b"),
			"packages/b/src/index.ts": "export const b = 1\n",
		},
		/conflicts with existing slice root/,
	)
	await expectGraphError(
		{
			"preen.workspace.ts": workspaceConfig(
				["packages/*/preen.config.ts"],
				[
					{
						root: "packages/a",
						id: "other",
						include: ["src/**/*.ts"],
					},
				],
			),
			"packages/a/preen.config.ts": packageConfig("a"),
			"packages/a/src/index.ts": "export const a = 1\n",
		},
		/conflicts with existing slice id/,
	)
})

test("analysis projects reject missing and out-of-workspace roots", async () => {
	await expectGraphError(
		{
			"preen.workspace.ts": workspaceConfig(
				["packages/*/preen.config.ts"],
				[
					{
						root: "packages/missing",
						id: "missing",
						include: ["src/**/*.ts"],
					},
				],
			),
			"packages/a/preen.config.ts": packageConfig("a"),
			"packages/a/src/index.ts": "export const a = 1\n",
		},
		/root does not exist/,
	)
	await expectGraphError(
		{
			"preen.workspace.ts": workspaceConfig(
				["packages/*/preen.config.ts"],
				[
					{
						root: "../outside",
						id: "outside",
						include: ["src/**/*.ts"],
					},
				],
			),
			"packages/a/preen.config.ts": packageConfig("a"),
			"packages/a/src/index.ts": "export const a = 1\n",
		},
		/root is outside workspace/,
		(_root, parent) => {
			writeFiles(path.join(parent, "outside"), {
				"src/index.ts": "export const outside = 1\n",
			})
		},
	)
})

test("analysis projects reject missing and out-of-workspace claims", async () => {
	await expectGraphError(
		{
			"preen.workspace.ts": workspaceConfig(
				["packages/*/preen.config.ts"],
				[
					{
						root: "packages/b",
						id: "b",
						include: ["src/**/*.ts"],
					},
				],
			),
			"packages/a/preen.config.ts": packageConfig("a"),
			"packages/a/src/index.ts": "export const a = 1\n",
			"packages/b/README.md": "no source\n",
		},
		/claims no files after filters/,
	)
	await expectGraphError(
		{
			"preen.workspace.ts": workspaceConfig(
				["packages/*/preen.config.ts"],
				[
					{
						root: "packages/b",
						id: "b",
						include: ["src/**/*.ts", "../../../outside/**/*.ts"],
					},
				],
			),
			"packages/a/preen.config.ts": packageConfig("a"),
			"packages/a/src/index.ts": "export const a = 1\n",
			"packages/b/src/index.ts": "export const b = 1\n",
		},
		/claims file outside workspace/,
		(_root, parent) => {
			writeFiles(path.join(parent, "outside"), {
				"src/index.ts": "export const outside = 1\n",
			})
		},
	)
})

test("graph.includeTests includes standard tests without bypassing non-test ignores", async () => {
	const files = (includeTests: boolean): Record<string, string> => ({
		"preen.workspace.ts": workspaceConfig(
			["packages/*/preen.config.ts"],
			undefined,
			includeTests ? { includeTests: true } : {},
		),
		"packages/app/preen.config.ts": `export default ${JSON.stringify({
			include: ["**/*.{ts,tsx}"],
			ignorePatterns: [
				"node_modules/**",
				"dist/**",
				"preen.config.ts",
				"**/*.test.{ts,tsx}",
				"**/*.gen.ts",
			],
			graph: { sliceId: "app" },
		})}\n`,
		"packages/app/src/main.ts": "export const main = 1\n",
		"packages/app/src/main.test.ts":
			'import { main } from "./main.js"\nexport const test = main\n',
		"packages/app/src/main.gen.ts": "export const generated = 1\n",
		"packages/app/node_modules/dep/index.ts": "export const dep = 1\n",
	})

	const excludedWorkspace = createWorkspace(files(false))
	try {
		const workspace = await loadWorkspace(excludedWorkspace.root)
		const graph = await buildDependencyGraph(workspace)
		assert.deepEqual(graph.files, [
			{ id: "packages/app/src/main.ts", slice: "app" },
		])
	} finally {
		excludedWorkspace.cleanup()
	}

	const includedWorkspace = createWorkspace(files(true))
	try {
		const workspace = await loadWorkspace(includedWorkspace.root)
		const graph = await buildDependencyGraph(workspace)
		assert.deepEqual(graph.files, [
			{ id: "packages/app/src/main.test.ts", slice: "app" },
			{ id: "packages/app/src/main.ts", slice: "app" },
		])
		assert.deepEqual(graph.edges, [
			{
				from: "packages/app/src/main.test.ts",
				to: "packages/app/src/main.ts",
				kind: "runtime",
			},
		])
	} finally {
		includedWorkspace.cleanup()
	}
})

test("analysis projects reject duplicate requests and overlapping claims", async () => {
	const analysis = {
		root: "packages/b",
		id: "b",
		include: ["src/**/*.ts"],
	}
	await expectGraphError(
		{
			"preen.workspace.ts": workspaceConfig(
				["packages/*/preen.config.ts"],
				[analysis, { ...analysis }],
			),
			"packages/a/preen.config.ts": packageConfig("a"),
			"packages/a/src/index.ts": "export const a = 1\n",
			"packages/b/preen.config.ts": packageConfig("b"),
			"packages/b/src/index.ts": "export const b = 1\n",
		},
		/duplicate analysis project request/,
	)
	await expectGraphError(
		{
			"preen.workspace.ts": workspaceConfig(
				["packages/*/preen.config.ts"],
				[
					{
						root: "packages/b",
						id: "b",
						include: ["src/**/*.ts"],
					},
				],
			),
			"packages/a/preen.config.ts": packageConfig("a", {
				include: ["src/**/*.ts", "../b/src/**/*.ts"],
			}),
			"packages/a/src/index.ts": "export const a = 1\n",
			"packages/b/preen.config.ts": packageConfig("b"),
			"packages/b/src/index.ts": "export const b = 1\n",
		},
		/claimed by multiple slices/,
	)
})
