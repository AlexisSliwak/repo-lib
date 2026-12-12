import {canUpdate, latestRelease, needsOlderWorkspace, UpdateError, type Release} from './releases.js';
import type {Channel, Preferences} from './preferences.js';

export interface UpdateStatus {
	channel: Channel;
	phase: 'idle' | 'checking' | 'current' | 'available' | 'error';
	notify: boolean;
	checkedAt?: number;
	version?: string;
	size?: number;
	legacy?: boolean;
	message?: string;
}
type Settings = Pick<Preferences, 'channel' | 'notifications' | 'automaticChecks'>;
type Source = (channel: Channel, signal: AbortSignal) => Promise<Release>;

/** The main process owns the offer. Changing channels invalidates the previous
 * download and ignores late responses, even from a request already in flight. */
export class Updater {
	private request: AbortController | undefined;
	private timer: ReturnType<typeof setInterval> | undefined;
	private settings: Settings | undefined;
	private offer: Release | undefined;
	private current: UpdateStatus = {phase: 'idle', channel: 'Stable', notify: false};
	private automatic = false;
	constructor(
		private readonly version: string,
		private readonly send: (status: UpdateStatus) => void,
		private readonly source: Source = latestRelease,
	) {}
	get status() {
		return this.current;
	}
	get available() {
		if (!this.offer || this.offer.channel !== this.settings?.channel)
			throw new UpdateError('Check the selected channel again before installing.');
		return this.offer;
	}
	configure({channel, automaticChecks, notifications}: Settings) {
		const switched = this.settings?.channel !== channel;
		const reschedule = switched || this.settings?.automaticChecks !== automaticChecks;
		this.settings = {channel, automaticChecks, notifications};
		if (switched || (!automaticChecks && this.automatic && this.request)) {
			this.request?.abort();
			this.request = undefined;
			this.offer = undefined;
			this.publish({phase: 'idle', channel, notify: false});
		} else if (!notifications && this.current.notify) this.publish({...this.current, notify: false});
		if (reschedule) {
			clearInterval(this.timer);
			if (automaticChecks) {
				void this.check(true);
				this.timer = setInterval(() => void this.check(true), 6 * 60 * 60 * 1000);
			}
		}
	}
	private publish(value: UpdateStatus) {
		this.current = value;
		this.send(value);
	}
	async check(automatic = false) {
		if (this.request || !this.settings || (automatic && !this.settings.automaticChecks)) return;
		const {channel} = this.settings;
		const controller = new AbortController();
		this.request = controller;
		this.automatic = automatic;
		this.offer = undefined;
		this.publish({phase: 'checking', channel, notify: false});
		try {
			const release = await this.source(channel, controller.signal);
			if (controller.signal.aborted) return;
			if (release.channel !== channel) throw new UpdateError('The release channel changed. Check again.');
			if (canUpdate(this.version, release.version)) this.offer = release;
			this.publish({
				channel,
				checkedAt: Date.now(),
				version: release.version,
				size: release.archive.size,
				legacy: needsOlderWorkspace(release.version),
				phase: this.offer ? 'available' : 'current',
				notify: !!this.offer && automatic && this.settings.notifications,
			});
		} catch (error) {
			if (controller.signal.aborted) return;
			this.publish({
				channel,
				phase: 'error',
				notify: false,
				message:
					error instanceof UpdateError
						? error.message
						: 'Could not check GitHub. Check your connection and try again. Local files are still available.',
			});
		} finally {
			if (this.request === controller) this.request = undefined;
		}
	}
	dismiss() {
		if (this.current.notify) this.publish({...this.current, notify: false});
	}
	dispose() {
		this.request?.abort();
		clearInterval(this.timer);
	}
}
