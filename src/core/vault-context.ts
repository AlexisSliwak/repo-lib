import {AsyncLocalStorage} from 'node:async_hooks';
import {RepoLibError} from './errors.js';
import {isPathInside} from './path-policy.js';
import type {VaultFiles} from './vault-io.js';
import type {RepoLibConfig} from './config.js';
import type {VaultSession} from './vault-session.js';

// A cancelled profile switch may finish verifying or reversing just its
// own worktree writes. The permission cannot escape into another async chain.
const worktreeUndo = new AsyncLocalStorage<VaultSession>();
export function canFinishWorktreeWrite(session: VaultSession) {
	return session.writing && worktreeUndo.getStore() === session;
}
export function finishWorktreeWrite<T>(op: () => T) {
	const session = activeVault();
	return session?.writing ? worktreeUndo.run(session, op) : op();
}
const mounts = new AsyncLocalStorage<readonly VaultSession[]>();

export function inVault<T>(session: VaultSession, operation: () => T): T {
	return mounts.run([session, ...(mounts.getStore() ?? [])], operation);
}

/** Physical root, database and Git boundary probes must never address virtual data. */
export function nativeStorage<T>(operation: () => T): T {
	return mounts.run([], operation);
}

export function activeVault() {
	return mounts.getStore()?.[0];
}

export function vaultFiles(target: string): VaultFiles | undefined {
	return mounts.getStore()?.find(view => isPathInside(view.root, target, {allowEqual: true}))?.tree;
}

export function assertMounted(config: RepoLibConfig) {
	const vault = activeVault();
	if (config.vault ? !vault?.matches(config) : vault !== undefined)
		throw new RepoLibError('The active library changed. Reload the workspace and unlock it again.');
}

export const staleReview = () =>
	new RepoLibError(
		'The encrypted library changed since this review. Reload it and review the changes again. No previous approval was reused.',
	);
