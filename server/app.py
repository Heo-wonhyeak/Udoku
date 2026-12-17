"""Optional private-LAN server for Udoku. Only the Python standard library is needed."""

import argparse
import hashlib
import json
import os
import re
import secrets
import sqlite3
import threading
import time
import unicodedata
from collections import defaultdict, deque
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from ipaddress import ip_address
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
STATIC = {
    "/index.html": "text/html; charset=utf-8",
    "/style.css": "text/css; charset=utf-8",
    "/levels.js": "text/javascript; charset=utf-8",
    "/legacy.js": "text/javascript; charset=utf-8",
    "/challenge.js": "text/javascript; charset=utf-8",
    "/zoom.js": "text/javascript; charset=utf-8",
    "/hints.js": "text/javascript; charset=utf-8",
    "/game.js": "text/javascript; charset=utf-8",
    "/sync.js": "text/javascript; charset=utf-8",
    "/assets/meadow.svg": "image/svg+xml",
    "/assets/title.svg": "image/svg+xml",
    "/assets/pudding.svg": "image/svg+xml",
    "/assets/usagi.png": "image/png",
}
BOARD_COUNT = 1000
LEGACY_START = 350
# Includes 1,000 boards, all first hints, challenge records, a player name
# and ordinary JSON spacing (see test_full_rewards). Same limit as backup import.
MAX_BODY = 1024 * 1024
MAX_PROFILES = 128
MAX_LIVES = 3
# String.trim() in sync.js also strips U+FEFF. Controls are rejected before trimming.
NAME_PADDING = (" \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008"
                "\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff")
HOST = r"(?P<name>[a-zA-Z0-9.-]+|\[[0-9a-fA-F:]+\])(?::[0-9]{1,5})?"
API = {
    "/api/profiles": ("POST",),
    "/api/progress": ("GET", "PUT"),
    "/api/players": ("GET", "POST"),
    "/api/players/login": ("POST",),
}


def compact(value):
    return json.dumps(value, separators=(",", ":"))


def load_boards():
    # Same single assignment as puzzles/verify.mjs. Never execute JavaScript.
    boards = {}
    for name, start in (("levels", 1), ("legacy", LEGACY_START)):
        source = (ROOT / f"{name}.js").read_text(encoding="utf-8")
        match = re.fullmatch(rf"window\.UDOKU_{name.upper()} = (\[.*\]);\s*", source, re.S)
        levels = json.loads(match[1]) if match else []
        expected = BOARD_COUNT - start + 1
        if len(levels) != expected:
            raise ValueError(f"Expected {expected} puzzles in {name}.js")
        for i, level in enumerate(levels, start):
            n, solution = level["n"], level["solution"]
            layout = compact([level["regions"], solution])
            answers = {row * n + col for row, col in enumerate(solution)}
            boards.setdefault(str(i), {})[layout] = (n * n, answers)
    return boards


def valid_marks(marks, board, *, cleared, max_misses=MAX_LIVES):
    size, answers = board
    if type(marks) is not str or len(marks) != size or not re.fullmatch(r"[.xo!]+", marks):
        return False
    for index, mark in enumerate(marks):
        if (mark == "o" and index not in answers) or (mark == "!" and index in answers):
            return False
    misses = marks.count("!")
    solved = marks.count("o") == len(answers)
    # Replay can keep an earlier completion stamp even on a blank board.
    return misses <= max_misses and (not solved or (cleared and misses < MAX_LIVES))


def valid_rewards(rewards, games, boards):
    if type(rewards) is not dict or rewards.keys() != {"candy", "progress", "streak", "stages"}:
        return False
    for field, maximum in (("candy", 10), ("progress", 4), ("streak", 2)):
        if type(rewards[field]) is not int or not 0 <= rewards[field] <= maximum:
            return False
    if type(rewards["stages"]) is not dict:
        return False
    for number, entry in rewards["stages"].items():
        if (number not in games or type(entry) is not dict or
                entry.keys() - {"clue"} != {"used", "assisted", "medal"}):
            return False
        used, assisted, medal = entry["used"], entry["assisted"], entry["medal"]
        if type(used) is not int or not 0 <= used <= 2:
            return False
        if type(assisted) is not bool or (assisted and not used):
            return False
        if type(medal) is not int or not 0 <= medal <= 2 or (medal and not games[number]["cleared"]):
            return False
        # The first purchase always happened on a live, unfinished board,
        # independent of today's marks, retry status and best medal.
        if "clue" in entry and (not used or not valid_marks(
                entry["clue"], boards[number], cleared=False, max_misses=MAX_LIVES - 1)):
            return False
    return True


def valid_challenge(challenge):
    if type(challenge) is not dict or not challenge or challenge.keys() - {"13", "14", "15"}:
        return False
    for entry in challenge.values():
        if type(entry) is not dict or entry.keys() != {"tries", "bestMs"}:
            return False
        tries, best = entry["tries"], entry["bestMs"]
        if type(tries) is not int or not 1 <= tries < 2**31:
            return False
        if best is not None and (type(best) is not int or not 1 <= best < 2**53):
            return False
    return True


def valid_progress(progress, boards):
    if type(progress) is not dict or progress.keys() - {"rewards", "challenge"} != {"stage", "games"}:
        return False
    stage, games = progress["stage"], progress["games"]
    if type(stage) is not int or not 1 <= stage <= len(boards) or type(games) is not dict:
        return False
    if "challenge" in progress and not valid_challenge(progress["challenge"]):
        return False
    # Bind marks and any paid first hint to the very same edition of each stage.
    selected = {}
    for number, record in games.items():
        if number not in boards or type(record) is not dict or record.keys() != {"layout", "marks", "cleared"}:
            return False
        layout = record["layout"]
        if type(layout) is not str or layout not in boards[number] or type(record["cleared"]) is not bool:
            return False
        selected[number] = boards[number][layout]
        if not valid_marks(record["marks"], selected[number], cleared=record["cleared"]):
            return False
    return "rewards" not in progress or valid_rewards(progress["rewards"], games, selected)


def digest(key):
    return hashlib.sha256(key.encode("ascii")).digest()


def pin_digest(pin, salt):
    return hashlib.pbkdf2_hmac("sha256", pin.encode("ascii"), salt, 600_000)


def player_name(value):
    if type(value) is not str or any(unicodedata.category(c) in ("Cc", "Cs") for c in value):
        raise ValueError("Invalid name")
    value = value.strip(NAME_PADDING)
    # Bound normalization work even for a whole request body of combining marks.
    # One NFC code point has at most four code points in its canonical decomposition.
    if len(value) > 16 * 4:
        raise ValueError("Invalid name")
    name = unicodedata.normalize("NFC", value)
    if not 1 <= len(name) <= 16:
        raise ValueError("Invalid name")
    return name


def init_database(path):
    with closing(sqlite3.connect(path)) as db, db:
        # Add optional identities without rewriting any legacy profile or key.
        db.execute("BEGIN IMMEDIATE")
        db.execute("""CREATE TABLE IF NOT EXISTS profiles (
            key_hash BLOB PRIMARY KEY NOT NULL,
            revision INTEGER NOT NULL,
            progress TEXT NOT NULL
        )""")
        db.execute("""CREATE TABLE IF NOT EXISTS players (
            profile_hash BLOB PRIMARY KEY NOT NULL REFERENCES profiles(key_hash),
            name TEXT UNIQUE NOT NULL,
            avatar INTEGER NOT NULL,
            pin_salt BLOB NOT NULL,
            pin_hash BLOB NOT NULL
        )""")
        db.execute("""CREATE TABLE IF NOT EXISTS device_keys (
            key_hash BLOB PRIMARY KEY NOT NULL,
            profile_hash BLOB NOT NULL REFERENCES players(profile_hash)
        )""")


def resolve_profile(db, key):
    # All codes for a profile share one revision and one write budget.
    hashed = digest(key)
    row = db.execute("""SELECT key_hash FROM profiles WHERE key_hash = ?
                        UNION ALL SELECT profile_hash FROM device_keys WHERE key_hash = ?""",
                     (hashed, hashed)).fetchone()
    return row[0] if row else None


def create_profile(db, data, profile_hash=None):
    named = "name" in data
    if named:
        # Keep the slow work outside the SQLite write lock.
        salt = secrets.token_bytes(16)
        hashed = pin_digest(data["pin"], salt)
    db.execute("BEGIN IMMEDIATE")
    if named and db.execute("SELECT 1 FROM players WHERE name = ? OR profile_hash = ?",
                            (data["name"], profile_hash)).fetchone():
        return 409, {"error": "already_registered"}
    status, result = 200, {}
    if profile_hash is None:
        if db.execute("SELECT count(*) FROM profiles").fetchone()[0] >= MAX_PROFILES:
            return 429, {"error": "profile_limit"}
        key = secrets.token_hex(16)
        profile_hash = digest(key)
        db.execute("INSERT INTO profiles(key_hash, revision, progress) VALUES (?, 1, ?)",
                   (profile_hash, compact(data["progress"])))
        status, result = 201, {"key": key, "revision": 1, "progress": data["progress"]}
    if named:
        db.execute("""INSERT INTO players(profile_hash, name, avatar, pin_salt, pin_hash)
                      VALUES (?, ?, ?, ?, ?)""", (profile_hash, data["name"], data["avatar"], salt, hashed))
        result["player"] = {"name": data["name"], "avatar": data["avatar"]}
    return status, result


def needs_confirmation(previous, progress):
    # Challenge attempts accumulate independently, and a smaller time is better.
    challenge = progress.get("challenge", {})
    for size, before in previous.get("challenge", {}).items():
        after = challenge.get(size)
        if not after or after["tries"] < before["tries"]:
            return True
        if before["bestMs"] is not None and (after["bestMs"] is None or after["bestMs"] > before["bestMs"]):
            return True
    if "rewards" not in previous:
        return False
    if "rewards" not in progress:
        return True
    # A first purchase fixes the snapshot, including its absence on 1.3 saves.
    # Only an explicit conflict choice can replace it with another device's copy.
    stages = progress["rewards"]["stages"]
    return any(entry.get("clue") != stages.get(number, {}).get("clue")
               for number, entry in previous["rewards"]["stages"].items() if entry["used"])


def read_or_update(db, key_hash, update, *, replace_rewards=False):
    if update is not None:
        # Keep the version and record checks under the same write lock.
        db.execute("BEGIN IMMEDIATE")
    row = db.execute("""SELECT revision, progress, name, avatar FROM profiles
                        LEFT JOIN players ON profile_hash = key_hash
                        WHERE key_hash = ?""", (key_hash,)).fetchone()
    if row is None:
        return 401, {"error": "unauthorized"}
    result = {"revision": row[0], "progress": json.loads(row[1])}
    if row[2] is not None:
        result["player"] = {"name": row[2], "avatar": row[3]}
    if update is not None:
        # Even at the current revision an older tab may drop newer fields.
        progress = update["progress"]
        if update["revision"] != result["revision"] or (
                not replace_rewards and needs_confirmation(result["progress"], progress)):
            return 409, result
        db.execute("UPDATE profiles SET revision = revision + 1, progress = ? WHERE key_hash = ?",
                   (compact(progress), key_hash))
        result.update(revision=result["revision"] + 1, progress=progress)
    return 200, result


def login(db, data, server):
    if not server.logins.allow():
        return 429, {"error": "rate_limit"}
    row = db.execute("SELECT profile_hash, pin_salt, pin_hash FROM players WHERE name = ?",
                     (data["name"],)).fetchone()
    # Only registered profiles receive individual budgets. Unknown names share one.
    attempts = server.attempts[row[0] if row else None]
    if not attempts.allow():
        return 429, {"error": "rate_limit"}
    if not row or not secrets.compare_digest(pin_digest(data["pin"], row[1]), row[2]):
        return 401, {"error": "unauthorized"}
    attempts.reset()
    # A new random device code never reveals or invalidates an earlier one.
    key = secrets.token_hex(16)
    db.execute("BEGIN IMMEDIATE")
    db.execute("INSERT INTO device_keys(key_hash, profile_hash) VALUES (?, ?)", (digest(key), row[0]))
    status, result = read_or_update(db, row[0], None)
    if status == 200:
        result["key"] = key
    return status, result


class Window:
    """Bounded rolling budget for this small, single-process server, including proxies."""

    def __init__(self, limit, seconds):
        self.limit, self.seconds = limit, seconds
        self.events = deque()
        self.lock = threading.Lock()

    def allow(self):
        with self.lock:
            now = time.monotonic()
            while self.events and self.events[0] <= now - self.seconds:
                self.events.popleft()
            if len(self.events) >= self.limit:
                return False
            self.events.append(now)
            return True

    def reset(self):
        with self.lock:
            self.events.clear()


class Server(ThreadingHTTPServer):
    request_queue_size = 64

    def __init__(self, address, database, origin):
        self.boards = load_boards()
        self.database = database
        self.origin = origin
        self.requests = Window(3600, 60)
        self.creations = Window(32, 600)
        self.registrations = Window(32, 600)
        self.logins = Window(32, 60)
        # Behind a NAS proxy every device may have the same source address.
        # Allocate these only for authenticated profiles, bounded by MAX_PROFILES.
        self.writes = defaultdict(lambda: Window(300, 60))
        self.attempts = defaultdict(lambda: Window(5, 300))
        self.slots = threading.BoundedSemaphore(16)
        super().__init__(address, Handler)

    def process_request(self, request, client_address):
        # Let short bursts of page assets queue without creating unbounded threads.
        if not self.slots.acquire(timeout=0.5):
            self.shutdown_request(request)
            return
        try:
            request.settimeout(10)
            super().process_request(request, client_address)
        except Exception:
            self.slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.slots.release()

    def handle_error(self, request, client_address):
        # An exception can include arbitrary client input. Never dump a request.
        print("Request failed", flush=True)


def unique_fields(pairs):
    data = dict(pairs)
    if len(data) != len(pairs):
        raise ValueError("Duplicate fields")
    return data


class Handler(BaseHTTPRequestHandler):
    server_version = "Udoku"
    sys_version = ""

    def log_message(self, *args):
        pass  # Even the request line may contain a mistakenly pasted code.

    def send_error(self, code, message=None, explain=None):
        self.reply(code, {"error": "request_rejected"})

    def reply(self, code, body, content_type="application/json; charset=utf-8"):
        if not isinstance(body, bytes):
            body = compact(body).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "same-origin")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; "
                         "img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
        if code == 401:
            self.send_header("WWW-Authenticate", "Bearer")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def allowed_request(self):
        host = self.headers.get("Host", "").lower()
        match = re.fullmatch(HOST, host)
        if not match:
            return False
        # Never derive an origin from a caller-selected DNS name. Reverse
        # proxies may rewrite Host, so use the configured browser origin there.
        if not self.server.origin and match["name"] != "localhost":
            try:
                ip_address(match["name"].strip("[]"))
            except ValueError:
                return False
        # Portal links can open the public game document, never an API or asset.
        if (self.command in ("GET", "HEAD") and self.path in ("/", "/index.html")
                and self.headers.get("Sec-Fetch-Mode") == "navigate"
                and self.headers.get("Sec-Fetch-Dest", "document") == "document"):
            return True
        expected = self.server.origin or "http://" + host
        origin = self.headers.get("Origin")
        site = self.headers.get("Sec-Fetch-Site", "none")
        return site in ("none", "same-origin") and (origin is None or origin.lower() == expected.lower())

    def payload(self, required):
        if self.headers.get_content_type() != "application/json" or "Content-Encoding" in self.headers:
            self.send_error(415)
            return
        length = self.headers.get("Content-Length", "")
        if not re.fullmatch(r"[0-9]{1,10}", length):
            self.send_error(400)
            return
        if int(length) > MAX_BODY:
            self.send_error(413)
            return
        try:
            raw = self.rfile.read(int(length))
            if len(raw) != int(length):
                raise ValueError("Incomplete body")
            data = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_fields)
            if type(data) is not dict or data.keys() != required:
                raise ValueError("Invalid fields")
            if "revision" in data and (type(data["revision"]) is not int or
                                       not 1 <= data["revision"] < 2**53):
                raise ValueError("Invalid revision")
            if "progress" in data and not valid_progress(data["progress"], self.server.boards):
                raise ValueError("Invalid progress")
            if "name" in data:
                data["name"] = player_name(data["name"])
                if type(data["pin"]) is not str or not re.fullmatch(r"[0-9]{6}", data["pin"]):
                    raise ValueError("Invalid PIN")
            if "avatar" in data and (type(data["avatar"]) is not int or not 0 <= data["avatar"] <= 5):
                raise ValueError("Invalid avatar")
            return data
        except (ValueError, RecursionError):
            self.send_error(400)

    def api(self):
        server = self.server
        if not server.requests.allow():
            return self.send_error(429)
        if self.command not in API[self.path]:
            return self.send_error(405)
        try:
            with closing(sqlite3.connect(server.database)) as db, db:
                db.execute("PRAGMA foreign_keys = ON")
                attach = (self.path == "/api/players" and self.command == "POST"
                          and "Authorization" in self.headers)
                profile_hash = None
                if self.path == "/api/progress" or attach:
                    auth = re.fullmatch(r"Bearer ([0-9a-f]{32})", self.headers.get("Authorization", ""))
                    if not auth:
                        return self.send_error(401)
                    profile_hash = resolve_profile(db, auth[1])
                    if profile_hash is None:
                        return self.send_error(401)
                    if self.command == "PUT" and not server.writes[profile_hash].allow():
                        return self.send_error(429)
                if self.path == "/api/progress":
                    data = None
                    if self.command == "PUT":
                        data = self.payload({"revision", "progress"})
                        if data is None:
                            return
                    result = read_or_update(db, profile_hash, data,
                                            replace_rewards=self.headers.get("X-Udoku-Replace-Rewards") == "1")
                elif self.command == "GET":
                    rows = db.execute("SELECT name, avatar FROM players ORDER BY name")
                    result = 200, {"players": [{"name": name, "avatar": avatar} for name, avatar in rows]}
                elif self.path == "/api/players/login":
                    data = self.payload({"name", "pin"})
                    if data is None:
                        return
                    result = login(db, data, server)
                else:
                    required = set() if attach else {"progress"}
                    if self.path == "/api/players":
                        required.update(("name", "avatar", "pin"))
                    data = self.payload(required)
                    if data is None:
                        return
                    budget = server.registrations if attach else server.creations
                    if not budget.allow():
                        return self.send_error(429)
                    result = create_profile(db, data, profile_hash)
        except sqlite3.Error:
            return self.send_error(503)
        self.reply(*result)

    def dispatch(self):
        fields = ("Host", "Origin", "Authorization", "Content-Length", "Content-Type",
                   "Sec-Fetch-Site", "Sec-Fetch-Mode", "Sec-Fetch-Dest", "X-Udoku-Replace-Rewards")
        if "Transfer-Encoding" in self.headers or any(len(self.headers.get_all(k, [])) > 1 for k in fields):
            return self.send_error(400)
        if not self.allowed_request():
            return self.send_error(403)
        if self.path in API:
            return self.api()
        path = "/index.html" if self.path == "/" else self.path
        if path not in STATIC:
            return self.send_error(404)
        if self.command not in ("GET", "HEAD"):
            return self.send_error(405)
        file = ROOT / path[1:]
        if file.resolve() != file or not file.is_file():
            return self.send_error(404)
        self.reply(200, file.read_bytes(), STATIC[path])

    do_GET = do_POST = do_PUT = do_HEAD = do_OPTIONS = dispatch


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8080)
    parser.add_argument("--data-dir", type=Path, required=True)
    parser.add_argument("--origin", help="Exact browser origin for DNS names or a reverse proxy")
    args = parser.parse_args()
    if args.origin and not re.fullmatch(r"https?://" + HOST, args.origin):
        parser.error("--origin must be http(s)://host[:port] without a trailing slash")
    os.umask(0o077)
    args.data_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    database = args.data_dir / "udoku.sqlite3"
    init_database(database)
    with Server((args.host, args.port), database, args.origin) as server:
        print(f"Udoku listening on {args.host}:{server.server_port}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
