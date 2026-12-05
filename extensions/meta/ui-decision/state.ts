import { randomUUID } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { createConfigStore } from '@zenone/pi-config';
import { createLogger } from '@zenone/pi-logger';

const log = createLogger('ui-decision');
type Setting = { allowed: boolean; generation: string };
type Config = { epoch?: string; capabilities: Record<string, Setting> };

export function createDecisionState() {
	const store = createConfigStore<Config>({
		pluginName: 'ui-decision',
		defaults: { capabilities: {} },
	});
	const file = store.getPaths().userFile;

	// Only an absent file is unconfigured; a dangling link or failed read is unavailable.
	function read(): Config | undefined {
		try {
			if (!lstatSync(file, { throwIfNoEntry: false })) return { capabilities: {} };
			const raw = JSON.parse(readFileSync(file, 'utf8')) as Config;
			const caps = raw?.capabilities;
			if (
				!caps ||
				typeof caps !== 'object' ||
				Array.isArray(caps) ||
				(raw.epoch !== undefined && (typeof raw.epoch !== 'string' || !raw.epoch)) ||
				Object.values(caps).some(
					(entry) =>
						typeof entry?.allowed !== 'boolean' ||
						typeof entry.generation !== 'string' ||
						!entry.generation,
				)
			) {
				throw new Error('invalid capability state');
			}
			return raw;
		} catch (err) {
			log.warn('cannot read user capability state: %s', String(err));
			return undefined;
		}
	}
	const get = (config: Config, id: string) =>
		Object.hasOwn(config.capabilities, id)
			? config.capabilities[id]
			: { allowed: true, generation: 'unconfigured' };

	function update<T>(id: string, change: (config: Config) => T) {
		const lock = `${file}.lock`;
		let fd: number | undefined;
		let result: T | 'unreadable' | 'cleanup-failed' | undefined;
		try {
			mkdirSync(dirname(file), { recursive: true });
			try {
				fd = openSync(lock, 'wx');
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
				log.warn('cannot save capability=%s: write lock exists at %s', id, lock);
				return 'locked' as const;
			}
			const config = read();
			result = config ? change(config) : 'unreadable';
		} catch (err) {
			// The state boundary reports filesystem failures without granting permission.
			log.warn('cannot save capability=%s: %s', id, String(err));
		} finally {
			if (fd !== undefined) {
				try {
					closeSync(fd);
					unlinkSync(lock);
				} catch (cause) {
					// The config rename may already have committed; report an uncertain operation.
					result = 'cleanup-failed';
					log.error('无法释放总控写锁 %s；保存状态请以磁盘为准：%s', lock, String(cause));
				}
			}
		}
		return result;
	}

	return {
		snapshot() {
			const config = read();
			return (id: string) => config && get(config, id);
		},
		token(id: string): string | null {
			let config = read();
			if (!config || !get(config, id).allowed) return null;
			if (!config.epoch) {
				// Persist an identity before issuing the first token: missing → disabled →
				// missing must not look like the original unconfigured state to another Pi.
				const initialized = update(id, (latest) => {
					if (latest.epoch) return latest;
					const next = { ...latest, epoch: randomUUID() };
					return store.save(next, 'user') ? next : undefined;
				});
				if (!initialized || typeof initialized === 'string') return null;
				config = initialized;
			}
			const state = get(config, id);
			return state.allowed && config.epoch ? `${config.epoch}:${state.generation}` : null;
		},
		toggle(id: string): boolean | 'locked' | 'unreadable' | 'cleanup-failed' | undefined {
			return update(id, (config) => {
				const before = get(config, id).allowed;
				const next = {
					epoch: config.epoch ?? randomUUID(),
					capabilities: {
						...config.capabilities,
						[id]: { allowed: !before, generation: randomUUID() },
					},
				};
				const saved = store.save(next, 'user');
				log.info(
					'toggle capability=%s before=%s after=%s saved=%s',
					id,
					before,
					saved ? !before : before,
					saved,
				);
				return saved ? !before : undefined;
			});
		},
	};
}
