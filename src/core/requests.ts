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
