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
	| {name: 'status'; full: boolean; json: boolean; changed?: boolean; linked?: boolean; check?: boolean}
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
				changed: {type: 'boolean'},
				linked: {type: 'boolean'},
				check: {type: 'boolean'},
				pick: {type: 'boolean'},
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
		if (!isCommand(topic)) throw unknownCommand(topic);
		return {name: 'help', topic};
	}
	if (name !== 'push' && parsed.values.all === true) {
		throw new UsageError('--all is supported only by "repo-lib push".');
	}
	if (name !== 'status') {
		for (const flag of ['full', 'json', 'changed', 'linked', 'check'] as const) {
			if (parsed.values[flag]) throw new UsageError(`--${flag} is supported only by "repo-lib status".`);
		}
	}
	if (parsed.values.pick) {
		if (name === 'vault' && positionals.length === 1 && positionals[0] === 'join')
			return {name, request: {action: 'join', file: ''}};
		throw new UsageError('Use "repo-lib vault join --pick" without a file to choose from available files.');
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
			if (name === 'status') {
				const {full, json, changed, linked, check} = parsed.values;
				return {
					name,
					full: !!full,
					json: !!json,
					...(changed && {changed}),
					...(linked && {linked}),
					...(check && {check}),
				};
			}
			return {name};
		}
		case 'vault': {
			const [action, target] = positionals;
			if (action === 'create' || action === 'link') {
				if (positionals.length === 1) return {name, request: {action}};
				if (positionals.length === 2 && target?.trim()) return {name, request: {action, name: target}};
			}
			if (
				(action === 'encrypt' ||
					action === 'info' ||
					action === 'verify' ||
					action === 'backup' ||
					action === 'recover') &&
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
			throw unknownCommand(name);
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
  repo-lib vault verify         Check this workspace’s encrypted saved data.
  repo-lib vault backup         Back up only this worktree's saved files.
  repo-lib vault recover        Create a new encrypted library from a backup.

Use create for your first workspace or to add another.
Encrypt leaves the original plaintext library in place. Keep it protected.
Verify checks this workspace's saved files and restore addresses across all
profiles without reading checkout file contents. Use status to compare files.
The backup is encrypted. Recovery changes no checkout files.
Review repo-lib status before repo-lib pull.

Files are private by default, even between worktrees linked to the same vault.
Use a project-relative path to a saved base file. Profile overrides stay private.

  repo-lib vault share <file>   Make a saved file available to other worktrees.
  repo-lib vault join <file>    Use a file shared by another worktree.
  repo-lib vault join --pick    Choose one offered file, then review the link.
  repo-lib vault sync [file]    Review linked changes in both directions.
  repo-lib vault detach <file>  Keep a private copy for this worktree.

Joining leaves checkout files unchanged. Use sync to restore the file here.
For a path starting with a dash, use repo-lib vault join -- -filename.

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

  --full     Compare beyond the default 32 MiB per side.
  --changed  Hide matching files. Keep differences and incomplete checks.
  --linked   Check only linked base files visible in the current profile.
  --json     Print the selected files, scopes and counts as JSON. Keep this
             private. It includes filenames and the active profile name.
  --check    Exit 3 if any selected file differs, is missing, tracked by Git,
             unavailable or unchecked. An empty result exits 0.

Without --check, a completed comparison always exits 0. No file contents
appear in the report. Combine filters to narrow the results.

  repo-lib status --linked --changed
  repo-lib status --full --json --check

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

// Only suggest known help topics. Never echo the argument or run a guessed command.
function unknownCommand(input: string) {
	const similar = /^[a-z-]{2,10}$/iu.test(input)
		? Object.keys(commands).filter(name => closeSpelling(input.toLowerCase(), name))
		: [];
	const hint =
		similar.length === 1 ? `Did you mean "repo-lib help ${similar[0]}"?` : 'Run "repo-lib --help" to list commands.';
	return new UsageError('Unknown command. ' + hint);
}

function closeSpelling(input: string, name: string) {
	if (Math.abs(input.length - name.length) > 1) return false;
	let i = 0;
	while (i < input.length && input[i] === name[i]) i++;
	if (input.length > name.length) return input.slice(i + 1) === name.slice(i);
	if (input.length < name.length) return input.slice(i) === name.slice(i + 1);
	return (
		input.slice(i + 1) === name.slice(i + 1) ||
		(input[i] === name[i + 1] && input[i + 1] === name[i] && input.slice(i + 2) === name.slice(i + 2))
	);
}

export function helpText(topic?: string) {
	if (!topic || !isCommand(topic)) return HELP_TEXT;
	const {usage, summary, details} = commands[topic];
	const filters = topic === 'status' ? ' [--changed] [--linked] [--check]' : '';
	return `${summary}\n\nUsage:\n  repo-lib ${usage}${filters}\n\n${details}\n`;
}

export const HELP_TEXT = `repo-lib — keep untracked project files in a local library

Usage:
${Object.values(commands)
	.map(({usage, summary}) => `  repo-lib ${usage.padEnd(25)}  ${summary}`)
	.join('\n')}
  repo-lib help [command]             Show help and examples
  repo-lib --version, -v              Print the version

Run repo-lib <command> --help or -h for details. Start with repo-lib init.
See only files needing attention with repo-lib status --changed.
Change the active library with repo-lib workspace switch <name>.
Encrypted files are private by default. See repo-lib vault --help for sharing
and protected key file setup with REPO_LIB_KEY_FILE.

Updates and support:
  https://github.com/AlexisSliwak/repo-lib/releases
  https://github.com/AlexisSliwak/repo-lib/issues/new
  Remove secrets, private paths and repository addresses before posting.
`;
