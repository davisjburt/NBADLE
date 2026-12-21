#!/usr/bin/env python3
# Rebuilds public/players.json.
# Run from anywhere: python scripts/refresh_players.py
#
# Rosters and bio (team, jersey, position, height) come from www.nba.com/players and
# ages from player pages; both embed their data as JSON. Per-game averages come from
# stats.nba.com when it responds; it often blocks cloud and residential IPs, so
# otherwise each player keeps the averages already in players.json (matched by id).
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
STATS_HEADERS = {
    "Host": "stats.nba.com",
    "Accept": "application/json, text/plain, */*",
    "x-nba-stats-token": "true",
    "x-nba-stats-origin": "stats",
    "User-Agent": USER_AGENT,
    "Referer": "https://www.nba.com/",
    "Origin": "https://www.nba.com",
    "Accept-Language": "en-US,en;q=0.9",
}
NEXT_DATA_RE = re.compile(r'<script id="__NEXT_DATA__" type="application/json">(.*?)</script>', re.S)

session = requests.Session()
session.headers["User-Agent"] = USER_AGENT


# ── www.nba.com rosters ───────────────────────────────────────────────────────

def page_props(path, attempts=3):
    url = f"https://www.nba.com/{path}"
    for i in range(attempts):
        try:
            res = session.get(url, timeout=30)
            res.raise_for_status()
            match = NEXT_DATA_RE.search(res.text)
            if not match:
                raise ValueError("no __NEXT_DATA__ on page")
            return json.loads(match.group(1))["props"]["pageProps"]
        except Exception as e:
            print(f"  {url} attempt {i + 1} failed: {e}")
            time.sleep(2 * (i + 1))
    return None


def to_int(val):
    try:
        return int(str(val).strip())
    except (TypeError, ValueError):
        return None


def format_height(h):
    # "6-8" -> 6'8"
    feet, _, inches = str(h or "").partition("-")
    if not feet.isdigit() or not inches.isdigit():
        return None
    return f"{feet}'{inches}\""


def age_from_birthdate(iso, today=None):
    # "1999-09-19T00:00:00" -> age in whole years
    try:
        born = date.fromisoformat(str(iso)[:10])
    except ValueError:
        return None
    today = today or date.today()
    return today.year - born.year - ((today.month, today.day) < (born.month, born.day))


def fetch_ages(listing):
    # Each player page embeds that player's full current team roster with ages,
    # so one page per team covers nearly everyone.
    ages = {}
    by_team = {}
    for p in listing:
        by_team.setdefault(p["TEAM_ABBREVIATION"], []).append(p["PERSON_ID"])

    for abbr, ids in sorted(by_team.items()):
        props = page_props(f"player/{ids[0]}")
        roster = ((props or {}).get("player") or {}).get("roster") or []
        for r in roster:
            if r.get("PLAYER_ID") is not None:
                ages[r["PLAYER_ID"]] = to_int(r.get("AGE"))
        print(f"  {abbr}: ages for {sum(1 for i in ids if i in ages)}/{len(ids)} players")
        time.sleep(0.3)

    # Anyone not on their team's roster block yet (e.g. just signed): use their own page
    for p in listing:
        pid = p["PERSON_ID"]
        if ages.get(pid) is None:
            info = ((page_props(f"player/{pid}") or {}).get("player") or {}).get("info") or {}
            ages[pid] = age_from_birthdate(info.get("BIRTHDATE"))
            time.sleep(0.3)
    return ages


def fetch_rosters():
    props = page_props("players")
    listing = [
        p for p in (props or {}).get("players", [])
        if p.get("ROSTER_STATUS") == 1 and p.get("TEAM_ABBREVIATION") in TEAM_INFO
    ]
    teams = {p["TEAM_ABBREVIATION"] for p in listing}
    if len(teams) < len(TEAM_INFO):
        print(f"  Player listing covers only {len(teams)} teams")
        return None
    print(f"  {len(listing)} rostered players across {len(teams)} teams")

    ages = fetch_ages(listing)
    players = []
    for p in listing:
        abbr = p["TEAM_ABBREVIATION"]
        conf, div = TEAM_INFO[abbr]
        players.append({
            "id": p["PERSON_ID"],
            "name": f"{p['PLAYER_FIRST_NAME']} {p['PLAYER_LAST_NAME']}".strip(),
            "team": abbr,
            "conf": conf,
            "div": div,
            "pos": p.get("POSITION") or "G",
            "height": format_height(p.get("HEIGHT")),
            "age": ages.get(p["PERSON_ID"]),
            # Unknown jersey stays null rather than pretending to be #0
            "number": to_int(p.get("JERSEY_NUMBER")),
        })
    return players


# ── Season averages ──────────────────────────────────────────────────────────

def season_string(start_year):
    return f"{start_year}-{str(start_year + 1)[-2:]}"


def candidate_seasons(today=None):
    # A season starts in October; before then the latest season is last year's.
    today = today or date.today()
    start = today.year if today.month >= 10 else today.year - 1
    return [season_string(start), season_string(start - 1)]


def fetch_live_stats():
    for season in candidate_seasons():
        try:
            res = session.get(
                "https://stats.nba.com/stats/leaguedashplayerstats",
                headers=STATS_HEADERS,
                timeout=20,
                params={
                    "Season": season, "SeasonType": "Regular Season",
                    "PerMode": "PerGame", "MeasureType": "Base", "LeagueID": "00",
                    "LastNGames": 0, "Month": 0, "OpponentTeamID": 0,
                    "PaceAdjust": "N", "Period": 0, "PlusMinus": "N", "Rank": "N",
                },
            )
            res.raise_for_status()
            result = res.json()["resultSets"][0]
            cols = result["headers"]
            rows = [dict(zip(cols, row)) for row in result["rowSet"]]
            if rows:
                print(f"  Got {season} averages for {len(rows)} players from stats.nba.com")
                return {
                    r["PLAYER_ID"]: {k: float(r[k.upper()] or 0) for k in STAT_KEYS}
                    for r in rows
                }
            print(f"  stats.nba.com returned no rows for {season}")
        except Exception as e:
            print(f"  stats.nba.com unavailable for {season}: {e}")
    return None


def previous_stats():
    try:
        with open(OUT_FILE) as f:
            return {p["id"]: {k: p.get(k, 0.0) for k in STAT_KEYS} for p in json.load(f)}
    except (OSError, ValueError):
        return {}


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


def fetch_games_started(teams, season_year):
    """season_year is ESPN's: the year the season ends (2027 for 2026-27).
    Returns ({espn_id: {name, team, gp, gs}}, {team: games played}), or None."""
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
            p = players.setdefault(a["id"], {"name": a["displayName"], "team": abbr, "gp": 0, "gs": 0})
            p["gp"] += int(vals.get("gamesPlayed") or 0)
            p["gs"] += int(vals.get("gamesStarted") or 0)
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
    print("Fetching rosters from www.nba.com...")
    players = fetch_rosters()
    if not players or len(players) < MIN_PLAYERS:
        print("Roster data incomplete; keeping the existing roster and averages.")
        print("::warning::Roster fetch failed; kept the existing roster and averages")
        refresh_starters_only()
        return

    print("Fetching season averages...")
    stats = fetch_live_stats()
    source = "stats.nba.com"
    if stats is None:
        stats = previous_stats()
        source = "previous players.json"
        print("  Falling back to the averages already in players.json")

    zero = {k: 0.0 for k in STAT_KEYS}
    for p in players:
        s = stats.get(p["id"], zero)
        p.update({k: round(float(s[k]), 1) for k in STAT_KEYS})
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
        f"Wrote {len(players)} players to {os.path.normpath(OUT_FILE)}\n"
        f"  averages from {source}; {no_stats} players without averages (e.g. rookies)\n"
        f"  {sum(p['is_starter'] for p in players)} starters (games started from {starter_source}), "
        f"{sum(p['number'] is None for p in players)} without a jersey number"
    )


if __name__ == "__main__":
    main()
