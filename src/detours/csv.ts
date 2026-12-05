import type { Context } from "hono";

/** Le fuseau des heures locales des exports : celui du réseau, quel que soit celui du serveur. */
const TIME_ZONE = "Europe/Paris";

/**
 * Un fichier CSV à télécharger. Le point-virgule et la marque d'ordre UTF-8 sont ce qu'attend un
 * tableur réglé en français : les colonnes s'y séparent, les accents s'y lisent. Un champ qui contient
 * un séparateur, un guillemet ou un saut de ligne se met entre guillemets.
 */
export function csvFile(c: Context, filename: string, header: readonly string[], rows: readonly string[][]) {
	const field = (value: string) => (/[";\n\r]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value);
	const csv = [header, ...rows].map((row) => row.map(field).join(";")).join("\r\n");
	return c.body(`﻿${csv}\r\n`, 200, {
		"Content-Type": "text/csv; charset=utf-8",
		"Content-Disposition": `attachment; filename="${filename}"`,
		"Cache-Control": "no-store",
	});
}

/** Une heure du GTFS, en secondes depuis minuit : « 25:10 » au-delà de minuit, comme dans le GTFS. */
export function gtfsTime(seconds: number): string {
	const minutes = Math.floor(seconds / 60);
	return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

/** Un instant, en secondes epoch, à l'heure locale du réseau : « 14:03:27 ». */
export function localClock(seconds: number): string {
	return Temporal.Instant.fromEpochMilliseconds(seconds * 1000)
		.toZonedDateTimeISO(TIME_ZONE)
		.toPlainTime()
		.toString({ smallestUnit: "second" });
}

/** La date du jour à l'heure locale du réseau, « 2026-11-30 » : de quoi nommer un export. */
export function localDate(): string {
	return Temporal.Now.plainDateISO(TIME_ZONE).toString();
}
