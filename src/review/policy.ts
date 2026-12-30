import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { z } from "zod"
import { configSchema } from "../config/config-schema.js"
import { loadWorkspace } from "../workspace/load-workspace.js"
import { workspaceConfigSchema } from "../workspace/workspace-schema.js"

const escapeRegExp = (value: string): string =>
	value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

export const normalizeWorkspacePaths = (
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

const policyBody = z.object({
	schemaVersion: z.literal(1),
	projects: z.array(z.object({ id: z.string().min(1), root: z.string().min(1), config: configSchema })),
	analysis: workspaceConfigSchema.shape.graph,
	review: workspaceConfigSchema.shape.review,
})

const fingerprint = (body: z.infer<typeof policyBody>) =>
	createHash("sha256").update(JSON.stringify(body)).digest("hex")

export type ArchitecturePolicy = z.infer<typeof policyBody> & { fingerprint: string }

export const policySchema: z.ZodType<ArchitecturePolicy> = policyBody.extend({ fingerprint: z.string() }).refine(
	({ fingerprint: expected, ...body }) => fingerprint(body) === expected,
	"policy fingerprint mismatch",
)

const relative = (root: string, value: string) => {
	const result = path.relative(root, value)
	if (result === ".." || result.startsWith(`..${path.sep}`) || path.isAbsolute(result)) {
		throw new Error(`policy path outside workspace: ${value}`)
	}
	return result.split(path.sep).join("/") || "."
}

const portablePath = (root: string, cwd: string, value: string) => {
	const absolute = path.resolve(cwd, value)
	relative(root, absolute)
	return path.relative(cwd, absolute).split(path.sep).join("/") || "."
}

export const loadPolicy = async ({ cwd }: { cwd: string }): Promise<ArchitecturePolicy> => {
	const workspace = await loadWorkspace(cwd)
	const { root } = workspace
	const projects = workspace.projects.map(project => {
		const config = structuredClone(project.config)
		const resolve = (value: string) => portablePath(root, project.cwd, value)
		config.root = resolve(config.root)
		if (config.workspaceRoot) config.workspaceRoot = resolve(config.workspaceRoot)
		if (config.tsconfig) config.tsconfig = resolve(config.tsconfig)
		if (config.folderStructure) config.folderStructure.root = resolve(config.folderStructure.root)
		return { id: project.slice.id, root: relative(root, project.cwd), config }
	})
	const { includeTests, analysisProjects } = workspace.config.graph
	const analysis = {
		includeTests,
		analysisProjects: analysisProjects?.map(project => ({
			...project,
			root: portablePath(root, root, project.root),
			tsconfig: project.tsconfig && portablePath(root, path.resolve(root, project.root), project.tsconfig),
		})),
	}
	const posixRoot = root.replaceAll("\\", "/")
	const serialized = JSON.stringify({
		schemaVersion: 1, projects, analysis, review: workspace.config.review,
	}, (_key, value) => typeof value === "string" && (value.includes(root) || value.includes(posixRoot))
		? normalizeWorkspacePaths(value, root) : value)
	const body = policyBody.parse(JSON.parse(serialized))
	return { ...body, fingerprint: fingerprint(body) }
}

export const bindPolicy = (source: string, policy: ArchitecturePolicy) => {
	const missingProjects = new Set<string>()
	const root = path.resolve(source)
	const realRoot = fs.realpathSync(root)
	const available = (project: { id: string; root: string }) => {
		const cwd = path.resolve(root, project.root)
		relative(root, cwd)
		if (!fs.existsSync(cwd)) {
			missingProjects.add(project.id)
			return false
		}
		relative(realRoot, fs.realpathSync(cwd))
		return true
	}
	const projects = policy.projects.filter(available).map(({ id, root: projectRoot, config }) => {
		const cwd = path.resolve(root, projectRoot)
		return { cwd, config, slice: { id, root: projectRoot } }
	})
	const graph = { ...policy.analysis, analysisProjects: policy.analysis.analysisProjects?.filter(available) }
	return { root, projects, config: { graph }, missingProjects: [...missingProjects] }
}
