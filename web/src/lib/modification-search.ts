import type { LabelDto, ModificationSummaryDto } from "@dto";

import { modificationId, searchable } from "@/lib/format";

/**
 * Ce qu'une recherche peut trouver d'une modification : son identifiant, ses arrêts, ses tracés, ses
 * alertes, ses étiquettes — sans accents ni majuscules.
 */
export function modificationHaystack(row: ModificationSummaryDto, labels: ReadonlyMap<number, LabelDto>): string {
	return searchable(
		[
			modificationId(row.uid),
			String(row.uid),
			row.description ?? "",
			row.line.line,
			...row.headsigns,
			row.fromStop ?? "",
			row.toStop ?? "",
			...row.patternLabels,
			...row.alerts.flatMap((alert) => [alert.alertNumber, alert.headerText]),
			...row.labelIds.map((labelId) => labels.get(labelId)?.name ?? ""),
		].join(" "),
	);
}

/** Chaque mot de la recherche se retrouve dans la meule, dans n'importe quel ordre. */
export function matchesSearch(haystack: string, query: string): boolean {
	return searchable(query)
		.split(/\s+/)
		.every((word) => haystack.includes(word));
}
