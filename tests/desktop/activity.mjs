import assert from 'node:assert/strict';

async function checkActivityState(run) {
	// Two operations can finish at the same time. Back must restore the same
	// receipt after insertions and must never expand a replacement in its slot.
	const snapshot = await run(`(async () => {
		const {activityPanel,initialActivity}=await import(new URL('./activity.js',document.baseURI).href);
		const state=initialActivity();
		const time=new Date(2000,0,1);
		const warning={kind:'message',level:'warn',message:'private warning'};
		const first={title:'Refresh',project:'Atlas',time,messages:[warning,warning],
			outcome:{status:'completed',summary:{copied:['report.env','notes.env'],removed:[],skipped:[]}}};
		const second={...first,messages:[],
			outcome:{status:'completed',summary:{copied:['report.env'],removed:['report.old'],skipped:[],notSelected:['later']}}};
		const failed={...first,title:'Restore',project:'Other',messages:[],outcome:{status:'failed',message:'private error'}};
		const cancelled={...failed,project:'',outcome:{status:'cancelled'}};
		const history=[first,second,failed,cancelled];
		let actions=0;
		const action=()=>actions++;
		const host=document.createElement('div');
		host.style.containerType='inline-size';
		host.style.width='480px';
		document.querySelector('main').append(host);
		try {
			const mount=(rows,position)=>host.replaceChildren(activityPanel(rows,['Atlas'],action,action,position));
			const el=selector=>host.querySelector(selector);
			const choose=(label,value)=>{
				const field=el('select[aria-label="'+label+'"]');
				field.value=value;
				field.dispatchEvent(new Event('change'));
			};
			mount(history,state);
			const all=el('.activity-stats').textContent;
			const result='Filter activity by result';
			choose(result,'review');
			const outcomes=Array.from(host.querySelectorAll('.activity-item .pill'),node=>node.textContent);
			choose(result,'changed');
			const changed=el('.activity-stats').textContent;
			choose('Order activity by time','oldest');
			choose('Filter activity by operation','Refresh');
			const project=el('select[aria-label="Filter activity by project"]');
			choose(project.getAttribute('aria-label'),Array.from(project.options).find(item=>item.textContent==='Atlas').value);
			el('.condition-tab.completed').click();
			const input=el('.activity-tools input');
			input.value='report';
			input.dispatchEvent(new Event('input'));
			const firstHeading=el('.activity-item > summary');
			const toggled=new Promise(resolve=>firstHeading.parentElement.addEventListener('toggle',resolve,{once:true}));
			firstHeading.click();
			await toggled;
			const saved={...state};
			el('.activity-summary .link').click();
			mount([{...first},...history],saved);
			const selected=Array.from(host.querySelectorAll('.activity-tools select'),menu=>menu.selectedOptions[0].textContent);
			const restored={
				query:el('.activity-tools input').value,
				status:el('.condition-tab[aria-pressed=true]').textContent,
				count:el('.activity-count').textContent,
				paths:el('.activity-stats').textContent,
				expanded:Array.from(host.querySelectorAll('.activity-item'),row=>row.open),
				fits:host.scrollWidth<=host.clientWidth,
				privateHistory:JSON.stringify(saved).includes('private'),
			};
			mount([{...second},first],saved);
			const replaced=host.querySelectorAll('.activity-item[open]').length;
			mount([failed],saved);
			return {all,outcomes,changed,selected,restored,replaced,actions,project:saved.project,operation:saved.operation};
		} finally {
			host.remove();
		}
	})()`);
	assert.deepEqual(snapshot, {
		all: '3 copied · 1 pruned · 1 left out · 1 with warnings',
		outcomes: ['completed', 'completed', 'failed'],
		changed: '3 copied · 1 pruned · 1 with warnings',
		selected: ['Atlas', 'Refresh', 'Files changed', 'Oldest first'],
		restored: {
			query: 'report',
			status: 'Completed3',
			count: '3 of 5 operations',
			paths: '3 copied · 1 pruned · 2 with warnings',
			expanded: [true, false, false],
			fits: true,
			privateHistory: false,
		},
		replaced: 0,
		actions: 0,
		project: null,
		operation: '',
	});
}

async function checkLongResult({run, click, until}) {
	// A synthetic result exercises paging without syncing hundreds of files.
	await run(`(async () => {
		const {activityPanel} = await import(new URL('./activity.js',document.baseURI).href);
		const copied = Array.from({length:105},(_,i) => 'nested/item-'+i+'.env');
		const outcome = {status:'completed',summary:{copied,removed:[],skipped:[]}};
		const result = activityPanel([{title:'Refresh',project:'Atlas',time:new Date(),outcome,messages:[]}],[],()=>{},()=>{});
		result.id='large-result';
		document.querySelector('main').append(result);
	})()`);
	const files = "document.querySelector('#large-result pre')";
	const filter = "document.querySelector('#large-result .result-paths input')";
	const search = "document.querySelector('#large-result .activity-tools input')";
	const type = (selector, value) =>
		run(`{const e=${selector}; e.focus(); e.value=${JSON.stringify(value)}; e.dispatchEvent(new Event('input'));}`);
	const key = (name, options = {}) =>
		run(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
			bubbles:true, cancelable:true, key:${JSON.stringify(name)}, ...${JSON.stringify(options)}
		}))`);
	try {
		await run("document.querySelector('#large-result .activity-item > summary').click()");
		await click('105 copied', '#large-result summary');
		await until(`${files}?.textContent.split('\\n').length===50`);
		await type(search, 'item-101.env');
		assert.match(await run(`${files}.textContent`), /nested\/item-101\.env/u);
		assert.equal(await run(`${files}.querySelector('mark').textContent`), 'nested/item-101.env');
		assert.equal(await run(`document.activeElement===${search}`), true);
		await type(search, 'item-1.env');
		assert.equal(await run(`${files}.textContent.startsWith('nested/item-0.env')`), true);
		await type(filter, 'item-2.env');
		await type(search, 'item-103.env');
		assert.equal(await run(`${filter}.value`), 'item-2.env');
		assert.equal(await run(`${files}.textContent`), 'nested/item-2.env');
		assert.match(
			await run("document.querySelector('#large-result .result-paths [role=status]').textContent"),
			/hidden/u,
		);
		await click('Clear path filter', '#large-result button');
		assert.equal(await run(`document.activeElement===${filter}`), true);
		assert.match(await run(`${files}.textContent`), /nested\/item-103\.env/u);
		await type(search, 'item-10');
		assert.equal(await run("document.querySelector('#large-result .activity-stats').textContent"), '6 copied');
		await click('Matches only', '#large-result button');
		assert.deepEqual(await run(`${files}.textContent.split('\\n')`), [
			'nested/item-10.env',
			'nested/item-100.env',
			'nested/item-101.env',
			'nested/item-102.env',
			'nested/item-103.env',
			'nested/item-104.env',
		]);
		assert.equal(await run(`${files}.querySelectorAll('mark').length`), 6);
		await type(filter, 'item-1');
		assert.equal(await run(`${files}.textContent.split('\\n').length`), 6);
		await type(filter, 'item-4');
		assert.equal(await run(`${files}.textContent`), 'No matching paths');
		await key('Escape');
		assert.equal(await run(`${files}.textContent.split('\\n').length`), 6);
		await click('Matches only', '#large-result button');
		await type(search, '');
		assert.equal(await run(`${files}.textContent.startsWith('nested/item-0.env')`), true);
		await click('Next', '#large-result button');
		assert.equal(await run(`${files}.textContent.startsWith('nested/item-50.env')`), true);
		assert.equal(await run('document.activeElement.textContent'), 'Next');
		await click('Next', '#large-result button');
		assert.equal(await run(`${files}.textContent.split('\\n').length`), 5);
		assert.equal(await run('document.activeElement.textContent'), 'Previous');
		await run(
			`{ const input=${filter}; input.focus(); input.value='ITEM-101 nested'; input.dispatchEvent(new Event('input')); }`,
		);
		assert.equal(await run(`${files}.textContent`), 'nested/item-101.env');
		assert.equal(await run("document.querySelector('#large-result .pager').childElementCount"), 0);
		await run(`${filter}.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))`);
		assert.equal(
			await run(
				`document.activeElement===${filter} && !${filter}.value && ${files}.textContent.startsWith('nested/item-0.env')`,
			),
			true,
		);
		await key('PageDown');
		assert.equal(
			await run(`document.activeElement===${filter} && ${files}.textContent.startsWith('nested/item-50.env')`),
			true,
		);
		await key('PageDown');
		assert.equal(await run(`${files}.textContent.split('\\n').length`), 5);
		await key('PageUp');
		assert.equal(await run(`${files}.textContent.startsWith('nested/item-50.env')`), true);
		await key('Escape');
		assert.equal(
			await run("document.activeElement===document.querySelector('#large-result .activity-item > summary')"),
			true,
		);
		await key('ArrowLeft');
		await type(search, 'item-88.env');
		for (const flags of [{isComposing: true}, {altKey: true}, {repeat: true}]) {
			await key('Enter', flags);
			assert.equal(await run("document.querySelector('#large-result .activity-item').open"), false);
		}
		await key('Enter');
		await until("document.activeElement===document.querySelector('#large-result .summary-counts summary')");
		await until(`(() => {
			const pre=${files}.getBoundingClientRect();
			const match=${files}.querySelector('mark')?.getBoundingClientRect();
			return match && match.top>=pre.top && match.bottom<=pre.bottom;
		})()`);
		assert.equal(await run(`${files}.querySelector('mark').textContent`), 'nested/item-88.env');
		await key('ArrowRight');
		assert.equal(await run(`document.activeElement===${filter}`), true);
		await key('PageDown');
		assert.equal(await run(`${files}.querySelector('mark')`), null);
		await key('Escape');
		await key('Escape');
		assert.equal(await run(`document.activeElement===${search} && ${search}.value==='item-88.env'`), true);
		await run(`{
			const order=document.querySelector('#large-result select[aria-label="Order activity by time"]');
			order.value='oldest';
			order.dispatchEvent(new Event('change'));
		}`);
		assert.equal(await run(`${files}.textContent.startsWith('nested/item-100.env')`), true);
		// Revisit the search hit after browsing away, without retyping the query.
		await key('Enter');
		assert.equal(await run(`${files}.querySelector('mark')?.textContent`), 'nested/item-88.env');
		await key('ArrowLeft');
		assert.equal(await run("document.querySelector('#large-result .summary-counts details').open"), false);
		await key('ArrowLeft');
		assert.equal(
			await run("document.activeElement===document.querySelector('#large-result .activity-item > summary')"),
			true,
		);
		await key('ArrowRight');
		assert.equal(
			await run("document.activeElement===document.querySelector('#large-result .summary-counts summary')"),
			true,
		);
	} finally {
		await run("document.getElementById('large-result')?.remove()");
	}
}

export async function checkActivity({run, click, until}) {
	const input = "document.querySelector('.activity-panel input[type=search]')";
	const rows = "document.querySelectorAll('.activity-item')";
	const search = value =>
		run(`{const e=${input};e.focus();e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('input'));}`);
	const key = name =>
		run(
			`${input}.dispatchEvent(new KeyboardEvent('keydown',{key:${JSON.stringify(name)},bubbles:true,cancelable:true}))`,
		);
	const filter = status => run(`document.querySelector('.activity-panel .condition-tab.${status}').click()`);
	const matches = async n => assert.equal(await run(rows + '.length'), n);

	const choose = (label, option) =>
		run(`{
		const el = document.querySelector('.activity-panel select[aria-label="' + ${JSON.stringify(label)} + '"]');
		const item = Array.from(el.options).find(o => o.textContent === ${JSON.stringify(option)});
		el.selectedIndex = item.index;
		el.dispatchEvent(new Event('change', {bubbles:true}));
	}`);
	const move = value =>
		run(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
		key:${JSON.stringify(value)}, bubbles:true, cancelable:true
	}))`);
	const tabCounts = () =>
		run("Array.from(document.querySelectorAll('.activity-panel .condition-tab span'), el=>el.textContent)");
	const current = () =>
		run("Array.from(document.querySelectorAll('.activity-item > summary')).indexOf(document.activeElement)");
	assert.deepEqual(await tabCounts(), ['9', '7', '2', '0']);
	assert.equal(await run("document.querySelectorAll('.activity-item .inner').length"), 0);
	await key('ArrowUp');
	assert.equal(await current(), 8);
	await move('Home');
	assert.equal(await current(), 0);
	await move('ArrowDown');
	assert.equal(await current(), 1);
	await move('ArrowRight');
	await until("document.querySelectorAll('.activity-item')[1].open");
	await move('ArrowLeft');
	await until("!document.querySelectorAll('.activity-item')[1].open");
	await move('End');
	assert.equal(await current(), 8);
	await move('Escape');
	assert.equal(await run(`document.activeElement === ${input}`), true);
	await choose('Filter activity by project', 'Workspace only');
	await matches(1);
	assert.deepEqual(await tabCounts(), ['1', '1', '0', '0']);
	await choose('Filter activity by project', 'field-notes');
	await matches(8);
	await choose('Filter activity by result', 'Files left out');
	await matches(1);
	await search('notes.env');
	await matches(0); // Copied on this receipt, not left out.
	await search('.gitignore');
	await matches(1);
	assert.equal(await run("document.querySelector('.activity-match').textContent"), 'left out · .gitignore');
	await choose('Filter activity by result', 'Files pruned');
	await matches(1);
	assert.equal(await run("document.querySelector('.activity-match').textContent"), 'pruned · .gitignore');
	await search('');
	await key('Enter');
	assert.match(await run('document.activeElement.textContent'), /pruned/);
	await move('Escape');
	await move('ArrowLeft');
	assert.equal(await run("document.querySelector('.activity-item').open"), false);
	await search('');
	await key('Escape');
	await matches(9);
	assert.deepEqual(await tabCounts(), ['9', '7', '2', '0']);
	assert.deepEqual(
		await run("Array.from(document.querySelectorAll('.activity-tools select'), el=>el.selectedIndex)"),
		[0, 0, 0, 0],
	);
	await choose('Order activity by time', 'Oldest first');
	assert.equal(await run("document.querySelector('.activity-caption strong').textContent"), 'Set up library');
	await choose('Filter activity by operation', 'Set up library');
	await matches(1);
	await click('Clear filters');
	await matches(9);
	assert.equal(await run("document.querySelector('.activity-caption strong').textContent"), 'Set up library');
	await choose('Order activity by time', 'Newest first');
	await checkActivityState(run);
	await checkLongResult({run, click, until});
	await filter('cancelled');
	await matches(2);
	await click('Expand shown');
	await until("document.querySelectorAll('.activity-item[open] .inner').length===2");
	await filter('all');
	assert.equal(await run("document.querySelectorAll('.activity-item[open]').length"), 2);
	await filter('completed');
	await click('Expand shown');
	await click('Collapse shown');
	await filter('all');
	assert.equal(await run("document.querySelectorAll('.activity-item[open]').length"), 2);
	await click('Collapse shown');
	assert.equal(await run("document.querySelectorAll('.activity-item[open]').length"), 0);
	await filter('cancelled');
	await search('refresh');
	await matches(1);
	assert.equal(await run("document.querySelector('.activity-count').textContent"), '1 of 9 operations');
	await key('Escape');
	await matches(9);
	assert.equal(await run(`document.activeElement===${input} && !${input}.value`), true);
	await filter('failed');
	await matches(0);
	await until("document.querySelector('.activity-panel .no-matches')?.innerText.includes('No matching activity')");
	await click('Clear filters');
	await matches(9);
	assert.equal(await run(`document.activeElement===${input}`), true);
	await search('Set up library');
	await matches(1);
	await run("document.querySelector('.activity-item > summary').click()");
	await until("!!document.querySelector('.activity-item .inner')");
	assert.equal(await run("document.querySelector('.activity-item button')===null"), true);

	// Two paths on one receipt are not a match for a single multiword path.
	await search('.gitignore notes.env');
	await matches(0);
	await search('EXPORT_FORMAT=markdown');
	await matches(0);
	await search('NOTES.ENV FIELD-NOTES add');
	await matches(1);
	await key('ArrowDown');
	assert.equal(await run("document.activeElement===document.querySelector('.activity-item > summary')"), true);
	await run('document.activeElement.click()');
	await until("!!document.querySelector('.activity-item .summary-counts details')");
	assert.equal(await run("document.querySelectorAll('.activity-item pre').length"), 0);
	await click('1 copied', '.activity-item .summary-counts summary');
	await until("document.querySelector('.activity-item pre')?.textContent==='notes.env'");
	assert.equal(await run("document.querySelector('.activity-item').innerText.includes('original test data')"), false);
	assert.equal(
		await run("document.querySelector('.activity-item').innerText.includes('Added 1 file to the library.')"),
		true,
	);
	await search('Added 1 file to the library.');
	await matches(0);
	await search('field-notes\\notes.env add');
	await matches(1);
	await choose('Filter activity by result', 'Files copied');
	await click('Open project', '.activity-item button');
	await until(
		"document.querySelector('main h1')?.textContent==='field-notes' && !document.querySelector('#refresh').disabled && !!document.querySelector('.file-row') && !document.querySelector('dialog[open]')",
	);
	await click('Go back');
	await until("!!document.querySelector('.activity-item[open] .inner')");
	await matches(1);
	assert.equal(await run(input + '.value'), 'field-notes\\notes.env add');
	assert.equal(await run('document.querySelector(\'select[aria-label="Filter activity by result"]\').value'), 'copied');
	await click('Go forward');
	await until("!!document.querySelector('.file-row') && !document.querySelector('#refresh').disabled");
	assert.equal(await run("!!document.querySelector('dialog[open]')"), false);
	await click('Session activity');
	await until(rows + '.length===9');
	assert.equal(await run(input + '.value'), '');

	await search('draft.md discover');
	await matches(1);
	await click('Clear activity');
	await until("document.querySelector('dialog.activity-confirm[open]')?.innerText.includes('all 9 operations')");
	assert.equal(await run('document.activeElement.textContent'), 'Cancel');
	await click('Cancel', 'dialog button');
	await matches(1);
	assert.equal(await run(input + '.value'), 'draft.md discover');
	await click('Clear activity');
	await click('Clear activity', 'dialog button');
	await until(
		"!document.querySelector('dialog[open]') && document.querySelector('main').innerText.includes('No operations this session')",
	);
	await matches(0);
}
