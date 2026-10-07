import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import test from "node:test"
import { checkFolderPath } from "../src/checkers/folder-structure/check-folder-structure.js"
import { AGENT_COMMANDS, groupRows, upsertBlock } from "../src/docs/generate-docs.js"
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
