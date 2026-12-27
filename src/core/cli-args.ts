import {parseArgs} from 'node:util';
import {profileActions, type ProfileRequest, type VaultRequest, type WorkspaceRequest} from './requests.js';
import {UsageError} from './errors.js';

export type CliCommand =
	| {name: 'help'; topic?: CommandName}
	| {name: 'version'}
	| {name: 'whats-new'}
	| {name: 'init'}
	| {name: 'export' | 'import'}
	| {name: 'push'; all: boolean}
	| {name: 'pull'}
	| {name: 'add'; paths: string[]}
	| {name: 'list'}
	| {name: 'status'; full: boolean; json: boolean}
	| {name: 'vault'; request: VaultRequest}
	| {name: 'workspace'; request: WorkspaceRequest}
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
				full: {type: 'boolean'},
				json: {type: 'boolean'},
				help: {type: 'boolean', short: 'h'},
				version: {type: 'boolean', short: 'v'},
			},
		});
	} catch {
		// parseArgs can repeat a secret supplied as an unsupported option.
		throw new UsageError('Unknown option or invalid option value. Use -- before paths starting with a dash.');
	}

	if (parsed.values.version === true) {
		return {name: 'version'};
	}
	const [name, ...positionals] = parsed.positionals;
	if (parsed.values.help === true || name === 'help') {
		if (name === 'help' && positionals.length > 1) throw new UsageError('Choose one command for help.');
		const topic = name === 'help' ? positionals[0] : name;
		if (topic === undefined || topic === 'help') return {name: 'help'};
		if (!isCommand(topic)) throw new UsageError('Unknown command. Run "repo-lib --help" to list commands.');
		return {name: 'help', topic};
	}
	if (name !== 'push' && parsed.values.all === true) {
		throw new UsageError('--all is supported only by "repo-lib push".');
	}
	if (name !== 'status' && (parsed.values.full || parsed.values.json)) {
		throw new UsageError('--full and --json are supported only by "repo-lib status".');
	}

	if (name === undefined) return {name: 'help'};

	switch (name) {
		case 'whats-new':
		case 'init':
		case 'export':
		case 'import':
		case 'pull':
		case 'push':
		case 'status':
		case 'list': {
			if (positionals.length > 0) {
				throw new UsageError(`"repo-lib ${name}" does not accept positional arguments.`);
			}
			if (name === 'push') return {name, all: parsed.values.all === true};
			if (name === 'status') return {name, full: parsed.values.full === true, json: parsed.values.json === true};
			return {name};
		}
		case 'vault': {
			const [action, target] = positionals;
			if (action === 'create' || action === 'link') {
				if (positionals.length === 1) return {name, request: {action}};
				if (positionals.length === 2 && target?.trim()) return {name, request: {action, name: target}};
			}
			if (
				(action === 'encrypt' || action === 'info' || action === 'backup' || action === 'recover') &&
				positionals.length === 1
			)
				return {name, request: {action}};
			if (action === 'sync' && positionals.length === 1) return {name, request: {action, file: ''}};
			if (
				(action === 'share' || action === 'join' || action === 'detach' || action === 'sync') &&
				positionals.length === 2 &&
				target?.trim()
			)
				return {name, request: {action, file: target}};
			throw new UsageError('Choose a vault command and provide only the indicated workspace name or file.');
		}
		case 'workspace': {
			const [action = 'list', target, next] = positionals;
			if (action === 'list' && positionals.length < 2) return {name, request: {action}};
			if (target?.trim() && positionals.length === 2) {
				if (action === 'add') return {name, request: {action, name: target}};
				if (action === 'switch' || action === 'archive' || action === 'unarchive')
					return {name, request: {action, target}};
			}
			if (action === 'rename' && target?.trim() && next?.trim() && positionals.length === 3)
				return {name, request: {action, target, name: next}};
			throw new UsageError('Choose a valid workspace command and provide the required name or names.');
		}
		case 'profile': {
			const [operation = 'list', first, second] = positionals;
			const action = profileActions.find(item => item === operation);
			const expected = action === 'rename' ? 3 : action === 'list' ? 1 : 2;
			if (!action || (positionals.length || 1) !== expected || positionals.some(arg => !arg.trim())) {
				throw new UsageError('Choose a valid profile command and provide the required name or project-relative file.');
			}
			if (action === 'list') return {name, request: {action}};
			if (action === 'create' || action === 'duplicate') return {name, request: {action, name: first!}};
			return {name, request: {action, target: first!, ...(second !== undefined && {name: second})}};
		}
		case 'add': {
			if (positionals.length === 0) {
				throw new UsageError('"repo-lib add" requires at least one path.');
			}
			return {name, paths: positionals};
		}
		default: {
			throw new UsageError('Unknown command. Run "repo-lib --help" to list commands.');
		}
	}
}

type CommandName = Exclude<CliCommand['name'], 'help' | 'version'>;

const commands: Record<CommandName, {usage: string; summary: string; details: string}> = {
	init: {
		usage: 'init',
		summary: 'Set up your first worktree and library',
		details: `Encrypted setup is selected first. You can also choose a plaintext library.
Keep the library outside every Git checkout.
Use repo-lib add in each project to save files in an encrypted library.
Use repo-lib vault create [name] for another encrypted workspace.
Use repo-lib workspace add <name> to choose how to set up another workspace.`,
	},
	vault: {
		usage: 'vault <command>',
		summary: 'Manage encrypted libraries and sharing',
		details: `  repo-lib vault create [name]  Set up an encrypted workspace.
  repo-lib vault encrypt        Make a new encrypted copy and switch to it.
  repo-lib vault link [name]    Attach a new worktree to an encrypted library.
  repo-lib vault info           Show the active vault details.
  repo-lib vault backup         Back up only this worktree's saved files.
  repo-lib vault recover        Create a new encrypted library from a backup.

Use create for your first workspace or to add another.
Encrypt leaves the original plaintext library in place. Keep it protected.
The backup is encrypted. Recovery changes no checkout files.
Review repo-lib status before repo-lib pull.

Files are private by default, even between worktrees linked to the same vault.
Use a project-relative path to a saved base file. Profile overrides stay private.

  repo-lib vault share <file>   Make a saved file available to other worktrees.
  repo-lib vault join <file>    Use a file shared by another worktree.
  repo-lib vault sync [file]    Review linked changes in both directions.
  repo-lib vault detach <file>  Keep a private copy for this worktree.

Sync leaves Git and other checkouts alone. It never deletes files. If both
copies changed or their last match is unknown, sync one file to choose a side.

Enter passphrases only at the hidden terminal prompt. For redirected streams,
set REPO_LIB_KEY_FILE to the absolute path of a protected, single-line UTF-8
passphrase file outside workspaces and Git checkouts. Never put a passphrase in
arguments or environment variables. The CLI never reads one from a pipe.`,
	},
	workspace: {
		usage: 'workspace [list]',
		summary: 'Manage worktrees and private libraries',
		details: `  repo-lib workspace add <name>
  repo-lib workspace switch <name>
  repo-lib workspace rename <name> <new-name>
  repo-lib workspace archive|unarchive <name>

Run from any directory. Adding a workspace activates it. Older builds cannot
read a workspace list. Switching selects the same workspace in the CLI and
desktop without copying files. Archiving keeps all projects and files.

  repo-lib workspace add "Client work"
  repo-lib workspace switch Default`,
	},
	status: {
		usage: 'status [--full] [--json]',
		summary: 'Compare saved files with the worktree',
		details: `Run in a registered project. Check only the active profile and inherited files.
This local check skips new files and makes no changes or network requests.

  --full  Compare beyond the default 32 MiB per side.
  --json  Print all files, scopes and counts as JSON. Keep this output private.
          It includes filenames and the active profile name, never file contents.

A successful check exits 0 even if files differ or could not be compared.
Use repo-lib status --full --json to include large files in scripted checks.
With an encrypted library, set REPO_LIB_KEY_FILE to a protected key file path
when redirecting input or output.`,
	},
	list: {
		usage: 'list',
		summary: 'List saved paths in the active profile',
		details: `Run in a registered project. Paths are relative to the project root.
Use repo-lib status to check the saved copies against your local files.`,
	},
	add: {
		usage: 'add <path...>',
		summary: 'Save untracked files, even ignored ones',
		details: `Choose files or folders inside this project. Folders are scanned recursively.
Git-tracked files are skipped. Review differing saved copies before replacement.

  repo-lib add .env config/local.json
  repo-lib add -- -file-with-leading-dash`,
	},
	push: {
		usage: 'push [--all]',
		summary: 'Refresh saved copies from the worktree',
		details: `Missing local files stay saved. Review overwrites and removal of saved copies
now tracked by Git. This command does not push commits to a Git remote.

  --all  Also review new untracked files outside Git's ignore rules.

Use repo-lib add .env to include an ignored file explicitly.`,
	},
	pull: {
		usage: 'pull',
		summary: 'Update Git and restore saved files',
		details: `A remote-backed project needs a clean tracked worktree and a matching upstream.
A completed Git update stays in place if you cancel the file review.
Local-only projects restore private files without updating tracked source.

Run repo-lib status first for a local check without fetching or writing files.`,
	},
	profile: {
		usage: 'profile [list]',
		summary: 'Manage environments and file overrides',
		details: `  repo-lib profile create <name>
  repo-lib profile duplicate <name>
  repo-lib profile switch <name|Shared>
  repo-lib profile rename <name> <new-name>
  repo-lib profile archive|unarchive <name>
  repo-lib profile customize|share|reset <project-relative-file>

Back up with repo-lib export (plaintext) or repo-lib vault backup (encrypted)
before creating the first profile.
Use a path from repo-lib list. Customize makes a private copy for this profile.
Share promotes its saved copy to Shared. Reset discards the override.
Use repo-lib vault share <file> to share across linked worktrees.

  repo-lib profile create Development
  repo-lib profile customize .env
  repo-lib profile switch Shared`,
	},
	export: {
		usage: 'export',
		summary: 'Back up the active plaintext workspace',
		details: `Choose a private parent folder for a new plaintext backup.
The backup includes saved files, archived profiles and restore addresses.
Save worktree changes first. Back up tracked source separately.
For an encrypted library, use repo-lib vault backup.`,
	},
	import: {
		usage: 'import',
		summary: 'Verify a backup and use a new library',
		details: `Choose a trusted backup, matching Git checkouts and a new library location.
Import preserves the previous configuration and library. It changes no checkout
files. Run repo-lib status in a project to check it before restoring.
For an encrypted backup, use repo-lib vault recover.`,
	},
	'whats-new': {
		usage: 'whats-new',
		summary: 'Read highlights for the running build',
		details: 'Read the version, channel and highlights offline. Use --version for the version alone.',
	},
};

function isCommand(value: string): value is CommandName {
	return Object.hasOwn(commands, value);
}

export function helpText(topic?: string) {
	if (!topic || !isCommand(topic)) return HELP_TEXT;
	const {usage, summary, details} = commands[topic];
	return `${summary}\n\nUsage:\n  repo-lib ${usage}\n\n${details}\n`;
}

export const HELP_TEXT = `repo-lib — keep untracked project files in a local library

Usage:
${Object.values(commands)
	.map(({usage, summary}) => `  repo-lib ${usage.padEnd(25)}  ${summary}`)
	.join('\n')}
  repo-lib help [command]             Show help and examples
  repo-lib --version, -v              Print the version

Run repo-lib <command> --help or -h for details. Start with repo-lib init.
Change the active library with repo-lib workspace switch <name>.
Encrypted files are private by default. See repo-lib vault --help for sharing
and protected key file setup with REPO_LIB_KEY_FILE.

Updates and support:
  https://github.com/AlexisSliwak/repo-lib/releases
  https://github.com/AlexisSliwak/repo-lib/issues/new
  Remove secrets, private paths and repository addresses before posting.
`;
