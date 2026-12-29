export interface AuditFinding {
	level: 'ERROR' | 'WARN';
	rule: string;
	file: string;
	line: number;
	message: string;
	snippet: string;
}
export interface AuditResult {
	root: string;
	scannedFiles: number;
	findings: AuditFinding[];
	errorCount: number;
	warnCount: number;
}
export function auditSourceText(filePath: string, text: string): Array<Omit<AuditFinding, 'file'>>;
export function runAudit(targetDir?: string, options?: { silent?: boolean }): AuditResult;
export function formatAuditReport(result: AuditResult): string;
export const AUDIT_SKIP_DIRS: Set<string>;
export const THIRD_PARTY_CRON_LIBS: string[];
