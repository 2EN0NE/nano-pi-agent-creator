export const CONFIG_DIR_ALIASES: Record<string, string>;
export function configDirForUnit(unitId: string): string;
export function findSecretKeys(value: unknown, at?: string, out?: string[]): string[];

export function sanitizeSettings(settings: unknown): Record<string, unknown>;

export function mergeSettings(options: {
	bundle?: Record<string, unknown> | null;
	target?: Record<string, unknown> | null;
	namespace: string;
	ids?: string[];
	targetDir?: string;
	overwrite?: boolean;
}): {
	settings: Record<string, unknown>;
	stats: { keptPackages: number; declaredPackages: number; source: 'target' | 'bundle' };
};

export function mergeExtensionsData(options: {
	bundleDir: string;
	targetDir: string;
	overwrite?: boolean;
}): { added: number; skipped: number; replaced: boolean };

export function scopeExtensionsData(options: {
	agentDir: string;
	outDir: string;
	unitIds: string[];
}): { dirs: string[]; files: string[]; bytes: number; skipped: string[] };

export function migrateLayout(options: {
	agentDir: string;
	manifest: {
		managedExtensions?: string[];
		managedSkills?: string[];
		managedThemes?: string[];
		managedPrompts?: string[];
	};
	prevBundle?: {
		bundleVersion?: string;
		managedExtensions?: string[];
		managedSkills?: string[];
		managedThemes?: string[];
		managedPrompts?: string[];
	} | null;
	ts: string;
	pruneUnknown?: boolean;
}): {
	migratedExtensions: string[];
	removedExtensions: string[];
	unknownExtensions: string[];
	migratedSkills: string[];
	removedSkills: string[];
	removedPrompts: string[];
	removedThemes: string[];
	linksRemoved: string[];
	depsCleaned: string[];
	layoutBackup: string | null;
};

export function isolateUnits(options: {
	agentDir: string;
	namespace: string;
	ts: string;
	failures: { name: string; error?: string; moveError?: string }[] | string[];
}): {
	disabled: { name: string; reason: string; at: string; dir: string }[];
	catalogRemoved: number;
	settingsRemoved: number;
};
