import fs from "node:fs"
import path from "node:path"
import picomatch from "picomatch"
import { errorDiagnostic, type Diagnostic } from "../diagnostics/diagnostic.js"

const targets = (value: unknown): string[] => {
	if (typeof value === "string") return [value]
	if (!value || typeof value !== "object") return []
	return Object.values(value).flatMap(targets)
}

// Package export wildcards span directories and repeat the same substitution.
const targetPattern = (target: string) => {
	const parts = target.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
	return new RegExp("^" + parts.map((part, index) =>
		(index === 0 ? "" : index === 1 ? "(.+)" : "(?:\\1)") + part,
	).join("") + "$")
}

export const checkPrivateExports = (cwd: string, files: string[], patterns: string[]): Diagnostic[] => {
	const manifest = path.join(cwd, "package.json")
	if (!fs.existsSync(manifest)) return []
	let exports: unknown
	try {
		exports = JSON.parse(fs.readFileSync(manifest, "utf8")).exports
	} catch {
		return [errorDiagnostic({ ruleId: "config/parse-error", filePath: manifest, message: "cannot read package exports" })]
	}
	const isPrivate = picomatch(patterns)
	const entries = exports && typeof exports === "object" && Object.keys(exports).some((key) => key.startsWith("."))
		? Object.entries(exports) : [[".", exports] as const]
	const exposed = entries.flatMap(([key, value]) => targets(value).map((target) => ({ key, pattern: targetPattern(target) })))
	const keys = entries.map(([key]) => ({ key, pattern: targetPattern(key), prefix: key.indexOf("*") }))
		.sort((left, right) => {
			if (left.prefix === -1 || right.prefix === -1) return left.prefix === -1 ? -1 : 1
			return right.prefix - left.prefix || right.key.length - left.key.length
		})
	const diagnostics: Diagnostic[] = []
	for (const filePath of files) {
		const relative = path.relative(cwd, filePath).split(path.sep).join("/")
		if (!isPrivate(relative)) continue
		for (const { key, pattern } of exposed) {
			const match = pattern.exec("./" + relative)
			if (!match) continue
			const subpath = key.replace("*", match[1] ?? "")
			if (keys.find((entry) => entry.pattern.test(subpath))?.key !== key) continue
			diagnostics.push(errorDiagnostic({
				ruleId: "package-exports/private", filePath,
				message: "package.json exposes private implementation through " + subpath,
			}))
		}
	}
	return diagnostics
}
