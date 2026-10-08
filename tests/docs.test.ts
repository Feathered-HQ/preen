import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import test from "node:test"
import { checkFolderPath } from "../src/checkers/folder-structure/check-folder-structure.js"
import { AGENT_COMMANDS, groupRows, renderPackageSection, upsertBlock } from "../src/docs/generate-docs.js"
import { renderFolderStructure } from "../src/checkers/show/showConfig.js"
import { fileNamePattern } from "../src/dsl/fileNamePattern.js"
import { configSchema } from "../src/config/config-schema.js"
import { vsaPackage } from "../src/presets/vsaPackage.js"

const cli = (args: string[]) => {
	const result = spawnSync(process.execPath, ["--import", "tsx", "tests/helpers/run-cli.ts", ...args], {
		cwd: path.resolve("."),
		encoding: "utf8",
	})
	return { code: result.status ?? 2, stdout: result.stdout, stderr: result.stderr }
}

test("upsertBlock appends, replaces in place, keeps outside text, and removes", () => {
	const appended = upsertBlock("# Mine\n", "one")
	assert.match(appended, /^# Mine\n\n<!-- preen:start[^\n]*-->\none\n<!-- preen:end -->\n$/)
	const replaced = upsertBlock(`${appended}\nafter\n`, "two")
	assert.ok(replaced.startsWith("# Mine\n") && replaced.includes("\ntwo\n") && replaced.endsWith("after\n"))
	assert.ok(!replaced.includes("one"))
	assert.equal(upsertBlock(upsertBlock(null, "x"), null), "")
	assert.equal(upsertBlock(appended, null), "# Mine\n")
	assert.throws(() => upsertBlock("<!-- preen:start -->\nno end", "x"), /matching/)
})

test("groupRows merges rows with identical non-key columns", () => {
	assert.deepEqual(
		groupRows([
			{ key: "a", rest: ["x"] },
			{ key: "b", rest: ["y"] },
			{ key: "c", rest: ["x"] },
		]),
		[["a<br>c", "x"], ["b", "y"]],
	)
})

test("docs hoists exact shared allowances and preserves inline deny overrides", () => {
	const config = configSchema.parse({
		independentModules: [
			{ module: "a/**", allowImportsFrom: ["node_modules/**", "shared/**", "a/**"], denyImportsFrom: ["shared/private/**"], reason: "isolated | module" },
			{ module: "b/**", allowImportsFrom: ["shared/**", "node_modules/**", "b/**"] },
		],
	})
	const doc = renderPackageSection({ root: ".", cwd: os.tmpdir(), config }, "##").join("\n")
	assert.ok(doc.includes("- All listed files: `npm packages`, `shared/**`."))
	assert.equal(doc.split("`shared/**`").length - 1, 1)
	assert.ok(doc.includes("| `a/**` | `a/**`; **Never:** `shared/private/**` | isolated \\| module |"))
	assert.ok(doc.includes("| `b/**` | `b/**` |  |"))
	assert.ok(!doc.includes("| never |"))
	assert.ok(doc.includes("All matching rows apply; explicit denies override allowances"))
})

test("docs does not invent allowances for empty or disjoint rules", () => {
	const config = configSchema.parse({
		independentModules: [
			{ module: "src/client/a/**", allowImportsFrom: [] },
			{ module: "src/client/b/**", allowImportsFrom: ["node_modules/**", "{selfModule}/**"] },
			{ module: "src/server/a/**", allowImportsFrom: ["server/**"] },
		],
	})
	const doc = renderPackageSection({ root: ".", cwd: os.tmpdir(), config }, "##").join("\n")
	assert.ok(!doc.includes("- All listed files:"))
	assert.ok(!doc.includes("- Listed files under"))
	assert.ok(doc.includes("| `src/client/a/**` | none |"))
	assert.ok(doc.includes("`npm packages`, `{selfModule}/**`"))
	assert.ok(doc.includes("| `src/server/a/**` | `server/**` |"))
})

test("VSA docs replaces the import matrix with compact invariants and a layered DAG", () => {
	const config = configSchema.parse(vsaPackage({ path: "slices/demo", peers: ["common", "common/domain"] }))
	const doc = renderPackageSection({ root: "slices/demo", cwd: os.tmpdir(), config }, "##").join("\n")
	const imports = doc.slice(doc.indexOf("**Imports**"), doc.indexOf("**Naming"))
	assert.ok(imports.length < 1600, `imports should remain compact, got ${imports.length} characters`)
	assert.ok(!imports.includes("| files |"))
	assert.ok(imports.includes("Peers: `common`, `common/domain`"))
	assert.ok(imports.includes("Type folders import only these types and npm"))
	assert.ok(imports.includes("same-side `lib` and matching tier only"))
	const hooks = config.independentModules.find((rule) => rule.module === "slices/demo/src/client/hooks/*.{ts,tsx}")!
	assert.ok(hooks.allowImportsFrom.includes("common/src/client/hooks/**"))
	assert.ok(!hooks.allowImportsFrom.includes("common/src/shared/hooks/**"))
	assert.ok(imports.includes("`router.ts → procedures → lib` (never routes)"))
	assert.ok(imports.includes("`routes → components → hooks → queries/mutations → lib`"))
	assert.ok(imports.includes("cannot import own-tier siblings"))
	assert.ok(imports.includes("component-private lib gets no client lib access"))
	assert.ok(imports.includes("not global hooks or subcomponents"))
	assert.ok(imports.includes("Nested component folders cannot access siblings or parent internals"))
	assert.ok(imports.includes("Flat subcomponents may compose other flat subcomponents"))
	assert.ok(doc.includes("**Banned:** `utils/`, `helpers/`"))
	assert.ok(doc.includes("`index` (no barrels)"))
	assert.ok(doc.includes("`.tsx` anywhere under `lib/`"))
	const folders = doc.slice(doc.indexOf("**Folder structure"), doc.indexOf("**Imports**"))
	assert.ok(folders.length < 900)
	assert.ok(folders.includes("<Name>?/{folderName}.tsx"))
	assert.ok(folders.includes("`?` = optional"))
	assert.ok(folders.includes("not use[A-Z]..."))
	assert.ok(!folders.includes("name matching /"))
})

test("VSA docs recognizes reordered rules and permissions, and packages without peers", () => {
	const config = configSchema.parse(vsaPackage({ path: "." }))
	config.independentModules.reverse()
	for (const rule of config.independentModules) rule.allowImportsFrom.reverse()
	const doc = renderPackageSection({ root: ".", cwd: os.tmpdir(), config }, "##").join("\n")
	assert.ok(doc.includes("**Imports**"))
	assert.ok(doc.includes("Peers: none"))
	assert.ok(!doc.includes("| additional imports |"))
})

test("VSA import overrides retain exact documentation instead of an inaccurate DAG", () => {
	for (const change of ["allow", "deny", "reason", "remove"] as const) {
		const config = configSchema.parse(vsaPackage({ path: "slices/demo", peers: ["common"] }))
		const router = config.independentModules.find((rule) => rule.module.endsWith("/router.ts"))!
		if (change === "allow") router.allowImportsFrom.push("custom/runtime/**")
		if (change === "deny") router.denyImportsFrom = ["custom/private/**"]
		if (change === "reason") router.reason = "Custom architecture rationale"
		if (change === "remove") config.independentModules.pop()
		const doc = renderPackageSection({ root: "slices/demo", cwd: os.tmpdir(), config }, "##").join("\n")
		assert.ok(doc.includes("| files | additional imports | reason |"), change)
		assert.ok(!doc.includes("**Server:**"), change)
		if (change === "allow") assert.ok(doc.includes("`custom/runtime/**`"))
		if (change === "deny") assert.ok(doc.includes("**Never:** `custom/private/**`"))
		if (change === "reason") assert.ok(doc.includes("Custom architecture rationale"))
	}
})

test("VSA folder and banned-path overrides are not hidden by canonical summaries", () => {
	const config = configSchema.parse(vsaPackage({ path: "slices/demo" }))
	config.folderStructure!.structure.push({ name: "custom", optional: true })
	config.bannedPatterns.push({ pattern: "**/custom.ts", reason: "custom restriction" })
	const doc = renderPackageSection({ root: "slices/demo", cwd: os.tmpdir(), config }, "##").join("\n")
	assert.ok(doc.includes("custom (optional)"))
	assert.ok(doc.includes("| files | additional imports | reason |"))
	assert.ok(doc.includes("`**/custom.ts` (custom restriction)"))
	assert.ok(!doc.includes("**Banned:**"))
})

test("docs renders banned paths inline, grouping equal reasons without losing patterns", () => {
	const config = configSchema.parse({
		bannedPatterns: ["**/utils/**", { pattern: "**/index.*", reason: "no barrels" }, { pattern: "**/lib/**/*.tsx", reason: "UI belongs elsewhere" }, { pattern: "**/helpers/**", reason: "no barrels" }],
	})
	const doc = renderPackageSection({ root: ".", cwd: os.tmpdir(), config }, "##").join("\n")
	assert.ok(doc.includes("**Banned paths:** `**/utils/**`; `**/index.*`, `**/helpers/**` (no barrels); `**/lib/**/*.tsx` (UI belongs elsewhere)."))
	assert.ok(!doc.includes("| pattern |"))
})

test("docs uses semantic folder labels, retaining custom regexes and referenced-rule tags", () => {
	const config = configSchema.parse({
		folderStructure: {
			root: "src",
			allowExtraTopLevelEntries: false,
			structure: [{ ruleId: "component", optional: true }, { name: { regex: "^custom[0-9]+$" }, disallow: true }],
			rules: { component: { name: fileNamePattern.pascalCase(), children: [{ name: fileNamePattern.pascalCase(".ts"), optional: true }, { name: fileNamePattern.nonHookQuery() }] } },
		},
	})
	const doc = renderPackageSection({ root: ".", cwd: os.tmpdir(), config }, "##").join("\n")
	assert.ok(doc.includes("<PascalName> (optional) via rule component"))
	assert.ok(doc.includes("<PascalName>.ts (optional)"))
	assert.ok(doc.includes("<text>Query.ts (not use[A-Z]...)"))
	assert.ok(doc.includes("name matching /^custom[0-9]+$/ (disallow)"))
	assert.ok(doc.includes("(no extra top-level entries)"))
	assert.ok(doc.includes("uppercase letter followed by letters/digits"))
	assert.ok(renderFolderStructure(config, false).join("\n").includes(fileNamePattern.pascalCase(".ts").regex))
})

test("checkFolderPath judges paths that do not exist yet", () => {
	const config = configSchema.parse(vsaPackage({ path: "slices/demo" })).folderStructure!
	const cwd = os.tmpdir()
	assert.equal(checkFolderPath(cwd, config, "src/client/hooks/useThing.ts").status, "allowed")
	assert.equal(checkFolderPath(cwd, config, "src/client/components/Foo/lib/x.ts").status, "allowed")
	assert.equal(checkFolderPath(cwd, config, "README.md").status, "unconstrained")
	const bad = checkFolderPath(cwd, config, "src/client/utils/x.ts")
	assert.equal(bad.status, "disallowed")
	assert.ok(bad.status === "disallowed" && bad.at === "src/client/utils" && bad.allowed.includes("hooks"))
	assert.equal(checkFolderPath(cwd, config, "src/client/hooks/thing.ts").status, "disallowed")
})

test("every command advertised to agents exists in the CLI help", () => {
	const help = cli(["--help"]).stdout
	for (const command of AGENT_COMMANDS) {
		const [name, firstArg] = command.usage.split(" ")
		assert.match(help, new RegExp(`preen ${name}\\b`), command.usage)
		if (firstArg?.startsWith("--")) assert.ok(help.includes(firstArg), firstArg)
		if (command.usage.includes("--scope")) assert.ok(help.includes("--scope"))
	}
})

test("docs writes per-package blocks, is idempotent, and switches layout cleanly", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "preen-docs-"))
	try {
		fs.cpSync(path.resolve("tests/fixtures/graph-workspace"), root, { recursive: true })
		fs.writeFileSync(path.join(root, "AGENTS.md"), "# Hand-written\n")
		assert.equal(cli(["docs", "--cwd", root]).code, 0)
		const rootDoc = fs.readFileSync(path.join(root, "AGENTS.md"), "utf8")
		assert.ok(rootDoc.startsWith("# Hand-written\n"))
		assert.match(rootDoc, /\[slices\/auth\/AGENTS\.md\]\(slices\/auth\/AGENTS\.md\)/)
		assert.match(fs.readFileSync(path.join(root, "slices/auth/AGENTS.md"), "utf8"), /`common\/src\/\*\*`/)
		assert.ok(!fs.existsSync(path.join(root, "common/AGENTS.md")), "packages without rules get no block")
		assert.equal(cli(["docs", "--cwd", root, "--check"]).code, 0)

		assert.equal(cli(["docs", "--cwd", root, "--layout", "single"]).code, 0)
		assert.ok(!fs.existsSync(path.join(root, "slices/auth/AGENTS.md")), "stale package block removed")
		assert.ok(fs.existsSync(path.join(root, ".preen/ARCHITECTURE.md")))
		assert.equal(cli(["docs", "--cwd", root, "--check"]).code, 1, "workspace default layout differs")
		assert.equal(cli(["docs", "--cwd", root, "--check", "--layout", "single"]).code, 0)
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})
