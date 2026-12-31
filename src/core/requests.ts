export type VaultRequest =
	| {action: 'create' | 'encrypt' | 'link' | 'info' | 'verify' | 'backup' | 'recover'}
	| {action: 'join'; file: ''}
	| {action: 'share' | 'detach' | 'sync'; file: string};

export function isVaultRequest(value: unknown): value is VaultRequest {
	if (!value || typeof value !== 'object' || !('action' in value) || typeof value.action !== 'string') return false;
	const {action} = value;
	if (['share', 'join', 'detach', 'sync'].includes(action))
		return (
			'file' in value &&
			typeof value.file === 'string' &&
			(action === 'join' ? value.file === '' : value.file.length > 0 || action === 'sync') &&
			Object.keys(value).every(key => key === 'action' || key === 'file')
		);
	return (
		['create', 'encrypt', 'link', 'info', 'verify', 'backup', 'recover'].includes(action) &&
		Object.keys(value).every(key => key === 'action')
	);
}

export type ProjectRequest =
	| {action: 'reclone' | 'archive' | 'unarchive'; target: string}
	| {action: 'move'; target: string; destination: string};

export type WorkspaceRequest =
	| {action: 'add'; name?: string}
	| {action: 'switch' | 'archive' | 'unarchive'; target: string}
	| {action: 'rename'; target: string; name?: string};

const profileActions = [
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
type ProfileAction = (typeof profileActions)[number];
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
	return action === 'create' || action === 'duplicate'
		? target === undefined
		: typeof target === 'string' && target.length > 0;
}

/** The exact visible fetch URL, never a position in a changing list of remotes. */
export interface RestoreSource {
	remote: string;
	address: string;
}
