import { execFileSync } from "node:child_process"

export type ReviewChange = {
	path: string
	previousPath?: string
	status: "added" | "modified" | "deleted" | "renamed"
}

const fullShaPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i

const requireFullSha = (label: string, value: string): void => {
	if (!fullShaPattern.test(value)) {
		throw new Error(`${label} must be a full git SHA: ${value}`)
	}
}

const runGit = (cwd: string, args: string[]): string =>
	execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
		stdio: ["ignore", "pipe", "pipe"],
	})

const requireField = (fields: string[], index: number, label: string): string => {
	const value = fields[index]
	if (value === undefined || value.length === 0) {
		throw new Error(`malformed git name-status output: missing ${label}`)
	}
	return value
}

export const parseNameStatus = (output: string): ReviewChange[] => {
	const fields = output.split("\0")
	const changes: ReviewChange[] = []
	let index = 0
	while (index < fields.length) {
		const statusToken = fields[index]
		index += 1
		if (statusToken === undefined || statusToken.length === 0) {
			if (index === fields.length) break
			throw new Error("malformed git name-status output: empty status")
		}
		const statusCode = statusToken[0]
		if (statusCode === "A") {
			changes.push({ path: requireField(fields, index, "path"), status: "added" })
			index += 1
		} else if (statusCode === "M" || statusCode === "T" || statusCode === "U") {
			changes.push({ path: requireField(fields, index, "path"), status: "modified" })
			index += 1
		} else if (statusCode === "D") {
			changes.push({ path: requireField(fields, index, "path"), status: "deleted" })
			index += 1
		} else if (statusCode === "R") {
			const previousPath = requireField(fields, index, "previous path")
			index += 1
			const path = requireField(fields, index, "path")
			index += 1
			changes.push({ path, previousPath, status: "renamed" })
		} else if (statusCode === "C") {
			index += 1
			const path = requireField(fields, index, "path")
			index += 1
			changes.push({ path, status: "added" })
		} else {
			throw new Error(`unsupported git name-status code: ${statusToken}`)
		}
	}
	return changes
}

const compareText = (left: string, right: string): number =>
	left < right ? -1 : left > right ? 1 : 0

const compareChanges = (left: ReviewChange, right: ReviewChange): number =>
	compareText(left.path, right.path) ||
	compareText(left.previousPath ?? "", right.previousPath ?? "") ||
	compareText(left.status, right.status)

const untrackedChanges = (cwd: string): ReviewChange[] =>
	runGit(cwd, ["ls-files", "--others", "--exclude-standard", "--full-name", "-z"])
		.split("\0")
		.filter((path) => path.length > 0)
		.map((path) => ({ path, status: "added" }))

export const reviewChanges = (cwd: string, base: string, head?: string): ReviewChange[] => {
	requireFullSha("base", base)
	if (head !== undefined) requireFullSha("head", head)
	const revisions = head === undefined ? [base] : [base, head]
	const tracked = parseNameStatus(
		runGit(cwd, [
			"diff",
			"--no-ext-diff",
			"--no-color",
			"--name-status",
			"-z",
			"--find-renames",
			...revisions,
			"--",
		]),
	)
	const changes = head === undefined ? [...tracked, ...untrackedChanges(cwd)] : tracked
	return changes.sort(compareChanges)
}
