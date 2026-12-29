export declare const MANIFEST_NAME: string;
export declare const MIN_NODE_VERSION: string;

export declare function normalizeVersion(value: unknown): string;
export declare function compareVersions(left: unknown, right: unknown): number;
export declare function compareGlibc(left: unknown, right: unknown): number;
export declare function parseGlibcVersion(text: unknown): string;
export declare function extractSemver(text: unknown): string;
export declare function isSensitiveProjectPath(relativePath: string): boolean;
export declare function listProjectFiles(root: string): string[];

export interface ParsedTargetFacts {
	problems: string[];
	target: { arch: string; node: string; pi: string; glibc: string };
}

export declare function parseTargetFacts(options: {
	targetArch?: string;
	targetNode?: string;
	targetPi?: string;
	targetGlibc?: string;
}): ParsedTargetFacts;
