import path from "node:path"
import picomatch from "picomatch"

import type { ProjectStructureConfig } from "../../config/config-schema.js"
import { findWorkspaceRoot } from "../../config/find-workspace-root.js"
import { compileModulePattern, expandAllowPattern } from "../../config/pattern/module-pattern.js"
import { checkBannedPatterns } from "../banned-patterns/check-banned-patterns.js"
import {
	checkFolderPath,
	type FolderPathVerdict,
} from "../folder-structure/check-folder-structure.js"

export type ExplainFileResult = {
	filePath: string
	relative: string
	/** Whether folder structure + banned patterns accept this path (it need not exist). */
	placement?: FolderPathVerdict
	banned?: string[]
	matchedNamingRules: { filePattern: string; rules: string[]; reason?: string }[]
	matchedModuleRules: {
		module: string
		allowImportsFrom: string[]
		denyImportsFrom: string[]
		allowTypeImportsFrom?: string[]
		denyRuntimeImports?: Record<string, string[]>
		reason?: string
	}[]
	privateExport?: boolean
	ignored: boolean
	ignoreReason?: string
}

const toPosixRelative = (cwd: string, filePath: string): string =>
	path.relative(cwd, filePath).split(path.sep).join("/")

const namingRuleSummary = (rule: {
	requireFilenameMatchesExport?: boolean
	requireSingleExport?: boolean
	allowOnly?: readonly string[]
}): string[] => {
	const out: string[] = []
	if (rule.requireSingleExport === true) out.push("requireSingleExport")
	if (rule.requireFilenameMatchesExport === true)
		out.push("requireFilenameMatchesExport")
	if (rule.allowOnly !== undefined && rule.allowOnly.length > 0)
		out.push(`allowOnly: ${rule.allowOnly.join(", ")}`)
	return out
}

export const explainFile = (
	cwd: string,
	config: ProjectStructureConfig,
	filePath: string,
): ExplainFileResult => {
	const absolutePath = path.isAbsolute(filePath)
		? filePath.split(path.sep).join("/")
		: path.resolve(cwd, filePath).split(path.sep).join("/")
	const relative = toPosixRelative(cwd, absolutePath)

	const ignoreMatchers = config.ignorePatterns.map((pattern) => ({
		pattern,
		matcher: picomatch(pattern, { dot: true }),
	}))
	const ignoreHit = ignoreMatchers.find(({ matcher }) => matcher(relative))

	if (ignoreHit !== undefined) {
		return {
			filePath: absolutePath,
			relative,
			matchedNamingRules: [],
			matchedModuleRules: [],
			ignored: true,
			ignoreReason: ignoreHit.pattern,
		}
	}

	const matchedNamingRules = config.namingRules
		.filter((rule) => picomatch(rule.filePattern, { dot: true })(relative))
		.map((rule) => ({
			filePattern: rule.filePattern,
			rules: namingRuleSummary(rule),
			...(rule.reason !== undefined ? { reason: rule.reason } : {}),
		}))

	// Module pattern matching is workspace-relative — mirror the checker's
	// own resolution so explain reports what the actual run would see.
	const workspaceRoot =
		config.workspaceRoot !== undefined
			? path.resolve(cwd, config.workspaceRoot)
			: (findWorkspaceRoot(cwd) ?? cwd)
	const workspaceRelative = toPosixRelative(workspaceRoot, absolutePath)

	const matchedModuleRules = config.independentModules
		.map((rule) => ({
			rule,
			match: compileModulePattern(rule.module).matcher(workspaceRelative),
		}))
		.filter(({ match }) => match !== null)
		.map(({ rule, match }) => ({
			module: rule.module,
			allowImportsFrom: rule.allowImportsFrom.map((pattern) => expandAllowPattern(pattern, { selfModule: match! })),
			denyImportsFrom: (rule.denyImportsFrom ?? []).map((pattern) => expandAllowPattern(pattern, { selfModule: match! })),
			allowTypeImportsFrom: rule.allowTypeImportsFrom?.map((pattern) => expandAllowPattern(pattern, { selfModule: match! })),
			denyRuntimeImports: rule.denyRuntimeImports,
			...(rule.reason !== undefined ? { reason: rule.reason } : {}),
		}))

	const banned = checkBannedPatterns({
		cwd,
		files: [absolutePath],
		patterns: config.bannedPatterns,
	}).map((diagnostic) => diagnostic.message)

	return {
		filePath: absolutePath,
		relative,
		...(config.folderStructure !== undefined
			? { placement: checkFolderPath(cwd, config.folderStructure, relative) }
			: {}),
		banned,
		matchedNamingRules,
		matchedModuleRules,
		privateExport: config.privateExports?.some((pattern) => picomatch(pattern)(relative)),
		ignored: false,
	}
}

export const formatExplainResult = (
	result: ExplainFileResult,
	useColor: boolean,
): string => {
	const dim = useColor ? (s: string) => `\x1b[2m${s}\x1b[22m` : (s: string) => s
	const bold = useColor ? (s: string) => `\x1b[1m${s}\x1b[22m` : (s: string) => s

	const lines: string[] = []
	lines.push(bold(`File: ${result.relative}`))

	if (result.ignored) {
		lines.push(`  ${dim("ignored")} — matches ${result.ignoreReason}`)
		return lines.join("\n")
	}

	const placement = result.placement
	if (result.banned !== undefined && result.banned.length > 0) {
		lines.push(`  ✗ may not exist: ${result.banned.join("; ")}`)
	} else if (placement?.status === "disallowed") {
		lines.push(`  ✗ may not exist: "${placement.at}" is not allowed by the folder structure`)
		lines.push(`    allowed there: ${placement.allowed.join(", ") || "(nothing)"}`)
		if (placement.reason !== undefined) lines.push(`    reason: ${placement.reason}`)
	} else if (placement?.status === "allowed") {
		lines.push(`  ✓ may exist: matches ${placement.matched.join(" / ")}`)
	} else {
		lines.push(`  ${dim("✓ may exist: no folder structure constrains this path")}`)
	}

	if (result.privateExport) lines.push("  private: must not be exposed through package.json exports")
	if (result.matchedNamingRules.length === 0) {
		lines.push(`  ${dim("no naming rules match")}`)
	} else {
		lines.push("")
		lines.push(bold("Naming rules:"))
		for (const matched of result.matchedNamingRules) {
			lines.push(`  pattern: ${matched.filePattern}`)
			for (const rule of matched.rules) {
				lines.push(`    • ${rule}`)
			}
			if (matched.reason !== undefined) lines.push(`    reason: ${matched.reason}`)
		}
	}

	if (result.matchedModuleRules.length === 0) {
		lines.push("")
		lines.push(`  ${dim("no import rules match")}`)
	} else {
		lines.push("")
		lines.push(bold("Import rules:"))
		for (const matched of result.matchedModuleRules) {
			lines.push(`  module: ${matched.module}`)
			if (matched.reason !== undefined) lines.push(`    reason: ${matched.reason}`)
			lines.push(`    allowImportsFrom:`)
			for (const item of matched.allowImportsFrom) {
				lines.push(`      ✓ ${item}`)
			}
			for (const item of matched.allowTypeImportsFrom ?? []) lines.push("      + type only: " + item)
			for (const [source, names] of Object.entries(matched.denyRuntimeImports ?? {})) {
				lines.push("    forbidden runtime imports from " + source + ": " + names.join(", "))
			}
			if (matched.denyImportsFrom.length > 0) {
				lines.push(`    denyImportsFrom:`)
				for (const item of matched.denyImportsFrom) {
					lines.push(`      ✗ ${item}`)
				}
			}
		}
	}

	return lines.join("\n")
}
