import {parseArgs} from 'node:util';
import {profileActions, type ProfileAction, type ProfileRequest} from './profiles.js';
import {UsageError} from './errors.js';

export type CliCommand =
	| {name: 'help'}
	| {name: 'version'}
	| {name: 'whats-new'}
	| {name: 'init'}
	| {name: 'export' | 'import'}
	| {name: 'push'; all: boolean}
	| {name: 'pull'}
	| {name: 'add'; paths: string[]}
	| {name: 'list'}
	| {name: 'profile'; request: ProfileRequest};

export function parseCliArguments(args: readonly string[]): CliCommand {
	let parsed;
	try {
		parsed = parseArgs({
			args: [...args],
			allowPositionals: true,
			strict: true,
			options: {
				all: {type: 'boolean'},
				help: {type: 'boolean', short: 'h'},
				version: {type: 'boolean', short: 'v'},
			},
		});
	} catch (error) {
		throw new UsageError(error instanceof Error ? error.message : String(error), {
			cause: error,
		});
	}

	if (parsed.values.version === true) {
		return {name: 'version'};
	}
	if (parsed.values.help === true) {
		return {name: 'help'};
	}

	const [name, ...positionals] = parsed.positionals;
	if (name !== 'push' && parsed.values.all === true) {
		throw new UsageError('--all is supported only by "repo-lib push".');
	}

	if (name === undefined) return {name: 'help'};

	switch (name) {
		case 'whats-new':
		case 'init':
		case 'export':
		case 'import':
		case 'pull':
		case 'list': {
			if (positionals.length > 0) {
				throw new UsageError(`"repo-lib ${name}" does not accept positional arguments.`);
			}
			return {name};
		}
		case 'profile': {
			const [operation = 'list', first, second] = positionals;
			const action = operation as ProfileAction;
			const expected = action === 'rename' ? 3 : action === 'list' ? 1 : 2;
			if (
				!profileActions.includes(action) ||
				(positionals.length || 1) !== expected ||
				positionals.some(arg => !arg.trim())
			) {
				throw new UsageError('Choose a valid profile command and provide the required name or project-relative file.');
			}
			if (action === 'list') return {name, request: {action}};
			if (action === 'create' || action === 'duplicate') return {name, request: {action, name: first!}};
			return {name, request: {action, target: first!, ...(second !== undefined && {name: second})}};
		}
		case 'push': {
			if (positionals.length > 0) {
				throw new UsageError('"repo-lib push" does not accept positional arguments.');
			}
			return {name, all: parsed.values.all === true};
		}
		case 'add': {
			if (positionals.length === 0) {
				throw new UsageError('"repo-lib add" requires at least one path.');
			}
			return {name, paths: positionals};
		}
		default: {
			throw new UsageError(`Unknown command "${name}".`);
		}
	}
}

export const HELP_TEXT = `repo-lib — keep untracked project files in a local library

Usage:
  repo-lib init
  repo-lib export
  repo-lib import
  repo-lib add <path...>
  repo-lib push [--all]
  repo-lib pull
  repo-lib list
  repo-lib profile [list]
  repo-lib profile create <name>
  repo-lib profile duplicate <name>
  repo-lib profile switch <name|Shared>
  repo-lib profile rename <name> <new-name>
  repo-lib profile archive|unarchive <name>
  repo-lib profile customize|share|reset <project-relative-file>
  repo-lib whats-new
  repo-lib --help
  repo-lib --version

Commands:
  init          Configure the library/worktree pair
  export        Create a private backup of registered projects and profiles
  import        Verify a backup and activate it in a separate library
  add           Add explicit untracked files or directories
  push          Update payload paths already present in the library
  push --all    Also add new, non-ignored untracked files
  pull          Fast-forward Git, then restore library payload
  list          List current-project payload files
  profile       Manage project environments and shared files
  customize     Save an independent copy for the active profile
  share         Promote this profile's saved file to the shared version
  reset         Discard this override and use the shared version
  whats-new     Show this build’s version, channel and release highlights

Updates and support:
  https://github.com/AlexisSliwak/repo-lib/releases
  https://github.com/AlexisSliwak/repo-lib/issues/new
  Remove secrets, private paths and repository addresses before posting.
`;
