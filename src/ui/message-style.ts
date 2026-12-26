export const messageStyle = {
	info: {icon: '•', color: 'cyan'},
	warning: {icon: '!', color: 'yellow'},
	success: {icon: '✓', color: 'green'},
	error: {icon: '×', color: 'red'},
} as const;

export type MessageKind = keyof typeof messageStyle;

/** Keep invisible filename controls visible in a terminal and round-trip them in JSON. */
export function terminalJson(value: unknown): string {
	return JSON.stringify(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, character =>
		character
			.split('')
			.map(unit => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0'))
			.join(''),
	);
}
