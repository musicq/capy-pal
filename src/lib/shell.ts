/** Quoted for bash: whatever is in it arrives as one argument. */
export const sh = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
