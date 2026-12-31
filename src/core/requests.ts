export type VaultRequest =
	| {action: 'create' | 'encrypt' | 'link' | 'info' | 'verify' | 'backup' | 'recover'; name?: string}
	| {action: 'share' | 'join' | 'detach' | 'sync'; file: string};

export function isVaultRequest(value: unknown): value is VaultRequest {
	if (!value || typeof value !== 'object' || !('action' in value) || typeof value.action !== 'string') return false;
	const {action} = value;
	if (['share', 'join', 'detach', 'sync'].includes(action))
		return (
			'file' in value &&
			typeof value.file === 'string' &&
			(value.file.length > 0 || action === 'join' || action === 'sync') &&
			Object.keys(value).every(key => key === 'action' || key === 'file')
		);
	if (!['create', 'encrypt', 'link', 'info', 'verify', 'backup', 'recover'].includes(action)) return false;
	return (
		(!('name' in value) || (['create', 'link', 'recover'].includes(action) && typeof value.name === 'string')) &&
		Object.keys(value).every(key => key === 'action' || key === 'name')
	);
}

export type ProjectRequest =
	| {action: 'list'}
	| {action: 'reclone' | 'archive' | 'unarchive'; target: string}
	| {action: 'move'; target: string; destination: string};

export type WorkspaceRequest =
	| {action: 'list'}
	| {action: 'add'; name?: string}
	| {action: 'switch' | 'archive' | 'unarchive'; target: string}
	| {action: 'rename'; target: string; name?: string};

export const profileActions = [
	'list',
	'create',
	'duplicate',
	'rename',
	'switch',
	'archive',
	'unarchive',
	'customize',
	'share',
	'reset',
] as const;
export type ProfileAction = (typeof profileActions)[number];
export interface ProfileRequest {
	action: ProfileAction;
	/** A profile name, or an exact portable filename for a file operation. */
	target?: string;
	name?: string;
}
export function isProfileRequest(value: unknown): value is ProfileRequest {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
	const action = 'action' in value && value.action;
	const name = 'name' in value ? value.name : undefined;
	const target = 'target' in value ? value.target : undefined;
	if (
		!action ||
		!profileActions.some(item => item === action) ||
		Object.keys(value).some(key => !['action', 'name', 'target'].includes(key))
	)
		return false;
	const named = action === 'create' || action === 'duplicate' || action === 'rename';
	if (name !== undefined && (!named || typeof name !== 'string')) return false;
	return action === 'create' || action === 'duplicate' || action === 'list'
		? target === undefined
		: typeof target === 'string' && target.length > 0;
}

/** The exact visible fetch URL, never a position in a changing list of remotes. */
export interface RestoreSource {
	remote: string;
	address: string;
}
