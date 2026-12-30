export type DiagnosticSeverity = "error" | "warning"

export type DiagnosticRange = {
	start: { line: number; column: number; offset: number }
	end: { line: number; column: number; offset: number }
}

export const DIAGNOSTIC_RULE_IDS = [
	"folder-structure/missing-required",
	"folder-structure/disallowed-entry",
	"folder-structure/name-mismatch",
	"folder-structure/unknown-rule-id",
	"banned-pattern/match",
	"naming-rules/disallowed-export-kind",
	"naming-rules/case-mismatch",
	"naming-rules/regex-mismatch",
	"naming-rules/prefix-mismatch",
	"naming-rules/suffix-mismatch",
	"naming-rules/filename-mismatch",
	"naming-rules/multiple-exports",
	"naming-rules/default-export-forbidden",
	"imports/relative-parent",
	"test-pairing/orphan-test",
	"independent-modules/import-not-allowed",
	"independent-modules/import-explicitly-denied",
	"independent-modules/unresolvable-import",
	"package-exports/private",
	"config/parse-error",
] as const

export type DiagnosticRuleId = (typeof DIAGNOSTIC_RULE_IDS)[number]

export type Diagnostic = {
	ruleId: DiagnosticRuleId
	severity: DiagnosticSeverity
	message: string
	filePath: string
	range?: DiagnosticRange
}

/** Appends a rule's configured `reason` to a diagnostic message. */
export const withReason = (message: string, reason: string | undefined): string =>
	reason === undefined ? message : `${message} — ${reason}`

export const errorDiagnostic = (
	properties: Omit<Diagnostic, "severity">,
): Diagnostic => ({
	severity: "error",
	...properties,
})

export const warningDiagnostic = (
	properties: Omit<Diagnostic, "severity">,
): Diagnostic => ({
	severity: "warning",
	...properties,
})
