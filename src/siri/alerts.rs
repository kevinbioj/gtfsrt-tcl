//! Service alerts from the Situation Exchange.

use std::{cmp::Reverse, collections::BTreeSet, sync::LazyLock};

use anyhow::Result;
use indexmap::{IndexMap, IndexSet};
use jiff::Timestamp;
use regex::Regex;

use super::{SiriClient, Situation, ValidityPeriod, parse_ref};
use crate::{
    gtfs::Gtfs,
    gtfs_rt::{Alert, Cause, Effect, EntitySelector, FeedEntity, TimeRange, TranslatedString, Translation},
    realtime::alert_entity_id,
};

/// Length beyond which a title taken from the description gets cut.
const HEADER_MAX_LENGTH: usize = 100;

pub async fn fetch_alerts(client: &SiriClient, gtfs: &Gtfs) -> Result<Vec<FeedEntity>> {
    let alerts = translate(&client.fetch_situations().await?, gtfs);
    println!("✓ Processed {} service alerts.", alerts.len());
    Ok(alerts)
}

/// Translates situations to GTFS-RT alerts:
///
/// - each alert comes as TWO situations (`ACTIV_<n>_1` and `ACTIV_<n>_2`), which share everything but their text: one
///   holds the description, the other a short title. They are grouped by the alert that both cite (`RelatedToRef`),
///   the number of which becomes the one of the alert;
/// - lines are cited by their `route_id`, or else by their commercial name, as school lines are ("JD450"). A line unknown
///   to the GTFS is left out, along with an alert that does not cite any other;
/// - the source tells neither direction, nor cause, nor effect.
fn translate(situations: &[Situation], gtfs: &Gtfs) -> Vec<FeedEntity> {
    let mut groups: IndexMap<&str, Vec<&Situation>> = IndexMap::new();
    for situation in situations {
        groups.entry(alert_number_of(situation)).or_default().push(situation);
    }

    let mut unknown_lines = BTreeSet::new();
    let mut entities = Vec::new();
    for (alert_number, group) in groups {
        let mut route_ids = IndexSet::new();
        for line_ref in group.iter().flat_map(|situation| line_refs_of(situation)) {
            let line_id = parse_ref(line_ref).unwrap_or(line_ref);
            let route_id =
                if gtfs.routes.contains_key(line_id) { Some(line_id) } else { gtfs.routes_named(line_id).next() };
            match route_id {
                Some(route_id) => {
                    route_ids.insert(route_id);
                }
                None => {
                    unknown_lines.insert(line_id);
                }
            }
        }
        if route_ids.is_empty() {
            continue;
        }

        let stop_refs = group.iter().flat_map(|situation| stop_refs_of(situation));
        let stop_ids: IndexSet<_> =
            stop_refs.filter_map(parse_ref).filter(|stop_id| gtfs.stops.contains_key(*stop_id)).collect();

        let routes = route_ids.into_iter().map(|route_id| EntitySelector {
            agency_id: gtfs.routes.get(route_id).and_then(|route| route.agency_id.clone()),
            route_id: Some(route_id.to_owned()),
            stop_id: None,
        });
        let stops = stop_ids
            .into_iter()
            .map(|stop_id| EntitySelector { stop_id: Some(stop_id.to_owned()), ..Default::default() });

        let texts = Texts::of(&group);
        // The only period that the source tells: when the alert is displayed, and for want of better when the disruption
        // takes place
        let period = group.first().and_then(|situation| time_range_of(situation.validity_period.first()?));
        let period = Vec::from_iter(period);

        let alert = Alert {
            active_period: period.clone(),
            communication_period: period.clone(),
            impact_period: period,
            informed_entity: routes.chain(stops).collect(),
            cause: Some(Cause::UnknownCause.into()),
            effect: Some(Effect::UnknownEffect.into()),
            url: texts.url.and_then(translated),
            header_text: translated(texts.header),
            description_text: translated(texts.description),
        };
        entities.push(FeedEntity { id: Some(alert_entity_id(alert_number)), alert: Some(alert), ..Default::default() });
    }

    if !unknown_lines.is_empty() {
        let lines = Vec::from_iter(unknown_lines).join(", ");
        eprintln!("⚠ Service alerts cite lines unknown to the GTFS: {lines}.");
    }
    entities
}

/// Number of an alert: the one it refers to, shared by its two situations ("87462"), or else the number of the situation
/// without its rank.
fn alert_number_of(situation: &Situation) -> &str {
    let related = situation.references.related_to_ref.first().and_then(|related| related.situation_number.as_ref());
    if let Some(number) = related.map(|number| number.value.trim()).filter(|number| !number.is_empty()) {
        return number;
    }
    let number = situation.situation_number.value.as_str();
    match number.rsplit_once('_') {
        Some((number, rank)) if !rank.is_empty() && rank.bytes().all(|byte| byte.is_ascii_digit()) => number,
        _ => number,
    }
}

fn line_refs_of(situation: &Situation) -> impl Iterator<Item = &str> {
    let networks = situation.consequences.consequence.iter().flat_map(|it| &it.affects.networks.affected_network);
    networks.flat_map(|network| &network.affected_line).map(|line| line.line_ref.value.as_str())
}

fn stop_refs_of(situation: &Situation) -> impl Iterator<Item = &str> {
    let stops = situation.consequences.consequence.iter().flat_map(|it| &it.affects.stop_points.affected_stop_point);
    stops.map(|stop| stop.stop_point_ref.value.as_str())
}

fn time_range_of(validity: &ValidityPeriod) -> Option<TimeRange> {
    let seconds = |time: &Option<String>| {
        let time: Timestamp = time.as_ref()?.parse().ok()?;
        u64::try_from(time.as_second()).ok()
    };
    let (start, end) = (seconds(&validity.start_time), seconds(&validity.end_time));
    (start.is_some() || end.is_some()).then_some(TimeRange { start, end })
}

fn translated(text: String) -> Option<TranslatedString> {
    let translation = Translation { text: Some(text), language: Some("fr".to_owned()) };
    translation
        .text
        .as_ref()
        .is_some_and(|text| !text.is_empty())
        .then(|| TranslatedString { translation: vec![translation] })
}

// --- Texts

struct Texts {
    header: String,
    description: String,
    url: Option<String>,
}

impl Texts {
    /// The longest text describes, the shortest one entitles. A single one does both.
    fn of(group: &[&Situation]) -> Self {
        static URL: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r#"https?://(?:www\.)?tcl\.fr/[^\s<>"]*"#).expect("the pattern is valid"));

        let mut texts: Vec<_> =
            group.iter().map(|situation| text_of(situation)).filter(|text| !text.is_empty()).collect();
        texts.sort_by_key(|text| Reverse(text.chars().count()));
        let description = texts.first().map_or("", String::as_str);
        let shortest = texts.last().map_or("", String::as_str);

        let header = if shortest == description { header_of(description) } else { clean_header(shortest).to_owned() };
        let url = URL.find(description).map(|url| url.as_str().trim_end_matches(['.', ',', ';', ':', ')']).to_owned());
        Self { header, description: separate_sentences(description), url }
    }
}

fn text_of(situation: &Situation) -> String {
    let mut texts = situation.description.iter().chain(&situation.summary);
    let is_french = |lang: &str| lang.is_empty() || lang.to_lowercase().starts_with("fr");
    let french = texts.clone().find(|text| text.lang.as_deref().is_none_or(is_french));
    french.or_else(|| texts.next()).map(|text| plain_text(&text.value)).unwrap_or_default()
}

/// Strips the markup that the CMS of TCL sometimes leaves. A tag leaves no space: these are `<span>`s, which split even
/// words ("r</span><span>eprend").
fn plain_text(html: &str) -> String {
    static BREAKS: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)<(?:br|/p|/div|/li)\b[^>]*>").expect("the pattern is valid"));
    static TAGS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)</?[a-z][^>]*>").expect("the pattern is valid"));

    let text = BREAKS.replace_all(html, " ");
    let text = TAGS.replace_all(&text, "").replace("&nbsp;", " ").replace("&amp;", "&");
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Positions of the punctuation marks where a sentence is stuck to the next one, as the source lost its paragraphs: a
/// period, an exclamation or a question mark between a lowercase letter (or a digit) and an uppercase one, or between a
/// lowercase letter and a digit, as in lists of times ("6 novembre.00h45"). Neither acronyms ("Z.I."), nor addresses
/// ("www.tcl.fr"), nor decimal numbers ("1.5") match.
fn glued_sentences(text: &str) -> impl Iterator<Item = usize> {
    let chars = text.char_indices();
    chars.clone().zip(chars.clone().skip(1)).zip(chars.skip(2)).filter_map(
        |(((_, previous), (index, mark)), (_, next))| {
            let after_letter = matches!(previous, 'a'..='z' | 'à'..='ÿ' | ')' | '»');
            let before_letter = matches!(next, 'A'..='Z' | 'À'..='Ý');
            let is_glued = matches!(mark, '.' | '!' | '?')
                && (after_letter && (before_letter || next.is_ascii_digit())
                    || previous.is_ascii_digit() && before_letter);
            is_glued.then_some(index)
        },
    )
}

fn separate_sentences(text: &str) -> String {
    let mut separated = String::with_capacity(text.len());
    let mut start = 0;
    for index in glued_sentences(text) {
        // The mark is a single byte
        separated.push_str(&text[start..=index]);
        separated.push_str("\n\n");
        start = index + 1;
    }
    separated + &text[start..]
}

/// The short titles of the source sometimes end with a separator ("Déviée deux sens - ").
fn clean_header(text: &str) -> &str {
    text.trim_end_matches(|char: char| char.is_whitespace() || matches!(char, '-' | '–' | '—' | ':'))
}

/// For want of a title, the first sentence of the description, cut if needed.
fn header_of(description: &str) -> String {
    let plain = clean_header(description);
    let unglued = &plain[..glued_sentences(plain).next().unwrap_or(plain.len())];
    let end = unglued.match_indices(char::is_whitespace).map(|(index, _)| index);
    let end = end.into_iter().find(|index| unglued[..*index].ends_with(['.', '!', '?']));
    let first = &unglued[..end.unwrap_or(unglued.len())];

    match first.char_indices().nth(HEADER_MAX_LENGTH) {
        None => first.to_owned(),
        Some(_) => {
            let cut: String = first.chars().take(HEADER_MAX_LENGTH - 1).collect();
            format!("{}…", cut.trim_end())
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::gtfs::tests::import;

    #[test]
    fn strips_markup() {
        assert_eq!(
            plain_text("<p>Le service r</span><span>eprend</p><p>&nbsp;A &amp; B<br/>C</p>"),
            "Le service reprend A & B C"
        );
    }

    #[test]
    fn separates_glued_sentences() {
        assert_eq!(
            separate_sentences("Arrêt déplacé.Merci !Le 6 novembre.00h45"),
            "Arrêt déplacé.\n\nMerci !Le 6 novembre.\n\n00h45"
        );
        for text in ["Z.I. Nord", "www.tcl.fr", "1.5 km", "Fin."] {
            assert_eq!(separate_sentences(text), text);
        }
    }

    #[test]
    fn takes_headers_from_descriptions() {
        assert_eq!(header_of("Ligne déviée. Merci."), "Ligne déviée.");
        assert_eq!(header_of("Ligne déviée.Merci."), "Ligne déviée");
        assert_eq!(header_of(&"é".repeat(100)), "é".repeat(100));
        assert_eq!(header_of(&"é".repeat(101)), "é".repeat(99) + "…");
        assert_eq!(clean_header("Déviée deux sens - "), "Déviée deux sens");
    }

    #[test]
    fn groups_situations_and_drops_unknown_lines() {
        let gtfs = import(&[
            ("routes.txt", "route_id,route_short_name,agency_id\nR,JD1,1\n"),
            ("stops.txt", "stop_id,stop_name\nA,a\n"),
            ("trips.txt", "trip_id,route_id\nT,R\n"),
            ("stop_times.txt", "trip_id,stop_id,stop_sequence\nT,A,1\n"),
        ])
        .unwrap();
        let situation = |number: &str, related: &str, line: &str, text: &str| -> Situation {
            serde_json::from_value(json!({
                "SituationNumber": { "value": number },
                "ValidityPeriod": [{ "StartTime": "2026-12-18T03:30:00Z" }],
                "Description": [{ "value": text }],
                "References": { "RelatedToRef": [{ "SituationNumber": { "value": related } }] },
                "Consequences": { "Consequence": [{ "Affects": {
                    "Networks": { "AffectedNetwork": [{ "AffectedLine": [{ "LineRef": { "value": line } }] }] },
                    "StopPoints": { "AffectedStopPoint": [{ "StopPointRef": { "value": "ActIV:StopArea:SP:A:SYTRAL" } }] },
                } }] },
            }))
            .unwrap()
        };
        let line = "ActIV:Line::JD1:SYTRAL";
        let entities = translate(
            &[
                situation("ACTIV_5_1", "9", line, "Infos : https://www.tcl.fr/x."),
                situation("ACTIV_5_2", "9", line, "Titre -"),
                situation("ACTIV_6_1", "", line, "Seul"),
                situation("ACTIV_7_1", "7", "ActIV:Line::NOPE:SYTRAL", "Ignoré"),
            ],
            &gtfs,
        );

        assert_eq!(entities.iter().map(|it| it.id.as_deref().unwrap()).collect::<Vec<_>>(), ["SA:9", "SA:ACTIV_6"]);
        let alert = entities[0].alert.as_ref().unwrap();
        let text = |text: &Option<TranslatedString>| text.as_ref().unwrap().translation[0].text.clone().unwrap();
        assert_eq!(text(&alert.header_text), "Titre");
        assert_eq!(text(&alert.url), "https://www.tcl.fr/x");
        assert_eq!(alert.informed_entity[0].route_id.as_deref(), Some("R"));
        assert_eq!(alert.informed_entity[1].stop_id.as_deref(), Some("A"));
        assert_eq!(alert.active_period.len(), 1);
    }
}
