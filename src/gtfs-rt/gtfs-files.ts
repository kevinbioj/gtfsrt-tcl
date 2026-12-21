import { unzipSync } from "fflate";

const LINE_FEED = 0x0a;
const CARRIAGE_RETURN = 0x0d;
const QUOTE = 0x22;
const COMMA = 0x2c;
const DOT = 0x2e;
const DIGIT_ZERO = 0x30;
const COLON = 0x3a;

/** Au-delà, une mantisse ou une puissance de dix n'est plus exacte en virgule flottante. */
const MAX_EXACT_DIGITS = 15;

/**
 * Un fichier de l'archive, ou `undefined` s'il n'y figure pas. Les fichiers se décompressent un par
 * un : celui des horaires pèse à lui seul 180 Mo, et celui des tracés 35.
 */
export function readArchiveFile(archive: Uint8Array, name: string): Uint8Array | undefined {
	return unzipSync(archive, { filter: (file) => file.name === name })[name];
}

/** Une valeur, et les octets qui l'écrivent. */
type Occurrence = { start: number; end: number; text: string };

/**
 * Parcourt un CSV ligne à ligne sans jamais le décoder d'un bloc : seules les valeurs demandées
 * deviennent des chaînes, et deux valeurs égales sont la même (cf. {@link text}). Les lignes vides
 * sont passées, une marque d'ordre des octets en tête est écartée.
 */
export class CsvScanner {
	/** Les colonnes de l'en-tête ; aucune pour un fichier vide. */
	readonly header: string[];
	readonly #bytes: Buffer;
	#position = 0;
	#columns = 0;
	readonly #starts: number[] = [];
	readonly #ends: number[] = [];
	/** Les champs de la ligne courante, quand elle porte des guillemets. */
	#quoted: string[] | undefined;
	readonly #interned = new Map<string, string>();
	/** Colonne → dernière valeur lue et où elle l'a été : les identifiants se répètent d'une ligne à l'autre. */
	readonly #last: (Occurrence | undefined)[] = [];
	/**
	 * Empreinte → première valeur qui l'a eue, et où : la relire plus loin ne la décode pas de nouveau.
	 * Les courses de `stop_times.txt` ne s'y suivent pas, et chacune de ses millions de lignes en cite une.
	 */
	readonly #known = new Map<number, Occurrence>();

	constructor(bytes: Uint8Array) {
		this.#bytes = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) this.#position = 3;
		this.header = this.next() ? this.row() : [];
	}

	/** Passe à la ligne suivante ; `false` au bout du fichier. */
	next(): boolean {
		const bytes = this.#bytes;
		const { length } = bytes;

		while (this.#position < length) {
			const lineStart = this.#position;
			let index = lineStart;
			let start = lineStart;
			let columns = 0;
			let quoted = false;

			for (; index < length; index += 1) {
				const byte = bytes[index];
				if (byte === LINE_FEED) break;
				if (byte === COMMA) {
					this.#starts[columns] = start;
					this.#ends[columns] = index;
					columns += 1;
					start = index + 1;
				} else if (byte === QUOTE) quoted = true;
			}
			this.#position = index + 1;

			const end = index > lineStart && bytes[index - 1] === CARRIAGE_RETURN ? index - 1 : index;
			if (end === lineStart) continue;
			this.#starts[columns] = start;
			this.#ends[columns] = end;
			this.#columns = columns + 1;
			this.#quoted = quoted ? parseQuotedLine(bytes.toString("utf8", lineStart, end)) : undefined;
			return true;
		}
		return false;
	}

	/** Combien de lignes il reste au plus : de quoi dimensionner des colonnes d'avance. */
	remainingLines(): number {
		let lines = 1;
		for (
			let at = this.#bytes.indexOf(LINE_FEED, this.#position);
			at !== -1;
			at = this.#bytes.indexOf(LINE_FEED, at + 1)
		)
			lines += 1;
		return lines;
	}

	/** Tous les champs de la ligne courante. */
	row(): string[] {
		return Array.from({ length: this.#quoted?.length ?? this.#columns }, (_, column) => this.text(column));
	}

	/** La valeur de la colonne ; vide si la ligne ne la porte pas. */
	text(column: number): string {
		if (this.#quoted !== undefined) return this.#intern(this.#quoted[column] ?? "");
		if (column < 0 || column >= this.#columns) return "";

		const start = this.#starts[column] as number;
		const end = this.#ends[column] as number;
		if (start === end) return "";

		const last = this.#last[column];
		if (last !== undefined && this.#sameBytes(last.start, last.end, start, end)) return last.text;

		const occurrence = this.#occurrence(start, end);
		this.#last[column] = occurrence;
		return occurrence.text;
	}

	/** La valeur qu'écrivent ces octets, et l'endroit où elle a été lue la première fois. */
	#occurrence(start: number, end: number): Occurrence {
		let hash = 0;
		for (let index = start; index < end; index += 1) hash = (Math.imul(hash, 31) + (this.#bytes[index] as number)) | 0;

		const known = this.#known.get(hash);
		if (known !== undefined && this.#sameBytes(known.start, known.end, start, end)) return known;

		const occurrence = { start, end, text: this.#intern(this.#bytes.toString("utf8", start, end)) };
		if (known === undefined) this.#known.set(hash, occurrence);
		return occurrence;
	}

	/** La colonne lue comme `Number.parseInt`. */
	integer(column: number): number {
		const value = this.#digits(column, false);
		return value ?? Number.parseInt(this.text(column), 10);
	}

	/** La colonne lue comme `Number.parseFloat`. */
	decimal(column: number): number {
		const value = this.#digits(column, true);
		return value ?? Number.parseFloat(this.text(column));
	}

	/** La colonne lue comme {@link parseServiceTime}. */
	time(column: number): number {
		if (this.#quoted === undefined && column >= 0 && column < this.#columns) {
			const start = this.#starts[column] as number;
			// « HH:MM:SS », la forme que prennent toutes les heures en pratique.
			if ((this.#ends[column] as number) - start === 8) {
				const bytes = this.#bytes;
				const hours = twoDigits(bytes, start);
				const minutes = twoDigits(bytes, start + 3);
				const seconds = twoDigits(bytes, start + 6);
				const plain = hours !== -1 && minutes !== -1 && seconds !== -1;
				if (plain && bytes[start + 2] === COLON && bytes[start + 5] === COLON)
					return hours * 3600 + minutes * 60 + seconds;
			}
		}
		return parseServiceTime(this.text(column));
	}

	/** Un nombre positif écrit en chiffres seuls ; `undefined` pour toute autre écriture, à lire comme un texte. */
	#digits(column: number, allowFraction: boolean): number | undefined {
		if (this.#quoted !== undefined || column < 0 || column >= this.#columns) return undefined;
		const start = this.#starts[column] as number;
		const end = this.#ends[column] as number;
		if (start === end || end - start > MAX_EXACT_DIGITS) return undefined;

		let mantissa = 0;
		let scale = 0;
		for (let index = start; index < end; index += 1) {
			const byte = this.#bytes[index] as number;
			if (byte === DOT && allowFraction && scale === 0 && index > start) {
				scale = 1;
				continue;
			}
			const digit = byte - DIGIT_ZERO;
			if (digit < 0 || digit > 9) return undefined;
			mantissa = mantissa * 10 + digit;
			scale *= 10;
		}
		// Mantisse et puissance de dix sont exactes : leur quotient est l'arrondi que rend `parseFloat`.
		return scale > 1 ? mantissa / scale : mantissa;
	}

	#sameBytes(startA: number, endA: number, startB: number, endB: number): boolean {
		if (endA - startA !== endB - startB) return false;
		for (let offset = endA - startA - 1; offset >= 0; offset -= 1) {
			if (this.#bytes[startA + offset] !== this.#bytes[startB + offset]) return false;
		}
		return true;
	}

	#intern(text: string): string {
		const known = this.#interned.get(text);
		if (known !== undefined) return known;
		this.#interned.set(text, text);
		return text;
	}
}

/** Le nombre qu'écrivent ces deux octets, ou -1 si l'un n'est pas un chiffre. */
function twoDigits(bytes: Uint8Array, start: number): number {
	const tens = (bytes[start] as number) - DIGIT_ZERO;
	const units = (bytes[start + 1] as number) - DIGIT_ZERO;
	return tens >= 0 && tens <= 9 && units >= 0 && units <= 9 ? tens * 10 + units : -1;
}

/** Les lignes d'un CSV, en-tête compris. */
export function* parseCsv(bytes: Uint8Array): Generator<string[]> {
	const rows = new CsvScanner(bytes);
	if (rows.header.length === 0) return;
	yield rows.header;
	while (rows.next()) yield rows.row();
}

function parseQuotedLine(line: string): string[] {
	const out: string[] = [];
	let current = "";
	let inQuotes = false;

	for (let i = 0; i < line.length; i += 1) {
		const char = line[i];
		if (inQuotes) {
			if (char === '"') {
				if (line[i + 1] === '"') {
					current += '"';
					i += 1;
				} else {
					inQuotes = false;
				}
			} else {
				current += char;
			}
		} else if (char === '"') {
			inQuotes = true;
		} else if (char === ",") {
			out.push(current);
			current = "";
		} else {
			current += char;
		}
	}

	out.push(current);
	return out;
}

/**
 * Un horaire GTFS (« 07:04:00 ») en secondes depuis minuit de la journée de service, ou `NaN` s'il
 * ne s'écrit pas ainsi. Les heures au-delà de 24 sont légitimes et se conservent telles quelles :
 * « 25:10:00 » est une course de la journée de la veille qui déborde sur le lendemain.
 */
export function parseServiceTime(value: string): number {
	const parts = value.split(":");
	if (parts.length < 2) return Number.NaN;

	const hours = Number.parseInt(parts[0] ?? "", 10);
	const minutes = Number.parseInt(parts[1] ?? "", 10);
	const seconds = parts.length > 2 ? Number.parseInt(parts[2] ?? "", 10) : 0;
	if (Number.isNaN(hours) || Number.isNaN(minutes) || Number.isNaN(seconds)) return Number.NaN;

	return hours * 3600 + minutes * 60 + seconds;
}

/** L'absence d'heure dans une colonne d'entiers, où `NaN` ne s'écrit pas (cf. {@link timeOf}). */
export const NO_TIME = -(2 ** 31);

/** Une heure telle que la range une colonne d'entiers. */
function packTime(seconds: number): number {
	return Number.isFinite(seconds) ? seconds : NO_TIME;
}

/** L'heure que range une colonne d'entiers, `NaN` quand elle manque. */
export function timeOf(packed: number | undefined): number {
	return packed === undefined || packed === NO_TIME ? Number.NaN : packed;
}

/**
 * `stop_times.txt` en colonnes, ses lignes regroupées par course et rangées par `stop_sequence`. Les
 * arrêts de la course `i` vont de `starts[i]` à `starts[i + 1]`.
 */
export type StopTimes = {
	/** Les courses, dans l'ordre où le fichier les cite. */
	tripIds: string[];
	starts: Uint32Array;
	stopIds: string[];
	/** Rang de l'arrêt dans {@link stopIds}. */
	stops: Uint32Array;
	stopSequences: Int32Array;
	/** Arrivées, à lire par {@link timeOf}. */
	arrivals: Int32Array;
	/** `shape_dist_traveled`, dans l'unité du producteur ; `NaN` quand il manque. */
	distances: Float64Array;
	/** Course → départ de son premier arrêt qui en ait un, à lire par {@link timeOf}. */
	tripDepartures: Int32Array;
	/** Course → arrivée à son dernier arrêt qui en ait une, à lire par {@link timeOf}. */
	tripArrivals: Int32Array;
};

/** Lit `stop_times.txt` ; `accepts` dit quelles courses en garder. Aucune s'il lui manque une colonne. */
export function readStopTimes(bytes: Uint8Array, accepts: (tripId: string) => boolean): StopTimes {
	const rows = new CsvScanner(bytes);
	const tripCol = rows.header.indexOf("trip_id");
	const stopCol = rows.header.indexOf("stop_id");
	const seqCol = rows.header.indexOf("stop_sequence");
	const distCol = rows.header.indexOf("shape_dist_traveled");
	const departureCol = rows.header.indexOf("departure_time");
	const arrivalCol = rows.header.indexOf("arrival_time");
	const readable = tripCol !== -1 && stopCol !== -1 && seqCol !== -1;

	const capacity = readable ? rows.remainingLines() : 0;
	const trips = new Uint32Array(capacity);
	const stops = new Uint32Array(capacity);
	const stopSequences = new Int32Array(capacity);
	const arrivals = new Int32Array(capacity);
	const distances = new Float64Array(capacity);
	let count = 0;

	const tripIds: string[] = [];
	const tripRanks = new Map<string, number>();
	const stopIds: string[] = [];
	const stopRanks = new Map<string, number>();
	// Rangs des arrêts qui ont fourni le départ et l'arrivée retenus pour chaque course : le fichier
	// n'est pas tenu d'être ordonné, et seuls le premier et le dernier arrêt bornent la course.
	const departures: { sequence: number; time: number }[] = [];
	const terminals: { sequence: number; time: number }[] = [];

	while (readable && rows.next()) {
		const tripId = rows.text(tripCol);
		const stopId = rows.text(stopCol);
		if (!tripId || !stopId) continue;
		let trip = tripRanks.get(tripId);
		if (trip === undefined && !accepts(tripId)) continue;
		const stopSequence = rows.integer(seqCol);
		if (Number.isNaN(stopSequence)) continue;

		if (trip === undefined) {
			trip = tripIds.push(tripId) - 1;
			tripRanks.set(tripId, trip);
			departures.push({ sequence: Number.POSITIVE_INFINITY, time: Number.NaN });
			terminals.push({ sequence: Number.NEGATIVE_INFINITY, time: Number.NaN });
		}
		let stop = stopRanks.get(stopId);
		if (stop === undefined) {
			stop = stopIds.push(stopId) - 1;
			stopRanks.set(stopId, stop);
		}

		const departure = departureCol === -1 ? Number.NaN : rows.time(departureCol);
		const first = departures[trip] as { sequence: number; time: number };
		if (Number.isFinite(departure) && stopSequence < first.sequence) {
			first.sequence = stopSequence;
			first.time = departure;
		}
		const arrival = arrivalCol === -1 ? Number.NaN : rows.time(arrivalCol);
		const last = terminals[trip] as { sequence: number; time: number };
		if (Number.isFinite(arrival) && stopSequence > last.sequence) {
			last.sequence = stopSequence;
			last.time = arrival;
		}

		trips[count] = trip;
		stops[count] = stop;
		stopSequences[count] = stopSequence;
		arrivals[count] = packTime(arrival);
		distances[count] = distCol === -1 ? Number.NaN : rows.decimal(distCol);
		count += 1;
	}

	const { starts, order } = groupRows(trips.subarray(0, count), stopSequences, tripIds.length);
	return {
		tripIds,
		starts,
		stopIds,
		stops: inOrder(stops, order, new Uint32Array(count)),
		stopSequences: inOrder(stopSequences, order, new Int32Array(count)),
		arrivals: inOrder(arrivals, order, new Int32Array(count)),
		distances: inOrder(distances, order, new Float64Array(count)),
		tripDepartures: Int32Array.from(departures, ({ time }) => packTime(time)),
		tripArrivals: Int32Array.from(terminals, ({ time }) => packTime(time)),
	};
}

/** Recopie dans `sorted` les lignes d'une colonne, dans cet ordre. */
export function inOrder<T extends Uint32Array | Int32Array | Float64Array>(
	column: T,
	order: Uint32Array,
	sorted: T,
): T {
	for (let index = 0; index < order.length; index += 1) sorted[index] = column[order[index] as number] as number;
	return sorted;
}

/**
 * Regroupe les lignes d'un fichier — les arrêts d'une course, les points d'un tracé — et range chaque
 * groupe par numéro d'ordre, à numéro égal dans l'ordre du fichier. `order` donne le rang des lignes,
 * celles du groupe `i` allant de `starts[i]` à `starts[i + 1]`.
 */
export function groupRows(
	groups: Uint32Array,
	sequences: Int32Array,
	groupCount: number,
): { starts: Uint32Array; order: Uint32Array } {
	const starts = new Uint32Array(groupCount + 1);
	for (const group of groups) starts[group + 1] = (starts[group + 1] as number) + 1;
	for (let group = 0; group < groupCount; group += 1)
		starts[group + 1] = (starts[group + 1] as number) + (starts[group] as number);

	const next = starts.slice();
	const order = new Uint32Array(groups.length);
	for (let row = 0; row < groups.length; row += 1) {
		const group = groups[row] as number;
		order[next[group] as number] = row;
		next[group] = (next[group] as number) + 1;
	}

	for (let group = 0; group < groupCount; group += 1) {
		order
			.subarray(starts[group], starts[group + 1])
			.sort((a, b) => (sequences[a] as number) - (sequences[b] as number) || a - b);
	}
	return { starts, order };
}
