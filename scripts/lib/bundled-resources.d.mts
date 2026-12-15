export interface BundledResource {
	name: string;
	path: string;
}

export function readBundledDeclarations(extensionDir: string): {
	skills?: string[];
	prompts?: string[];
};

export function listBundledSkills(extensionDir: string): BundledResource[];

export function listBundledPrompts(extensionDir: string): BundledResource[];
