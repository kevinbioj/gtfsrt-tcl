import type { CourseDetailDto, CoursePassageDto, CourseVehicleDto } from "@dto";
import { cn } from "cn";
import { XIcon } from "lucide-react";
import { useState } from "react";

import { LineBadge } from "@/components/line-badge";
import { StatusPill } from "@/components/status-pill";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatClock, formatGtfsTime } from "@/lib/format";
import { useCourseDetail, useDismissCourseVehicle } from "@/lib/queries";

import { lineLabel, ridersOf, STATUSES, vehicleSummary, voitureLabel } from "./labels";

/** En deçà d'une demi-minute d'écart, un passage est à l'heure : les relevés n'en disent pas plus. */
const ON_TIME = 30;

/**
 * La fenêtre d'une course : ce qu'en dit le survol, puis chaque véhicule qu'on y a vu — où on l'a situé
 * la première et la dernière fois, et ses passages réels aux arrêts face à l'horaire théorique.
 */
export function CourseDialog({
	courseId,
	live,
	onClose,
}: {
	/** La course ouverte ; `null` : aucune. */
	courseId: number | null;
	live: boolean;
	onClose: () => void;
}) {
	const { data, isPending, isError } = useCourseDetail(courseId, live);

	return (
		<Dialog open={courseId !== null} onOpenChange={(open) => !open && onClose()}>
			<DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
				{isPending || data === undefined ? (
					<>
						<DialogHeader>
							<DialogTitle>Course</DialogTitle>
							<DialogDescription>
								{isError ? "Cette course n'a pas pu être chargée." : "Chargement de la course…"}
							</DialogDescription>
						</DialogHeader>
						{isError ? null : <Skeleton className="h-48 rounded-lg" />}
					</>
				) : (
					<CourseDetail detail={data} />
				)}
			</DialogContent>
		</Dialog>
	);
}

function CourseDetail({ detail }: { detail: CourseDetailDto }) {
	const { course, line, midnight } = detail;
	const { cancellation } = course;
	const riders = ridersOf(course);

	return (
		<>
			<DialogHeader>
				<DialogTitle className="flex min-w-0 items-center gap-2.5">
					<LineBadge line={line} size="lg" />
					<span className="truncate">{lineLabel(line)}</span>
				</DialogTitle>
				<DialogDescription>
					{formatIsoDate(detail.date)} · voiture <span className="font-mono">{voitureLabel(course.block)}</span> ·
					course <span className="font-mono">{course.tripId}</span>
				</DialogDescription>
			</DialogHeader>

			<dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
				<dt className="text-muted-foreground">Course</dt>
				<dd>
					{course.origin} <span className="font-mono">{formatGtfsTime(course.departure)}</span> →{" "}
					<span className="font-mono">{formatGtfsTime(course.arrival)}</span> {course.destination}
				</dd>
				<dt className="text-muted-foreground">Statut</dt>
				<dd>{STATUSES[course.status].label}</dd>
				<dt className="text-muted-foreground">Véhicule</dt>
				<dd className="font-mono">{vehicleSummary(course)}</dd>
				{cancellation === null ? null : (
					<>
						<dt className="text-muted-foreground">Suppression</dt>
						<dd>
							Annulée par une modification
							{course.status === "done" || course.status === "running" ? ", puis vue rouler" : ""}.
						</dd>
					</>
				)}
			</dl>

			<section className="flex flex-col gap-3">
				<h3 className="m-0 text-xs font-semibold tracking-wider text-subtle uppercase">
					Véhicules {riders.length > 1 ? "· relève" : ""}
				</h3>
				{course.vehicles.length === 0 ? (
					<p className="m-0 text-muted-foreground">
						{course.realtimeSeen
							? "Temps réel reçu, sans véhicule rattaché."
							: "Aucun véhicule n'a été vu sur cette course."}
					</p>
				) : (
					course.vehicles.map((vehicle) => (
						<VehicleSection
							key={vehicle.vehicleId}
							courseId={course.courseId}
							vehicle={vehicle}
							replaced={!vehicle.rode && riders.length > 0}
							passages={detail.passages[vehicle.vehicleId] ?? []}
							midnight={midnight}
						/>
					))
				)}
			</section>
		</>
	);
}

/**
 * Un véhicule de la course : où on l'a situé la première et la dernière fois, et ses passages. La croix
 * retire l'affectation, après confirmation : le véhicule n'y sera plus inscrit.
 */
function VehicleSection({
	courseId,
	vehicle,
	replaced,
	passages,
	midnight,
}: {
	courseId: number;
	vehicle: CourseVehicleDto;
	/** Il n'a fait qu'attendre la course à son terminus : un autre l'a réalisée. */
	replaced: boolean;
	passages: CoursePassageDto[];
	midnight: number;
}) {
	const dismiss = useDismissCourseVehicle();
	const [confirming, setConfirming] = useState(false);

	return (
		<div className="relative flex flex-col gap-2 rounded-lg border p-3">
			<Button
				variant="ghost"
				size="icon-xs"
				className="absolute top-2 right-2 text-muted-foreground"
				aria-label={`Retirer le véhicule ${vehicle.vehicleId} de la course`}
				disabled={dismiss.isPending}
				onClick={() => setConfirming(true)}
			>
				<XIcon />
			</Button>
			<AlertDialog open={confirming} onOpenChange={setConfirming}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>Retirer le véhicule {vehicle.vehicleId} de la course ?</AlertDialogTitle>
						<AlertDialogDescription>
							Son affectation et ses passages s'effacent de l'historique, et il ne sera plus inscrit sur cette course,
							même si la source continue de l'y annoncer. Le feed publié n'est pas modifié.
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Annuler</AlertDialogCancel>
						<AlertDialogAction
							variant="destructive"
							disabled={dismiss.isPending}
							onClick={() => dismiss.mutate({ courseId, vehicleId: vehicle.vehicleId })}
						>
							Retirer
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
			{/* Sur une ligne : le véhicule, puis où on l'a situé la première et la dernière fois (arrêt de référence). */}
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1 pr-7 text-[13px]">
				<span className="font-mono text-[15px] font-semibold">{vehicle.vehicleId}</span>
				<span>
					vu de <span className="font-mono">{formatClock(vehicle.firstSeenAt).slice(0, 5)}</span> (
					{vehicle.firstStop ?? "arrêt inconnu"}) à{" "}
					<span className="font-mono">{formatClock(vehicle.lastSeenAt).slice(0, 5)}</span> (
					{vehicle.lastStop ?? "arrêt inconnu"})
				</span>
				{replaced ? <StatusPill tone="neutral">Remplacé avant le départ</StatusPill> : null}
			</div>
			{passages.length === 0 ? (
				<p className="m-0 text-[13px] text-muted-foreground">
					Arrêts de la course inconnus : le GTFS chargé ne la décrit plus, et le véhicule n'a pas été suivi d'arrêt en
					arrêt.
				</p>
			) : (
				<Table>
					<TableHeader>
						<TableRow>
							<TableHead className="text-xs">Arrêt</TableHead>
							<TableHead className="w-24 text-right text-xs">Théorique</TableHead>
							<TableHead className="w-24 text-right text-xs">Réel</TableHead>
							<TableHead className="w-24 text-right text-xs">Écart</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{passages.map((passage) => (
							<TableRow key={passage.stopSequence}>
								<TableCell className="truncate">
									<div>{passage.stop}</div>
									<div className="font-mono text-[11px] text-subtle">{passage.stopId}</div>
								</TableCell>
								<TableCell className="text-right font-mono">
									{passage.scheduled === null ? "—" : formatGtfsTime(passage.scheduled)}
								</TableCell>
								<TableCell className={cn("text-right font-mono", passage.passedAt === null && "text-muted-foreground")}>
									{passage.passedAt === null ? "?" : formatClock(passage.passedAt).slice(0, 5)}
								</TableCell>
								<Gap passage={passage} midnight={midnight} />
							</TableRow>
						))}
					</TableBody>
				</Table>
			)}
		</div>
	);
}

/** L'écart d'un passage à l'horaire théorique, en minutes : « +3 min » de retard, « −1 min » d'avance. */
function Gap({ passage, midnight }: { passage: CoursePassageDto; midnight: number }) {
	if (passage.passedAt === null) return <TableCell className="text-right font-mono text-muted-foreground">?</TableCell>;
	if (passage.scheduled === null) return <TableCell className="text-right">—</TableCell>;
	const gap = passage.passedAt - (midnight + passage.scheduled);
	const minutes = Math.round(gap / 60);
	return (
		<TableCell
			className={cn(
				"text-right font-mono",
				Math.abs(gap) < ON_TIME
					? "text-muted-foreground"
					: gap > 0
						? "text-warning-foreground"
						: "text-info-foreground",
			)}
		>
			{Math.abs(gap) < ON_TIME ? "0" : `${gap > 0 ? "+" : "−"}${Math.max(1, Math.abs(minutes))} min`}
		</TableCell>
	);
}

/** « 2026-11-29 » se lit « 29/11/2026 ». */
function formatIsoDate(date: string): string {
	const [year, month, day] = date.split("-");
	return `${day}/${month}/${year}`;
}
