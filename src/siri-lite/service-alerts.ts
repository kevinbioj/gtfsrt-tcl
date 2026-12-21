import GtfsRealtime from "gtfs-realtime-bindings";

import { alertEntityId, type FeedEntity } from "../feed/realtime.js";
import { type Gtfs, routesNamed } from "../gtfs/gtfs.js";
import { fetchSituations } from "./client.js";
import { parseSiriRef } from "./refs.js";
import type { PtSituationElement } from "./responses.js";

/** Longueur au-delà de laquelle un titre tiré de la description est coupé. */
const HEADER_MAX_LENGTH = 100;

/** Les infos trafic de TCL, tirées du Situation Exchange de SIRI Lite. */
export function createServiceAlerts() {
	let entities: FeedEntity[] = [];

	return {
		get entities(): readonly FeedEntity[] {
			return entities;
		},

		async refresh(gtfs: Gtfs): Promise<void> {
			entities = toAlertEntities(await fetchSituations(), gtfs);
			console.log(`✓ Processed ${entities.length} service alerts.`);
		},
	};
}

/**
 * Traduit les situations en alertes GTFS-RT :
 *
 *  - chaque info trafic figure en DEUX situations (`ACTIV_<n>_1` et `ACTIV_<n>_2`), qui partagent tout
 *    sauf leur texte : l'une porte la description, l'autre un titre court. Elles se regroupent par
 *    l'info trafic qu'elles citent toutes deux (`RelatedToRef`), dont le numéro devient celui de l'alerte ;
 *  - les lignes se citent par leur `route_id`, ou à défaut par leur nom commercial — les lignes
 *    scolaires (« JD450 »). Une ligne que le GTFS ne connaît pas est écartée, et avec elle une alerte
 *    qui n'en cite aucune autre ;
 *  - la source ne dit ni sens, ni cause, ni effet.
 */
function toAlertEntities(situations: readonly PtSituationElement[], gtfs: Gtfs): FeedEntity[] {
	const grouped = Map.groupBy(situations, alertNumberOf);

	const entities: FeedEntity[] = [];
	const unknownLines = new Set<string>();

	for (const [alertNumber, group] of grouped) {
		const routeIds = new Set<string>();
		for (const lineRef of group.flatMap(lineRefsOf)) {
			const lineId = parseSiriRef(lineRef) ?? lineRef;
			const routeId = gtfs.routes.has(lineId) ? lineId : routesNamed(gtfs, lineId)[0];
			if (routeId === undefined) unknownLines.add(lineId);
			else routeIds.add(routeId);
		}
		if (routeIds.size === 0) continue;

		const stopIds = new Set(
			group.flatMap(stopRefsOf).flatMap((stopRef) => {
				const stopId = parseSiriRef(stopRef);
				return stopId !== undefined && gtfs.stops.has(stopId) ? [stopId] : [];
			}),
		);

		// Le plus long décrit, le plus court titre. Seul, un texte fait les deux.
		const texts = group
			.map(descriptionOf)
			.filter((text) => text.length > 0)
			.sort((a, b) => b.length - a.length);
		const description = texts[0] ?? "";
		const shortest = texts.at(-1) ?? "";
		const header = shortest !== description ? cleanHeader(shortest) : headerOf(description);
		const url = description.match(/https?:\/\/(?:www\.)?tcl\.fr\/[^\s<>"]*/)?.[0].replace(/[.,;:)]+$/, "");

		// La seule période que donne la source : celle où l'alerte s'affiche, et faute de mieux celle où
		// la perturbation a cours.
		const period = timeRangeOf(group[0]?.ValidityPeriod?.[0]);

		entities.push({
			id: alertEntityId(alertNumber),
			alert: {
				activePeriod: period,
				communicationPeriod: period,
				impactPeriod: period,
				informedEntity: [
					...[...routeIds].map((routeId) => ({ agencyId: gtfs.routes.get(routeId)?.agencyId, routeId })),
					...[...stopIds].map((stopId) => ({ stopId })),
				],
				cause: GtfsRealtime.transit_realtime.Alert.Cause.UNKNOWN_CAUSE,
				effect: GtfsRealtime.transit_realtime.Alert.Effect.UNKNOWN_EFFECT,
				url: translated(url),
				headerText: translated(header),
				descriptionText: translated(description.replace(GLUED_SENTENCE, "$&\n\n")),
			},
		});
	}

	if (unknownLines.size > 0) {
		console.warn(`⚠ Service alerts cite lines unknown to the GTFS: ${[...unknownLines].sort().join(", ")}.`);
	}
	return entities;
}

/**
 * Le numéro d'une info trafic : celui qu'elle cite en référence, partagé par ses deux situations
 * (« 87462 »), ou à défaut le numéro de la situation, son rang ôté.
 */
function alertNumberOf(situation: PtSituationElement): string {
	const related = situation.References?.RelatedToRef?.[0]?.SituationNumber?.value?.trim();
	return related || situation.SituationNumber.value.replace(/_\d+$/, "");
}

function descriptionOf(situation: PtSituationElement): string {
	const values = [...(situation.Description ?? []), ...(situation.Summary ?? [])];
	const french = values.find(({ lang }) => !lang || lang.toLowerCase().startsWith("fr")) ?? values[0];
	return plainText(french?.value ?? "");
}

function lineRefsOf(situation: PtSituationElement): string[] {
	return (situation.Consequences?.Consequence ?? [])
		.flatMap(({ Affects }) => Affects?.Networks?.AffectedNetwork ?? [])
		.flatMap(({ AffectedLine }) => AffectedLine ?? [])
		.map(({ LineRef }) => LineRef.value);
}

function stopRefsOf(situation: PtSituationElement): string[] {
	return (situation.Consequences?.Consequence ?? [])
		.flatMap(({ Affects }) => Affects?.StopPoints?.AffectedStopPoint ?? [])
		.map(({ StopPointRef }) => StopPointRef.value);
}

function timeRangeOf(
	validity: { StartTime?: string; EndTime?: string } | undefined,
): GtfsRealtime.transit_realtime.ITimeRange[] {
	const start = secondsOf(validity?.StartTime);
	const end = secondsOf(validity?.EndTime);
	return start === undefined && end === undefined ? [] : [{ start, end }];
}

function secondsOf(value: string | undefined): number | undefined {
	const time = Date.parse(value ?? "");
	return Number.isNaN(time) ? undefined : Math.floor(time / 1000);
}

function translated(text: string | undefined): GtfsRealtime.transit_realtime.ITranslatedString | undefined {
	return text ? { translation: [{ text, language: "fr" }] } : undefined;
}

/**
 * Le texte sans le balisage que le CMS de TCL y laisse parfois. Une balise saute sans laisser d'espace :
 * ce sont des `<span>`, qui coupent jusqu'au milieu des mots (« r</span><span>eprend »).
 */
function plainText(html: string): string {
	return html
		.replace(/<(?:br|\/p|\/div|\/li)\b[^>]*>/gi, " ")
		.replace(/<\/?[a-z][^>]*>/gi, "")
		.replace(/&nbsp;/g, " ")
		.replace(/&amp;/g, "&")
		.replace(/\s+/g, " ")
		.trim();
}

/**
 * Les endroits où une phrase se recolle à la suivante, la source ayant perdu ses paragraphes : un point,
 * un point d'exclamation ou d'interrogation entre une minuscule (ou un chiffre) et une majuscule — ou
 * entre une minuscule et un chiffre, comme dans les listes d'horaires (« 6 novembre.00h45 »). Un sigle
 * (« Z.I. »), une adresse (« www.tcl.fr ») ou un nombre décimal (« 1.5 ») n'y répondent pas.
 */
const GLUED_SENTENCE = /(?<=[a-zà-ÿ)»])[.!?](?=[A-ZÀ-Ý0-9])|(?<=[0-9])[.!?](?=[A-ZÀ-Ý])/gu;

/** Les titres courts de la source se terminent parfois par un séparateur (« Déviée deux sens - »). */
function cleanHeader(text: string): string {
	return text.replace(/[\s\-–—:]+$/u, "");
}

/** Faute de titre, la première phrase de la description, coupée au besoin. */
function headerOf(description: string): string {
	const plain = cleanHeader(description);
	const first = plain.split(GLUED_SENTENCE)[0]?.split(/(?<=[.!?])\s/)[0] ?? plain;
	return first.length <= HEADER_MAX_LENGTH ? first : `${first.slice(0, HEADER_MAX_LENGTH - 1).trimEnd()}…`;
}
