import fs from "node:fs"
import path from "node:path"
import { glob } from "tinyglobby"
import { extractImports } from "../checkers/independent-modules/extract-imports.js"
import { createResolver } from "../checkers/independent-modules/create-resolver.js"
import { parseSourceFile } from "../checkers/naming-rules/parse-source-file.js"
import type { LoadedWorkspace } from "../workspace/load-workspace.js"
import type { AnalysisProjectConfig } from "../workspace/workspace-schema.js"
import {
	DEPENDENCY_GRAPH_SCHEMA_VERSION,
	type DependencyGraph,
	type GraphFile,
	type GraphSlice,
} from "./graph-types.js"
import { normalizeGraph } from "./normalize-graph.js"

export type GraphWorkspace = {
	root: string
	projects: Omit<LoadedWorkspace["projects"][number], "configPath">[]
	config: Pick<LoadedWorkspace["config"], "graph">
}

const absoluteKey = (value: string): string => {
	const absolute = path.resolve(value).split(path.sep).join("/")
	return process.platform === "win32" ? absolute.toLowerCase() : absolute
}
const relativePosix = (from: string, value: string): string =>
	path.relative(from, value).split(path.sep).join("/")

const isWithin = (parent: string, child: string): boolean => {
	const relative = path.relative(parent, child)
	return (
		relative === "" ||
		(relative !== ".." &&
			!relative.startsWith(`..${path.sep}`) &&
			!path.isAbsolute(relative))
	)
}

const TEST_ONLY_IGNORE_PATTERN = /(?:^|\/)\*\.test\.(?:\{ts,tsx\}|ts|tsx)$/
const withoutTestOnlyIgnores = (patterns: string[]): string[] =>
	patterns.filter((pattern) => !TEST_ONLY_IGNORE_PATTERN.test(pattern))

type GraphProject = {
	cwd: string
	slice: GraphSlice
	include: string[]
	ignorePatterns: string[]
	tsconfig?: string
	validateAnalysisClaims: boolean
}

const resolveAnalysisProject = (
	workspace: GraphWorkspace,
	analysis: AnalysisProjectConfig,
): { absoluteRoot: string; root: string } => {
	const absoluteRoot = path.resolve(workspace.root, analysis.root)
	if (!isWithin(workspace.root, absoluteRoot)) {
		throw new Error(
			`analysis project "${analysis.id}" root is outside workspace: ${analysis.root}`,
		)
	}
	if (!fs.existsSync(absoluteRoot) || !fs.statSync(absoluteRoot).isDirectory()) {
		throw new Error(
			`analysis project "${analysis.id}" root does not exist: ${analysis.root}`,
		)
	}
	if (!isWithin(fs.realpathSync(workspace.root), fs.realpathSync(absoluteRoot))) {
		throw new Error(
			`analysis project "${analysis.id}" root is outside workspace: ${analysis.root}`,
		)
	}
	return {
		absoluteRoot,
		root: relativePosix(workspace.root, absoluteRoot) || ".",
	}
}

const buildGraphProjects = (workspace: GraphWorkspace): GraphProject[] => {
	const includeTests = workspace.config.graph.includeTests ?? false
	const graphProjects: GraphProject[] = workspace.projects.map((project) => ({
		cwd: project.cwd,
		slice: project.slice,
		include: project.config.include,
		ignorePatterns: includeTests
			? withoutTestOnlyIgnores(project.config.ignorePatterns)
			: project.config.ignorePatterns,
		tsconfig: project.config.tsconfig,
		validateAnalysisClaims: false,
	}))
	const analysisProjects = workspace.config.graph.analysisProjects ?? []
	if (analysisProjects.length === 0) return graphProjects

	const seenIds = new Set<string>()
	const seenRoots = new Set<string>()

	for (const analysis of analysisProjects) {
		const { absoluteRoot, root } = resolveAnalysisProject(workspace, analysis)
		const rootKey = absoluteKey(absoluteRoot)
		if (seenIds.has(analysis.id)) {
			throw new Error(`duplicate analysis project request id: ${analysis.id}`)
		}
		if (seenRoots.has(rootKey)) {
			throw new Error(`duplicate analysis project request root: ${root}`)
		}
		seenIds.add(analysis.id)
		seenRoots.add(rootKey)

		const existingIndexById = workspace.projects.findIndex(
			(project) => project.slice.id === analysis.id,
		)
		const existingIndexByRoot = workspace.projects.findIndex(
			(project) => absoluteKey(project.cwd) === rootKey,
		)
		if (existingIndexById !== -1) {
			const existing = workspace.projects[existingIndexById]!
			if (absoluteKey(existing.cwd) !== rootKey) {
				throw new Error(
					`analysis project id conflicts with existing slice root: ${analysis.id} at ${root} (existing root: ${existing.slice.root})`,
				)
			}
		}
		if (existingIndexByRoot !== -1) {
			const existing = workspace.projects[existingIndexByRoot]!
			if (existing.slice.id !== analysis.id) {
				throw new Error(
					`analysis project root conflicts with existing slice id: ${root} (existing id: ${existing.slice.id})`,
				)
			}
		}

		const project = {
			cwd: absoluteRoot,
			slice: { id: analysis.id, root },
			include: analysis.include,
			ignorePatterns: analysis.ignorePatterns ?? [],
			tsconfig: analysis.tsconfig,
			validateAnalysisClaims: true,
		}
		if (existingIndexById === -1) graphProjects.push(project)
		else graphProjects[existingIndexById] = project
	}

	return graphProjects
}

const validateAnalysisMatches = (
	project: GraphProject,
	matches: string[],
	workspaceRoot: string,
	realWorkspaceRoot: string,
): void => {
	if (matches.length === 0) {
		throw new Error(
			`analysis project "${project.slice.id}" claims no files after filters`,
		)
	}
	for (const absolute of matches) {
		if (
			!isWithin(workspaceRoot, absolute) ||
			!isWithin(realWorkspaceRoot, fs.realpathSync(absolute))
		) {
			throw new Error(
				`analysis project "${project.slice.id}" claims file outside workspace: ${absolute}`,
			)
		}
	}
}

export const buildDependencyGraph = async (
	workspace: GraphWorkspace,
	options: { allowEmptyAnalysisProjects?: boolean } = {},
): Promise<DependencyGraph> => {
	const graphProjects = buildGraphProjects(workspace)
	const realWorkspaceRoot = fs.realpathSync(workspace.root)
	const claimedFiles = new Map<
		string,
		{ absolute: string; file: GraphFile; projectIndex: number }
	>()

	for (const [projectIndex, project] of graphProjects.entries()) {
		const matches = await glob(project.include, {
			cwd: project.cwd,
			absolute: true,
			ignore: project.ignorePatterns,
			dot: false,
			onlyFiles: true,
		})
		if (project.validateAnalysisClaims && (matches.length || !options.allowEmptyAnalysisProjects)) {
			validateAnalysisMatches(
				project,
				matches,
				workspace.root,
				realWorkspaceRoot,
			)
		}
		for (const absolute of matches) {
			const key = absoluteKey(absolute)
			if (claimedFiles.has(key)) {
				throw new Error(`source file is claimed by multiple slices: ${absolute}`)
			}
			claimedFiles.set(key, {
				absolute,
				file: {
					id: relativePosix(workspace.root, absolute),
					slice: project.slice.id,
				},
				projectIndex,
			})
		}
	}

	const graph: DependencyGraph = {
		schemaVersion: DEPENDENCY_GRAPH_SCHEMA_VERSION,
		slices: graphProjects.map((project) => project.slice),
		files: [...claimedFiles.values()].map((item) => item.file),
		edges: [],
		unresolvedImports: [],
	}
	const resolvers = graphProjects.map((project) =>
		createResolver({ cwd: project.cwd, tsconfig: project.tsconfig }),
	)

	for (const item of claimedFiles.values()) {
		const parsed = parseSourceFile(item.absolute)
		for (const importSite of extractImports(parsed.program)) {
			const resolved = resolvers[item.projectIndex]!.resolve(
				item.absolute,
				importSite.source,
			)
			if ("external" in resolved) continue
			if ("error" in resolved) {
				if (
					importSite.source.startsWith(".") ||
					importSite.source.startsWith("/")
				) {
					graph.unresolvedImports.push({
						from: item.file.id,
						specifier: importSite.source,
					})
				}
				continue
			}
			const target = claimedFiles.get(absoluteKey(resolved.resolved))
			if (target === undefined) continue
			graph.edges.push({
				from: item.file.id,
				to: target.file.id,
				kind: importSite.kind,
			})
		}
	}

	return normalizeGraph(graph)
}
