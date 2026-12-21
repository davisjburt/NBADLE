#!/usr/bin/env python3
# Rebuilds public/players.json.
# Run from anywhere: python scripts/refresh_players.py
#
# Everything comes from ESPN's free public endpoints (no key): rosters and bio
# (team, jersey, position, height, age) from each team's roster, and per-game
# averages and games started from each team's player stats. www.nba.com and
# stats.nba.com block automated requests, so nothing is fetched from the NBA.
# Each player's id is still their NBA person id, because headshots come from
# cdn.nba.com by that id: an ESPN player keeps the id they already have in
# players.json (matched by name, see match_espn), and anyone new gets theirs from
# Wikidata, which records both ids for each player. A rostered player with no NBA
# id either way is left out, with a warning.
# is_starter comes from games started on ESPN (see "Starters" below).
# If the roster data looks incomplete, keeps the roster and averages already in
# players.json and only refreshes is_starter; exits 1 if that fails too.

import json
import os
import re
import sys
import time
import unicodedata
from datetime import date

import requests

OUT_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "public", "players.json")
MIN_PLAYERS = 400
STAT_KEYS = ["pts", "reb", "ast", "stl", "blk", "fg3m"]

TEAM_INFO = {
    "BOS": ("East", "Atlantic"), "BKN": ("East", "Atlantic"), "NYK": ("East", "Atlantic"),
    "PHI": ("East", "Atlantic"), "TOR": ("East", "Atlantic"),
    "CHI": ("East", "Central"), "CLE": ("East", "Central"), "DET": ("East", "Central"),
    "IND": ("East", "Central"), "MIL": ("East", "Central"),
    "ATL": ("East", "Southeast"), "CHA": ("East", "Southeast"), "MIA": ("East", "Southeast"),
    "ORL": ("East", "Southeast"), "WAS": ("East", "Southeast"),
    "DEN": ("West", "NW"), "MIN": ("West", "NW"), "OKC": ("West", "NW"),
    "POR": ("West", "NW"), "UTA": ("West", "NW"),
    "GSW": ("West", "Pacific"), "LAC": ("West", "Pacific"), "LAL": ("West", "Pacific"),
    "PHX": ("West", "Pacific"), "SAC": ("West", "Pacific"),
    "DAL": ("West", "SW"), "HOU": ("West", "SW"), "MEM": ("West", "SW"),
    "NOP": ("West", "SW"), "SAS": ("West", "SW"),
}

USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36"
)
# Wikidata's query service asks clients to name themselves rather than pose as a browser.
WIKIDATA_SPARQL = "https://query.wikidata.org/sparql"
WIKIDATA_UA = "NBADLE-player-refresh/1.0 (python-requests)"

session = requests.Session()
session.headers["User-Agent"] = USER_AGENT


# ── Rosters (ESPN) ───────────────────────────────────────────────────────────

ESPN_SITE = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba"


def to_int(val):
    try:
        return int(str(val).strip())
    except (TypeError, ValueError):
        return None


def format_height(inches):
    # 80.0 (inches) -> 6'8"
    total = to_int(round(inches)) if isinstance(inches, (int, float)) else None
    if not total:
        return None
    return f"{total // 12}'{total % 12}\""


def age_from_birthdate(iso, today=None):
    # "1999-09-19T07:00Z" -> age in whole years
    try:
        born = date.fromisoformat(str(iso)[:10])
    except ValueError:
        return None
    today = today or date.today()
    return today.year - born.year - ((today.month, today.day) < (born.month, born.day))


def fetch_rosters(teams):
    """Every team's current roster (two-way players included), as
    {espn_id: player fields minus id and stats}; None if any team's roster is missing."""
    roster = {}
    for espn_id, abbr in sorted(teams.items(), key=lambda t: t[1]):
        athletes = (espn_json(f"{ESPN_SITE}/teams/{espn_id}/roster") or {}).get("athletes") or []
        if not athletes:
            print(f"  No roster for {abbr}")
            return None
        conf, div = TEAM_INFO[abbr]
        for a in athletes:
            age = age_from_birthdate(a.get("dateOfBirth"))
            roster[a["id"]] = {
                "name": a.get("displayName") or a.get("fullName") or "",
                "team": abbr,
                "conf": conf,
                "div": div,
                "pos": (a.get("position") or {}).get("abbreviation") or "G",
                "height": format_height(a.get("height")),
                "age": age if age is not None else to_int(a.get("age")),
                # Unknown jersey stays null rather than pretending to be #0
                "number": to_int(a.get("jersey")),
            }
        time.sleep(0.2)
    print(f"  {len(roster)} rostered players across {len(teams)} teams")
    return roster


# ── NBA ids ──────────────────────────────────────────────────────────────────

def wikidata_nba_ids(espn_ids):
    """{espn_id: nba_id} from Wikidata (ESPN NBA ID P3685 -> NBA.com player ID P3647).
    Skips any ESPN id with more than one NBA id. Returns {} if Wikidata is down."""
    values = " ".join(f'"{e}"' for e in espn_ids if e.isdigit())
    if not values:
        return {}
    query = f"SELECT ?espn ?nba WHERE {{ VALUES ?espn {{ {values} }} ?item wdt:P3685 ?espn; wdt:P3647 ?nba. }}"
    try:
        res = requests.get(
            WIKIDATA_SPARQL, params={"query": query}, timeout=60,
            headers={"Accept": "application/sparql-results+json", "User-Agent": WIKIDATA_UA},
        )
        res.raise_for_status()
        rows = res.json()["results"]["bindings"]
    except Exception as e:
        print(f"  Wikidata unavailable: {e}")
        return {}
    found = {}
    for r in rows:
        found.setdefault(r["espn"]["value"], set()).add(r["nba"]["value"])
    return {e: int(next(iter(n))) for e, n in found.items()
            if len(n) == 1 and next(iter(n)).isdigit()}


def assign_nba_ids(roster, previous):
    """{espn_id: nba_id}: the id each player already has in players.json, else Wikidata's."""
    ids = {espn_id: nba_id for nba_id, espn_id in match_espn(previous, roster).items()}
    kept = len(ids)
    missing = [eid for eid in roster if eid not in ids]
    used = set(ids.values())
    added = 0
    for eid, nba_id in wikidata_nba_ids(missing).items():
        if nba_id not in used:
            ids[eid] = nba_id
            used.add(nba_id)
            added += 1
    print(f"  {kept} kept their id from players.json, {added} new ids from Wikidata")
    return ids


# ── Season averages ──────────────────────────────────────────────────────────

def season_string(start_year):
    return f"{start_year}-{str(start_year + 1)[-2:]}"


def candidate_seasons(today=None):
    # A season starts in October; before then the latest season is last year's.
    today = today or date.today()
    start = today.year if today.month >= 10 else today.year - 1
    return [season_string(start), season_string(start - 1)]


def espn_averages(teams):
    """({espn_id: {stat: per game}}, season) for this season, or last season's if
    nobody has played yet; None if ESPN is unavailable. A player traded mid-season
    has their stints added up (see fetch_games_started)."""
    season_year = int(candidate_seasons()[0][:4]) + 1
    for year in (season_year, season_year - 1):
        data = fetch_games_started(teams, year)
        if not data:
            return None
        played = {eid: p for eid, p in data[0].items() if p["gp"] > 0}
        if played:
            return ({eid: {k: p["totals"][k] / p["gp"] for k in STAT_KEYS} for eid, p in played.items()},
                    season_string(year - 1))
        print(f"  No {season_string(year - 1)} games played yet")
    return None


def previous_players():
    try:
        with open(OUT_FILE) as f:
            return json.load(f)
    except (OSError, ValueError):
        return []


# ── Starters (games started, from ESPN) ──────────────────────────────────────
#
# A player is a starter if, this season, they either
#   * started at least STARTER_SHARE of their team's games, or
#   * started at least INJURED_STARTER_SHARE of their team's games AND at least
#     INJURED_GS_PER_GP of the games they played (a regular starter who missed
#     some time hurt still counts).
# Small samples: a player with fewer than SMALL_SAMPLE_GP games played this
# season (everyone in the first weeks, or a starter out injured for months) has
# last season's games played, games started and team games added to this
# season's before the rule is applied. A rookie has no last season to lean on,
# so gets no special treatment: they count once they actually start.
# Data comes from ESPN's free public team-stats endpoint (one request per team
# per season, no key needed).

STARTER_SHARE = 0.5
INJURED_STARTER_SHARE = 0.25
INJURED_GS_PER_GP = 0.8
SMALL_SAMPLE_GP = 10

ESPN_BASE = "https://site.web.api.espn.com/apis/site/v2/sports/basketball/nba"
ESPN_ABBR = {"GS": "GSW", "NO": "NOP", "NY": "NYK", "SA": "SAS", "UTAH": "UTA", "WSH": "WAS"}
NAME_SUFFIXES = {"jr", "sr", "ii", "iii", "iv", "v"}
# Season totals collected alongside games started, for the per-game averages
STAT_TOTALS = {"pts": "points", "reb": "rebounds", "ast": "assists",
               "stl": "steals", "blk": "blocks", "fg3m": "threePointFieldGoalsMade"}


def espn_json(url, attempts=3):
    for i in range(attempts):
        try:
            res = session.get(url, timeout=30)
            res.raise_for_status()
            return res.json()
        except Exception as e:
            print(f"  {url} attempt {i + 1} failed: {e}")
            time.sleep(2 * (i + 1))
    return None


def espn_teams():
    data = espn_json("https://site.api.espn.com/apis/site/v2/sports/basketball/nba/teams")
    teams = ((data or {}).get("sports") or [{}])[0].get("leagues", [{}])[0].get("teams", [])
    out = {}
    for t in teams:
        abbr = t["team"]["abbreviation"]
        out[t["team"]["id"]] = ESPN_ABBR.get(abbr, abbr)
    return out if set(out.values()) == set(TEAM_INFO) else None


_team_stats_cache = {}


def fetch_games_started(teams, season_year):
    """season_year is ESPN's: the year the season ends (2027 for 2026-27).
    Returns ({espn_id: {name, team, gp, gs, totals}}, {team: games played}), or None.
    Fetched once per season per run: averages and starters both use it."""
    if season_year not in _team_stats_cache:
        _team_stats_cache[season_year] = _fetch_team_stats(teams, season_year)
    return _team_stats_cache[season_year]


def _fetch_team_stats(teams, season_year):
    players, team_games = {}, {}
    for espn_id, abbr in sorted(teams.items(), key=lambda t: t[1]):
        data = espn_json(f"{ESPN_BASE}/teams/{espn_id}/athletes/statistics?season={season_year}&seasontype=2")
        if not data or (data.get("requestedSeason") or {}).get("year") != season_year:
            print(f"  No {season_year} games-started data for {abbr}")
            return None
        totals = {s["name"]: s.get("value") for c in data.get("teamTotals", []) for s in c.get("stats", [])}
        team_games[abbr] = int(totals.get("gamesPlayed") or 0)
        for leader in (data.get("results") or [{}])[0].get("leaders", []):
            a = leader["athlete"]
            vals = {s["name"]: s.get("value") for c in leader.get("statistics", []) for s in c.get("stats", [])}
            # A player traded mid-season shows up under each team; add the stints up.
            p = players.setdefault(a["id"], {"name": a["displayName"], "team": abbr, "gp": 0, "gs": 0,
                                             "totals": dict.fromkeys(STAT_KEYS, 0.0)})
            p["gp"] += int(vals.get("gamesPlayed") or 0)
            p["gs"] += int(vals.get("gamesStarted") or 0)
            for k, name in STAT_TOTALS.items():
                p["totals"][k] += float(vals.get(name) or 0)
        time.sleep(0.2)
    return players, team_games


def norm_name(name):
    name = unicodedata.normalize("NFKD", name).encode("ascii", "ignore").decode().lower()
    words = re.sub(r"[^a-z ]", "", name.replace("-", " ")).split()
    return " ".join(w for w in words if w not in NAME_SUFFIXES)


def match_espn(players, espn_players):
    """Maps our player ids to ESPN ids by name (team breaks ties and rescues
    nicknames like Nic/Nicolas Claxton: same last name, same first initial, same team)."""
    by_name, by_last = {}, {}
    for p in players:
        n = norm_name(p["name"])
        by_name.setdefault(n, []).append(p)
        by_last.setdefault((n.split()[-1] if n else "", p["team"]), []).append(p)

    matched = {}
    for espn_id, e in espn_players.items():
        n = norm_name(e["name"])
        cands = by_name.get(n, [])
        if len(cands) > 1:
            cands = [p for p in cands if p["team"] == e["team"]]
        if not cands and n:
            cands = [p for p in by_last.get((n.split()[-1], e["team"]), [])
                     if norm_name(p["name"])[:1] == n[:1]]
        if len(cands) == 1 and cands[0]["id"] not in matched:
            matched[cands[0]["id"]] = espn_id
    return matched


def starter_by_games(gs, gp, team_games):
    if team_games <= 0:
        return False
    share = gs / team_games
    return share >= STARTER_SHARE or (
        share >= INJURED_STARTER_SHARE and gp > 0 and gs / gp >= INJURED_GS_PER_GP)


def mark_starters(players):
    """Sets is_starter on each player. Returns a short description of the source,
    or None if ESPN was unavailable (the caller then keeps the previous flags)."""
    teams = espn_teams()
    if not teams:
        print("  Couldn't get the ESPN team list")
        return None
    season_year = int(candidate_seasons()[0][:4]) + 1
    current = fetch_games_started(teams, season_year)
    if not current:
        return None
    cur_players, cur_team_games = current
    games_so_far = sorted(cur_team_games.values())[len(cur_team_games) // 2]

    # Last season fills in small samples; without it they go on this season alone.
    prev_players, prev_games = {}, 0
    previous = fetch_games_started(teams, season_year - 1)
    if previous:
        prev_players, prev_team_games = previous
        prev_games = max(prev_team_games.values() or [0])
    else:
        print("  No last-season data; small samples use this season only")

    espn_ids = match_espn(players, {**prev_players, **cur_players})
    blended = 0
    for p in players:
        eid = espn_ids.get(p["id"])
        gs, gp = cur_players.get(eid, {"gs": 0, "gp": 0})["gs"], cur_players.get(eid, {"gp": 0})["gp"]
        team_games = cur_team_games.get(p["team"], 0)
        if gp < SMALL_SAMPLE_GP and eid in prev_players:
            blended += 1
            gs += prev_players[eid]["gs"]
            gp += prev_players[eid]["gp"]
            team_games += prev_games
        p["is_starter"] = starter_by_games(gs, gp, team_games)

    matched_ids = set(espn_ids.values())
    unmatched = [e["name"] for eid, e in cur_players.items()
                 if eid not in matched_ids
                 and starter_by_games(e["gs"], e["gp"], cur_team_games.get(e["team"], 0))]
    if unmatched:
        print(f"  ESPN starters not matched to a rostered player: {', '.join(sorted(unmatched))}")
    return (f"ESPN {season_string(season_year - 1)} (~{games_so_far} team games); "
            f"{blended} small samples topped up with {season_string(season_year - 2)}")


def previous_starters():
    try:
        with open(OUT_FILE) as f:
            return {p["id"]: bool(p.get("is_starter")) for p in json.load(f)}
    except (OSError, ValueError):
        return {}


# ── Main ─────────────────────────────────────────────────────────────────────

def refresh_starters_only():
    # Rosters failed: keep players.json as it is but bring is_starter up to date.
    try:
        with open(OUT_FILE) as f:
            players = json.load(f)
    except (OSError, ValueError):
        sys.exit(1)
    print("Fetching games started from ESPN...")
    source = mark_starters(players)
    if source is None:
        print("ESPN unavailable too; players.json unchanged.")
        sys.exit(1)
    with open(OUT_FILE, "w") as f:
        json.dump(players, f, separators=(",", ":"), ensure_ascii=False)
        f.write("\n")
    print(f"Updated starter flags only: {sum(p['is_starter'] for p in players)} starters ({source})")


def main():
    previous = previous_players()

    print("Fetching rosters from ESPN...")
    teams = espn_teams()
    roster = fetch_rosters(teams) if teams else None
    players = []
    if roster:
        print("Matching ESPN players to NBA ids...")
        nba_ids = assign_nba_ids(roster, previous)
        no_id = sorted(f"{e['name']} ({e['team']})" for eid, e in roster.items() if eid not in nba_ids)
        if no_id:
            print(f"::warning::No NBA id for {len(no_id)} rostered players, left out: {', '.join(no_id)}")
        prev_by_id = {p["id"]: p for p in previous}
        for espn_id, e in roster.items():
            if espn_id not in nba_ids:
                continue
            old = prev_by_id.get(nba_ids[espn_id], {})
            players.append({
                "id": nba_ids[espn_id],
                "espn_id": espn_id,  # dropped before writing
                # A player already in players.json keeps their NBA name spelling and
                # NBA position (G-F, F-C...), which is finer than ESPN's G/F/C.
                "name": old.get("name") or e["name"],
                "team": e["team"],
                "conf": e["conf"],
                "div": e["div"],
                "pos": old.get("pos") or e["pos"],
                "height": e["height"] or old.get("height"),
                "age": e["age"],
                "number": e["number"],
            })
    if len(players) < MIN_PLAYERS:
        print("Roster data incomplete; keeping the existing roster and averages.")
        print("::warning::Roster fetch failed; kept the existing roster and averages")
        refresh_starters_only()
        return

    print("Fetching season averages from ESPN...")
    averages = espn_averages(teams)
    zero = dict.fromkeys(STAT_KEYS, 0.0)
    if averages:
        stats, season = averages
        source = f"ESPN {season}"
        for p in players:
            s = stats.get(p["espn_id"], zero)
            p.update({k: round(float(s[k]), 1) for k in STAT_KEYS})
    else:
        source = "previous players.json (ESPN stats unavailable)"
        print("  Falling back to the averages already in players.json")
        prev_stats = {p["id"]: p for p in previous}
        for p in players:
            s = prev_stats.get(p["id"], zero)
            p.update({k: round(float(s.get(k, 0)), 1) for k in STAT_KEYS})
    for p in players:
        del p["espn_id"]
    no_stats = sum(1 for p in players if not any(p[k] for k in STAT_KEYS))

    print("Fetching games started from ESPN...")
    starter_source = mark_starters(players)
    if starter_source is None:
        starter_source = "previous players.json (ESPN unavailable)"
        print("  Keeping the starter flags already in players.json")
        prev = previous_starters()
        for p in players:
            p["is_starter"] = prev.get(p["id"], False)

    players.sort(key=lambda p: p["name"])
    with open(OUT_FILE, "w") as f:
        json.dump(players, f, separators=(",", ":"), ensure_ascii=False)
        f.write("\n")

    print(
        f"Wrote {len(players)} players on {len({p['team'] for p in players})} teams "
        f"to {os.path.normpath(OUT_FILE)}\n"
        f"  averages from {source}; {no_stats} players without averages (no games yet this season)\n"
        f"  {sum(p['is_starter'] for p in players)} starters (games started from {starter_source}), "
        f"{sum(p['number'] is None for p in players)} without a jersey number"
    )


if __name__ == "__main__":
    main()
