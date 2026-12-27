import {SHARED, type ProfileView} from '../core/profiles.js';
import type {FileCondition, StoredFile, WorkflowUi} from '../core/workflows.js';
import {terminalJson} from './message-style.js';

const groups = [
	['different', 'Different', 'Compare both copies in the desktop app before replacing either one.'],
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

export function showStatus(
	ui: WorkflowUi,
	{profile, counts, files}: ReturnType<typeof statusReport>,
	inventory: readonly StoredFile[],
	linkedOnly = false,
) {
	const encrypted = inventory.some(file => file.linked !== undefined);
	const label = profile === SHARED && encrypted ? 'Base profile' : `Profile ${profile}`;
	const total = inventory.length;
	if (!total) {
		ui.info(
			linkedOnly
				? `${label} · No linked files in this view. See repo-lib vault --help for sharing.`
				: `${label} · No saved files. Use repo-lib add <path> to save an untracked file.`,
		);
		return;
	}
	// --changed hides matching rows while retaining the size of the checked scope.
	const inSync = total - files.length + counts.same;
	const summary = `${label} · ${total} ${linkedOnly ? 'linked' : 'saved'} ${total === 1 ? 'file' : 'files'} · ${inSync} in sync`;
	if (inSync === total) ui.success(summary);
	else ui.info(summary);
	const changes = {
		local: 'Local edit',
		incoming: 'Incoming',
		conflict: 'Both changed',
		unknown: 'No previous match',
		match: 'Matching copies',
	};
	const links = files.filter(file => file.linked);
	if (links.length) {
		ui.info(
			`Linked across worktrees (${links.length}) · Review changes with repo-lib vault sync. Use repo-lib vault sync <file> to resolve a conflict.`,
		);
		for (const row of links) {
			if (row.condition === 'same')
				ui.info('  ' + terminalJson(row.file) + (row.linkChange ? ' · ' + changes[row.linkChange] : ' · In sync'));
		}
	}
	for (const [condition, title, guidance] of groups) {
		if (!counts[condition]) continue;
		const advice =
			linkedOnly && condition === 'missing'
				? 'Review a restore with repo-lib vault sync. Git stays unchanged.'
				: guidance;
		ui.warn(`${title} (${counts[condition]}) · ${advice}`);
		for (const row of files) {
			if (row.condition !== condition) continue;
			const tags: string[] = [];
			if (row.linked !== undefined) tags.push(row.linked ? 'Linked' : 'Private');
			else if (profile !== SHARED) tags.push(row.scope === 'shared' ? SHARED : profile);
			if (row.linkChange) tags.push(changes[row.linkChange]);
			ui.info(`  ${terminalJson(row.file)}${tags.length ? `  [${tags.join(' · ')}]` : ''}`);
		}
	}
}
