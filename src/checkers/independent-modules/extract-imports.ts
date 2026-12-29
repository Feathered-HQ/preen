export type ImportSite = {
	source: string
	start: number
	end: number
	kind: "runtime" | "type"
	runtimeNames: string[]
}

const runtimeNames = (statement: any): string[] => {
	if (statement.importKind === "type" || statement.exportKind === "type") return []
	if (statement.type === "ExportAllDeclaration") return ["*"]
	return statement.specifiers.flatMap((specifier: any) => {
		if (specifier.importKind === "type" || specifier.exportKind === "type") return []
		if (specifier.type === "ImportSpecifier") return [specifier.imported.name ?? specifier.imported.value]
		if (specifier.type === "ExportSpecifier") return [specifier.local.name ?? specifier.local.value]
		return ["*"]
	})
}

export const extractImports = (program: any): ImportSite[] => {
	const result: ImportSite[] = []
	for (const statement of program.body ?? []) {
		if (!statement?.source || !["ImportDeclaration", "ExportAllDeclaration", "ExportNamedDeclaration"].includes(statement.type)) continue
		const names = runtimeNames(statement)
		const typeOnly = statement.importKind === "type" || statement.exportKind === "type" ||
			(statement.specifiers?.length > 0 && names.length === 0)
		result.push({
			source: statement.source.value,
			start: statement.source.start,
			end: statement.source.end,
			runtimeNames: names,
			kind: typeOnly ? "type" : "runtime",
		})
	}
	return result
}
