import fs from "node:fs"
import path from "node:path"
import picomatch from "picomatch"
import { matchesCase } from "../../config/case-style.js"
import {
	compileNamePattern,
	describeNameSpec,
	type NamePatternContext,
} from "../../config/pattern/name-pattern.js"
import type {
	FolderEntry,
	FolderRule,
	FolderStructureConfig,
	NameSpec,
} from "../../config/config-schema.js"
import type { Diagnostic } from "../../diagnostics/diagnostic.js"
import { errorDiagnostic, withReason } from "../../diagnostics/diagnostic.js"

type EvaluatedEntry = {
	source: FolderEntry
	resolvedName?: NameSpec
	resolvedChildren?: FolderEntry[]
	rule?: FolderRule
}

const resolveEntry = (
	entry: FolderEntry,
	rules: Record<string, FolderRule> | undefined,
): EvaluatedEntry => {
	if (entry.ruleId === undefined) {
		return { source: entry, resolvedName: entry.name, resolvedChildren: entry.children }
	}
	if (rules === undefined || rules[entry.ruleId] === undefined) {
		return { source: entry }
	}
	const rule = rules[entry.ruleId]
	return {
		source: entry,
		resolvedName: entry.name ?? rule?.name,
		resolvedChildren: entry.children ?? rule?.children,
		rule,
	}
}

const matchEntryName = (
	actualName: string,
	spec: NameSpec | undefined,
	context: NamePatternContext,
): boolean => {
	if (spec === undefined) return true
	if (typeof spec === "string") {
		const compiled = compileNamePattern(spec, context)
		return compiled.regex.test(actualName)
	}
	if ("case" in spec) {
		const stem = stemForCase(actualName)
		return matchesCase(stem, spec.case)
	}
	if ("regex" in spec) {
		return new RegExp(spec.regex).test(actualName)
	}
	return false
}

const allowedNames = (entries: EvaluatedEntry[]): string[] =>
	entries
		.filter((entry) => entry.source.disallow !== true)
		.map((entry) => describeNameSpec(entry.resolvedName))

const allowedHint = (entries: EvaluatedEntry[]): string => {
	const names = allowedNames(entries)
	return names.length === 0 ? "nothing is allowed here" : `allowed here: ${names.join(", ")}`
}

export type FolderPathVerdict =
	| { status: "allowed"; matched: string[] }
	| { status: "unconstrained" }
	| { status: "disallowed"; at: string; allowed: string[]; reason?: string }

/**
 * Would `relativePath` (cwd-relative, may not exist yet) be accepted by the
 * folder structure? Mirrors the walk in `checkFolderStructure`.
 */
export const checkFolderPath = (
	cwd: string,
	config: FolderStructureConfig,
	relativePath: string,
): FolderPathVerdict => {
	const rootRelative = path.relative(cwd, path.resolve(cwd, config.root)).split(path.sep).join("/")
	const posix = relativePath.split(path.sep).join("/")
	const inside = rootRelative === "" ? posix : posix.startsWith(`${rootRelative}/`) ? posix.slice(rootRelative.length + 1) : null
	if (inside === null || inside === "") return { status: "unconstrained" }
	const segments = inside.split("/")
	let entries = config.structure
	let folderName = path.basename(path.resolve(cwd, config.root))
	const matched: string[] = []
	for (let index = 0; index < segments.length; index += 1) {
		const segment = segments[index]!
		const evaluated = entries.map((entry) => resolveEntry(entry, config.rules))
		const hit = evaluated.find((entry) =>
			matchEntryName(segment, entry.resolvedName, { folderName, parentFolderName: folderName }),
		)
		const at = [rootRelative, ...segments.slice(0, index + 1)].filter(Boolean).join("/")
		if (hit === undefined) {
			if (index === 0 && config.allowExtraTopLevelEntries) return { status: "unconstrained" }
			return { status: "disallowed", at, allowed: allowedNames(evaluated) }
		}
		if (hit.source.disallow === true) {
			return { status: "disallowed", at, allowed: allowedNames(evaluated), ...(hit.source.reason !== undefined ? { reason: hit.source.reason } : {}) }
		}
		matched.push(describeNameSpec(hit.resolvedName))
		// No `children` = the checker stops descending, so anything below is accepted.
		if (hit.resolvedChildren === undefined) {
			if (index < segments.length - 1 && hit.source.file) {
				return { status: "disallowed", at, allowed: [], reason: "a source file cannot contain children" }
			}
			return { status: "allowed", matched }
		}
		if (hit.resolvedName !== undefined) folderName = segment
		entries = hit.resolvedChildren
	}
	return { status: "allowed", matched }
}

const stemForCase = (name: string): string => {
	const dotIndex = name.indexOf(".")
	if (dotIndex === -1) return name
	return name.slice(0, dotIndex)
}

type DirEntry = {
	name: string
	isDirectory: boolean
}

const readDirectory = (directoryPath: string): DirEntry[] => {
	if (!fs.existsSync(directoryPath)) return []
	return fs
		.readdirSync(directoryPath, { withFileTypes: true })
		.map((entry) => ({ name: entry.name, isDirectory: entry.isDirectory() }))
		.sort((a, b) => a.name.localeCompare(b.name))
}

const isIgnored = (
	relativePath: string,
	ignoreMatchers: ReturnType<typeof picomatch>[],
): boolean => {
	const posix = relativePath.split(path.sep).join("/")
	return ignoreMatchers.some((matcher) => matcher(posix))
}

export type CheckFolderStructureOptions = {
	cwd: string
	config: FolderStructureConfig
	ignorePatterns: string[]
}

export const checkFolderStructure = (
	options: CheckFolderStructureOptions,
): Diagnostic[] => {
	const { cwd, config } = options
	const diagnostics: Diagnostic[] = []
	const ignoreMatchers = options.ignorePatterns.map((pattern) =>
		picomatch(pattern, { dot: true }),
	)
	const root = path.resolve(cwd, config.root)

	const walk = (
		directoryPath: string,
		expectedEntries: FolderEntry[],
		rules: Record<string, FolderRule> | undefined,
		parentFolderName: string,
	): void => {
		const evaluated = expectedEntries.map((entry) => resolveEntry(entry, rules))
		for (const entry of evaluated) {
			if (entry.source.ruleId !== undefined && entry.rule === undefined) {
				diagnostics.push(
					errorDiagnostic({
						ruleId: "folder-structure/unknown-rule-id",
						message: `unknown ruleId "${entry.source.ruleId}"`,
						filePath: directoryPath,
					}),
				)
			}
		}
		const dirEntries = readDirectory(directoryPath)
		const consumed = new Set<string>()

		for (const child of dirEntries) {
			const childPath = path.join(directoryPath, child.name)
			const relative = path.relative(cwd, childPath)
			if (isIgnored(relative, ignoreMatchers)) {
				consumed.add(child.name)
				continue
			}

			const matched = evaluated.find((entry) =>
				matchEntryName(child.name, entry.resolvedName, {
					folderName: parentFolderName,
					parentFolderName,
				}),
			)

			if (matched === undefined) {
				if (!config.allowExtraTopLevelEntries || directoryPath !== root) {
					diagnostics.push(
						errorDiagnostic({
							ruleId: "folder-structure/disallowed-entry",
							message: `unexpected ${child.isDirectory ? "directory" : "file"} "${child.name}"; ${allowedHint(evaluated)}`,
							filePath: childPath,
						}),
					)
				}
				continue
			}

			if (matched.source.owner && child.isDirectory) {
				const entry = matched.resolvedChildren?.find((part) => part.file && !part.optional)?.name
				const flatName = typeof entry === "string" ? entry.replace("{folderName}", child.name) : undefined
				const conflicts = dirEntries.some((item) => item.name === flatName)
				const hasPrivateParts = readDirectory(childPath).some((item) =>
					item.isDirectory && readDirectory(path.join(childPath, item.name)).some((part) =>
						!part.isDirectory && !isIgnored(path.join(relative, item.name, part.name), ignoreMatchers),
					),
				)
				if (conflicts || !hasPrivateParts) {
					diagnostics.push(errorDiagnostic({
						ruleId: "folder-structure/disallowed-entry",
						filePath: childPath,
						message: conflicts
							? "owner folder conflicts with flat entry " + flatName
							: "keep the entry flat until it owns private implementation files",
					}))
				}
			}
			if (matched.source.disallow === true || (matched.resolvedChildren !== undefined && !child.isDirectory) || (child.isDirectory && matched.source.file)) {
				diagnostics.push(
					errorDiagnostic({
						ruleId: "folder-structure/disallowed-entry",
						message: withReason(`entry "${child.name}" matches a disallow rule; ${allowedHint(evaluated)}`, matched.source.reason),
						filePath: childPath,
					}),
				)
				continue
			}

			consumed.add(child.name)

			if (child.isDirectory && matched.resolvedChildren !== undefined) {
				const folderName = matched.resolvedName !== undefined
					? child.name
					: parentFolderName
				walk(
					childPath,
					matched.resolvedChildren,
					rules,
					folderName,
				)
			}
		}

		for (const entry of evaluated) {
			if (entry.source.optional === true) continue
			if (entry.source.disallow === true) continue
			if (entry.resolvedName === undefined) continue
			if (typeof entry.resolvedName !== "string") continue
			// Expand the two simple context tokens so we can enforce
			// "a folder named X must contain X.tsx". Any remaining `{...}`
			// after this is a case-style token whose expansion depends on
			// the actual file (not the parent folder) and can't be
			// resolved without a candidate name — skip those.
			let expectedName = entry.resolvedName
				.replace(/\{folderName\}/g, parentFolderName)
				.replace(/\{parentFolderName\}/g, parentFolderName)
			if (expectedName.includes("{")) continue
			if (consumed.has(expectedName)) continue
			diagnostics.push(
				errorDiagnostic({
					ruleId: "folder-structure/missing-required",
					message: withReason(`missing required entry "${expectedName}"`, entry.source.reason),
					filePath: path.join(directoryPath, expectedName),
				}),
			)
		}
	}

	walk(root, config.structure, config.rules, path.basename(root))
	return diagnostics
}
