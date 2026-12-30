import { z } from "zod"

const analysisProjectSchema = z.object({
	root: z.string().min(1),
	id: z.string().min(1),
	include: z.array(z.string().min(1)).min(1),
	ignorePatterns: z.array(z.string()).optional(),
	tsconfig: z.string().min(1).optional(),
})

const level = z.enum(["error", "warning", "info"])
export const reviewSettingsSchema = z.object({
	regressions: level.optional(),
	newCycles: level.optional(),
	unresolvedImports: level.optional(),
	lostCoverage: level.optional(),
	policyChanges: level.optional(),
	newlyDetected: level.optional(),
}).strict()

export type ReviewSettings = z.infer<typeof reviewSettingsSchema>

export const workspaceConfigSchema = z.object({
	review: reviewSettingsSchema.optional(),
	projects: z.array(z.string().min(1)).min(1),
	/** Workspace purpose, shown in the root AGENTS.md block. */
	description: z.string().optional(),
	/** Workspace conventions preen cannot check, listed as not enforced. */
	guidelines: z.array(z.string()).default([]),
	docs: z
		.object({
			layout: z.enum(["package", "single"]).default("package"),
			/** Command prefix agents should use, e.g. `pnpm exec preen`. Auto-detected from the lockfile. */
			command: z.string().min(1).optional(),
			/** Agent instruction filenames to write, e.g. ["AGENTS.md", "CLAUDE.md"]. */
			agentsFiles: z.array(z.string().min(1)).min(1).default(["AGENTS.md"]),
		})
		.default({ layout: "package", agentsFiles: ["AGENTS.md"] }),
	graph: z
		.object({
			snapshot: z.string().min(1).default(".preen/dependency-graph.snapshot.json"),
			includeTests: z.boolean().default(false),
			analysisProjects: z.array(analysisProjectSchema).optional(),
		})
		.default({
			snapshot: ".preen/dependency-graph.snapshot.json",
			includeTests: false,
		}),
})

export type WorkspaceConfig = z.infer<typeof workspaceConfigSchema>

export type AnalysisProjectConfig = z.infer<typeof analysisProjectSchema>

export type UserWorkspaceConfig = {
	review?: ReviewSettings
	projects: string[]
	description?: string
	guidelines?: string[]
	graph?: {
		snapshot?: string
		includeTests?: boolean
		analysisProjects?: AnalysisProjectConfig[]
	}
	docs?: {
		layout?: "package" | "single"
		command?: string
		agentsFiles?: string[]
	}
}

export const defineWorkspace = (
	config: UserWorkspaceConfig,
): UserWorkspaceConfig => config
