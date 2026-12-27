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

const changes = {
	local: 'Local edit',
	incoming: 'Incoming',
	conflict: 'Both changed',
	unknown: 'No previous match',
	match: 'Matching copies',
};

type StatusProfile = Pick<ProfileView, 'current' | 'overrides'>;

function emptyCounts(): Record<FileCondition, number> {
	return {same: 0, different: 0, missing: 0, tracked: 0, blocked: 0, unchecked: 0};
}

export function statusReport(rows: readonly StoredFile[], profile: StatusProfile) {
	const counts = emptyCounts();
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
	files: readonly StoredFile[],
	{current: profile, overrides}: StatusProfile,
	{
		linked,
		changed,
		summary,
		paths,
	}: {linked?: boolean; changed?: boolean; summary?: boolean; paths?: readonly string[]},
) {
	const encrypted = files.some(file => file.linked !== undefined);
	const label = profile === SHARED && encrypted ? 'Base profile' : `Profile ${profile}`;
	const kind = linked ? 'linked' : 'saved';
	const total = files.length;
	if (!total) {
		if (paths) {
			ui.info(`${label} · No ${kind} files match the selected paths.`);
			return;
		}
		ui.info(
			linked
				? `${label} · No linked files in this view. See repo-lib vault --help for sharing.`
				: `${label} · No saved files. Use repo-lib add <path> to save an untracked file.`,
		);
		return;
	}
	// Keep the checked total even with --changed. A summary needs only counters.
	const counts = emptyCounts();
	const directions = new Map<string, number>();
	let links = 0;
	for (const row of files) {
		counts[row.condition]++;
		if (!row.linked || (changed && row.condition === 'same')) continue;
		links++;
		if (summary && row.linkChange) {
			const change = changes[row.linkChange];
			directions.set(change, (directions.get(change) ?? 0) + 1);
		}
	}
	const headline = `${label} · ${total} ${kind} ${total === 1 ? 'file' : 'files'}${paths ? ' selected' : ''} · ${counts.same} in sync`;
	if (counts.same === total) ui.success(headline);
	else ui.info(headline);
	const linkLabel = `Linked across worktrees (${links})`;
	if (links && summary) {
		const details = [...directions].map(([label, count]) => `${label} (${count})`);
		if (!linked || details.length) ui.info([linkLabel, ...details].join(' · '));
		if (details.length) ui.info('Review one linked file with repo-lib vault sync <file>.');
	} else if (links) {
		const hint = paths
			? 'Use repo-lib vault sync <file> to review one linked file.'
			: 'Review changes with repo-lib vault sync. Use repo-lib vault sync <file> to resolve a conflict.';
		ui.info(`${linkLabel} · ${hint}`);
		if (!changed) {
			for (const row of files) {
				if (row.linked && row.condition === 'same')
					ui.info('  ' + terminalJson(row.file) + (row.linkChange ? ' · ' + changes[row.linkChange] : ' · In sync'));
			}
		}
	}
	const localOverrides = summary || profile === SHARED ? undefined : new Set(overrides);
	for (const [condition, title, guidance] of groups) {
		if (!counts[condition]) continue;
		let advice: string = guidance;
		if (linked && condition === 'missing')
			advice = paths
				? 'Review each restore individually. Git stays unchanged.'
				: 'Review a restore with repo-lib vault sync. Git stays unchanged.';
		if (condition === 'unchecked' && (linked || paths || summary))
			advice = 'Repeat this check with --full to lift the 32 MiB limit.';
		ui.warn(`${title} (${counts[condition]}) · ${advice}`);
		if (summary) continue;
		for (const row of files) {
			if (row.condition !== condition) continue;
			const tags: string[] = [];
			if (row.linked !== undefined) tags.push(row.linked ? 'Linked' : 'Private');
			else if (localOverrides) tags.push(localOverrides.has(row.file) ? profile : SHARED);
			if (row.linkChange) tags.push(changes[row.linkChange]);
			ui.info(`  ${terminalJson(row.file)}${tags.length ? `  [${tags.join(' · ')}]` : ''}`);
		}
	}
	if (paths && (counts.tracked || (!linked && (counts.missing || counts.different))))
		ui.info('The path filter applies to this report. Push and pull still review the whole project.');
}
