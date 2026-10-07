import { z } from "zod"

export const workspaceConfigSchema = z.object({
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
		})
		.default({ snapshot: ".preen/dependency-graph.snapshot.json" }),
})

export type WorkspaceConfig = z.infer<typeof workspaceConfigSchema>

export type UserWorkspaceConfig = {
	projects: string[]
	description?: string
	guidelines?: string[]
	graph?: { snapshot?: string }
	docs?: {
		layout?: "package" | "single"
		command?: string
		agentsFiles?: string[]
	}
}

export const defineWorkspace = (
	config: UserWorkspaceConfig,
): UserWorkspaceConfig => config
