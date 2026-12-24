//! Decides which processes a filtered desktop capture follows.
//!
//! Applications restart, update and change their process layout while a stream is live, so the
//! saved filter is matched against a fresh process table on every pass instead of once at startup.

use crate::process_manager::classify_subprocess;
use std::collections::{HashMap, HashSet};

const SELF_APP: &str = "p2sharer";
/// Rules that name the part of a multi-process app which plays sound.
const AUDIO_ROLES: [&str; 2] = ["voice_audio", "chat_media"];
/// Roles that only exist while an app is split into Chromium-style processes.
const SPLIT_ROLES: [&str; 4] = ["voice_audio", "chat_media", "gpu", "utility"];

/// What the capture thread should record right now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum CaptureRoute {
    Everything,
    /// All audio except one process tree.
    Except(u32),
    /// Only these process trees; empty means silence until one appears.
    Only(Vec<u32>),
}

/// Executable identity shared with `audioProcessKey` in `audio_filter_presets.ts`.
fn app_key(name: &str) -> String {
    let lower = name.trim().to_lowercase();
    let key = lower.strip_suffix(".exe").unwrap_or(&lower);
    match key {
        "discordptb" | "discordcanary" | "discorddevelopment" => "discord".to_string(),
        other => other.to_string(),
    }
}

#[derive(Debug, Clone, Default)]
struct ProcessNode {
    parent: Option<u32>,
    app: String,
    exe: Option<String>,
    role: Option<String>,
}

#[derive(Debug, Default)]
pub(crate) struct ProcessTable {
    nodes: HashMap<u32, ProcessNode>,
}

impl ProcessTable {
    /// Refreshes only what routing needs; CPU, memory and disk are never queried.
    pub(crate) fn refresh(sys: &mut sysinfo::System) -> Self {
        sys.refresh_processes_specifics(
            sysinfo::ProcessesToUpdate::All,
            true,
            sysinfo::ProcessRefreshKind::new()
                .with_cmd(sysinfo::UpdateKind::OnlyIfNotSet)
                .with_exe(sysinfo::UpdateKind::OnlyIfNotSet),
        );
        let nodes = sys
            .processes()
            .iter()
            .map(|(pid, process)| {
                let is_root = process
                    .parent()
                    .and_then(|parent| sys.process(parent))
                    .map_or(true, |parent| parent.name() != process.name());
                let args: Vec<String> = process
                    .cmd()
                    .iter()
                    .map(|arg| arg.to_string_lossy().to_string())
                    .collect();
                let node = ProcessNode {
                    parent: process.parent().map(|parent| parent.as_u32()),
                    app: app_key(&process.name().to_string_lossy()),
                    exe: process
                        .exe()
                        .map(|path| path.to_string_lossy().to_lowercase())
                        .filter(|path| !path.is_empty()),
                    role: classify_subprocess(&args, is_root, None).1,
                };
                (pid.as_u32(), node)
            })
            .collect();
        Self { nodes }
    }

    /// The process followed by its parents. Parent PIDs can be stale or reused, so a snapshot
    /// is not necessarily a tree and the walk never revisits a process.
    fn ancestry(&self, start: u32) -> impl Iterator<Item = u32> + '_ {
        let mut next = Some(start);
        let mut visited = HashSet::new();
        std::iter::from_fn(move || {
            let current = next?;
            if !visited.insert(current) {
                next = None;
                return None;
            }
            next = self.nodes.get(&current).and_then(|node| node.parent);
            Some(current)
        })
    }

    /// Whether a child is part of its parent's application rather than something it launched,
    /// such as a browser opened from a chat link.
    fn is_same_app(&self, child: u32, parent: u32) -> bool {
        let (Some(child), Some(parent)) = (self.nodes.get(&child), self.nodes.get(&parent)) else {
            return false;
        };
        if child.app == parent.app || child.app == "msedgewebview2" {
            return true;
        }
        match (&child.exe, &parent.exe) {
            (Some(child), Some(parent)) => parent
                .rfind('\\')
                .is_some_and(|end| child.starts_with(&parent[..=end])),
            // Without a path, honoring the filter is safer than sharing a muted app.
            _ => true,
        }
    }

    /// Whether a process is selected or is a helper of a selected application.
    fn belongs_to(&self, pid: u32, selected: &HashSet<u32>) -> bool {
        let mut child = None;
        for current in self.ancestry(pid) {
            if child.is_some_and(|child| !self.is_same_app(child, current)) {
                return false;
            }
            if selected.contains(&current) {
                return true;
            }
            child = Some(current);
        }
        false
    }

    /// Selected processes that are not below another selected one, in a stable order.
    fn top_level(&self, selected: &HashSet<u32>) -> Vec<u32> {
        let mut roots: Vec<u32> = selected
            .iter()
            .copied()
            .filter(|&pid| {
                !self
                    .ancestry(pid)
                    .skip(1)
                    .any(|parent| selected.contains(&parent))
            })
            .collect();
        roots.sort_unstable();
        roots
    }

    fn select(&self, targets: &AudioTargets, whole_app_fallback: bool) -> HashSet<u32> {
        let mut selected: HashSet<u32> = self
            .nodes
            .iter()
            .filter(|(_, node)| targets.names.contains(&node.app))
            .map(|(&pid, _)| pid)
            .collect();
        // Windows reuses PIDs, so a saved one only counts while its app is still in the filter.
        selected.extend(targets.pids.iter().copied().filter(|pid| {
            self.nodes
                .get(pid)
                .is_some_and(|node| targets.allows_pid_of(&node.app))
        }));
        for (app, rule) in &targets.sub_keys {
            let members: Vec<(u32, Option<&str>)> = self
                .nodes
                .iter()
                .filter(|(_, node)| node.app == *app)
                .map(|(&pid, node)| (pid, node.role.as_deref()))
                .collect();
            if let Some(pid) = rule
                .strip_prefix("pid:")
                .and_then(|pid| pid.parse::<u32>().ok())
            {
                selected.extend(
                    members
                        .iter()
                        .map(|member| member.0)
                        .filter(|&member| member == pid),
                );
                continue;
            }
            // An update can move an app from many processes to one. Its voice then plays from the
            // only process left, so a rule for that part has to cover the whole app.
            let is_split = members
                .iter()
                .any(|(_, role)| role.is_some_and(|role| SPLIT_ROLES.contains(&role)));
            let covers_app =
                whole_app_fallback && !is_split && AUDIO_ROLES.contains(&rule.as_str());
            selected.extend(
                members
                    .iter()
                    .filter(|(_, role)| covers_app || *role == Some(rule.as_str()))
                    .map(|member| member.0),
            );
        }
        selected
    }
}

/// The saved filter: whole apps, parts of apps, and the PIDs they had when it was saved.
#[derive(Debug, Default)]
pub(crate) struct AudioTargets {
    names: HashSet<String>,
    pids: Vec<u32>,
    sub_keys: Vec<(String, String)>,
}

impl AudioTargets {
    pub(crate) fn new(names: &[String], pids: &[u32], sub_keys: &[String]) -> Self {
        Self {
            names: names
                .iter()
                .map(|name| app_key(name))
                .filter(|name| !name.is_empty())
                .collect(),
            pids: pids.iter().copied().filter(|&pid| pid > 4).collect(),
            sub_keys: sub_keys
                .iter()
                .filter_map(|key| key.split_once(':'))
                .map(|(app, rule)| (app_key(app), rule.trim().to_string()))
                .collect(),
        }
    }

    fn is_empty(&self) -> bool {
        self.names.is_empty() && self.pids.is_empty() && self.sub_keys.is_empty()
    }

    fn allows_pid_of(&self, app: &str) -> bool {
        (self.names.is_empty() && self.sub_keys.is_empty())
            || self.names.contains(app)
            || self.sub_keys.iter().any(|(target, _)| target == app)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FilterMode {
    Full,
    Exclude,
    Include,
}

/// Turns the saved filter and the current processes into a capture route.
#[derive(Debug)]
pub(crate) struct AudioRouter {
    mode: FilterMode,
    targets: AudioTargets,
    self_pid: u32,
    /// Trees already being captured; an app that pauses keeps its source while it runs.
    tracked: Vec<u32>,
}

impl AudioRouter {
    pub(crate) fn new(mode: &str, targets: AudioTargets, self_pid: u32) -> Self {
        let mode = match mode {
            "full" => FilterMode::Full,
            "include" => FilterMode::Include,
            _ => FilterMode::Exclude,
        };
        Self {
            mode,
            targets,
            self_pid,
            tracked: Vec::new(),
        }
    }

    /// A route that does not depend on running processes, sparing the process scan.
    pub(crate) fn fixed_route(&self) -> Option<CaptureRoute> {
        match self.mode {
            FilterMode::Full => Some(CaptureRoute::Everything),
            _ if !self.targets.is_empty() => None,
            FilterMode::Exclude => Some(CaptureRoute::Everything),
            FilterMode::Include => Some(CaptureRoute::Only(Vec::new())),
        }
    }

    pub(crate) fn resolve(&mut self, table: &ProcessTable, playing: &[u32]) -> CaptureRoute {
        if let Some(route) = self.fixed_route() {
            return route;
        }
        if self.mode == FilterMode::Include {
            return CaptureRoute::Only(table.top_level(&table.select(&self.targets, false)));
        }
        let excluded = self.excluded(table);
        if excluded.is_empty() {
            self.tracked.clear();
            return CaptureRoute::Everything;
        }

        let mut candidates: Vec<u32> = self
            .tracked
            .iter()
            .chain(playing)
            .copied()
            .filter(|&pid| table.nodes.contains_key(&pid) && !table.belongs_to(pid, &excluded))
            .collect();

        let roots = table.top_level(&excluded);
        if let [root] = roots[..] {
            // Windows excludes whole trees. That is exact unless the muted app launched another
            // one that is playing, which must stay audible.
            let mutes_other_app = candidates
                .iter()
                .any(|&pid| table.ancestry(pid).any(|parent| parent == root));
            if !mutes_other_app {
                self.tracked.clear();
                return CaptureRoute::Except(root);
            }
        }

        // Capturing a tree that contains a muted process would share it anyway.
        let above_excluded: HashSet<u32> = excluded
            .iter()
            .flat_map(|&pid| table.ancestry(pid).skip(1))
            .collect();
        candidates = candidates
            .into_iter()
            .map(|pid| capture_root(table, pid, &above_excluded))
            .filter(|pid| !above_excluded.contains(pid))
            .collect();
        // Overlapping trees would record the same sound twice.
        self.tracked = table.top_level(&candidates.into_iter().collect());
        CaptureRoute::Only(self.tracked.clone())
    }

    fn excluded(&self, table: &ProcessTable) -> HashSet<u32> {
        let mut excluded = table.select(&self.targets, true);
        let own = HashSet::from([self.self_pid]);
        if self.targets.names.contains(SELF_APP)
            || excluded.iter().any(|&pid| table.belongs_to(pid, &own))
        {
            excluded.insert(self.self_pid);
        }
        excluded
    }
}

/// The highest process of the same app, so audio survives a restarted helper process.
fn capture_root(table: &ProcessTable, pid: u32, above_excluded: &HashSet<u32>) -> u32 {
    let app = table.nodes.get(&pid).map(|node| node.app.as_str());
    table
        .ancestry(pid)
        .skip(1)
        .take_while(|parent| {
            table.nodes.get(parent).map(|node| node.app.as_str()) == app
                && !above_excluded.contains(parent)
        })
        .last()
        .unwrap_or(pid)
}

/// Processes playing sound on a default output. Requires COM on the calling thread.
#[cfg(windows)]
pub(crate) fn playing_session_pids() -> Vec<u32> {
    use windows::core::Interface;
    use windows::Win32::Media::Audio::*;
    use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_ALL};

    let mut pids = Vec::new();
    unsafe {
        let Ok(enumerator) =
            CoCreateInstance::<_, IMMDeviceEnumerator>(&MMDeviceEnumerator, None, CLSCTX_ALL)
        else {
            return pids;
        };
        // The three default roles can point at different devices, such as speakers and a headset.
        for role in [eConsole, eMultimedia, eCommunications] {
            let Ok(sessions) = enumerator
                .GetDefaultAudioEndpoint(eRender, role)
                .and_then(|device| device.Activate::<IAudioSessionManager2>(CLSCTX_ALL, None))
                .and_then(|manager| manager.GetSessionEnumerator())
            else {
                continue;
            };
            for index in 0..sessions.GetCount().unwrap_or(0) {
                let Ok(control) = sessions.GetSession(index) else {
                    continue;
                };
                if control
                    .GetState()
                    .is_ok_and(|state| state != AudioSessionStateActive)
                {
                    continue;
                }
                let pid = control
                    .cast::<IAudioSessionControl2>()
                    .and_then(|control| control.GetProcessId())
                    .unwrap_or(0);
                if pid > 4 && !pids.contains(&pid) {
                    pids.push(pid);
                }
            }
        }
    }
    pids
}

/// Identity of the default output, used to notice when the user switches it.
#[cfg(windows)]
pub(crate) fn default_output_id() -> Option<String> {
    use windows::Win32::Media::Audio::*;
    use windows::Win32::System::Com::{CoCreateInstance, CoTaskMemFree, CLSCTX_ALL};
    unsafe {
        let enumerator: IMMDeviceEnumerator =
            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).ok()?;
        let id = enumerator
            .GetDefaultAudioEndpoint(eRender, eConsole)
            .ok()?
            .GetId()
            .ok()?;
        let text = id.to_string().ok();
        CoTaskMemFree(Some(id.0 as *const _));
        text
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const EXPLORER: u32 = 10;
    const OWN: u32 = 20;
    const OWN_WEBVIEW: u32 = 21;

    fn table(extra: &[(u32, u32, &str, &str, &str)]) -> ProcessTable {
        let base = [
            (
                EXPLORER,
                0,
                "explorer.exe",
                r"c:\windows\explorer.exe",
                "main",
            ),
            (
                OWN,
                EXPLORER,
                "p2sharer.exe",
                r"c:\apps\p2sharer\p2sharer.exe",
                "main",
            ),
            (
                OWN_WEBVIEW,
                OWN,
                "msedgewebview2.exe",
                r"c:\edge\msedgewebview2.exe",
                "main",
            ),
        ];
        let nodes = base
            .iter()
            .chain(extra)
            .map(|&(pid, parent, name, exe, role)| {
                let node = ProcessNode {
                    parent: Some(parent),
                    app: app_key(name),
                    exe: (!exe.is_empty()).then(|| exe.to_string()),
                    role: Some(role.to_string()),
                };
                (pid, node)
            })
            .collect();
        ProcessTable { nodes }
    }

    fn router(mode: &str, names: &[&str], pids: &[u32], sub_keys: &[&str]) -> AudioRouter {
        let owned = |values: &[&str]| values.iter().map(|v| v.to_string()).collect::<Vec<_>>();
        AudioRouter::new(
            mode,
            AudioTargets::new(&owned(names), pids, &owned(sub_keys)),
            OWN,
        )
    }

    const DISCORD: &str = r"c:\discord\app\discord.exe";
    const CHROME: &str = r"c:\chrome\chrome.exe";
    const GAME: (u32, u32, &str, &str, &str) =
        (60, EXPLORER, "game.exe", r"c:\game\game.exe", "main");

    #[test]
    fn a_voice_rule_covers_an_app_that_became_a_single_process() {
        let mut default = router("exclude", &["p2sharer"], &[], &["discord:voice_audio"]);
        let split = [
            (30, EXPLORER, "Discord.exe", DISCORD, "main"),
            (31, 30, "Discord.exe", DISCORD, "voice_audio"),
            (32, 30, "Discord.exe", DISCORD, "chat_media"),
            GAME,
        ];
        assert_eq!(
            default.resolve(&table(&split), &[31, 32, 60]),
            CaptureRoute::Only(vec![32, 60]),
            "only the voice part of a split app is muted"
        );
        let single = [(40, EXPLORER, "Discord.exe", DISCORD, "main"), GAME];
        assert_eq!(
            default.resolve(&table(&single), &[40, 60]),
            CaptureRoute::Only(vec![60])
        );
        let canary = [(41, EXPLORER, "DiscordCanary.exe", DISCORD, "main"), GAME];
        assert_eq!(
            default.resolve(&table(&canary), &[41, 60]),
            CaptureRoute::Only(vec![60])
        );
    }

    #[test]
    fn a_muted_app_is_filtered_when_it_opens_or_restarts_during_the_stream() {
        let mut router = router("exclude", &["p2sharer", "discord"], &[30], &[]);
        assert_eq!(
            router.resolve(&table(&[GAME]), &[60]),
            CaptureRoute::Except(OWN)
        );
        let opened = [(77, EXPLORER, "Discord.exe", DISCORD, "main"), GAME];
        assert_eq!(
            router.resolve(&table(&opened), &[77, 60]),
            CaptureRoute::Only(vec![60])
        );
        assert_eq!(
            router.resolve(&table(&opened), &[]),
            CaptureRoute::Only(vec![60]),
            "a paused app keeps its source"
        );
        assert_eq!(
            router.resolve(&table(&[GAME]), &[60]),
            CaptureRoute::Except(OWN)
        );
    }

    #[test]
    fn a_reused_pid_never_mutes_or_shares_an_unrelated_app() {
        let reused = [(30, EXPLORER, "music.exe", r"c:\music\music.exe", "main")];
        let mut muted = router("exclude", &["p2sharer"], &[30], &["discord:voice_audio"]);
        assert_eq!(
            muted.resolve(&table(&reused), &[30]),
            CaptureRoute::Except(OWN)
        );
        let mut shared = router("include", &["game"], &[30], &[]);
        assert_eq!(
            shared.resolve(&table(&reused), &[30]),
            CaptureRoute::Only(vec![])
        );
        let mut browser_session = router("include", &[], &[30], &[]);
        assert_eq!(
            browser_session.resolve(&table(&reused), &[]),
            CaptureRoute::Only(vec![30]),
            "a capture requested by PID alone still works"
        );
    }

    #[test]
    fn apps_launched_by_a_muted_app_stay_audible() {
        let opened_from_discord = [
            (30, EXPLORER, "Discord.exe", DISCORD, "main"),
            (
                33,
                30,
                "discord_media.exe",
                r"c:\discord\app\discord_media.exe",
                "main",
            ),
            (50, 30, "chrome.exe", CHROME, "main"),
            (51, 50, "chrome.exe", CHROME, "chat_media"),
        ];
        let mut router_all = router("exclude", &["p2sharer", "discord"], &[], &[]);
        assert_eq!(
            router_all.resolve(&table(&opened_from_discord), &[33, 51]),
            CaptureRoute::Only(vec![50])
        );
        let opened_from_self = [
            (50, OWN, "chrome.exe", CHROME, "main"),
            (51, 50, "chrome.exe", CHROME, "chat_media"),
        ];
        let mut own_only = router("exclude", &["p2sharer"], &[], &[]);
        assert_eq!(
            own_only.resolve(&table(&opened_from_self), &[OWN_WEBVIEW, 51]),
            CaptureRoute::Only(vec![50])
        );
        assert_eq!(
            own_only.resolve(&table(&opened_from_self), &[]),
            CaptureRoute::Only(vec![50]),
            "the route is stable while that app runs"
        );
    }

    #[test]
    fn a_tree_containing_a_muted_app_is_never_captured_whole() {
        // A room link opens P2Sharer below the browser; Explorer is above every app.
        let mut processes = table(&[
            (50, EXPLORER, "chrome.exe", CHROME, "main"),
            (51, 50, "chrome.exe", CHROME, "chat_media"),
            (30, EXPLORER, "Discord.exe", DISCORD, "main"),
        ]);
        processes.nodes.get_mut(&OWN).unwrap().parent = Some(50);
        let mut router = router("exclude", &["p2sharer", "discord"], &[], &[]);
        assert_eq!(
            router.resolve(&processes, &[EXPLORER, 51]),
            CaptureRoute::Only(vec![51])
        );
    }

    #[test]
    fn muting_explorer_does_not_silence_the_apps_it_launched() {
        let mut router = router("exclude", &["p2sharer", "explorer"], &[], &[]);
        assert_eq!(
            router.resolve(&table(&[GAME]), &[EXPLORER, 60]),
            CaptureRoute::Only(vec![60])
        );
    }

    #[test]
    fn include_and_unfiltered_modes_resolve_without_guessing() {
        let split = [
            (30, EXPLORER, "Discord.exe", DISCORD, "main"),
            (31, 30, "Discord.exe", DISCORD, "voice_audio"),
            GAME,
        ];
        let mut apps = router("include", &["discord", "game"], &[], &[]);
        assert_eq!(
            apps.resolve(&table(&split), &[]),
            CaptureRoute::Only(vec![30, 60])
        );
        // Sharing one part of an app must not widen to all of it.
        let mut part = router("include", &[], &[], &["discord:chat_media"]);
        let single = [(30, EXPLORER, "Discord.exe", DISCORD, "main")];
        assert_eq!(
            part.resolve(&table(&single), &[30]),
            CaptureRoute::Only(vec![])
        );
        assert_eq!(
            router("full", &["discord"], &[], &[]).fixed_route(),
            Some(CaptureRoute::Everything)
        );
        assert_eq!(
            router("include", &[], &[], &[]).fixed_route(),
            Some(CaptureRoute::Only(vec![]))
        );
        assert_eq!(
            router("exclude", &["p2sharer"], &[], &[]).fixed_route(),
            None
        );
    }

    #[test]
    fn ancestry_terminates_for_cycles_and_keeps_deep_trees() {
        let mut processes = table(&[]);
        for pid in 1000..1257 {
            let parent = (pid > 1000).then_some(pid - 1);
            processes.nodes.insert(
                pid,
                ProcessNode {
                    parent,
                    ..Default::default()
                },
            );
        }
        assert_eq!(processes.ancestry(1256).count(), 257);
        processes.nodes.get_mut(&1000).unwrap().parent = Some(1256);
        assert_eq!(processes.ancestry(1256).count(), 257);
        assert_eq!(processes.ancestry(999_999).count(), 1);
    }

    #[test]
    fn a_live_snapshot_contains_this_process() {
        let processes = ProcessTable::refresh(&mut sysinfo::System::new());
        let node = processes
            .nodes
            .get(&std::process::id())
            .expect("own process");
        assert!(!node.app.is_empty());
    }
}
