//! Takes what identifies people, rooms and networks out of a diagnostic report before it leaves the computer.
//!
//! Values are replaced rather than deleted, and the same value always gets the same label inside a report, so
//! a reader can still follow "this address" or "this room" through the logs without learning which one it is.

use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

/// Shorter names would take pieces out of ordinary words.
const MIN_TERM_LENGTH: usize = 3;
/// Services everyone uses. Any other host may be someone's own server or a company's workspace.
const PUBLIC_HOSTS: &[&str] = &[
    "p2sharer.com",
    "www.p2sharer.com",
    "api.p2sharer.com",
    "business.p2sharer.com",
    "localhost",
    "tauri.localhost",
    "ipc.localhost",
];
const PUBLIC_DOMAINS: &[&str] = &[
    "cloudflare.com",
    "damus.io",
    "emqx.io",
    "files.fm",
    "ftorrent.com",
    "github.com",
    "githubusercontent.com",
    "google.com",
    "googleapis.com",
    "hivemq.com",
    "iroh.link",
    "iroh.network",
    "microsoft.com",
    "mosquitto.org",
    "nos.lol",
    "nos.today",
    "openwebtorrent.com",
    "purplerelay.com",
    "shiftr.io",
    "twitch.tv",
    "uid.ovh",
    "webtorrent.dev",
    "youtube-nocookie.com",
    "youtube.com",
];
/// Log messages that name a server without a scheme.
const HOST_PREFIXES: &[&str] = &["MQTT broker ", "stun host: ", "turn host: "];
const SECRET_NAMES: &[&str] = &[
    "password",
    "passwd",
    "secret",
    "token",
    "credential",
    "authorization",
    "apikey",
    "api_key",
];
/// Browser versions in a user agent look like IPv4 addresses.
const VERSION_PREFIXES: &[&str] = &["Chrome/", "Edg/", "Safari/", "AppleWebKit/", "WebView2/"];

pub struct Redactor {
    profile: Option<String>,
    terms: Vec<(Vec<char>, &'static str)>,
    addresses: HashMap<String, usize>,
    hosts: HashMap<String, usize>,
}

impl Redactor {
    pub fn new(
        profile: Option<String>,
        user: Option<String>,
        computer: Option<String>,
        private: &[String],
        organization: &[String],
    ) -> Self {
        let mut terms = Vec::new();
        let mut add = |value: &str, label: &'static str| {
            let term: Vec<char> = value.trim().chars().map(lower).collect();
            if term.len() >= MIN_TERM_LENGTH {
                terms.push((term, label));
            }
        };
        organization.iter().for_each(|term| add(term, "<org>"));
        user.iter().for_each(|term| add(term, "<user>"));
        computer.iter().for_each(|term| add(term, "<pc>"));
        private.iter().for_each(|term| add(term, "<private>"));
        // "Ana Souza" has to go before "Ana" leaves the surname behind.
        terms.sort_by_key(|(term, _)| std::cmp::Reverse(term.len()));
        Self {
            profile: profile.filter(|path| path.chars().count() >= MIN_TERM_LENGTH),
            terms,
            addresses: HashMap::new(),
            hosts: HashMap::new(),
        }
    }

    pub fn from_environment(private: &[String], organization: &[String]) -> Self {
        let read = |name: &str| std::env::var(name).ok();
        Self::new(
            read("USERPROFILE"),
            read("USERNAME"),
            read("COMPUTERNAME"),
            private,
            organization,
        )
    }

    pub fn clean(&mut self, text: &str) -> String {
        let mut text = text.to_owned();
        if let Some(profile) = &self.profile {
            let spellings = [
                profile.clone(),
                profile.replace('\\', "\\\\"),
                profile.replace('\\', "/"),
            ];
            for spelling in spellings {
                let needle: Vec<char> = spelling.chars().map(lower).collect();
                text = replace_terms(&text, &[(needle, "%USERPROFILE%")], false);
            }
        }
        text = hide_account_folders(&text);
        text = hide_joined_names(&text);
        text = hide_emails(&text);
        text = self.scan(&text);
        replace_terms(&text, &self.terms, true)
    }

    /// Walks the text word by word, replacing addresses, servers, room codes and secrets.
    fn scan(&mut self, text: &str) -> String {
        let mut result = String::with_capacity(text.len());
        let mut index = 0;
        while index < text.len() {
            let rest = &text[index..];
            let previous = text[..index].chars().next_back();
            let boundary = !previous.is_some_and(is_word);
            let found = boundary
                .then(|| self.match_at(&text[..index], rest))
                .flatten();
            if let Some((length, replacement)) = found {
                result.push_str(&replacement);
                index += length;
                continue;
            }
            let word = run(rest, is_word).max(rest.chars().next().map_or(1, char::len_utf8));
            result.push_str(&rest[..word]);
            index += word;
        }
        result
    }

    fn match_at(&mut self, before: &str, rest: &str) -> Option<(usize, String)> {
        self.match_url(rest)
            .or_else(|| {
                HOST_PREFIXES
                    .iter()
                    .any(|prefix| before.ends_with(prefix))
                    .then(|| {
                        let length = run(rest, is_authority);
                        (length, self.server(&rest[..length]))
                    })
                    .filter(|(length, _)| *length > 0)
            })
            .or_else(|| match_named_secret(rest))
            .or_else(|| self.match_address(before, rest))
            .or_else(|| match_opaque(rest))
    }

    fn match_url(&mut self, rest: &str) -> Option<(usize, String)> {
        let scheme = run(rest, |c| c.is_ascii_alphanumeric() || "+.-".contains(c));
        let after = &rest[scheme..];
        let separator = if after.starts_with("://") {
            "://"
        } else if ["stun", "stuns", "turn", "turns"].contains(&&rest[..scheme])
            && after.starts_with(':')
        {
            ":"
        } else {
            return None;
        };
        let start = scheme + separator.len();
        let authority = run(&rest[start..], is_authority);
        // A full stop or colon after the address belongs to the sentence.
        let authority = rest[start..start + authority]
            .trim_end_matches(['.', ':'])
            .len();
        if authority == 0 {
            return None;
        }
        let server = self.server(&rest[start..start + authority]);
        let tail_start = start + authority;
        let tail = &rest[tail_start..];
        let length = if tail.starts_with(['/', '?', '#']) {
            run(tail, |c| !c.is_whitespace() && !"\"'<>()[]{},;".contains(c))
        } else {
            0
        };
        let tail = &tail[..length];
        // Paths on a private server can name a room; queries and fragments carry invitations and tokens.
        let shown = if server.starts_with("<host-") {
            if tail.len() > 1 { "/..." } else { tail }.to_owned()
        } else {
            let path = tail.find(['?', '#']).unwrap_or(tail.len());
            let cut = if path < tail.len() { "?..." } else { "" };
            format!("{}{cut}", self.scan(&tail[..path]))
        };
        Some((
            tail_start + length,
            format!("{}{separator}{server}{shown}", &rest[..scheme]),
        ))
    }

    /// `host`, `host:port`, `[v6]:port` or any of them after `user:password@`.
    fn server(&mut self, authority: &str) -> String {
        let host_port = authority
            .rsplit_once('@')
            .map_or(authority, |(_, host)| host);
        let (host, port) = if let Some(inner) = host_port.strip_prefix('[') {
            inner.split_once(']').unwrap_or((inner, ""))
        } else if host_port.matches(':').count() > 1 {
            (host_port, "")
        } else {
            host_port
                .find(':')
                .map_or((host_port, ""), |colon| host_port.split_at(colon))
        };
        if let Ok(address) = host.parse::<IpAddr>() {
            return format!("{}{port}", self.address(address));
        }
        let host = host.to_ascii_lowercase();
        let public = PUBLIC_HOSTS.contains(&host.as_str())
            || PUBLIC_DOMAINS.iter().any(|domain| {
                host.strip_suffix(domain)
                    .is_some_and(|sub| sub.is_empty() || sub.ends_with('.'))
            });
        if public {
            return format!("{host}{port}");
        }
        let next = self.hosts.len() + 1;
        format!("<host-{}>{port}", self.hosts.entry(host).or_insert(next))
    }

    fn match_address(&mut self, before: &str, rest: &str) -> Option<(usize, String)> {
        let length = run(rest, |c| c.is_ascii_hexdigit() || ":.".contains(c));
        let token = rest[..length].trim_end_matches('.');
        if rest[length..].chars().next().is_some_and(is_word) || token.len() < 3 {
            return None;
        }
        // An IPv4 address is usually followed by its port; an IPv6 one may end the sentence before a colon.
        let candidates = [
            token,
            token.trim_end_matches(':'),
            token.split(':').next().unwrap_or_default(),
        ];
        for (index, candidate) in candidates.into_iter().enumerate() {
            let Ok(address) = candidate.parse::<IpAddr>() else {
                continue;
            };
            if index == 2 && address.is_ipv6() {
                continue;
            }
            if VERSION_PREFIXES
                .iter()
                .any(|prefix| before.ends_with(prefix))
            {
                return None;
            }
            return Some((candidate.len(), self.address(address)));
        }
        None
    }

    fn address(&mut self, address: IpAddr) -> String {
        let kind = match address {
            IpAddr::V4(v4) => ipv4_kind(v4),
            IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or_else(|| ipv6_kind(v6), ipv4_kind),
        };
        let Some(kind) = kind else {
            return address.to_string();
        };
        let next = self.addresses.len() + 1;
        let number = self.addresses.entry(address.to_string()).or_insert(next);
        format!("<{kind}-{number}>")
    }
}

/// What a diagnosis needs to know about an address; `None` keeps one that says nothing about anybody.
fn ipv4_kind(address: Ipv4Addr) -> Option<&'static str> {
    let [first, second, ..] = address.octets();
    if address.is_loopback() || address.is_unspecified() || address.is_broadcast() {
        None
    } else if address.is_private() || address.is_link_local() {
        Some("ipv4-lan")
    } else if first == 100 && (64..128).contains(&second) {
        Some("ipv4-cgnat")
    } else {
        Some("ipv4")
    }
}

fn ipv6_kind(address: Ipv6Addr) -> Option<&'static str> {
    let segments = address.segments();
    if address.is_loopback() || address.is_unspecified() {
        None
    } else if segments[0] & 0xfe00 == 0xfc00 || segments[0] & 0xffc0 == 0xfe80 {
        Some("ipv6-lan")
    } else if segments[0] == 0x2001 && segments[1] == 0 {
        Some("ipv6-teredo")
    } else if segments[0] == 0x2002 {
        Some("ipv6-6to4")
    } else {
        Some("ipv6")
    }
}

fn is_word(character: char) -> bool {
    character.is_alphanumeric() || character == '_'
}

fn is_authority(character: char) -> bool {
    character.is_alphanumeric() || ".-_:@[]%".contains(character)
}

fn lower(character: char) -> char {
    character.to_lowercase().next().unwrap_or(character)
}

/// Length in bytes of the leading characters that satisfy `accept`.
fn run(text: &str, accept: impl Fn(char) -> bool) -> usize {
    text.find(|character| !accept(character))
        .unwrap_or(text.len())
}

/// `password=...`, `"credential": ...`, `topic: ...` and `Bearer ...`.
fn match_named_secret(rest: &str) -> Option<(usize, String)> {
    let name = run(rest, is_word);
    let word = rest[..name].to_ascii_lowercase();
    let after = &rest[name..];
    if word == "bearer" && after.starts_with(' ') {
        let value = run(&after[1..], |c| !c.is_whitespace() && c != '"');
        return (value > 0).then(|| (name + 1 + value, format!("{} <secret>", &rest[..name])));
    }
    // Rooms with a password derive their signaling topic from it.
    let topic = word == "topic";
    if !topic && !SECRET_NAMES.iter().any(|secret| word.ends_with(secret)) {
        return None;
    }
    let quoted = after.strip_prefix('"').unwrap_or(after);
    let separator = quoted.chars().next().filter(|c| ":=".contains(*c))?;
    let value_text = quoted[1..].trim_start_matches([' ', '"']);
    let start = rest.len() - value_text.len();
    let length = run(value_text, |c| {
        !",}\"\r\n)&".contains(c) && (separator == ':' || !c.is_whitespace())
    });
    let value = value_text[..length].trim_end();
    let harmless = ["", "true", "false", "null", "undefined", "none"];
    if harmless.contains(&value.to_ascii_lowercase().as_str()) || value.starts_with(['[', '{']) {
        return None;
    }
    let label = if topic { "<topic>" } else { "<secret>" };
    Some((start + value.len(), format!("{}{label}", &rest[..start])))
}

/// Room codes, keys and tokens, recognized by their shape alone.
fn match_opaque(rest: &str) -> Option<(usize, String)> {
    let word = &rest[..run(rest, is_word)];
    if word.len() >= 32 && word.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        if word.len() == 32 {
            // The code alone can open a room. It is random enough that a short hash cannot be undone, and two
            // people reporting the same room get the same label.
            let hash = Sha256::digest(word.to_ascii_lowercase());
            let label = format!("<room-{:02x}{:02x}{:02x}>", hash[0], hash[1], hash[2]);
            return Some((word.len(), label));
        }
        return Some((word.len(), "<key>".into()));
    }
    if rest.starts_with("eyJ") {
        let length = run(rest, |c| c.is_ascii_alphanumeric() || "._-".contains(c));
        return (length > 40).then(|| (length, "<secret>".into()));
    }
    let length = run(rest, |c| c.is_ascii_alphanumeric() || "_+=-".contains(c));
    let has = |test: fn(&u8) -> bool| rest.as_bytes()[..length].iter().any(|byte| test(byte));
    (length >= 40
        && has(u8::is_ascii_uppercase)
        && has(u8::is_ascii_lowercase)
        && has(u8::is_ascii_digit))
    .then(|| (length, "<secret>".into()))
}

/// Replaces each term in any case; `whole_word` leaves it alone inside a longer word.
fn replace_terms(text: &str, terms: &[(Vec<char>, &str)], whole_word: bool) -> String {
    if terms.is_empty() {
        return text.to_owned();
    }
    let original: Vec<char> = text.chars().collect();
    let lowered: Vec<char> = original.iter().copied().map(lower).collect();
    let mut result = String::with_capacity(text.len());
    let mut index = 0;
    while index < original.len() {
        let found = terms.iter().find(|(term, _)| {
            let end = index + term.len();
            !term.is_empty()
                && lowered[index..].starts_with(term)
                && (!whole_word
                    || ((index == 0 || !original[index - 1].is_alphanumeric())
                        && !original.get(end).is_some_and(|c| c.is_alphanumeric())))
        });
        if let Some((term, label)) = found {
            result.push_str(label);
            index += term.len();
        } else {
            result.push(original[index]);
            index += 1;
        }
    }
    result
}

/// Versions up to 1.9.1 wrote the nickname when joining: `... as Name (Self ID: ...)`.
fn hide_joined_names(text: &str) -> String {
    text.split_inclusive('\n')
        .map(|line| {
            let (Some(start), Some(end)) = (line.find(") as "), line.rfind(" (Self ID:")) else {
                return line.to_owned();
            };
            let start = start + ") as ".len();
            if start > end {
                return line.to_owned();
            }
            format!("{}<private>{}", &line[..start], &line[end..])
        })
        .collect()
}

/// The folder after "Users" is a person's name, whichever account it belongs to.
fn hide_account_folders(text: &str) -> String {
    let characters: Vec<char> = text.chars().collect();
    let is_separator = |character: char| character == '\\' || character == '/';
    let mut result = String::with_capacity(text.len());
    let mut index = 0;
    while index < characters.len() {
        let marker = index + 7 <= characters.len()
            && is_separator(characters[index])
            && characters[index + 1..index + 6]
                .iter()
                .copied()
                .map(lower)
                .eq("users".chars())
            && is_separator(characters[index + 6]);
        if !marker {
            result.push(characters[index]);
            index += 1;
            continue;
        }
        result.extend(&characters[index..index + 7]);
        index += 7;
        // JSON writes each backslash twice.
        while index < characters.len() && is_separator(characters[index]) {
            result.push(characters[index]);
            index += 1;
        }
        let start = index;
        while index < characters.len() && !"\\/\":;*?<>|\r\n".contains(characters[index]) {
            index += 1;
        }
        let name: String = characters[start..index].iter().collect();
        if name.is_empty() || ["public", "default"].contains(&name.to_lowercase().as_str()) {
            result.push_str(&name);
        } else {
            result.push_str("<user>");
        }
    }
    result
}

fn hide_emails(text: &str) -> String {
    let local = |c: char| c.is_ascii_alphanumeric() || "._%+-".contains(c);
    let domain = |c: char| c.is_ascii_alphanumeric() || ".-".contains(c);
    let characters: Vec<char> = text.chars().collect();
    let mut result: Vec<char> = Vec::with_capacity(characters.len());
    let mut index = 0;
    while index < characters.len() {
        if characters[index] == '@' {
            let before = result.iter().rev().take_while(|c| local(**c)).count();
            let host: String = characters[index + 1..]
                .iter()
                .take_while(|c| domain(**c))
                .collect();
            let host = host.trim_end_matches('.');
            // "user:password@host" is a server address, handled with the rest of its URL.
            let credentials = before < result.len() && result[result.len() - before - 1] == ':';
            if before > 0 && !credentials && host.contains('.') {
                result.truncate(result.len() - before);
                result.extend("<email>".chars());
                index += 1 + host.len();
                continue;
            }
        }
        result.push(characters[index]);
        index += 1;
    }
    result.into_iter().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const ROOM: &str = "0123456789abcdef0123456789abcdef";

    /// Sample folders and private addresses are put together here: the repository check refuses literal ones.
    fn account(drive: char, separator: &str, name: &str) -> String {
        [&format!("{drive}:"), "Users", name].join(separator)
    }
    fn lan(host: u8) -> Ipv4Addr {
        Ipv4Addr::new(192, 168, 3, host)
    }
    fn redactor() -> Redactor {
        Redactor::new(
            Some(account('C', r"\", "Maria Silva")),
            Some("Maria Silva".into()),
            Some("MARIA-PC".into()),
            &["Zé Pequeno".into(), "Sala da Turma".into(), "ab".into()],
            &["acme".into()],
        )
    }
    fn clean(text: &str) -> String {
        redactor().clean(text)
    }

    #[test]
    fn people_and_folders_are_hidden_in_every_spelling() {
        assert_eq!(
            clean(r"saved c:\users\maria silva\AppData\x.log"),
            r"saved %USERPROFILE%\AppData\x.log"
        );
        assert_eq!(
            clean(&format!(
                r#"{{"path":"{}\\a.dll"}}"#,
                account('C', r"\\", "Maria Silva")
            )),
            r#"{"path":"%USERPROFILE%\\a.dll"}"#
        );
        assert_eq!(
            clean(&account('D', r"\", r"Joao\a.dll")),
            account('D', r"\", r"<user>\a.dll")
        );
        let public = account('C', r"\", r"Public\a");
        assert_eq!(clean(&public), public);
        assert_eq!(
            clean("zé pequeno on maria-pc, mail a.b@example.com."),
            "<private> on <pc>, mail <email>."
        );
        // A two-letter name would damage ordinary words.
        assert_eq!(
            clean("ab abandoned acme acmeology"),
            "ab abandoned <org> acmeology"
        );
    }

    #[test]
    fn room_codes_and_joined_names_are_hidden_but_stay_comparable() {
        let line = format!("[P2P] Joining room {ROOM} (Password Protected: false) as Ana (Bia) (Self ID: EXorUIys4Y4swOSiHEdq)");
        let cleaned = clean(&line);
        assert!(!cleaned.contains(ROOM) && !cleaned.contains("Ana") && !cleaned.contains("Bia"));
        assert!(cleaned.contains("Password Protected: false"));
        assert!(cleaned.contains("EXorUIys4Y4swOSiHEdq"));
        let label = &cleaned[cleaned.find("<room-").unwrap()..][..13];
        assert!(clean(&format!("/app/{ROOM}")).contains(label));
        assert_eq!(clean("mqtt (topic: k3j4h5) ok"), "mqtt (topic: <topic>) ok");
    }

    #[test]
    fn addresses_keep_only_their_kind_and_identity_within_the_report() {
        let mut redactor = redactor();
        assert_eq!(
            redactor.clean(&format!(
                "udp4 host {0}:11455 and 203.0.113.9:3478, {0}",
                lan(2)
            )),
            "udp4 host <ipv4-lan-1>:11455 and <ipv4-2>:3478, <ipv4-lan-1>"
        );
        assert_eq!(
            redactor.clean(&format!(
                "from [2001:db8::7]:443 via fe80::1. to {}",
                Ipv4Addr::new(100, 64, 0, 9)
            )),
            "from [<ipv6-3>]:443 via <ipv6-lan-4>. to <ipv4-cgnat-5>"
        );
        for harmless in [
            "127.0.0.1:49153 0.0.0.0 ::1",
            "[2026-12-22 05:51:41.781 UTC][INFO ][webrtc_ice::agent::agent_internal]",
            "Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0",
            "driver 32.0.15.9186 index-qrc4tbtl.js:380:47392",
            "145224f8-375a-457d-b229-99de3ecc4ff8",
        ] {
            assert_eq!(redactor.clean(harmless), harmless);
        }
    }

    #[test]
    fn private_servers_lose_their_name_and_every_url_loses_its_query() {
        let mut redactor = redactor();
        assert_eq!(
            redactor
                .clean("GET https://acme-b.example.net/r/daily?x=1 then wss://acme-b.example.net"),
            "GET https://<host-1>/... then wss://<host-1>"
        );
        assert_eq!(
            redactor.clean("MQTT broker mq.example.org:8084 unavailable: timeout"),
            "MQTT broker <host-2>:8084 unavailable: timeout"
        );
        assert_eq!(
            redactor.clean("turn:bob:hunter2@relay.example.org:3478?transport=udp"),
            "turn:<host-3>:3478/..."
        );
        assert_eq!(
            redactor.clean("https://api.p2sharer.com/api/turn?k=1 stun:stun.cloudflare.com:3478,"),
            "https://api.p2sharer.com/api/turn?... stun:stun.cloudflare.com:3478,"
        );
        assert_eq!(
            redactor.clean("https://evilp2sharer.com"),
            "https://<host-4>"
        );
        assert_eq!(
            redactor.clean(&format!("http://{}:80/x", lan(4))),
            "http://<ipv4-lan-1>:80/x"
        );
    }

    #[test]
    fn secrets_are_hidden_by_name_and_by_shape() {
        assert_eq!(
            clean(r#"{ "password": my long one, "ttl": 5 }"#),
            r#"{ "password": <secret>, "ttl": 5 }"#
        );
        assert_eq!(clean("poll?token=abc123&x=1"), "poll?token=<secret>&x=1");
        assert_eq!(
            clean("Authorization: Bearer abc.def"),
            "Authorization: <secret>"
        );
        assert_eq!(clean(r#""hasPassword": true"#), r#""hasPassword": true"#);
        assert_eq!(
            clean("jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc"),
            "jwt <secret>"
        );
        assert_eq!(clean(&"a1".repeat(32)), "<key>");
        assert_eq!(clean(&"xB3".repeat(15)), "<secret>");
    }
}
