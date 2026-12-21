//! Realtime data of the lines tracked by Pysae, translated to the ids of TCL so as to blend into the feed.

mod matching;
mod resolver;
mod translate;

use std::{
    collections::BTreeSet,
    io::Cursor,
    sync::{Arc, Mutex},
    time::Duration,
};

use anyhow::{Result, bail};
use prost::Message;
use reqwest::{
    Client, RequestBuilder, Response, StatusCode,
    header::{ETAG, HeaderValue, IF_NONE_MATCH},
};

use self::resolver::{GtfsPair, TripResolver};
use crate::{gtfs::Gtfs, gtfs_rt::FeedMessage, now, realtime::Realtime};

const API_URL: &str = "https://pysae.com/api/v2/groups";
const TIMEOUT: Duration = Duration::from_secs(20);

pub struct Group {
    name: &'static str,
    /// Operator running the vehicles, whoever holds the contract.
    operator: &'static str,
    /// (name of a line in Pysae, in TCL), when the "JD" prefix is not enough to find it.
    line_aliases: &'static [(&'static str, &'static str)],
}

/// Groups of the lines that Cars Faure runs as a subcontractor: 130, 139, 212, 213, N181 and school lines. SIRI Lite
/// knows them, but without any realtime schedule nor position: Pysae, the tool of the subcontractor, tracks their
/// vehicles.
static GROUPS: [Group; 2] = [
    Group { name: "transports-faure-28bi", operator: "CARS_FAURE", line_aliases: &[] },
    Group { name: "cars-faure-tcl", operator: "CARS_FAURE", line_aliases: &[("N81", "N181"), ("750", "JD950")] },
];

impl Group {
    /// Names that a line of Pysae may bear in TCL. School lines sometimes lack their prefix: "767" for "JD767".
    fn tcl_line_names(&self, pysae_name: &str) -> Vec<String> {
        match self.line_aliases.iter().find(|(name, _)| *name == pysae_name) {
            Some((_, alias)) => vec![(*alias).to_owned()],
            None => vec![pysae_name.to_owned(), format!("JD{pysae_name}")],
        }
    }
}

pub struct Pysae {
    client: Client,
    groups: [GroupState; 2],
}

struct GroupState {
    group: &'static Group,
    resource: Mutex<Option<Resource>>,
    tracking: Mutex<Tracking>,
}

/// The GTFS that the realtime data of the group refers to.
struct Resource {
    gtfs: Arc<Gtfs>,
    etag: Option<HeaderValue>,
}

#[derive(Default)]
struct Tracking {
    resolver: Option<TripResolver>,
    realtime: Realtime,
}

impl Pysae {
    pub fn new(client: Client) -> Self {
        let groups =
            GROUPS.each_ref().map(|group| GroupState { group, resource: Mutex::default(), tracking: Mutex::default() });
        Self { client, groups }
    }

    /// Refreshes the GTFS of each group; a failing one keeps the previous.
    pub async fn refresh_gtfs(&self) {
        let [first, second] = &self.groups;
        let results = tokio::join!(first.refresh_gtfs(&self.client), second.refresh_gtfs(&self.client));
        self.report("GTFS", results.into());
    }

    /// Refreshes the realtime data of each group; a failing one keeps the previous, which expires as usual.
    pub async fn refresh_realtime(&self, tcl: &Arc<Gtfs>) {
        let [first, second] = &self.groups;
        let results =
            tokio::join!(first.refresh_realtime(&self.client, tcl), second.refresh_realtime(&self.client, tcl));
        self.report("realtime", results.into());
    }

    fn report(&self, subject: &str, results: [Result<()>; 2]) {
        for (state, result) in self.groups.iter().zip(results) {
            if let Err(error) = result {
                let name = state.group.name;
                eprintln!("✘ Unable to update Pysae {name} {subject}, keeping the previous one: {error:#}");
            }
        }
    }

    /// Names that the tracked lines may bear in TCL.
    pub fn tcl_line_names(&self) -> BTreeSet<String> {
        let names = |state: &GroupState| {
            let gtfs = state.gtfs();
            let routes = gtfs.iter().flat_map(|gtfs| gtfs.routes.values());
            routes.flat_map(|route| state.group.tcl_line_names(&route.name)).collect::<Vec<_>>()
        };
        self.groups.iter().flat_map(names).collect()
    }

    /// Current state of all groups. The most recent wins when two groups hold the same trip or vehicle.
    pub fn snapshot(&self) -> Realtime {
        let mut merged = Realtime::default();
        for state in &self.groups {
            let mut tracking = state.tracking.lock().unwrap();
            tracking.realtime.drop_expired(now());
            merged.merge_latest(&tracking.realtime);
        }
        merged
    }
}

impl GroupState {
    fn gtfs(&self) -> Option<Arc<Gtfs>> {
        self.resource.lock().unwrap().as_ref().map(|resource| resource.gtfs.clone())
    }

    /// Pysae does not answer HEAD requests, but honors `If-None-Match`.
    async fn refresh_gtfs(&self, client: &Client) -> Result<()> {
        let etag = self.resource.lock().unwrap().as_ref().and_then(|resource| resource.etag.clone());
        let mut request = self.request(client, "gtfs/pub");
        if let Some(etag) = etag {
            request = request.header(IF_NONE_MATCH, etag);
        }

        let response = request.send().await?;
        if response.status() == StatusCode::NOT_MODIFIED {
            return Ok(());
        }
        let response = check(response)?;
        let etag = response.headers().get(ETAG).cloned();
        let archive = response.bytes().await?;
        let gtfs = tokio::task::spawn_blocking(move || Gtfs::from_zip(Cursor::new(archive), |_| true)).await??;

        println!("✓ Pysae {}: loaded {} trips from GTFS.", self.group.name, gtfs.trips.len());
        *self.resource.lock().unwrap() = Some(Resource { gtfs: Arc::new(gtfs), etag });
        Ok(())
    }

    async fn refresh_realtime(&self, client: &Client, tcl: &Arc<Gtfs>) -> Result<()> {
        let Some(pysae) = self.gtfs() else {
            return Ok(());
        };
        let response = check(self.request(client, "gtfs-rt").send().await?)?;
        let feed = FeedMessage::decode(response.bytes().await?)?;

        let mut tracking = self.tracking.lock().unwrap();
        let Tracking { resolver, realtime } = &mut *tracking;
        // Resolved trips only hold for these two GTFS
        if !resolver.as_ref().is_some_and(|resolver| resolver.pair.is(&pysae, tcl)) {
            *resolver = Some(TripResolver::new(self.group, GtfsPair { pysae, tcl: tcl.clone() }));
        }
        if let Some(resolver) = resolver {
            *realtime = translate::translate(&feed, resolver, self.group.operator)?;
        }
        realtime.drop_expired(now());

        println!(
            "✓ Pysae {}: {} entities received, {} TCL trips and {} vehicles currently published.",
            self.group.name,
            feed.entity.len(),
            realtime.trip_updates.len(),
            realtime.vehicle_positions.len()
        );
        Ok(())
    }

    fn request(&self, client: &Client, resource: &str) -> RequestBuilder {
        client.get(format!("{API_URL}/{}/{resource}", self.group.name)).timeout(TIMEOUT)
    }
}

fn check(response: Response) -> Result<Response> {
    if !response.status().is_success() {
        bail!("HTTP {}", response.status().as_u16());
    }
    Ok(response)
}
