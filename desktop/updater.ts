import {
	canUpdate,
	desktopIncompatibility,
	latestRelease,
	needsOlderWorkspace,
	releaseChannel,
	UpdateError,
	type Release,
} from './releases.js';
import type {Channel, Preferences} from './preferences.js';
import {canOpenWorkspace, type CachedDownload, type WorkspaceBuild} from './installer.js';
import type {ConfigFile} from '../src/core/config.js';
import {RecoveryRequiredError} from '../src/core/errors.js';

export interface UpdateStatus {
	channel: Channel;
	phase: 'idle' | 'checking' | 'current' | 'available' | 'error';
	notify: boolean;
	refreshing?: boolean;
	checkedAt?: number;
	version?: string;
	size?: number;
	legacy?: boolean;
	workspaceFormat?: Release['workspaceFormat'];
	vaultFormat?: Release['vaultFormat'];
	projectFormat?: Release['projectFormat'];
	incompatible?: string;
	notes?: string;
	installers?: Pick<Release['installers'][number], 'format' | 'digest' | 'name'>[];
	message?: string;
	download?: DownloadStatus;
	installed?: string;
	installedBlocked?: boolean;
	cleanupWarning?: string;
}
type DownloadStatus =
	| {phase: 'downloading'; percent: number}
	| {phase: 'ready' | 'cancelled'}
	| {phase: 'error'; message: string};
type Settings = Pick<Preferences, 'channel' | 'notifications' | 'automaticChecks' | 'automaticDownloads'>;
type Source = (channel: Channel, signal: AbortSignal) => Promise<Release>;
type Download = (release: Release, signal: AbortSignal, progress: (percent: number) => void) => Promise<CachedDownload>;
interface PendingCheck {
	controller: AbortController;
	workspace?: ConfigFile | null;
}

function forWorkspace(release: Release, file: ConfigFile | null) {
	const blocked = !canOpenWorkspace(file, release);
	return blocked === !!release.blocked ? release : {...release, blocked};
}

/** Checks and downloads run independently of foreground Git and file reviews.
 * Only the main process owns the offer, cached bytes and installed version. */
export class Updater {
	private request: PendingCheck | undefined;
	private timer: ReturnType<typeof setInterval> | undefined;
	private settings: Settings | undefined;
	private offer: Release | undefined;
	private current: UpdateStatus = {phase: 'idle', channel: 'Stable', notify: false};
	private automatic = false;
	private dismissed: string | undefined;
	private pending: WorkspaceBuild | undefined;
	private pendingBlocked = false;
	private transfer:
		| {release: Release; automatic: boolean; controller: AbortController; state: DownloadStatus; cache?: CachedDownload}
		| undefined;
	private cleanupWarning: string | undefined;
	private draining = Promise.resolve();
	constructor(
		private readonly version: string,
		private readonly send: (status: UpdateStatus) => void,
		private readonly source: Source = latestRelease,
		private readonly download?: Download,
	) {}
	get status(): UpdateStatus {
		return {
			...this.current,
			...(this.pending &&
				releaseChannel(this.pending.version) === this.current.channel && {
					installed: this.pending.version,
					...(this.pendingBlocked && {installedBlocked: true}),
				}),
			...(this.transfer && this.current.phase === 'available' && {download: this.transfer.state}),
			...(this.cleanupWarning && {cleanupWarning: this.cleanupWarning}),
		};
	}
	get available() {
		if (!this.offer || this.offer.channel !== this.settings?.channel)
			throw new UpdateError('Check the selected channel again before installing.');
		return this.offer;
	}
	get cached() {
		return this.transfer?.cache;
	}
	installed(build?: WorkspaceBuild) {
		this.pending = build;
		this.pendingBlocked = false;
		if (build && build.version === this.offer?.version) {
			this.clearDownload();
			this.current.notify = false;
		}
		this.publish();
	}
	private setOffer(offer: Release | undefined) {
		this.offer = offer;
		const transfer = this.transfer;
		if (
			transfer &&
			(!offer ||
				(offer.blocked && transfer.automatic && transfer.state.phase === 'downloading') ||
				transfer.release.version !== offer.version ||
				transfer.release.archive.digest !== offer.archive.digest ||
				transfer.release.sums.digest !== offer.sums.digest)
		)
			this.clearDownload();
	}
	private shouldNotify(incompatible?: string) {
		return (
			!!this.offer &&
			!incompatible &&
			!this.offer.blocked &&
			this.automatic &&
			this.settings?.automaticChecks === true &&
			this.settings.notifications &&
			this.dismissed !== this.offer.version &&
			this.pending?.version !== this.offer.version
		);
	}
	// A local switch can arrive before a check returns. Only that pending check
	// needs the selection. Keep workspace details out of the offer and status.
	workspaceChanged(file: ConfigFile | null) {
		if (this.request) this.request.workspace = file;
		const blocked = !!this.pending && !canOpenWorkspace(file, this.pending);
		const pendingChanged = blocked !== this.pendingBlocked;
		this.pendingBlocked = blocked;
		const offer = this.offer && this.settings && forWorkspace(this.offer, file);
		if (offer && offer !== this.offer) {
			this.setOffer(offer);
			if (this.current.phase === 'available') {
				const notify = !this.request && !this.current.message && this.shouldNotify(this.current.incompatible);
				this.publish({...this.current, notify});
				if (!offer.blocked && !this.request && !this.transfer) this.startDownload(true);
				return;
			}
		}
		if (pendingChanged) this.publish();
	}
	configure({channel, automaticChecks, notifications, automaticDownloads}: Settings) {
		const switched = this.settings?.channel !== channel;
		const reschedule = switched || this.settings?.automaticChecks !== automaticChecks;
		const enabled = automaticDownloads && !this.settings?.automaticDownloads;
		this.settings = {channel, automaticChecks, notifications, automaticDownloads};
		if (switched || (this.transfer?.automatic && (!automaticDownloads || !automaticChecks))) this.clearDownload();
		if (switched || (!automaticChecks && this.automatic && this.request)) {
			this.request?.controller.abort();
			this.request = undefined;
			// A scheduled refresh can overlap a manual download the user wants to keep.
			if (this.transfer && this.offer) this.publish({...this.current, refreshing: false, notify: false});
			else {
				this.offer = undefined;
				this.publish({phase: 'idle', channel, notify: false});
			}
		} else this.publish({...this.current, notify: this.current.notify && notifications});
		if (reschedule) {
			clearInterval(this.timer);
			if (automaticChecks) {
				void this.check(true);
				this.timer = setInterval(() => void this.check(true), 6 * 60 * 60 * 1000);
			}
		} else if (enabled && this.offer) this.startDownload(true);
	}
	private publish(value = this.current) {
		this.current = value;
		this.send(this.status);
	}
	async check(automatic = false) {
		if (
			(automatic && this.transfer?.state.phase === 'downloading') ||
			this.request ||
			!this.settings ||
			(automatic && !this.settings.automaticChecks)
		)
			return;
		const {channel} = this.settings;
		const controller = new AbortController();
		const request: PendingCheck = {controller};
		this.request = request;
		this.automatic = automatic;
		const previous = this.current;
		this.publish(
			this.transfer && previous.phase === 'available'
				? {...previous, refreshing: true, notify: false}
				: {phase: 'checking', channel, notify: false},
		);
		try {
			const result = await this.source(channel, controller.signal);
			if (controller.signal.aborted) return;
			if (result.channel !== channel) throw new UpdateError('The release channel changed. Check again.');
			const release = request.workspace === undefined ? result : forWorkspace(result, request.workspace);
			this.setOffer(canUpdate(this.version, release.version) ? release : undefined);
			const incompatible = desktopIncompatibility(release.version);
			this.publish({
				channel,
				checkedAt: Date.now(),
				version: release.version,
				size: release.archive.size,
				legacy: needsOlderWorkspace(release.version),
				...(release.workspaceFormat && {workspaceFormat: release.workspaceFormat}),
				...(release.vaultFormat && {vaultFormat: release.vaultFormat}),
				...(release.projectFormat && {projectFormat: release.projectFormat}),
				...(incompatible && {incompatible}),
				notes: release.notes,
				installers: release.installers.map(({format, digest, name}) => ({format, digest, name})),
				phase: this.offer ? 'available' : 'current',
				notify: this.shouldNotify(incompatible),
			});
			// A manual recheck can retry a failed automatic download, never a cancellation.
			const retry =
				!automatic && this.transfer?.automatic && this.transfer.state.phase === 'error' && !this.cleanupWarning;
			if (this.offer && (!this.transfer || retry)) this.startDownload(true);
		} catch (error) {
			if (controller.signal.aborted) return;
			const message =
				error instanceof UpdateError
					? error.message
					: 'Could not check GitHub. Check your connection and try again. Local files are still available.';
			if (this.offer && this.transfer) this.publish({...previous, notify: false, message});
			else {
				this.clearDownload();
				this.offer = undefined;
				this.publish({channel, phase: 'error', notify: false, message});
			}
		} finally {
			if (this.request === request) this.request = undefined;
		}
	}
	startDownload(automatic = false) {
		const release = this.available;
		const incompatible = desktopIncompatibility(release.version);
		if (incompatible) {
			if (automatic) return;
			throw new UpdateError(incompatible);
		}
		if (
			!this.download ||
			this.pending?.version === release.version ||
			this.transfer?.cache ||
			this.transfer?.state.phase === 'downloading'
		)
			return;
		if (automatic && (release.blocked || !this.settings?.automaticChecks || !this.settings.automaticDownloads)) return;
		const controller = new AbortController();
		const job = {controller, release, automatic, state: {phase: 'downloading' as const, percent: 0}};
		this.transfer = job;
		this.publish();
		const update = (state: DownloadStatus) => {
			if (this.transfer !== job) return;
			this.transfer.state = state;
			this.publish();
		};
		this.track(
			this.download(release, controller.signal, percent => update({phase: 'downloading', percent})).then(
				async cache => {
					if (this.transfer !== job) {
						await cache.discard();
						return;
					}
					this.transfer.cache = cache;
					update({phase: 'ready'});
				},
				error => {
					if (error instanceof RecoveryRequiredError) {
						update({
							phase: 'error',
							message: 'The download stopped. Inspect the unfinished folder before trying again.',
						});
						throw error;
					}
					update({
						phase: 'error',
						message:
							error instanceof UpdateError
								? error.message
								: 'Download failed. Check your connection, disk space and permissions, then retry.',
					});
				},
			),
		);
	}
	cancelDownload() {
		if (this.transfer?.state.phase !== 'downloading') return;
		this.transfer.controller.abort();
		this.transfer = {...this.transfer, state: {phase: 'cancelled'}};
		this.publish();
	}
	discardDownload() {
		if (!this.transfer?.cache) return;
		this.clearDownload();
		this.publish();
	}
	private clearDownload() {
		const transfer = this.transfer;
		this.transfer = undefined;
		if (!transfer) return;
		transfer.controller.abort();
		if (transfer.cache) this.track(transfer.cache.discard());
	}
	private track(job: Promise<void>) {
		this.draining = Promise.all([
			this.draining,
			job.catch(error => {
				this.cleanupWarning =
					error instanceof RecoveryRequiredError
						? error.message
						: 'Check the app data folder for unfinished downloads.';
				this.publish();
			}),
		]).then(() => {});
	}
	dismiss() {
		this.dismissed = this.current.version;
		if (this.current.notify) this.publish({...this.current, notify: false});
	}
	dispose() {
		this.request?.controller.abort();
		this.request = undefined;
		this.settings = undefined;
		clearInterval(this.timer);
		this.clearDownload();
		return this.draining;
	}
}
