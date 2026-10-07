import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { checkFolderStructure } from "../src/checkers/folder-structure/check-folder-structure.js"
import { checkIndependentModules } from "../src/checkers/independent-modules/check-independent-modules.js"
import { vsaPackage } from "../src/presets/vsaPackage.js"

const writeFile = (root: string, relative: string, contents: string): string => {
	const filePath = path.join(root, relative)
	fs.mkdirSync(path.dirname(filePath), { recursive: true })
	fs.writeFileSync(filePath, contents)
	return filePath
}

test("vsa preset lets every UI tier compose sibling flat components", () => {
	const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "preen-vsa-"))
	const packageRoot = path.join(workspaceRoot, "slices", "demo")
	try {
		writeFile(workspaceRoot, "pnpm-workspace.yaml", "packages: []\n")
		writeFile(packageRoot, "tsconfig.json", "{}\n")
		const barFile = writeFile(
			packageRoot,
			"src/client/components/Bar.tsx",
			"export const Bar = () => null\n",
		)
		const fooFile = writeFile(
			packageRoot,
			"src/client/components/Foo.tsx",
			'import { Bar } from "./Bar"\nexport const Foo = () => Bar()\n',
		)
		const panelFile = writeFile(
			packageRoot,
			"src/client/components/FooPanel/FooPanel.tsx",
			'import { Foo } from "../Foo"\nexport const FooPanel = () => Foo()\n',
		)
		const subComponentFile = writeFile(
			packageRoot,
			"src/client/components/FooPanel/components/FooRow/FooRow.tsx",
			'import { Foo } from "../../../Foo"\nexport const FooRow = () => Foo()\n',
		)
		const peerRowFile = writeFile(
			packageRoot,
			"src/client/components/FooPanel/components/PeerRow.tsx",
			"export const PeerRow = () => null\n",
		)
		const flatSubComponentFile = writeFile(
			packageRoot,
			"src/client/components/FooPanel/components/FlatRow.tsx",
			'import { Foo } from "../../Foo"\nimport { PeerRow } from "./PeerRow"\nexport const FlatRow = () => [Foo(), PeerRow()]\n',
		)

		const config = vsaPackage({ path: "slices/demo", peers: [] })
		const folderStructure = config.folderStructure
		assert.ok(folderStructure !== undefined)

		const folderDiagnostics = checkFolderStructure({
			cwd: packageRoot,
			config: folderStructure,
			ignorePatterns: config.ignorePatterns ?? [],
		})
		assert.deepEqual(
			folderDiagnostics.filter(
				(diagnostic) => diagnostic.ruleId === "folder-structure/disallowed-entry",
			),
			[],
		)

		const importDiagnostics = checkIndependentModules({
			cwd: packageRoot,
			files: [
				barFile,
				fooFile,
				panelFile,
				subComponentFile,
				peerRowFile,
				flatSubComponentFile,
			].map((file) => file.split(path.sep).join("/")),
			rules: config.independentModules ?? [],
			tsconfig: config.tsconfig,
			workspaceRoot,
		})
		assert.deepEqual(importDiagnostics, [])
	} finally {
		fs.rmSync(workspaceRoot, { force: true, recursive: true })
	}
})
