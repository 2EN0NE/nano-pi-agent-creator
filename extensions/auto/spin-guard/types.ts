export type CounterKind = 'repeat' | 'coverage:repeat' | 'coverage:babystep' | 'stall';

export interface BlockRecord {
	counter: CounterKind;
	toolName: string;
	fingerprint: string;
	count: number;
	threshold: number;
	shape: 'B' | 'C' | 'D';
}

export type Decision = { block: false } | { block: true; record: BlockRecord; terminate: boolean };

/** A confirmed or requested range, using half-open, 1-based line numbers. */
export interface ReadInterval {
	start: number;
	end: number;
}

export interface ToolCallView {
	toolName: string;
	fingerprint: string;
	fileKey?: string;
	fileRevision?: string;
	read?: ReadInterval;
}

export interface SpinGuardConfig {
	enabled: boolean;
	repeat: { threshold: number };
	coverage: { repeatThreshold: number; babystepCalls: number; babystepMaxNewLines: number };
	stall: { threshold: number };
}
