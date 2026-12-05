import type { ModificationSummaryDto } from "@dto";
import { cn } from "cn";
import { LinkIcon } from "lucide-react";
import { useMemo, useState } from "react";

import { LineBadge } from "@/components/line-badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { modificationId, plural } from "@/lib/format";
import { matchesSearch, modificationHaystack } from "@/lib/modification-search";
import { useLabels } from "@/lib/queries";

/**
 * Associer des modifications à l'alerte : une recherche parmi celles qui ne le sont pas encore, celles
 * des lignes que l'alerte cite en premier. On en coche plusieurs, puis on les associe d'un coup.
 */
export function ModificationPicker({
	modifications,
	lines,
	onPick,
}: {
	modifications: ModificationSummaryDto[];
	lines: Set<string>;
	onPick: (uids: number[]) => void;
}) {
	const [open, setOpen] = useState(false);
	const [selected, setSelected] = useState<Set<number>>(new Set());
	const [query, setQuery] = useState("");
	const labelList = useLabels();
	// Le filtre de cmdk est flou mais sensible aux accents et à l'ordre des mots : « hotel » ne trouvait
	// pas « Hôtel », ni « travaux t1 » « T1 … Travaux ». On cherche comme dans le tableau Modifications.
	const haystacks = useMemo(() => {
		const labels = new Map((labelList.data ?? []).map((entry) => [entry.labelId, entry]));
		return new Map(modifications.map((entry) => [entry.uid, modificationHaystack(entry, labels)]));
	}, [modifications, labelList.data]);
	// Déjà dans l'ordre du serveur : par ligne, puis par titre, puis par direction.
	const found = modifications.filter((entry) => matchesSearch(haystacks.get(entry.uid) ?? "", query));
	const cited = found.filter((entry) => lines.has(entry.routeId));
	const others = found.filter((entry) => !lines.has(entry.routeId));

	const toggle = (uid: number) =>
		setSelected((current) => {
			const next = new Set(current);
			if (!next.delete(uid)) next.add(uid);
			return next;
		});

	const item = (entry: ModificationSummaryDto) => {
		const checked = selected.has(entry.uid);
		return (
			<CommandItem
				key={entry.uid}
				value={String(entry.uid)}
				onSelect={() => toggle(entry.uid)}
				aria-checked={checked}
				className="gap-2.5"
			>
				<Checkbox checked={checked} tabIndex={-1} aria-hidden className="pointer-events-none" />
				<span className="font-mono text-[13px] font-semibold">{modificationId(entry.uid).replace(/^MOD-/, "")}</span>
				<LineBadge line={entry.line} />
				<span className="flex min-w-0 flex-1 flex-col">
					<span className="truncate">→ {entry.headsigns.join(" / ")}</span>
					<span className={cn("truncate text-xs text-muted-foreground", !entry.description && "italic")}>
						{entry.description || "Sans description"}
					</span>
				</span>
			</CommandItem>
		);
	};

	return (
		<Popover
			open={open}
			onOpenChange={(next) => {
				setOpen(next);
				if (!next) {
					setSelected(new Set());
					setQuery("");
				}
			}}
		>
			<PopoverTrigger asChild>
				<Button variant="outline" aria-expanded={open}>
					<LinkIcon data-icon="inline-start" />
					Associer des modifications
				</Button>
			</PopoverTrigger>
			<PopoverContent align="end" className="w-[500px] p-0">
				<Command shouldFilter={false}>
					<CommandInput placeholder="Identifiant, ligne, direction, arrêt…" value={query} onValueChange={setQuery} />
					<CommandList>
						<CommandEmpty>Aucune modification ne correspond.</CommandEmpty>
						{cited.length > 0 ? <CommandGroup heading="Lignes de l'alerte">{cited.map(item)}</CommandGroup> : null}
						{others.length > 0 ? <CommandGroup heading="Autres lignes">{others.map(item)}</CommandGroup> : null}
					</CommandList>
				</Command>
				<div className="flex items-center justify-between gap-2 border-t border-divider p-2">
					<span className="px-1 text-[13px] text-muted-foreground">
						{selected.size === 0 ? "Aucune sélection" : plural(selected.size, "sélectionnée")}
					</span>
					<Button
						size="sm"
						disabled={selected.size === 0}
						onClick={() => {
							// Dans l'ordre de la liste plutôt que dans celui des clics.
							// Toute la sélection, même ce que la recherche en cours masque, dans l'ordre du serveur.
							onPick(modifications.map((entry) => entry.uid).filter((uid) => selected.has(uid)));
							setOpen(false);
							setSelected(new Set());
							setQuery("");
						}}
					>
						Associer
					</Button>
				</div>
			</PopoverContent>
		</Popover>
	);
}
