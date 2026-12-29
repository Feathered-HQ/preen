import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { explainFile } from "../src/checkers/explain/explainFile.js"
import { configSchema } from "../src/config/config-schema.js"
import { vsaPackage } from "../src/presets/vsaPackage.js"
import { runChecks } from "../src/run-checks.js"

const check = async (sources: Record<string, string>, exports?: Record<string, unknown>) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "preen-owner-"))
	const cwd = path.join(root, "demo")
	try {
		for (const [file, contents] of Object.entries(sources)) {
			const target = path.join(cwd, "src", file)
			fs.mkdirSync(path.dirname(target), { recursive: true })
			fs.writeFileSync(target, contents)
		}
		fs.writeFileSync(path.join(cwd, "package.json"), JSON.stringify({ exports }))
		const config = configSchema.parse({ ...vsaPackage({ path: "demo" }), workspaceRoot: root })
		const { diagnostics } = await runChecks({ cwd, config })
		return diagnostics.map(({ filePath, ruleId }) => path.basename(filePath) + ":" + ruleId).sort()
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
}

test("only the procedure and its private implementation can import its helpers", async () => {
	assert.deepEqual(await check({
		"server/router.ts": 'import "./procedures/revert/revert"; import "./procedures/revert/lib/plan"',
		"server/procedures/revert/revert.ts": 'import "./lib/plan"; import "../../operations/apply"',
		"server/procedures/revert/lib/plan.ts": 'import "./step"; import "../../../lib/format"',
		"server/procedures/revert/lib/step.ts": 'export const step = 1',
		"server/procedures/rollback.ts": 'import "./revert/lib/plan"',
		"server/lib/format.ts": 'import "../procedures/revert/lib/step"',
		"server/operations/apply.ts": 'export function apply() {}',
	}), ["format.ts", "rollback.ts", "router.ts"].map((file) => file + ":independent-modules/import-not-allowed"))
})

test("owners require private implementation and cannot nest or coexist with flat entries", async () => {
	assert.deepEqual(await check({
		"client/components/Panel/Panel.tsx": "",
		"server/lib/plan.ts": "",
		"server/lib/plan/plan.ts": "",
		"server/lib/plan/lib/step.ts": "",
		"server/lib/plan/lib/extra/extra.ts": "",
	}), ["Panel", "extra", "plan"].map((name) => name + ":folder-structure/disallowed-entry"))
})

test("components execute query hooks, local hooks cannot hide bindings or data definitions", async () => {
	assert.deepEqual(await check({
		"client/components/Panel/Panel.tsx": 'import { useQuery } from "@tanstack/react-query"; import "./hooks/usePanel"',
		"client/components/Panel/hooks/usePanel.ts": 'import { useQueries as hidden } from "@tanstack/react-query"',
		"client/hooks/useSelection.ts": 'import "../queries/listQuery"; import type { QueryClient } from "@tanstack/react-query"',
		"client/queries/listQuery.ts": 'import { queryOptions } from "@tanstack/react-query"',
		"client/mutations/saveMutation.ts": 'import { mutationOptions } from "@tanstack/react-query"; import "../queries/listQuery"',
		"client/lib/load.ts": 'import * as query from "@tanstack/react-query"',
		"client/hooks/useData.ts": 'export { useMutation as useData } from "@tanstack/react-query"',
	}), [
		"load.ts:independent-modules/import-explicitly-denied",
		"useData.ts:independent-modules/import-explicitly-denied",
		"usePanel.ts:independent-modules/import-explicitly-denied",
		"useSelection.ts:independent-modules/import-not-allowed",
	])
})

test("mutation hooks can consume options and context but cannot hide queries or other mutation hooks", async () => {
	assert.deepEqual(await check({
		"client/hooks/useApi.ts": 'import { useContext } from "react"',
		"client/mutations/userMutation.ts": 'import { mutationOptions } from "@tanstack/react-query"',
		"client/mutations/useSaveMutation.ts": 'import "../hooks/useApi"; import "./userMutation"; import { useMutation, useQueryClient } from "@tanstack/react-query"',
		"client/mutations/useEditMutation/useEditMutation.ts": 'import { useMutation, useQuery as read } from "@tanstack/react-query"; import "./lib/plan"',
		"client/mutations/useEditMutation/lib/plan.ts": 'import { useMutation } from "@tanstack/react-query"',
		"client/mutations/useOtherMutation.ts": 'import "./useSaveMutation"',
		"client/mutations/editMutation.ts": 'import { useMutation } from "@tanstack/react-query"; import "../hooks/useApi"',
	}), [
		"editMutation.ts:independent-modules/import-explicitly-denied",
		"editMutation.ts:independent-modules/import-not-allowed",
		"plan.ts:independent-modules/import-explicitly-denied",
		"useEditMutation.ts:independent-modules/import-explicitly-denied",
		"useOtherMutation.ts:independent-modules/import-not-allowed",
	])
})

test("context access stays in hooks and UI; constants can use erased types only", async () => {
	assert.deepEqual(await check({
		"shared/types/Status.ts": 'export enum Status { Active }',
		"shared/constants/LABELS.ts": 'import type { Status } from "../types/Status"; export const LABELS = ["active"] as const satisfies readonly string[]',
		"shared/constants/DEFAULT_STATUS.ts": 'import { Status } from "../types/Status"; export const DEFAULT_STATUS = Status.Active',
		"client/contexts/StatusContext.ts": 'import { createContext } from "react"; export const StatusContext = createContext(null)',
		"client/hooks/useStatus.ts": 'import { use } from "react"; import { StatusContext } from "../contexts/StatusContext"; export function useStatus() { return use(StatusContext) }',
		"client/components/StatusPanel.tsx": 'import "../contexts/StatusContext"',
		"client/queries/statusQuery.ts": 'import "../contexts/StatusContext"',
	}), ["DEFAULT_STATUS.ts:independent-modules/import-not-allowed", "statusQuery.ts:independent-modules/import-not-allowed"])
})

test("owner entries enforce the same export kinds as flat files", async () => {
	for (const directory of ["", "owned"]) {
		const entry = (role: string, name: string, source: string) => {
			const base = "server/" + role + "/" + name
			return directory ? {
				[base + "/" + name + ".ts"]: source,
				[base + "/lib/step.ts"]: "export function step() {}",
			} : { [base + ".ts"]: source }
		}
		assert.deepEqual(await check({
			...entry("lib", "JiraCloudApi", "export class JiraCloudApi {}"),
			...entry("lib", "Client", "export const Client = 1"),
			...entry("lib", "lower", "export class lower {}"),
			...entry("operations", "save", "export type save = string"),
		}), ["Client", "lower", "save"].map((name) => name + ".ts:naming-rules/disallowed-export-kind"))
	}
})

test("schema-derived types allow erased imports, not runtime dependencies", async () => {
	assert.deepEqual(await check({
		"shared/types/Branch.ts": 'import type { branchSchema } from "../schemas/branchSchema"; export type Branch = typeof branchSchema',
		"shared/types/Other.ts": 'import { branchSchema } from "../schemas/branchSchema"; export type Other = typeof branchSchema',
		"shared/schemas/branchSchema.ts": 'import "../constants/DEFAULT_NAME"; export const branchSchema = {}',
		"shared/constants/DEFAULT_NAME.ts": 'export const DEFAULT_NAME = "main"',
	}), ["Other.ts:independent-modules/import-not-allowed"])
})

test("package wildcard exports cannot reach private sources, including through conditions", async () => {
	assert.deepEqual(await check({
		"server/operations/create/create.ts": "",
		"server/operations/create/lib/validate.ts": "",
		"server/lib/internal.ts": "",
	}, {
		"./create": "./src/server/operations/create/create.ts",
		"./operations/*": { import: "./src/server/operations/*.ts" },
		"./internal": "./src/server/lib/internal.ts",
	}), ["internal.ts:package-exports/private", "validate.ts:package-exports/private"])
})

test("more specific export exclusions protect private helpers, but not explicit exceptions", async () => {
	assert.deepEqual(await check({
		"client/queries/listQuery/listQuery.ts": "",
		"client/queries/listQuery/lib/parse.ts": "",
		"client/queries/listQuery/lib/normalize.ts": "",
	}, {
		"./queries/*": "./src/client/queries/*.ts",
		"./queries/listQuery/lib/*": null,
		"./queries/listQuery/lib/parse": "./src/client/queries/listQuery/lib/parse.ts",
	}), ["parse.ts:package-exports/private"])
})

test("explain distinguishes wrapper names, actual owner paths and private visibility", () => {
	const cwd = os.tmpdir()
	const config = configSchema.parse({ ...vsaPackage({ path: "." }), workspaceRoot: cwd })
	const explain = (file: string) => explainFile(cwd, config, "src/" + file)
	for (const file of ["hooks/useListQuery.ts", "hooks/useSaveMutation.ts", "mutations/useSave.ts", "lib/useFoo.ts"]) {
		assert.equal(explain("client/" + file).placement?.status, "disallowed")
	}
	const child = explain("client/mutations/saveMutation/lib/plan.ts")
	assert.equal(child.placement?.status, "allowed")
	assert.equal(child.privateExport, true)
	assert.ok(child.matchedModuleRules[0]?.allowImportsFrom.includes("src/client/mutations/saveMutation/lib/*.ts"))
})
