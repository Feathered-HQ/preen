import { createHash } from "node:crypto"
import path from "node:path"
import { z } from "zod"
import {
	DIAGNOSTIC_RULE_IDS,
	type Diagnostic,
} from "../diagnostics/diagnostic.js"
import { buildDependencyGraph } from "../graph/build-dependency-graph.js"
import type { DependencyGraph } from "../graph/graph-types.js"
import { snapshotSchema } from "../graph/snapshot.js"
import { normalizeGraph } from "../graph/normalize-graph.js"
import { runChecks } from "../run-checks.js"
import { loadWorkspace } from "../workspace/load-workspace.js"

export type ReviewSnapshot = {
	schemaVersion: 1
	revision: string
	graph: DependencyGraph
	diagnostics: Diagnostic[]
	policies?: Array<{ slice: string; digest: string }>
}

export type DiagnosticPathChange = {
	path: string
	previousPath?: string
}

export type DiagnosticComparison = {
	introduced: Diagnostic[]
	resolved: Diagnostic[]
	existingCount: number
}

const diagnosticLocationSchema = z.object({
	line: z.number().int().nonnegative(),
	column: z.number().int().nonnegative(),
	offset: z.number().int().nonnegative(),
})

const diagnosticSchema = z.object({
	ruleId: z.enum(DIAGNOSTIC_RULE_IDS),
	severity: z.enum(["error", "warning"]),
	message: z.string(),
	filePath: z.string(),
	range: z
		.object({
			start: diagnosticLocationSchema,
			end: diagnosticLocationSchema,
		})
		.optional(),
})

const reviewSnapshotSchema = z.object({
	schemaVersion: z.literal(1),
	revision: z.string(),
	graph: snapshotSchema,
	diagnostics: z.array(diagnosticSchema),
	policies: z
		.array(z.object({ slice: z.string(), digest: z.string() }))
		.optional(),
})

const escapeRegExp = (value: string): string =>
	value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

const normalizeWorkspacePaths = (
	text: string,
	workspaceRoot: string,
): string => {
	const roots = [
		...new Set([workspaceRoot, workspaceRoot.replaceAll("\\", "/")]),
	]
		.filter((root) => root.length > 0)
		.sort((left, right) => right.length - left.length)
	let normalized = text
	for (const root of roots) {
		const pattern = new RegExp(
			`${escapeRegExp(root)}(?![A-Za-z0-9._-])([\\\\/][^\\s"'(),;]*)?`,
			"g",
		)
		normalized = normalized.replace(
			pattern,
			(_match, tail: string | undefined) => {
				if (tail === undefined) return "."
				const relative = tail.slice(1).split(/[\\/]/).join("/")
				return relative.length === 0 ? "." : relative
			},
		)
	}
	return normalized
}

const toWorkspaceRelativePosix = (
	workspaceRoot: string,
	projectCwd: string,
	filePath: string,
): string => {
	const absolutePath = path.isAbsolute(filePath)
		? filePath
		: path.resolve(projectCwd, filePath)
	return path.relative(workspaceRoot, absolutePath).split(path.sep).join("/")
}

const hashProjectConfig = (
	config: unknown,
	workspaceRoot: string,
): string => {
	const serialized = JSON.stringify(config, (_key, value) =>
		typeof value === "string"
			? normalizeWorkspacePaths(value, workspaceRoot)
			: value,
	)
	return createHash("sha256").update(serialized).digest("hex")
}

export const captureReviewSnapshot = async (
	cwd: string,
	revision: string,
): Promise<ReviewSnapshot> => {
	const workspace = await loadWorkspace(cwd)
	const graph = await buildDependencyGraph(workspace)
	const diagnostics: Diagnostic[] = []

	for (const project of workspace.projects) {
		const result = await runChecks({
			cwd: project.cwd,
			config: project.config,
		})
		for (const diagnostic of result.diagnostics) {
			diagnostics.push({
				...diagnostic,
				filePath: toWorkspaceRelativePosix(
					workspace.root,
					project.cwd,
					diagnostic.filePath,
				),
				message: normalizeWorkspacePaths(
					diagnostic.message,
					workspace.root,
				),
			})
		}
	}

	const policies = workspace.projects
		.map((project) => ({
			slice: project.slice.id,
			digest: hashProjectConfig(project.config, workspace.root),
		}))
		.sort((left, right) => left.slice.localeCompare(right.slice))

	return {
		schemaVersion: 1,
		revision,
		graph,
		diagnostics,
		policies,
	}
}

export const parseReviewSnapshot = (source: string): ReviewSnapshot => {
	let value: unknown
	try {
		value = JSON.parse(source)
	} catch (error) {
		throw new Error(`invalid review snapshot: ${(error as Error).message}`)
	}
	if (
		typeof value === "object" &&
		value !== null &&
		"schemaVersion" in value &&
		(value as { schemaVersion?: unknown }).schemaVersion !== 1
	) {
		throw new Error(
			`unsupported review snapshot schema version: ${String((value as { schemaVersion?: unknown }).schemaVersion)}`,
		)
	}
	const parsed = reviewSnapshotSchema.safeParse(value)
	if (!parsed.success) {
		throw new Error(
			`invalid review snapshot: ${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`,
		)
	}
	return { ...parsed.data, graph: normalizeGraph(parsed.data.graph) }
}

const normalizePosixPath = (value: string): string => {
	const normalized = path.posix.normalize(value.replaceAll("\\", "/"))
	return normalized.startsWith("./") ? normalized.slice(2) : normalized
}

const buildRenameMap = (
	changes: readonly DiagnosticPathChange[],
): Map<string, string> => {
	const renameByPreviousPath = new Map<string, string>()
	for (const change of changes) {
		if (change.previousPath === undefined) continue
		renameByPreviousPath.set(
			normalizePosixPath(change.previousPath),
			normalizePosixPath(change.path),
		)
	}
	return renameByPreviousPath
}

const diagnosticIdentity = (
	diagnostic: Diagnostic,
	renames?: ReadonlyMap<string, string>,
	pattern?: RegExp,
): string => {
	const file = normalizePosixPath(diagnostic.filePath)
	const message = diagnostic.message.replace(/\s+/g, " ").trim()
	return JSON.stringify([
		renames?.get(file) ?? file,
		diagnostic.ruleId,
		diagnostic.severity,
		pattern ? message.replace(pattern, (match) => renames!.get(match)!) : message,
	])
}

export const compareDiagnostics = (
	base: Diagnostic[],
	head: Diagnostic[],
	changes: readonly DiagnosticPathChange[],
): DiagnosticComparison => {
	const renameByPreviousPath = buildRenameMap(changes)
	const names = [...renameByPreviousPath.keys()].sort((a, b) => b.length - a.length)
	const pattern = names.length === 0 ? undefined : new RegExp(
		`(?<![A-Za-z0-9._/-])(?:${names.map(escapeRegExp).join("|")})(?![A-Za-z0-9._/-])`, "g",
	)
	const baseIdentities = base.map((item) => diagnosticIdentity(item, renameByPreviousPath, pattern))
	const headIdentities = head.map((item) => diagnosticIdentity(item))

	const baseCounts = new Map<string, number>()
	for (const identity of baseIdentities) {
		baseCounts.set(identity, (baseCounts.get(identity) ?? 0) + 1)
	}

	const introduced: Diagnostic[] = []
	let existingCount = 0
	for (const [index, identity] of headIdentities.entries()) {
		const available = baseCounts.get(identity) ?? 0
		if (available > 0) {
			baseCounts.set(identity, available - 1)
			existingCount += 1
		} else {
			introduced.push(head[index]!)
		}
	}

	const resolved: Diagnostic[] = []
	for (let index = baseIdentities.length - 1; index >= 0; index--) {
		const identity = baseIdentities[index]!
		const available = baseCounts.get(identity) ?? 0
		if (available > 0) {
			baseCounts.set(identity, available - 1)
			resolved.push(base[index]!)
		}
	}

	return { introduced, resolved: resolved.reverse(), existingCount }
}
