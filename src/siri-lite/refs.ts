/** L'identifiant que porte une référence SIRI : « 54 » pour « ActIV:Line::54:LOC ». */
export function parseSiriRef(ref: string): string | undefined {
	return ref.split(":")[3];
}

/** L'identifiant d'une course, dont la source échappe certains caractères à la manière de .NET (« _x005F_ »). */
export function parseTripRef(ref: string): string | undefined {
	return parseSiriRef(ref.replace(/_x([0-9A-Fa-f]{4})_/g, (_, code) => String.fromCharCode(Number.parseInt(code, 16))));
}
