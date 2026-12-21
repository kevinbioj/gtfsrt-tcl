import { unzipSync } from "fflate";

const LINE_FEED = 0x0a;
const CARRIAGE_RETURN = 0x0d;

/**
 * Les lignes d'un fichier de l'archive, réduites aux colonnes demandées. Une colonne facultative que le
 * fichier ne porte pas se lit vide ; une ligne où manque une valeur requise est passée. Un fichier
 * absent, ou sans l'une des colonnes requises, ne donne aucune ligne.
 */
export function* readOptionalTable<Required extends string, Optional extends string = never>(
	archive: Uint8Array,
	name: string,
	required: readonly Required[],
	optional: readonly Optional[] = [],
): Generator<Record<Required | Optional, string>> {
	// Décodé ligne à ligne : le fichier des horaires de TCL pèse à lui seul 180 Mo.
	const file = unzipSync(archive, { filter: (entry) => entry.name === name })[name];
	if (file === undefined) return;

	const lines = readLines(file);
	const header = parseLine(lines.next().value ?? "");
	if (required.some((column) => !header.includes(column))) return;
	const columns = [...required, ...optional].map((column) => ({ column, index: header.indexOf(column) }));

	for (const line of lines) {
		const fields = parseLine(line);
		const row = {} as Record<Required | Optional, string>;
		for (const { column, index } of columns) row[column] = fields[index] ?? "";
		if (required.every((column) => row[column] !== "")) yield row;
	}
}

/** Comme {@link readOptionalTable}, pour un fichier sans lequel le GTFS ne vaut rien : échoue s'il ne donne aucune ligne. */
export function* readTable<Required extends string, Optional extends string = never>(
	archive: Uint8Array,
	name: string,
	required: readonly Required[],
	optional: readonly Optional[] = [],
): Generator<Record<Required | Optional, string>> {
	let empty = true;
	for (const row of readOptionalTable(archive, name, required, optional)) {
		empty = false;
		yield row;
	}
	if (empty) throw new Error(`The GTFS has no usable ${name}.`);
}

function* readLines(file: Uint8Array): Generator<string, undefined> {
	const bytes = Buffer.from(file.buffer, file.byteOffset, file.byteLength);
	const hasByteOrderMark = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;

	for (let start = hasByteOrderMark ? 3 : 0; start < bytes.length; ) {
		const lineFeed = bytes.indexOf(LINE_FEED, start);
		const next = lineFeed === -1 ? bytes.length : lineFeed;
		const end = next > start && bytes[next - 1] === CARRIAGE_RETURN ? next - 1 : next;
		if (end > start) yield bytes.toString("utf8", start, end);
		start = next + 1;
	}
	return undefined;
}

function parseLine(line: string): string[] {
	if (!line.includes('"')) return line.split(",");

	const fields: string[] = [];
	let current = "";
	let inQuotes = false;

	for (let i = 0; i < line.length; i += 1) {
		const char = line[i];
		if (inQuotes) {
			if (char !== '"') {
				current += char;
			} else if (line[i + 1] === '"') {
				current += '"';
				i += 1;
			} else {
				inQuotes = false;
			}
		} else if (char === '"') {
			inQuotes = true;
		} else if (char === ",") {
			fields.push(current);
			current = "";
		} else {
			current += char;
		}
	}

	fields.push(current);
	return fields;
}
