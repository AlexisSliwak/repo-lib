export const messageStyle = {
	info: {icon: '•', color: 'cyan'},
	warning: {icon: '!', color: 'yellow'},
	success: {icon: '✓', color: 'green'},
	error: {icon: '×', color: 'red'},
} as const;

export type MessageKind = keyof typeof messageStyle;

const escapeControl = (character: string) =>
	character
		.split('')
		.map(unit => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0'))
		.join('');

/** Preserve intentional review lines while keeping individual option labels on one line. */
export function terminalText(value: string, layout: 'single' | 'multiline' = 'single'): string {
	return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, character =>
		layout === 'multiline' && character === '\n' ? character : escapeControl(character),
	);
}

/** Keep invisible filename controls visible in a terminal and round-trip them in JSON. */
export function terminalJson(value: unknown): string {
	return terminalText(JSON.stringify(value));
}
