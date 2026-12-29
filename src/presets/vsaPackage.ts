import type { FolderEntry, FolderStructureConfig, IndependentModuleRule, NamingRule } from "../config/config-schema.js"
import type { UserConfig } from "../define-config.js"
import { fileNamePattern } from "../dsl/fileNamePattern.js"

/**
 * Options for `vsaPackage()`.
 */
export type VsaPackageOptions = {
	/**
	 * Workspace-relative path to this package. Examples:
	 *   "common"          → root-level common package
	 *   "slices/mcp"      → a vertical slice
	 *   "apps/backend"    → an application composition root (uses overrides)
	 */
	path: string
	/**
	 * Other packages this one may import from (workspace-relative paths).
	 *
	 * Peer access stays on the same runtime or shared foundations. Owner
	 * internals are private even when the owner itself is accessible.
	 */
	peers?: string[]
	/**
	 * Extra glob patterns to ignore beyond the VSA defaults.
	 *   Default ignores: node_modules, dist, the config file itself,
	 *   `**\/*.test.{ts,tsx}`.
	 */
	extraIgnorePatterns?: string[]
	/** Graph metadata. Defaults to the final segment of `path`. */
	graph?: {
		sliceId?: string
	}
	/**
	 * Replace whole sections of the generated config. Use sparingly —
	 * the whole point of this preset is to NOT need overrides.
	 */
	overrides?: Partial<UserConfig>
}

/**
 * Standard banned-filenames list. Identical across every VSA package.
 */
const vsaBannedPatterns = () => [
	{
		pattern: "**/utils.{ts,tsx}",
		reason: "use one-export-per-file named after the export",
	},
	{
		pattern: "**/utils/**",
		reason: "`utils/` is banned as a folder name — use `lib/`",
	},
	{
		pattern: "**/helpers.{ts,tsx}",
		reason: "use one-export-per-file named after the export",
	},
	{
		pattern: "**/helpers/**",
		reason: "`helpers/` is banned as a folder name — use `lib/`",
	},
	{
		pattern: "**/manager.{ts,tsx}",
		reason: "`manager` is banned as a filename",
	},
	{
		pattern: "**/types.{ts,tsx}",
		reason: "use one type per file named after the type",
	},
	{
		pattern: "**/consts.{ts,tsx}",
		reason: "use one constant per file named after the constant",
	},
	{ pattern: "**/common.{ts,tsx}", reason: "`common` is banned as a filename" },
	{ pattern: "**/shared.{ts,tsx}", reason: "`shared` is banned as a filename" },
	{
		pattern: "**/index.{ts,tsx}",
		reason: "barrel exports are banned (VSA rule 8) — use `exports` map",
	},
	{
		pattern: "**/lib/**/*.tsx",
		reason:
			"`.tsx` belongs in `components/` or `routes/` — `lib/` is runtime helpers only",
	},
]

const roleNames = {
	components: "[A-Z][A-Za-z0-9]*",
	routes: "[A-Z][A-Za-z0-9]*Route",
	contexts: "[A-Z][A-Za-z0-9]*Context",
	hooks: "(?!use[A-Za-z0-9]*(?:Query|Mutation)\\b)use[A-Z][A-Za-z0-9]*",
	queries: "(?!use[A-Z])[a-z][A-Za-z0-9]*Query",
	mutations: "(?:(?!use[A-Z])[a-z]|use[A-Z])[A-Za-z0-9]*Mutation",
	procedures: "[a-z][A-Za-z0-9]*",
	operations: "[a-z][A-Za-z0-9]*",
	constants: "[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*",
	schemas: "[a-z][A-Za-z0-9]*Schema",
	types: "[A-Z][A-Za-z0-9]*",
	lib: "(?:(?!use[A-Z])(?![a-z][A-Za-z0-9]*Schema\\b)[a-z][A-Za-z0-9]*|[A-Z][A-Za-z0-9]*[a-z][A-Za-z0-9]*)",
}

type Role = keyof typeof roleNames
type Runtime = "client" | "server" | "shared"
const foundation = ["constants", "schemas", "types", "lib"] as const
const roles: Record<Runtime, readonly Role[]> = {
	client: [...foundation, "components", "contexts", "hooks", "queries", "mutations", "routes"],
	server: [...foundation, "procedures", "operations", "routes"],
	shared: foundation,
}
const canOwn = (role: Role) => !["constants", "schemas", "types", "contexts"].includes(role)
const privateRoles = (role: Role): readonly Role[] =>
	role === "components" ? [...foundation, "components", "hooks"] : foundation
const extension = (runtime: Runtime, role: Role) =>
	runtime === "client" && (role === "components" || role === "routes") ? "tsx" : "ts"
const roleFolder = (runtime: Runtime, role: Role, privatePart = false): FolderEntry => {
	const suffix = extension(runtime, role)
	const stem = role === "routes" && runtime === "server" ? roleNames.procedures : roleNames[role]
	const pattern = (ending: string) => fileNamePattern.raw("^" + stem + ending + "$")
	const children: FolderEntry[] = [{ name: pattern("\\." + suffix), optional: true, file: true }]
	if (canOwn(role) && !privatePart) {
		children.push({
			name: pattern(""), optional: true, owner: true,
			children: [
				{ name: "{folderName}." + suffix, file: true },
				...privateRoles(role).map((member) => roleFolder(runtime, member, true)),
			],
		})
	}
	return { name: role, optional: true, children }
}

const vsaFolderStructure = (): FolderStructureConfig => ({
	allowExtraTopLevelEntries: false,
	root: "src",
	structure: Object.entries(roles).map(([name, members]) => ({
		name, optional: true,
		children: [
			...members.map((role) => roleFolder(name as Runtime, role)),
			...(name === "server" ? [{ name: "router.ts", optional: true, file: true }] : []),
		],
	})),
})

const vsaNamingRules = (): NamingRule[] => [
	{
		filePattern: "src/**/*.{ts,tsx}",
		reason: "one named export matching the filename",
		forbidDefaultExport: true,
		requireFilenameMatchesExport: true,
		requireSingleExport: true,
	},
	{ filePattern: "src/**/types/*.ts", allowOnly: ["type", "interface", "enum"] },
	{ filePattern: "src/**/{schemas,constants,contexts}/*.ts", allowOnly: ["variable"] },
	{ filePattern: "src/**/lib/{[A-Z]*,*/[A-Z]*}.ts", allowOnly: ["class"] },
	{ filePattern: "src/**/lib/{[a-z]*,*/[a-z]*}.ts", allowOnly: ["variable", "function"] },
	{ filePattern: "src/**/{hooks,queries,mutations,procedures,operations}/{*,*/*}.ts", allowOnly: ["variable", "function"] },
]

const dependencies: Record<Role, Role[]> = {
	constants: ["constants"],
	schemas: ["constants", "schemas"],
	types: ["types"],
	lib: [...foundation],
	contexts: [...foundation],
	hooks: [...foundation, "contexts"],
	queries: [...foundation],
	mutations: [...foundation, "queries"],
	components: [...foundation, "components", "contexts", "hooks", "queries", "mutations"],
	routes: [...foundation, "components", "contexts", "hooks", "queries", "mutations"],
	operations: [...foundation],
	procedures: [...foundation, "operations"],
}

const reasons: Record<Role, string> = {
	constants: "constants depend on constants and type-only declarations",
	contexts: "define React contexts here; access them from hooks or UI entries",
	schemas: "schemas compose schemas and constants",
	types: "types may derive declarations from type-only schema imports",
	lib: "implementation functions cannot depend on higher roles",
	hooks: "hooks manage local behavior; keep server interactions in components",
	queries: "declare query options here; execute in components",
	mutations: "declare mutation options here; queries are available for cache updates",
	components: "components compose UI, hooks and explicit server interactions",
	routes: "routes compose entry points, not their private implementations",
	operations: "public server operations depend on implementation, not procedures",
	procedures: "procedures consume operations, never sibling procedures",
}

const entryPatterns = (root: string, runtime: Runtime, role: Role) => {
	const suffix = extension(runtime, role)
	const base = root + "/" + runtime + "/" + role
	return canOwn(role) ? [base + "/{*,*/*}." + suffix] : [base + "/*." + suffix]
}

const vsaIndependentModules = (path: string, peers: string[]): IndependentModuleRule[] => {
	const me = path === "." ? "src" : path + "/src"
	const peerRoots = peers.map((peer) => peer + "/src")
	const rules: IndependentModuleRule[] = []
	for (const runtime of Object.keys(roles) as Runtime[]) {
		const root = me + "/" + runtime
		const runtimes: Runtime[] = runtime === "shared" ? [runtime] : [runtime, "shared"]
		const add = (module: string, role: Role, owner?: Role, variant?: "definition" | "hook") => {
			const isEntry = owner !== undefined && (variant !== undefined || module === root + "/" + owner + "/*/*." + extension(runtime, owner))
			const allowed: Role[] = role === "routes" && runtime === "server"
				? [...foundation, "operations", "procedures"] : dependencies[role]
			const accessible = (targets: Role[]) => [me, ...peerRoots].flatMap((source) =>
				runtimes.flatMap((side) => targets
					.filter((target) => roles[side].includes(target))
					.filter((target) => source === me || !canOwn(target) || target === "lib" || target === role)
					.flatMap((target) => entryPatterns(source, side, target))),
			)
			const imports = accessible(allowed)
			if (variant === "hook") {
				imports.push(...entryPatterns(me, runtime, "hooks"))
				imports.push(root + "/mutations/!(use[A-Z]*).ts", root + "/mutations/*/!(use[A-Z]*).ts")
			}
			if (role === "hooks") imports.push(...peerRoots.flatMap((source) => entryPatterns(source, runtime, "hooks")))
			if (owner) {
				if (isEntry) imports.push("{selfModule}/**")
				else {
					for (const target of allowed) {
						if (!privateRoles(owner).includes(target)) continue
						imports.push("{selfModule}/" + target + "/*." + extension(runtime, target))
					}
				}
			}
			const denyRuntimeImports: Record<string, string[]> = {}
			if (variant === "hook") {
				denyRuntimeImports["@tanstack/react-query"] = ["use!(Mutation|QueryClient)", "QueryClient", "QueryObserver", "MutationObserver"]
			} else if (runtime !== "client" || (role !== "components" && role !== "routes")) {
				denyRuntimeImports["@tanstack/react-query"] = ["use*", "QueryClient", "QueryObserver", "MutationObserver"]
				if (role !== "hooks") denyRuntimeImports.react = ["use", "use[A-Z]*"]
			}
			const typeTargets: Role[] = role === "types" ? ["schemas", "constants"] : role === "schemas" || role === "constants" ? ["types"] : []
			rules.push({
				module,
				allowImportsFrom: [...new Set([...imports, "node_modules/**"])],
				...(typeTargets.length ? { allowTypeImportsFrom: [
					...accessible(typeTargets),
					...(owner ? typeTargets.map((target) => "{selfModule}/" + target + "/*.ts") : []),
				] } : {}),
				...(Object.keys(denyRuntimeImports).length ? { denyRuntimeImports } : {}),
				reason: variant === "hook"
					? "mutation hooks may use local hooks, mutation options and useQueryClient, but cannot execute queries"
					: (owner && !isEntry ? "private to its owner; " : "") + reasons[role],
			})
		}
		for (const role of roles[runtime]) {
			const base = root + "/" + role
			const suffix = extension(runtime, role)
			if (role === "mutations") {
				for (const owner of [undefined, role]) {
					const prefix = owner ? base + "/*/" : base + "/"
					add(prefix + "use[A-Z]*.ts", role, owner, "hook")
					add(prefix + "!(use[A-Z]*).ts", role, owner, "definition")
				}
			} else {
				add(base + "/*." + suffix, role)
				if (!canOwn(role)) continue
				add(base + "/*/*." + suffix, role, role)
			}
			for (const member of privateRoles(role)) {
				add(base + "/*/" + member + "/*." + extension(runtime, member), member, role)
			}
		}
		if (runtime === "server") add(root + "/router.ts", "routes")
	}
	return rules
}

const STANDARD_IGNORES = [
	"node_modules/**",
	"dist/**",
	"preen.config.ts",
	"**/*.test.{ts,tsx}",
	"**/*.gen.ts",
]

export const vsaPackage = (options: VsaPackageOptions): UserConfig => {
	const {
		path,
		peers = [],
		extraIgnorePatterns = [],
		graph,
		overrides = {},
	} = options
	const normalizedPath = path.replace(/[\\/]+$/, "")
	const defaultSliceId = normalizedPath.split(/[\\/]/).pop() ?? normalizedPath

	const base: UserConfig = {
		bannedPatterns: vsaBannedPatterns(),
		folderStructure: vsaFolderStructure(),
		// Top-level toggles — universal across every VSA package.
		forbidRelativeParentImports: false,
		ignorePatterns: [...STANDARD_IGNORES, ...extraIgnorePatterns],
		include: ["src/**/*.{ts,tsx}"],
		graph: { sliceId: graph?.sliceId ?? defaultSliceId },
		independentModules: vsaIndependentModules(normalizedPath, peers),
		privateExports: ["src/server/procedures/**", "src/server/lib/*.ts", "src/server/lib/*/*.ts", "src/*/*/*/*/**"],
		namingRules: vsaNamingRules(),
		requireTestPairing: true,
		tsconfig: "./tsconfig.json",
	}

	return { ...base, ...overrides }
}
