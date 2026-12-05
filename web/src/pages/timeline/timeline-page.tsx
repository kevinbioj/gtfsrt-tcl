import type { CourseStatus, CourseVehicleDto, LineDto, TimelineCourseDto, TimelineLineDto } from "@dto";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { cn } from "cn";
import { ChartGanttIcon, ChevronLeftIcon, ChevronRightIcon, DownloadIcon } from "lucide-react";
import { useEffect, useMemo, useRef } from "react";

import { LineBadge } from "@/components/line-badge";
import { FilterBar, PageHeader } from "@/components/page-header";
import { SectionCard } from "@/components/section-card";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { apiUrl } from "@/lib/api";
import { formatGtfsTime, formatSeconds, plural } from "@/lib/format";
import { useTimeline } from "@/lib/queries";

import { CourseDialog } from "./course-dialog";
import { lineLabel, ridersOf, STATUSES, vehicleSummary, voitureLabel } from "./labels";

/** Les échelles de la frise, en pixels par minute. */
export const ZOOMS = [
	{ label: "Serrée", pxPerMinute: 1.5 },
	{ label: "Normale", pxPerMinute: 3 },
	{ label: "Large", pxPerMinute: 6 },
] as const;

/** L'ordre de la légende : ce qui a roulé, ce qui roule, ce qui roulera, ce qui n'a pas roulé. */
const LEGEND: CourseStatus[] = ["done", "running", "planned", "cancelled", "unobserved"];

/** La colonne des voitures, en pixels. */
const LABEL_WIDTH = 120;
/** La hauteur d'une voie de la frise, et celle d'une case, en pixels. */
const LANE_HEIGHT = 32;
const BOX_HEIGHT = 24;
/** En deçà, une case n'a pas la place d'un numéro de parc : elle ne dit rien, le survol dit tout. */
const LABELLED_WIDTH = 30;

/**
 * Une ligne de la frise : une voiture, et ses courses sur autant de voies qu'il en faut pour qu'aucune ne
 * se chevauche. `group` : le groupe de lignes de la voiture, à préciser quand une autre voiture de la frise
 * porte le même numéro.
 */
type Row = { key: string; label: string; group: string | null; lanes: TimelineCourseDto[][] };

/**
 * L'historique des voitures, ligne par ligne : une ligne de frise par voiture, une case par course, à
 * l'heure où elle est prévue. On y lit ce qui a été réalisé, et par quel véhicule ; ce qui roule en ce
 * moment ; ce qui reste à réaliser ; ce qui a été supprimé. Chaque journée se garde telle qu'elle était
 * prévue : un GTFS publié depuis n'en réécrit rien.
 */
export function TimelinePage() {
	const search = useSearch({ from: "/timeline" });
	const navigate = useNavigate({ from: "/timeline" });
	const set = (change: Partial<typeof search>) => navigate({ search: (current) => ({ ...current, ...change }) });
	const zoom = ZOOMS[search.zoom ?? 1] ?? ZOOMS[1];

	const today = new Date().toLocaleDateString("sv-SE");
	const live = search.date === undefined || search.date === today;
	const { data, isPending, isError } = useTimeline(search.date ?? null, search.line ?? null, live);

	const routeId = data?.routeId ?? null;
	const lines = useMemo(() => new Map((data?.lines ?? []).map((line) => [line.routeId, line])), [data?.lines]);
	const line = routeId === null ? undefined : lines.get(routeId);
	// Une course sans numéro de voiture n'a pas de ligne de frise où se ranger : elle ne s'affiche pas,
	// et ne se compte pas. L'historique n'en inscrit d'ailleurs aucune.
	const placed = useMemo(() => (data?.courses ?? []).filter((course) => course.block !== null), [data?.courses]);
	const own = placed.filter((course) => course.routeId === routeId);
	const scheduled = (data?.courses ?? []).filter((course) => course.routeId === routeId).length;
	const handovers = own.filter((course) => ridersOf(course).length > 1).length;
	const counts = Object.fromEntries(
		LEGEND.map((status) => [status, own.filter((course) => course.status === status).length]),
	) as Record<CourseStatus, number>;

	const dates = data?.dates ?? [];
	const current = data?.date ?? search.date ?? today;
	const previous = dates.findLast((date) => date < current);
	const next = dates.find((date) => date > current);
	const goTo = (date: string | undefined) => set({ date: date === today ? undefined : date });

	return (
		<>
			<PageHeader
				title="Timeline voitures"
				description="Graphe des voitures prévues sur chaque ligne avec les données sur l'exécution réelle de la course lorsque disponible."
			>
				{/* Le serveur génère le fichier : toute la journée affichée, toutes lignes confondues. */}
				{data?.midnight == null ? (
					<Button variant="outline" size="lg" disabled>
						<DownloadIcon data-icon="inline-start" />
						Exporter la journée en CSV
					</Button>
				) : (
					<Button variant="outline" size="lg" asChild>
						<a href={apiUrl(`/timeline/export?date=${data.date}`)} download>
							<DownloadIcon data-icon="inline-start" />
							Exporter la journée en CSV
						</a>
					</Button>
				)}
			</PageHeader>

			<FilterBar>
				<span className="flex items-center gap-1.5">
					<Button
						variant="outline"
						size="icon"
						aria-label="Journée précédente"
						disabled={previous === undefined}
						onClick={() => goTo(previous)}
					>
						<ChevronLeftIcon />
					</Button>
					<Input
						type="date"
						aria-label="Journée de service"
						className="w-40"
						value={current}
						min={dates[0]}
						max={dates.at(-1)}
						onChange={(event) => event.target.value && goTo(event.target.value)}
					/>
					<Button
						variant="outline"
						size="icon"
						aria-label="Journée suivante"
						disabled={next === undefined}
						onClick={() => goTo(next)}
					>
						<ChevronRightIcon />
					</Button>
					<Button variant="ghost" disabled={current === today} onClick={() => goTo(today)}>
						Aujourd'hui
					</Button>
				</span>
				<label className="flex min-w-0 items-center gap-2 text-[13px] font-medium text-strong">
					Ligne
					<Select value={routeId ?? ""} disabled={lines.size === 0} onValueChange={(value) => set({ line: value })}>
						<SelectTrigger className="w-96 max-w-full">
							<SelectValue placeholder="Aucune ligne" />
						</SelectTrigger>
						<SelectContent>
							{/* Un seul réseau, dans l'ordre où il présente ses lignes (`route_sort_order`) : l'API les trie ainsi. */}
							<SelectGroup>
								{[...lines.values()].map((entry) => (
									<SelectItem key={entry.routeId} value={entry.routeId}>
										<LineOption line={entry} />
									</SelectItem>
								))}
							</SelectGroup>
						</SelectContent>
					</Select>
				</label>
				<span className="flex items-center gap-2 text-[13px] font-medium text-strong">
					Échelle
					<ToggleGroup
						type="single"
						variant="outline"
						value={String(search.zoom ?? 1)}
						onValueChange={(value) => value && set({ zoom: value === "1" ? undefined : Number(value) })}
						aria-label="Échelle de la frise"
					>
						{ZOOMS.map((entry, index) => (
							<ToggleGroupItem key={entry.label} value={String(index)} className="px-3">
								{entry.label}
							</ToggleGroupItem>
						))}
					</ToggleGroup>
				</span>
			</FilterBar>

			<div className="flex flex-col gap-3.5 px-6 pt-5 pb-10">
				{isPending ? (
					<Skeleton className="h-96 rounded-lg" />
				) : isError || data === undefined ? (
					<EmptyState title="Historique indisponible" description="La journée n'a pas pu être chargée." />
				) : data.midnight === null ? (
					<EmptyState
						title="Aucun historique pour cette journée"
						description={
							dates.length > 0
								? `L'historique couvre du ${formatIsoDate(dates[0] ?? "")} au ${formatIsoDate(dates.at(-1) ?? "")}.`
								: "L'historique commence avec le premier relevé du producteur."
						}
					/>
				) : line === undefined ? (
					<EmptyState
						title="Aucune course"
						description="Aucune ligne n'a de course prévue ce jour-là dont le GTFS donne la voiture."
					/>
				) : own.length === 0 ? (
					<EmptyState
						title="Aucune voiture"
						description={`${lineLabel(line)} : ${plural(scheduled, "course")} ce jour-là, mais aucune n'est attribuée à une voiture.`}
					/>
				) : (
					<SectionCard
						title={
							<span className="flex min-w-0 items-center gap-2.5">
								<LineBadge line={line} size="lg" />
								<span className="truncate">{lineLabel(line)}</span>
							</span>
						}
						hint={
							handovers === 0
								? plural(own.length, "course")
								: `${plural(own.length, "course")} · ${plural(handovers, "relève")}`
						}
						actions={<Legend counts={counts} />}
					>
						<Timeline
							key={`${data.date}|${routeId}`}
							courses={placed}
							routeId={line.routeId}
							lines={lines}
							midnight={data.midnight}
							nowOffset={data.now - data.midnight}
							live={live}
							pxPerMinute={zoom.pxPerMinute}
							onOpen={(courseId) => set({ course: courseId })}
						/>
					</SectionCard>
				)}
			</div>

			<CourseDialog courseId={search.course ?? null} live={live} onClose={() => set({ course: undefined })} />
		</>
	);
}

function EmptyState({ title, description }: { title: string; description: string }) {
	return (
		<Empty className="rounded-lg border bg-card">
			<EmptyHeader>
				<EmptyMedia variant="icon">
					<ChartGanttIcon />
				</EmptyMedia>
				<EmptyTitle>{title}</EmptyTitle>
				<EmptyDescription>{description}</EmptyDescription>
			</EmptyHeader>
		</Empty>
	);
}

/** La légende des états, avec ce que compte chacun sur la ligne. */
function Legend({ counts }: { counts: Record<CourseStatus, number> }) {
	return (
		<span className="flex flex-wrap items-center gap-x-3.5 gap-y-1.5 text-xs text-strong">
			{LEGEND.map((status) => (
				<span key={status} className="flex items-center gap-1.5">
					<span
						aria-hidden="true"
						className={cn("size-3 rounded-[3px] border", STATUSES[status].box, "ring-0")}
						style={STATUSES[status].style}
					/>
					{STATUSES[status].label}
					<span className="font-mono text-subtle">{counts[status]}</span>
				</span>
			))}
			<span className="flex items-center gap-1.5 text-muted-foreground">
				<span
					aria-hidden="true"
					className="flex h-3 w-5 overflow-hidden rounded-[3px] border border-success bg-success"
				>
					<span className="ml-auto h-full w-1/2 border-l-2 border-white" />
				</span>
				Relève
			</span>
			<span className="flex items-center gap-1.5 text-muted-foreground">
				<span aria-hidden="true" className="size-3 rounded-[3px] border border-success bg-success opacity-45" />
				Autre ligne
			</span>
		</span>
	);
}

/**
 * La frise d'une ligne : en tête les heures, à gauche les voitures — l'une et l'autre restent en place
 * quand on la fait défiler —, et un trait rouge à l'heure qu'il est. La journée du jour s'ouvre sur
 * maintenant.
 */
function Timeline({
	courses,
	routeId,
	lines,
	midnight,
	nowOffset,
	live,
	pxPerMinute,
	onOpen,
}: {
	courses: TimelineCourseDto[];
	routeId: string;
	lines: Map<string, LineDto>;
	/** Le minuit de la journée, en secondes epoch : il place les relèves dans les cases. */
	midnight: number;
	/** Maintenant, en secondes depuis le minuit de la journée. */
	nowOffset: number;
	live: boolean;
	pxPerMinute: number;
	/** Ouvre une course dans sa fenêtre. */
	onOpen: (courseId: number) => void;
}) {
	const rows = useMemo(() => rowsOf(courses), [courses]);
	// L'heure pleine qui précède le premier départ, et celle qui suit la dernière arrivée.
	const start = Math.floor(Math.min(...courses.map((course) => course.departure)) / 3600) * 3600;
	const end = Math.ceil(Math.max(...courses.map((course) => course.arrival)) / 3600) * 3600;
	const x = (seconds: number) => ((seconds - start) / 60) * pxPerMinute;
	const width = x(end);
	const hours = Array.from({ length: (end - start) / 3600 }, (_, index) => start + index * 3600);
	const showsNow = live && nowOffset >= start && nowOffset <= end;

	// À l'ouverture, et à chaque changement d'échelle, maintenant se place au premier tiers.
	const scroller = useRef<HTMLDivElement>(null);
	const nowX = showsNow ? x(nowOffset) : null;
	// biome-ignore lint/correctness/useExhaustiveDependencies: l'heure avance à chaque relecture, seule l'échelle replace la vue.
	useEffect(() => {
		const element = scroller.current;
		if (element === null || nowX === null) return;
		element.scrollLeft = Math.max(0, nowX - (element.clientWidth - LABEL_WIDTH) / 3);
	}, [pxPerMinute]);

	return (
		<div ref={scroller} className="relative max-h-[calc(100vh-15rem)] overflow-auto rounded-md border">
			<div className="relative" style={{ width: LABEL_WIDTH + width }}>
				<div className="sticky top-0 z-20 flex h-8 border-b bg-card">
					<div
						className="sticky left-0 z-30 flex shrink-0 items-center border-r bg-card px-3 text-xs font-semibold tracking-wider text-subtle uppercase"
						style={{ width: LABEL_WIDTH }}
					>
						Voiture
					</div>
					<div className="relative" style={{ width }}>
						{hours.map((hour) => (
							<span
								key={hour}
								className="absolute top-0 flex h-full items-center border-l pl-1 font-mono text-[11px] text-muted-foreground"
								style={{ left: x(hour) }}
							>
								{formatSeconds(hour)}
							</span>
						))}
					</div>
				</div>

				{rows.map((row) => (
					<div
						key={row.key}
						className="flex border-b last:border-b-0"
						style={{ height: row.lanes.length * LANE_HEIGHT }}
					>
						<div
							className="sticky left-0 z-10 flex shrink-0 flex-col justify-center border-r bg-card px-3"
							style={{ width: LABEL_WIDTH }}
						>
							<span className="truncate font-mono text-[13px] font-semibold">{row.label}</span>
							{row.group === null ? null : (
								<span className="truncate font-mono text-[11px] text-muted-foreground">{row.group}</span>
							)}
						</div>
						<div
							className="relative"
							style={{
								width,
								// Un trait à chaque heure pleine : `start` en est une.
								backgroundImage: `repeating-linear-gradient(to right, var(--divider) 0 1px, transparent 1px ${60 * pxPerMinute}px)`,
							}}
						>
							{row.lanes.flatMap((lane, index) =>
								lane.map((course) => (
									<CourseBox
										key={course.courseId}
										course={course}
										line={lines.get(course.routeId)}
										midnight={midnight}
										foreign={course.routeId !== routeId}
										left={x(course.departure)}
										width={Math.max(4, x(course.arrival) - x(course.departure) - 2)}
										top={index * LANE_HEIGHT + (LANE_HEIGHT - BOX_HEIGHT) / 2}
										onOpen={() => onOpen(course.courseId)}
									/>
								)),
							)}
						</div>
					</div>
				))}

				{nowX === null ? null : (
					<div
						aria-hidden="true"
						className="pointer-events-none absolute top-0 bottom-0 z-[5] w-0.5 bg-destructive"
						style={{ left: LABEL_WIDTH + nowX }}
					/>
				)}
			</div>
		</div>
	);
}

/**
 * Une course sur la frise : son véhicule, à défaut son heure de départ. Le survol en dit l'essentiel, un
 * clic ouvre sa fenêtre.
 */
function CourseBox({
	course,
	line,
	midnight,
	foreign,
	left,
	width,
	top,
	onOpen,
}: {
	course: TimelineCourseDto;
	line: LineDto | undefined;
	midnight: number;
	/** Une course de la voiture sur une autre ligne : elle s'efface, sans disparaître. */
	foreign: boolean;
	left: number;
	width: number;
	top: number;
	onOpen: () => void;
}) {
	const status = STATUSES[course.status];
	const label = foreign ? (line?.line ?? "?") : (course.vehicle ?? formatGtfsTime(course.departure));
	const riders = ridersOf(course);
	const legs = foreign || riders.length < 2 ? null : legsOf(course, riders, midnight);
	return (
		// L'infobulle ne retient pas la souris : elle se ferme dès qu'on quitte la case, et laisse passer le
		// survol aux cases qu'elle recouvre — on balaie la frise sans qu'elle s'interpose.
		<Tooltip disableHoverableContent>
			<TooltipTrigger asChild>
				<button
					type="button"
					onClick={onOpen}
					aria-label={`${formatGtfsTime(course.departure)} ${course.origin} → ${course.destination}, ${status.label.toLowerCase()}${riders.length > 1 ? `, relève ${riders.map((rider) => rider.vehicleId).join(" puis ")}` : course.vehicle ? `, véhicule ${course.vehicle}` : ""}`}
					className={cn(
						"absolute flex cursor-pointer items-center justify-center overflow-hidden rounded-[4px] border px-1 font-mono text-[11px] font-semibold whitespace-nowrap",
						"outline-none hover:z-[6] hover:brightness-95 focus-visible:z-[6] focus-visible:ring-3 focus-visible:ring-ring/50",
						status.box,
						foreign && "opacity-45",
					)}
					style={{ left, width, top, height: BOX_HEIGHT, ...status.style }}
				>
					{legs === null
						? width >= LABELLED_WIDTH
							? label
							: null
						: legs.map((leg, index) => (
								<span
									key={leg.vehicleId}
									className={cn(
										"absolute inset-y-0 flex items-center justify-center overflow-hidden",
										index > 0 && "border-l-2 border-white",
									)}
									style={{ left: `${leg.from * 100}%`, width: `${(leg.to - leg.from) * 100}%` }}
								>
									{(leg.to - leg.from) * width >= LABELLED_WIDTH ? leg.vehicleId : null}
								</span>
							))}
				</button>
			</TooltipTrigger>
			<TooltipContent side="top" className="pointer-events-none max-w-sm flex-col items-start gap-1 py-2 text-left">
				<CourseSummary course={course} />
			</TooltipContent>
		</Tooltip>
	);
}

/** L'essentiel d'une course, tel que le survol le montre : le trajet, son statut, son véhicule. */
function CourseSummary({ course }: { course: TimelineCourseDto }) {
	return (
		<>
			<span className="font-semibold">
				{course.origin} <span className="font-mono">{formatGtfsTime(course.departure)}</span> →{" "}
				<span className="font-mono">{formatGtfsTime(course.arrival)}</span> {course.destination}
			</span>
			<span>Statut : {STATUSES[course.status].label}</span>
			<span>
				Voiture : <span className="font-mono">{voitureLabel(course.block)}</span>
			</span>
			<span>
				Véhicule : <span className="font-mono">{vehicleSummary(course)}</span>
			</span>
		</>
	);
}

/**
 * Les lignes de la frise : une par voiture, dans l'ordre de leur numéro. Une voiture dont deux courses
 * se chevauchent — le GTFS le permet — les étage. Les courses sans voiture n'y sont pas.
 *
 * Une voiture se désigne par son numéro (« 08 ») ; le groupe de lignes de son habillage (« T7 ») ne
 * s'affiche que lorsqu'une autre voiture de la frise porte le même numéro — sur T3, les voitures de T3,
 * de T4 et de T7 se croisent.
 */
function rowsOf(courses: TimelineCourseDto[]): Row[] {
	const blocks = new Map<string, { group: string; number: string; courses: TimelineCourseDto[] }>();
	for (const course of courses) {
		if (course.block === null) continue;
		const key = `${course.block.group}:${course.block.number}`;
		const entry = blocks.get(key) ?? { ...course.block, courses: [] };
		entry.courses.push(course);
		blocks.set(key, entry);
	}

	const numbers = new Map<string, number>();
	for (const { number } of blocks.values()) numbers.set(number, (numbers.get(number) ?? 0) + 1);
	const compare = (a: string, b: string) => a.localeCompare(b, "fr", { numeric: true });
	return [...blocks]
		.sort(([, a], [, b]) => compare(a.number, b.number) || compare(a.group, b.group))
		.map(([key, { group, number, courses: list }]) => ({
			key,
			label: number,
			group: (numbers.get(number) ?? 0) > 1 ? group : null,
			lanes: pack(list),
		}));
}

/** Une ligne dans le sélecteur : son cartouche, son numéro et son nom long. */
function LineOption({ line }: { line: TimelineLineDto }) {
	return (
		<span className="flex min-w-0 items-center gap-2">
			<LineBadge line={line} />
			<span className="truncate">{lineLabel(line)}</span>
		</span>
	);
}

/**
 * Les tronçons d'une course relayée, en fractions de sa case : chaque véhicule depuis l'instant où il l'a
 * prise, rapporté à son horaire théorique. Une course en retard décale la relève d'autant ; elle se
 * borne donc à la case, sans qu'aucun tronçon ne disparaisse.
 */
function legsOf(
	course: TimelineCourseDto,
	riders: CourseVehicleDto[],
	midnight: number,
): { vehicleId: string; from: number; to: number }[] {
	const departsAt = midnight + course.departure;
	const duration = Math.max(1, course.arrival - course.departure);
	const minimum = 0.1;
	const starts: number[] = [];
	for (const [index, rider] of riders.entries()) {
		const fraction = index === 0 ? 0 : (Math.max(rider.firstSeenAt, departsAt) - departsAt) / duration;
		const floor = index === 0 ? 0 : (starts[index - 1] ?? 0) + minimum;
		const ceiling = 1 - minimum * (riders.length - index);
		starts.push(index === 0 ? 0 : Math.min(Math.max(fraction, floor), ceiling));
	}
	return riders.map((rider, index) => ({
		vehicleId: rider.vehicleId,
		from: starts[index] ?? 0,
		to: starts[index + 1] ?? 1,
	}));
}

/** Range les courses, par départ, sur le moins de voies possible sans qu'aucune n'en chevauche une autre. */
function pack(courses: TimelineCourseDto[]): TimelineCourseDto[][] {
	const lanes: TimelineCourseDto[][] = [];
	for (const course of [...courses].sort((a, b) => a.departure - b.departure)) {
		const lane = lanes.find((candidate) => (candidate.at(-1)?.arrival ?? 0) <= course.departure);
		if (lane === undefined) lanes.push([course]);
		else lane.push(course);
	}
	return lanes;
}

/** « 2026-11-29 » se lit « 29/11/2026 ». */
function formatIsoDate(date: string): string {
	const [year, month, day] = date.split("-");
	return `${day}/${month}/${year}`;
}
