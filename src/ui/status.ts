import {SHARED, type ProfileView} from '../core/profiles.js';
import type {FileCondition, StoredFile, WorkflowUi} from '../core/workflows.js';
import {terminalJson} from './message-style.js';

const groups = [
	['different', 'Different', 'Compare in the desktop app before choosing push or pull.'],
	['missing', 'Library only', 'Push keeps these. Pull can restore them and update Git.'],
	['tracked', 'Git tracked', 'Review removal of saved copies with push or pull.'],
	['blocked', 'Unavailable', 'Check links, permissions, file types and recent edits.'],
	['unchecked', 'Not checked', 'Run repo-lib status --full to lift the 32 MiB limit.'],
] as const;

export function statusReport(rows: readonly StoredFile[], profile: Pick<ProfileView, 'current' | 'overrides'>) {
	const counts: Record<FileCondition, number> = {
		same: 0,
		different: 0,
		missing: 0,
		tracked: 0,
		blocked: 0,
		unchecked: 0,
	};
	const overrides = new Set(profile.overrides);
	// Only expose the effective paths and their scope, never the profile registry or a preview reader.
	const files = rows.map(({file, condition, linked, linkChange}) => {
		counts[condition]++;
		return {
			file,
			condition,
			...(linked !== undefined && {linked}),
			...(linked && linkChange && {linkChange}),
			scope: overrides.has(file) ? 'profile' : 'shared',
		} as const;
	});
	return {profile: profile.current, counts, files};
}

export function showStatus(ui: WorkflowUi, {profile, counts, files}: ReturnType<typeof statusReport>) {
	const encrypted = files.some(file => file.linked !== undefined);
	const label = profile === SHARED && encrypted ? 'Base profile' : `Profile ${profile}`;
	if (!files.length) {
		ui.info(`${label} · No saved files. Use repo-lib add <path> to save an untracked file.`);
		return;
	}
	const summary = `${label} · ${files.length} saved ${files.length === 1 ? 'file' : 'files'} · ${counts.same} in sync`;
	const changes = {
		local: 'Local edit',
		incoming: 'Incoming',
		conflict: 'Both changed',
		unknown: 'No previous match',
		match: 'Matching copies',
	};
	const links = files
		.filter(file => file.linked)
		.map(file => terminalJson(file.file) + (file.linkChange ? ' · ' + changes[file.linkChange] : ''));
	if (links.length)
		ui.info(
			'Linked across worktrees (' +
				links.length +
				')\n' +
				links.join('\n') +
				'\nReview with repo-lib vault sync. Choose one file to resolve a conflict.',
		);
	if (counts.same === files.length) ui.success(summary);
	else ui.info(summary);
	for (const [condition, title, guidance] of groups) {
		if (!counts[condition]) continue;
		ui.warn(`${title} (${counts[condition]}) · ${guidance}`);
		for (const row of files) {
			if (row.condition !== condition) continue;
			const scope =
				row.linked !== undefined ? (row.linked ? 'Linked' : 'Private') : row.scope === 'shared' ? SHARED : profile;
			ui.info(`  ${terminalJson(row.file)}${profile === SHARED && row.linked === undefined ? '' : `  [${scope}]`}`);
		}
	}
}
