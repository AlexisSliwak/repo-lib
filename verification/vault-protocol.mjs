import {pathToFileURL} from 'node:url';

// Explicit-state model of one vault and one path. A seal is an opaque, fresh
// identity for the complete authenticated snapshot, even when the bytes match.
const link = '@';
const stopped = {phase: 'done'};
const holding = new Set(['locked', 'checked', 'staged']);

function choices({slots, shared}, member) {
	const slot = slots[member];
	const plans = ['write', 'other-path'];
	if (slot !== null) plans.push('cleanup');
	if (slot === link) plans.push('detach');
	else if (slot !== null && shared === null) plans.push('publish');
	else if (slot === null && shared !== null) plans.push('join');
	return plans;
}

function stage({base, plan}, member, value, fault) {
	const slots = [...base.slots];
	let shared = base.shared;
	switch (plan) {
		case 'write':
			if (slots[member] === link) shared = value;
			else slots[member] = value;
			break;
		case 'publish':
			shared = slots[member];
			slots[member] = link;
			if (fault === 'automatic opt-in') slots.fill(link);
			break;
		case 'join':
			slots[member] = link;
			break;
		case 'detach':
			slots[member] = shared;
			break;
		case 'cleanup':
			slots[member] = null;
			break;
		case 'other-path':
			break;
		default:
			throw new Error('Unknown plan');
	}
	if (!slots.includes(link) || (fault === 'global cleanup' && plan === 'cleanup' && base.slots[member] === link))
		shared = null;
	return {seal: fault === 'reused seal' ? base.seal : base.seal + 1, slots, shared};
}

function visible(db, member) {
	return db.slots[member] === link ? db.shared : db.slots[member];
}

// Independent serial contract in terms of each binding's observable version.
function violation(before, after, client, member, value) {
	if (client.base.seal !== before.seal) return 'stale approval';
	if (after.seal !== before.seal + 1) return 'reused seal';
	const {plan} = client;
	const wasLinked = before.slots[member] === link;
	for (const [peer, slot] of before.slots.entries()) {
		let linked = slot === link;
		let expected = visible(before, peer);
		if (plan === 'write' && (peer === member || (wasLinked && linked))) expected = value;
		if (peer === member) {
			if (plan === 'join') {
				if (slot !== null || before.shared === null) return 'invalid opt-in';
				expected = before.shared;
			}
			if (plan === 'publish' && (slot === null || before.shared !== null)) return 'invalid publication';
			if (plan === 'detach' && !linked) return 'invalid detach';
			if (plan === 'cleanup') expected = null;
			if (plan === 'join' || plan === 'publish') linked = true;
			if (plan === 'detach' || plan === 'cleanup') linked = false;
		}
		if ((after.slots[peer] === link) !== linked) return 'wrong membership';
		if (visible(after, peer) !== expected) return 'wrong visible value';
	}
	if (after.slots.includes(link) !== (after.shared !== null)) return 'invalid shared object';
}

function* steps({db, clients}, index, member, value, fault) {
	const client = clients[index];
	if (client.phase === 'done') return;
	// Cancellation, an error or a pre-commit crash discards this transaction.
	yield ['abort', stopped];
	switch (client.phase) {
		case 'idle':
			for (const plan of choices(db, member)) yield ['read ' + plan, {phase: 'review', base: db, plan}];
			break;
		case 'review':
			yield ['approve', {...client, phase: 'approved'}];
			break;
		case 'approved':
			if (fault === 'separate locks' || !clients.some(c => holding.has(c.phase)))
				yield ['begin', {...client, phase: 'locked'}];
			break;
		case 'locked': {
			const matches =
				fault === 'payload only'
					? JSON.stringify([client.base.slots, client.base.shared]) === JSON.stringify([db.slots, db.shared])
					: client.base.seal === db.seal;
			if (matches || fault === 'unchecked review') yield ['validate', {...client, phase: 'checked'}];
			else if (fault === 'automatic retry') yield ['retry', {...client, phase: 'checked', base: db}];
			else yield ['reject stale', stopped];
			break;
		}
		case 'checked': {
			const staged = stage(client, member, value, fault);
			yield ['stage', {...client, phase: 'staged', staged}, fault === 'early publication' ? staged : db];
			break;
		}
		case 'staged':
			// A crash after commit has the same durable result as a lost acknowledgement.
			yield ['commit', stopped, client.staged];
			break;
		default:
			throw new Error('Unknown phase');
	}
}

// The third binding observes effects on nonparticipants and on other live
// members. Clients 0 and 2 use the same binding through different front ends.
const concurrent = {slots: [link, link, 'C'], shared: 'S'};
const starts = [
	concurrent,
	{slots: [null, null, null], shared: null},
	{slots: ['A', 'B', null], shared: null},
	{slots: [link, null, 'C'], shared: 'S'},
	{slots: [link, link, link], shared: 'S'},
];

// A detached private slot may still reference the same immutable bytes as
// another slot. Give each distinct private blob its first owner's label.
// S identifies the current linked blob, even for a former member.
function* layouts(slots = []) {
	if (slots.length === 3) {
		if (slots.includes(link) || !slots.includes('S')) yield slots;
		return;
	}
	for (const value of new Set([null, link, 'S', 'ABC'[slots.length], ...slots])) {
		yield* layouts([...slots, value]);
	}
}

// Every three-member slot and reference layout, including invalid requests.
export function* serialCases() {
	const view = db => db.slots.map((slot, i) => ({linked: slot === link, value: visible(db, i)}));
	for (const slots of layouts()) {
		const base = {slots, seal: 0, shared: slots.includes(link) ? 'S' : null};
		for (const member of [0, 1, 2]) {
			for (const plan of ['write', 'other-path', 'publish', 'join', 'detach', 'cleanup']) {
				const approved = choices(base, member).includes(plan);
				const result = approved ? stage({base, plan}, member, 'W') : base;
				if (approved && violation(base, result, {base, plan}, member, 'W')) throw new Error('Invalid model step');
				yield {member, plan, approved, before: view(base), after: view(result)};
			}
		}
	}
}

export function checkProtocol({fault, exhaustive = false} = {}) {
	let states = 0;
	let transitions = 0;
	const events = new Map();
	const commits = new Map();
	const count = (counts, key) => counts.set(key, (counts.get(key) ?? 0) + 1);
	for (const start of starts) {
		const bindings = exhaustive || (!fault && start === concurrent) ? [0, 1, 0] : [0, 1];
		const initial = {db: {seal: 0, ...start}, clients: bindings.map(() => ({phase: 'idle'}))};
		const queue = [{state: initial, trace: []}];
		const seen = new Set([JSON.stringify(initial)]);
		for (const {state, trace} of queue) {
			states++;
			for (const [index, member] of bindings.entries()) {
				const value = 'write-' + index;
				for (const [event, client, db = state.db] of steps(state, index, member, value, fault)) {
					transitions++;
					count(events, event);
					const step = index + ' ' + event;
					const current = state.clients[index];
					if (current.base && client.base && current.base !== client.base)
						return {error: 'approval rebound', start, trace: [...trace, step]};
					if (event === 'commit') count(commits, current.plan);
					const error =
						event === 'commit'
							? violation(state.db, db, current, member, value)
							: db !== state.db && 'uncommitted data visible';
					if (error) return {error, start, trace: [...trace, step]};
					const next = {db, clients: state.clients.with(index, client)};
					const key = JSON.stringify(next);
					if (seen.has(key)) continue;
					seen.add(key);
					queue.push({state: next, trace: [...trace, step]});
				}
			}
		}
	}
	return {states, transitions, events: Object.fromEntries(events), commits: Object.fromEntries(commits)};
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	const result = checkProtocol({exhaustive: true});
	console.log(JSON.stringify(result, null, 2));
	if (result.error) process.exitCode = 1;
}
