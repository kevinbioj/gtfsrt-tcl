import type { CourseStatus, CourseVehicleDto, TimelineCourseDto, TimelineLineDto, VoitureDto } from "@dto";

/** Ce que dit chaque état d'une course, et comment sa case se peint. */
export const STATUSES: Record<CourseStatus, { label: string; box: string; style?: React.CSSProperties }> = {
	done: { label: "Réalisée", box: "border-success bg-success text-white" },
	running: { label: "En cours", box: "border-info-dot bg-info-dot text-white ring-2 ring-info-dot/35" },
	planned: { label: "Planifiée", box: "border-dashed border-neutral-dot bg-card text-strong" },
	cancelled: { label: "Annulée", box: "border-destructive bg-destructive text-white" },
	// Hachurée : on ne sait pas, ce n'est ni bien ni mal.
	unobserved: {
		label: "Sans donnée",
		box: "border-neutral-dot/60 bg-neutral text-neutral-foreground",
		style: { backgroundImage: "repeating-linear-gradient(135deg, transparent 0 4px, rgb(0 0 0 / 0.07) 4px 8px)" },
	},
};

/** Une ligne et son nom long : « C3 - Gare Saint-Paul - Laurent Bonnevay ». */
export function lineLabel(line: TimelineLineDto): string {
	return line.longName === null ? line.line : `${line.line} - ${line.longName}`;
}

/** Une voiture en entier : son numéro et le groupe de lignes de son habillage, « 08 (T7) ». */
export function voitureLabel(voiture: VoitureDto | null): string {
	return voiture === null ? "—" : `${voiture.number} (${voiture.group})`;
}

/** Les véhicules qui ont porté la course une fois partie, dans l'ordre où ils l'ont prise. */
export function ridersOf(course: TimelineCourseDto): CourseVehicleDto[] {
	return course.vehicles.filter((vehicle) => vehicle.rode);
}

/**
 * Le véhicule d'une course en un mot : celui qui la porte, l'a portée ou l'attend — « 1923 → 1871 » quand
 * l'un a relayé l'autre —, et un tiret sans lui.
 */
export function vehicleSummary(course: TimelineCourseDto): string {
	const riders = ridersOf(course);
	if (riders.length > 1) return riders.map((rider) => rider.vehicleId).join(" → ");
	return course.vehicle ?? "—";
}
