export declare const CATALOG_SCHEMA: number;
export declare const CATALOG_FILE: string;

export interface Unit {
	id: string;
	kind: 'extension' | 'skill';
	dir: string;
	sourceName: string | null;
	version: string;
	versionSource: 'package' | 'frontmatter';
	entry: string | null;
	requires: string[];
	requiresOptional: string[];
	dependencies: Record<string, string>;
}

type CatalogSource = { commit: string; dirty: boolean | null; packageVersion?: string };

export interface CatalogItem {
	id: string;
	kind: Unit['kind'];
	loaded: boolean;
	version: string;
	versionSource: Unit['versionSource'];
	sourceName: string | null;
	entry: string | null;
	skills: string[];
	runtimeRequires: string[];
	requiresOptional: string[];
	libraries: Record<string, string>;
	sha256: string;
	bytes: number;
	source?: CatalogSource | null;
}

export interface Catalog {
	schema: number;
	namespace: string;
	generated: { tool: string; mode: string };
	source: { commit: string; dirty: boolean | null; packageVersion: string };
	target: { kind: string; path: string };
	items: CatalogItem[];
}

export declare function readJson(path: string, optional?: false): Record<string, unknown>;
export declare function readJson(path: string, optional: true): Record<string, unknown> | undefined;
export declare function writeJsonAtomic(path: string, value: unknown): void;
export declare function readCatalog(
	root: string,
	namespace: string,
	optional?: boolean,
): Catalog | undefined;
export declare function extensionInstallId(id: string): string;
export declare function distributionScopeNote(target: string): string;
export declare function distributionScopes(target: string): string[];
export declare function flatPackageConflicts(
	target: string,
	names: string[],
	skillIds: string[],
	repoRoot: string,
): { extensions: string[]; skills: string[] };
export declare function explicitAssetReferences(target: string, paths: string[]): string[];
export declare function legacyDisableRules(
	settings: Record<string, unknown> | undefined,
	target: string,
	paths: string[],
): string[];
export declare function legacyExtensions(
	target: string,
	ids?: string[],
	sourceNames?: string[],
): string[];
export declare function legacySkills(target: string, ids: string[]): string[];
export declare function installedPackages(
	settings: Record<string, unknown>,
	target: string,
	namespace: string,
): { id: string; source: string; path: string; entry: string | Record<string, unknown> }[];
export declare function sourceSkillNames(repoRoot: string, extensions?: Unit[]): string[];
export declare function discoverUnits(repoRoot: string): Unit[];
export declare function discoverExtensionUnits(repoRoot: string): Unit[];
export declare function discoverSkillUnits(repoRoot: string): Unit[];
export declare function directZenoneImports(unit: Unit): string[];
export declare function libraryClosure(
	units: Unit[],
	roots: Unit[],
): { libraries: Map<string, Unit>; missing: string[] };
export declare function dirSha256(dir: string): { sha256: string; bytes: number; files: number };

export declare function materialize(opts: {
	repoRoot: string;
	targetRoot: string;
	namespace: string;
	selectedIds?: string[];
	allUnits?: boolean;
	mode?: 'sync' | 'export';
	targetKind?: 'user' | 'project' | 'bundle';
	dryRun?: boolean;
	pruneKinds?: Unit['kind'][];
	onUnknown?: 'error' | 'skip';
	settingsFile?: string;
}): {
	catalog: Catalog;
	prior: Catalog | undefined;
	log: string[];
	removed: string[];
	pruneWarnings: string[];
	skippedUnknown: string[];
	settingsChange?: ReturnType<typeof mergeSettingsPackages>;
	libraries: Record<string, string>;
};

export declare function mergeSettingsPackages(
	settings: Record<string, unknown>,
	opts: { namespace: string; addIds?: string[]; removeIds?: string[]; target?: string },
): {
	next: Record<string, unknown>;
	added: string[];
	removed: string[];
	changed: boolean;
};
