export const label = (value: string): string =>
	"`" + value.replace(/[\x00-\x1f\x7f`\u202a-\u202e\u2066-\u2069]/g, " ").slice(0, 220) + "`"
