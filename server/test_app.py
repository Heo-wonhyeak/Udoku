"""Run from the project root with python3 -B -m unittest -v server.test_app."""

import hashlib
import http.client
import json
import re
import secrets
import sqlite3
import subprocess
import sys
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CREATE = "/api/profiles"
SAVE = "/api/progress"
PLAYERS = "/api/players"
LOGIN = "/api/players/login"
EMPTY = {"stage": 1, "games": {}}


def game(level, solved=False):
    layout = json.dumps([level["regions"], level["solution"]], separators=(",", ":"))
    n = level["n"]
    marks = "." * n ** 2
    if solved:
        correct = {row * n + col for row, col in enumerate(level["solution"])}
        marks = "".join("o" if i in correct else "x" for i in range(n ** 2))
    return {"layout": layout, "marks": marks, "cleared": solved}


class ApiTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        def read_levels(name):
            source = (ROOT / name).read_text(encoding="utf-8")
            return json.loads(source[source.index("["):source.rindex("]") + 1])

        cls.levels = read_levels("levels.js")
        cls.legacy = read_levels("legacy.js")

    def setUp(self):
        temporary = tempfile.TemporaryDirectory(dir=ROOT / "server")
        self.addCleanup(temporary.cleanup)
        self.folder = Path(temporary.name)
        self.pin = f"0{secrets.randbelow(100_000):05d}"
        self.start()
        self.addCleanup(self.stop)

    def start(self, *extra):
        self.process = subprocess.Popen(
            [sys.executable, "-B", "server/app.py", "--host", "127.0.0.1", "--port", "0",
             "--data-dir", str(self.folder), *extra],
            cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        )
        ready = self.process.stdout.readline()
        self.assertTrue(ready.startswith(b"Udoku listening on 127.0.0.1:"))
        self.port = int(ready.split(b":")[-1])
        self.origin = f"http://127.0.0.1:{self.port}"

    def stop(self):
        if self.process.poll() is None:
            self.process.terminate()
        output, _ = self.process.communicate(timeout=5)
        self.assertFalse(bool(output), "Unexpected request log or server error")

    def request(self, method, path, status, body=None, key=None, **headers):
        if body is not None:
            headers.setdefault("Content-Type", "application/json")
            if not isinstance(body, bytes):
                body = json.dumps(body)
        if key:
            headers["Authorization"] = "Bearer " + key
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            conn.request(method, path, body, headers)
            response = conn.getresponse()
            raw = response.read()
            self.assertIn(response.status, status if isinstance(status, tuple) else (status,))
            self.assertEqual(response.getheader("Cache-Control"), "no-store")
            self.assertIsNone(response.getheader("Access-Control-Allow-Origin"))
            if path.endswith(".js") and response.status == 200:
                self.assertEqual(response.getheader("Content-Type"), "text/javascript; charset=utf-8")
            if path == "/":
                self.assertIn("img-src 'self' data:", response.getheader("Content-Security-Policy"))
            issued = response.status == 201 or (path == LOGIN and response.status == 200)
            if path.startswith("/api") and not issued:
                self.assertFalse(bool(re.search(rb"[a-f0-9]{32}", raw)))
                if response.status >= 400 and (response.status != 409 or path != SAVE):
                    self.assertEqual(set(json.loads(raw)), {"error"})
            if key:
                self.assertFalse(key.encode() in raw)
            if path in (CREATE, SAVE, PLAYERS, LOGIN):
                data = json.loads(raw)
                if issued:
                    self.assertTrue(bool(re.fullmatch("[0-9a-f]{32}", data.get("key", ""))))
                self.assertFalse(any(k in data for k in ("pin", "pin_salt", "pin_hash", "key_hash")))
                return response.status, data
            return raw
        finally:
            conn.close()

    def create(self, progress=EMPTY):
        _, data = self.request("POST", CREATE, 201, {"progress": progress}, Origin=self.origin)
        self.assertEqual(set(data), {"key", "revision", "progress"})
        key = data.pop("key")
        self.assertTrue(bool(re.fullmatch("[0-9a-f]{32}", key)))
        self.assertEqual(data, {"revision": 1, "progress": progress})
        return key

    def test_legacy_database_registration_and_device_restart(self):
        self.stop()
        self.folder = self.folder / "legacy"
        self.folder.mkdir()
        database = self.folder / "udoku.sqlite3"
        key = secrets.token_hex(16)
        original = hashlib.sha256(key.encode()).digest()
        games = {str(i): game(level, solved=True) for i, level in enumerate(self.levels[:103], 1)}
        games["104"] = game(self.levels[103])
        games["104"]["marks"] = "x" + games["104"]["marks"][1:]
        progress = {"stage": 104, "games": games}
        raw = json.dumps(progress)
        with closing(sqlite3.connect(database)) as db, db:
            db.execute("""CREATE TABLE profiles (key_hash BLOB PRIMARY KEY NOT NULL,
                        revision INTEGER NOT NULL, progress TEXT NOT NULL)""")
            db.execute("INSERT INTO profiles VALUES (?, 41, ?)", (original, raw))
        self.start()
        saved = {"revision": 41, "progress": progress}
        self.assertEqual(self.request("GET", SAVE, 200, key=key)[1], saved)
        self.assertEqual(self.request("GET", PLAYERS, 200)[1], {"players": []})
        player = {"name": "별", "avatar": 0}
        registration = dict(player, pin=self.pin)
        self.request("POST", PLAYERS, 401, registration, secrets.token_hex(16))
        self.request("POST", PLAYERS, 401, dict(registration, progress=EMPTY), "invalid")
        self.request("POST", PLAYERS, 400, dict(registration, progress=EMPTY), key)
        self.assertEqual(self.request("POST", PLAYERS, 200, registration, key)[1], {"player": player})
        self.request("POST", PLAYERS, 409, dict(registration, name="달"), key)
        self.request("POST", PLAYERS, 409, dict(registration, progress=EMPTY))
        self.assertEqual(self.request("GET", PLAYERS, 200)[1], {"players": [player]})
        saved["player"] = player
        codes = {key}
        for _ in range(2):
            _, result = self.request("POST", LOGIN, 200, {"name": " 별 ", "pin": self.pin})
            device = result.pop("key")
            self.assertTrue(device not in codes)
            codes.add(device)
            self.assertEqual(result, saved)
        self.request("POST", PLAYERS, 409, dict(registration, name="달"), device)
        self.stop()
        with closing(sqlite3.connect(database)) as db:
            self.assertTrue(db.execute("SELECT * FROM profiles").fetchall() == [(original, 41, raw)])
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])
        stored = database.read_bytes()
        for code in codes:
            self.assertFalse(code.encode() in stored)
            self.assertTrue(hashlib.sha256(code.encode()).digest() in stored)
        self.assertFalse(self.pin.encode() in stored)
        self.start()
        for code in codes:
            self.assertEqual(self.request("GET", SAVE, 200, key=code)[1], saved)
        extended = {"stage": 301, "games": {**games, "301": game(self.levels[300])}}
        update = {"revision": 41, "progress": extended}
        expected = {"revision": 42, "progress": extended, "player": player}
        self.assertEqual(self.request("PUT", SAVE, 200, update, device)[1], expected)
        self.assertEqual(self.request("PUT", SAVE, 409, update, key)[1], expected)
        self.assertEqual(self.request("GET", SAVE, 200, key=key)[1], expected)

    def test_named_progress_normalization_and_separation(self):
        self.create()
        progress = {"stage": 19, "games": {"19": game(self.levels[18])}}
        first = {"name": "가" + "🌙" * 15, "avatar": 5}
        second = {"name": "나", "avatar": 1}
        name = " \ufeff \u1100\u1161" + "🌙" * 15 + "\u3000\ufeff"
        payload = dict(first, name=name, pin=self.pin, progress=progress)
        _, result = self.request("POST", PLAYERS, 201, payload)
        key = result.pop("key")
        saved = {"player": first, "revision": 1, "progress": progress}
        self.assertEqual(result, saved)
        self.request("POST", PLAYERS, 409, dict(payload, name=first["name"], avatar=3))
        _, other = self.request("POST", PLAYERS, 201, dict(second, pin=self.pin, progress=EMPTY))
        other_key = other.pop("key")
        self.assertEqual(other, {"player": second, "revision": 1, "progress": EMPTY})
        self.assertEqual(self.request("GET", PLAYERS, 200)[1], {"players": [first, second]})
        _, logged_in = self.request("POST", LOGIN, 200, {"name": name, "pin": self.pin})
        device = logged_in.pop("key")
        self.assertTrue(len({key, other_key, device}) == 3)
        self.assertEqual(logged_in, saved)
        self.request("PUT", SAVE, 400, dict(saved, player=second), device)
        self.request("PUT", SAVE, 200, {"revision": 1, "progress": progress}, device)
        self.assertEqual(self.request("GET", SAVE, 200, key=key)[1], dict(saved, revision=2))
        self.assertEqual(self.request("GET", SAVE, 200, key=other_key)[1], other)
        with closing(sqlite3.connect(self.folder / "udoku.sqlite3")) as db:
            rows = db.execute("SELECT pin_salt, pin_hash FROM players").fetchall()
            self.assertEqual(len(rows), 2)
            self.assertTrue(rows[0][0] != rows[1][0] and rows[0][1] != rows[1][1])
            for salt, hashed in rows:
                self.assertGreaterEqual(len(salt), 16)
                self.assertTrue(hashed == hashlib.pbkdf2_hmac("sha256", self.pin.encode(), salt, 600_000))

    def test_player_validation_and_proxy_origin(self):
        data = {"name": "구름", "avatar": 3, "pin": self.pin, "progress": EMPTY}
        for field, invalid in (
            ("name", (True, None, "", "  ", "\ufeff ", "🌙" * 17, "a\x00b", "a\x7f", "\u0085",
                      "a\nb", "\ud800", "\u0301" * 1000)),
            ("avatar", (True, False, -1, 6, "4", 2.0, None)),
            ("pin", (True, int(self.pin), self.pin[1:], self.pin + " ", "１" * 6, "a" * 6, None)),
            ("progress", (None, {"stage": 1001, "games": {}})),
        ):
            for invalid_value in invalid:
                self.request("POST", PLAYERS, 400, {**data, field: invalid_value})
                if field in ("name", "pin"):
                    self.request("POST", LOGIN, 400, {"name": data["name"], "pin": self.pin, field: invalid_value})
        self.request("POST", PLAYERS, 400, dict(data, revision=1))
        self.request("POST", LOGIN, 400, data)
        self.request("GET", LOGIN, 405)
        self.request("PUT", PLAYERS, 405, data)
        self.request("POST", PLAYERS, 415, data, **{"Content-Type": "text/plain"})
        self.request("POST", LOGIN, 400, b'{"name":"a","name":"b","pin":null}')
        self.stop()
        origin = "https://udoku.example.org"
        self.start("--origin", origin)
        creds = {"name": data["name"], "pin": self.pin}
        for method, path, body in (("GET", PLAYERS, None), ("POST", PLAYERS, data), ("POST", LOGIN, creds)):
            self.request(method, path, 403, body, Origin=self.origin)
            self.request(method, path, 403, body, Origin=origin, **{"Sec-Fetch-Site": "cross-site"})
        self.assertEqual(self.request("GET", PLAYERS, 200, Origin=origin)[1], {"players": []})
        self.request("POST", PLAYERS, 201, data, Origin=origin)
        self.request("POST", LOGIN, 200, creds, Origin=origin)

    def test_player_login_limits_and_bad_credentials(self):
        data = {"name": "달", "avatar": 2, "pin": self.pin, "progress": EMPTY}
        _, result = self.request("POST", PLAYERS, 201, data)
        key = result.pop("key")
        self.request("POST", PLAYERS, 201, dict(data, name="별"))
        wrong = {"name": "달", "pin": "1" + self.pin[1:]}
        _, unknown = self.request("POST", LOGIN, 401, dict(wrong, name="해"))
        for name in ("달", " 달", "달 ", "달", "달"):
            self.assertEqual(self.request("POST", LOGIN, 401, dict(wrong, name=name))[1], unknown)
        self.request("POST", LOGIN, 429, wrong)
        self.request("POST", LOGIN, 429, dict(wrong, pin=self.pin))
        self.assertEqual(self.request("GET", SAVE, 200, key=key)[1], result)
        self.request("POST", LOGIN, 200, {"name": "별", "pin": self.pin})
        with closing(sqlite3.connect(self.folder / "udoku.sqlite3")) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM device_keys").fetchone()[0], 1)

    def test_concurrent_registration_and_cross_code_saves(self):
        data = {"name": "동시", "avatar": 4, "pin": self.pin, "progress": EMPTY}
        barrier = threading.Barrier(2)

        def register(avatar):
            barrier.wait(timeout=5)
            return self.request("POST", PLAYERS, (201, 409), dict(data, avatar=avatar))

        with ThreadPoolExecutor(2) as pool:
            pairs = list(pool.map(register, [3, 4]))
        self.assertEqual(sorted(code for code, _ in pairs), [201, 409])
        created = dict(pairs)[201]
        key = created.pop("key")
        _, logged_in = self.request("POST", LOGIN, 200, {"name": data["name"], "pin": self.pin})
        device = logged_in.pop("key")
        self.assertEqual(logged_in, created)
        with closing(sqlite3.connect(self.folder / "udoku.sqlite3")) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM profiles").fetchone()[0], 1)

        def save(code):
            barrier.wait(timeout=5)
            progress = {"stage": 17 if code == key else 18, "games": {}}
            return self.request("PUT", SAVE, (200, 409), {"revision": 1, "progress": progress}, code)

        with ThreadPoolExecutor(2) as pool:
            pairs = list(pool.map(save, [key, device]))
        self.assertEqual(sorted(code for code, _ in pairs), [200, 409])
        self.assertEqual(dict(pairs)[200], dict(pairs)[409])
        self.assertEqual(dict(pairs)[200]["player"], created["player"])
        self.assertEqual(dict(pairs)[200]["revision"], 2)

    def test_concurrent_names_on_one_legacy_profile(self):
        key = self.create()
        barrier = threading.Barrier(2)

        def attach(name):
            barrier.wait(timeout=5)
            return self.request("POST", PLAYERS, (200, 409), {"name": name, "avatar": 1, "pin": self.pin}, key)

        with ThreadPoolExecutor(2) as pool:
            pairs = list(pool.map(attach, ["봄", "여름"]))
        self.assertEqual(sorted(status for status, _ in pairs), [200, 409])
        player = dict(pairs)[200]["player"]
        self.assertEqual(self.request("GET", PLAYERS, 200)[1], {"players": [player]})
        self.assertEqual(self.request("GET", SAVE, 200, key=key)[1],
                         {"player": player, "revision": 1, "progress": EMPTY})

    def test_restart_conflict_and_separate_profiles(self):
        key, other = self.create(), self.create()
        self.assertTrue(key != other)
        barrier = threading.Barrier(2)

        def change(stage):
            barrier.wait(timeout=5)
            return self.request("PUT", SAVE, (200, 409),
                                {"revision": 1, "progress": {"stage": stage, "games": {}}}, key)

        with ThreadPoolExecutor(2) as pool:
            results = list(pool.map(change, [2, 300]))
        self.assertEqual(sorted(status for status, _ in results), [200, 409])
        latest = dict(results)[200]
        self.assertEqual(latest["revision"], 2)
        self.assertEqual(latest["progress"]["stage"], 2 if results[0][0] == 200 else 300)
        self.assertEqual(dict(results)[409], latest)
        self.stop()
        stored = (self.folder / "udoku.sqlite3").read_bytes()
        for code in (key, other):
            self.assertFalse(code.encode() in stored)
            self.assertTrue(hashlib.sha256(code.encode()).digest() in stored)
        self.start()
        self.assertEqual(self.request("GET", SAVE, 200, key=key)[1], latest)
        self.assertEqual(self.request("GET", SAVE, 200, key=other)[1], {"revision": 1, "progress": EMPTY})
        self.assertEqual(self.request("PUT", SAVE, 409, {"revision": 1, "progress": EMPTY}, key)[1], latest)
        self.assertEqual(self.request("PUT", SAVE, 200, latest, key)[1]["revision"], 3)

    def test_two_players_same_board(self):
        a, b = self.create(), self.create()
        board = game(self.levels[0])
        record_a = dict(board, marks="x" + board["marks"][1:])
        record_b = dict(board, marks=board["marks"][:-1] + "x")
        saved_a = {"revision": 2, "progress": {"stage": 1, "games": {"1": record_a}}}
        saved_b = {"revision": 2, "progress": {"stage": 1, "games": {"1": record_b}}}
        for key, save in ((a, saved_a), (b, saved_b)):
            self.assertEqual(self.request("PUT", SAVE, 200, dict(save, revision=1), key)[1], save)
        self.stop()
        self.start()
        self.assertEqual(self.request("GET", SAVE, 200, key=a)[1], saved_a)
        self.assertEqual(self.request("GET", SAVE, 200, key=b)[1], saved_b)
        self.request("PUT", SAVE, 200, {"revision": 2, "progress": EMPTY}, a)
        self.assertEqual(self.request("GET", SAVE, 200, key=b)[1], saved_b)
        for path in ("/api", "/api/", CREATE, CREATE + "/", CREATE + "/1", SAVE + "/"):
            status = 405 if path == CREATE else 404
            self.request("GET", path, status, key=a)

    def test_v1_layouts_and_300_board_save(self):
        # Fingerprint of the 1.1.1 v1 layouts and mark lengths, before adding boards.
        original = [game(level) for level in self.levels[:300]]
        raw = json.dumps(original, separators=(",", ":")).encode()
        self.assertEqual(hashlib.sha256(raw).hexdigest(),
                         "3c1e7c038789f525b7fe0d5638027ceea24f2b5e6b1afe8b90904de2bc053298")
        progress = {"stage": 300, "games": {str(i): record for i, record in enumerate(original, 1)}}
        key = self.create(progress)
        self.stop()
        self.start()
        self.assertEqual(self.request("GET", SAVE, 200, key=key)[1], {"revision": 1, "progress": progress})

    def test_legacy_and_mixed_editions(self):
        self.assertEqual(len(self.legacy), 651)
        original = self.levels[:349] + self.legacy
        raw = json.dumps(original, separators=(",", ":")).encode()
        self.assertEqual(hashlib.sha256(raw).hexdigest(),
                         "5c756e7411ccb1425fb50c4da2c38afa0c06f925f6129e60228c9900dc64d83a")
        games = {str(i): game(level, solved=True) for i, level in enumerate(original, 1)}
        key = self.create({"stage": 1000, "games": games})
        # Alternate editions at the boundaries. First hints contain actual
        # answers, so both mark length and answer set must use the saved layout.
        stages = {}
        for i in (350, 399, 400, 999, 1000):
            level = self.levels[i - 1] if i in (399, 400, 999) else original[i - 1]
            clue = game(level, solved=True)["marks"].replace("o", ".", 1)
            games[str(i)] = dict(game(level), marks=clue, cleared=i != 1000)
            stages[str(i)] = {"used": 1, "assisted": True, "medal": 0, "clue": clue}
        rewards = {"candy": 0, "progress": 2, "streak": 0, "stages": stages}
        progress = {"stage": 1000, "games": games, "rewards": rewards,
                    "challenge": {"14": {"tries": 1, "bestMs": None}}}
        saved = {"revision": 2, "progress": progress}
        self.assertEqual(self.request("PUT", SAVE, 200, dict(saved, revision=1), key)[1], saved)
        self.stop()
        self.start()
        self.assertEqual(self.request("GET", SAVE, 200, key=key)[1], saved)
        for i, other in ((350, self.levels[349]), (399, original[398]), (400, original[399]),
                         (1000, self.levels[999])):
            number = str(i)
            swapped = game(other)
            wrong = dict(stages[number], clue=swapped["marks"])
            invalid = [
                dict(progress, games={**games, number: swapped}),
                dict(progress, rewards=dict(rewards, stages={**stages, number: wrong})),
                dict(progress, games={**games, number: dict(games[number], marks=swapped["marks"])}),
            ]
            for bad in invalid:
                self.request("PUT", SAVE, 400, dict(saved, progress=bad), key, **{"X-Udoku-Replace-Rewards": "1"})
        for number, record in (("349", game(self.legacy[0])), ("350", game(self.legacy[1])),
                               ("999", game(self.levels[-1])), ("1000", game(self.legacy[0]))):
            self.request("POST", CREATE, 400, {"progress": dict(EMPTY, games={number: record})})
        self.assertEqual(self.request("GET", SAVE, 200, key=key)[1], saved)

    def test_full_progress_login_restart_and_conflict(self):
        self.assertEqual(len(self.levels), 1000)
        self.assertEqual([level["n"] for level in self.levels[349:]], [11] * 50 + [12] * 601)
        # "false" is a byte longer than "true". Fill every board for the largest v1 save.
        games = {str(i): dict(game(level), marks="x" * level["n"] ** 2)
                 for i, level in enumerate(self.levels, 1)}
        progress = {"stage": 1000, "games": games}
        player = {"name": "🌙" * 16, "avatar": 5}
        payload = dict(player, pin=self.pin, progress=progress)
        _, created = self.request("POST", PLAYERS, 201, payload)
        key = created.pop("key")
        self.assertEqual(created, {"player": player, "revision": 1, "progress": progress})
        self.stop()
        self.start()
        _, login = self.request("POST", LOGIN, 200, {"name": player["name"], "pin": self.pin})
        device = login.pop("key")
        self.assertTrue(device != key)
        self.assertEqual(login, created)
        solved = {"stage": 1000, "games": {str(i): game(level, solved=True)
                                            for i, level in enumerate(self.levels, 1)}}
        latest = {"player": player, "revision": 2, "progress": solved}
        self.assertEqual(self.request("PUT", SAVE, 200, {"revision": 1, "progress": solved}, device)[1], latest)
        self.assertEqual(self.request("PUT", SAVE, 409, {"revision": 1, "progress": progress}, key)[1], latest)
        self.stop()
        self.start()
        for code in (key, device):
            self.assertEqual(self.request("GET", SAVE, 200, key=code)[1], latest)

    def test_full_rewards(self):
        # Both false flags take one more byte than true. Include the longest
        # stage number, all 1,000 first purchases and a fully escaped player name.
        games = {str(i): game(level) for i, level in enumerate(self.levels, 1)}
        stages = {number: {"used": 2, "assisted": False, "medal": 0, "clue": record["marks"]}
                  for number, record in games.items()}
        rewards = {"candy": 10, "progress": 4, "streak": 2, "stages": stages}
        challenge = {size: {"tries": 2**31 - 1, "bestMs": 2**53 - 1} for size in ("13", "14", "15")}
        progress = {"stage": 1000, "games": games, "rewards": rewards, "challenge": challenge}
        backup = json.dumps(progress, separators=(",", ":")).encode()
        self.assertEqual(len(backup), 624_584)
        player = {"name": "🌙" * 16, "avatar": 5}
        payload = dict(player, pin=self.pin, progress=progress)
        self.assertLessEqual(len(json.dumps(payload).encode()), 1024 * 1024)
        _, created = self.request("POST", PLAYERS, 201, payload)
        key = created.pop("key")
        self.assertEqual(created, {"player": player, "revision": 1, "progress": progress})
        self.stop()
        self.start()
        _, login = self.request("POST", LOGIN, 200, {"name": player["name"], "pin": self.pin})
        device = login.pop("key")
        self.assertEqual(login, created)
        update = {"revision": 1, "progress": progress}
        saved = self.request("PUT", SAVE, 200, update, device)[1]
        self.assertEqual(saved, dict(created, revision=2))
        self.assertEqual(self.request("GET", SAVE, 200, key=key)[1], saved)

    def test_challenge_only_and_explicit_replacement(self):
        first = {"tries": 1, "bestMs": None}
        started = dict(EMPTY, challenge={"13": first})
        key = self.create(started)
        other = self.create()
        result = {"tries": 2, "bestMs": 43210}
        runs = {"13": result, "15": first}
        latest = {"revision": 2, "progress": dict(EMPTY, challenge=runs)}
        self.assertEqual(self.request("PUT", SAVE, 200, dict(latest, revision=1), key)[1], latest)
        losses = [EMPTY, started, dict(EMPTY, challenge={"13": result})]
        for entry in (dict(result, tries=1), dict(result, bestMs=None), dict(result, bestMs=43211),
                      dict(result, tries=3, bestMs=43211)):
            losses.append(dict(EMPTY, challenge={**runs, "13": entry}))
        for changed in losses:
            update = dict(latest, progress=changed)
            self.assertEqual(self.request("PUT", SAVE, 409, update, key)[1], latest)
        improved = dict(EMPTY, challenge={**runs, "13": dict(result, bestMs=1), "14": first})
        saved = {"revision": 3, "progress": improved}
        self.assertEqual(self.request("PUT", SAVE, 200, dict(saved, revision=2), key)[1], saved)
        consent = {"X-Udoku-Replace-Rewards": "1"}
        self.assertEqual(self.request("PUT", SAVE, 409, latest, key, **consent)[1], saved)
        self.assertEqual(self.request("GET", SAVE, 200, key=other)[1], {"revision": 1, "progress": EMPTY})
        revert = {"revision": 3, "progress": EMPTY}
        self.assertEqual(self.request("PUT", SAVE, 200, revert, key, **consent)[1], dict(revert, revision=4))

    def test_invalid_challenge_preserves_revision(self):
        entry = {"tries": 1, "bestMs": 1}
        original = {"revision": 1, "progress": dict(EMPTY, challenge={"14": entry})}
        key = self.create(original["progress"])
        invalid = [None, False, [], {}, "13"]
        invalid.extend({"14": entry, name: entry} for name in ("12", "16", "013", "13.0", "__proto__"))
        invalid.extend({"14": value} for value in (None, [], {}, {"tries": 1}, {"bestMs": None},
                                                  dict(entry, marks="."), dict(entry, layout="[]")))
        for field, limit in (("tries", 2**31), ("bestMs", 2**53)):
            invalid.extend({"14": {**entry, field: value}} for value in (-1, 0, limit, False, True, 1.5, "1"))
        invalid.append({"14": dict(entry, tries=None)})
        for challenge in invalid:
            with self.subTest(challenge=challenge):
                progress = dict(EMPTY, challenge=challenge)
                self.request("POST", CREATE, 400, {"progress": progress})
                self.request("PUT", SAVE, 400, dict(original, progress=progress), key,
                             **{"X-Udoku-Replace-Rewards": "1"})
        self.assertEqual(self.request("GET", SAVE, 200, key=key)[1], original)

    def test_first_hint_snapshot_and_legacy_conflicts(self):
        board = game(self.levels[0])
        solved = game(self.levels[0], solved=True)
        # Two misses, n-1 hits, and a grey cross over the last correct cell.
        clue = solved["marks"].replace("x", "!", 2).replace("o", "x", 1)
        entry = {"used": 1, "assisted": True, "medal": 0}
        rewards = {"candy": 4, "progress": 0, "streak": 0, "stages": {"1": entry}}
        legacy = {"stage": 1, "games": {"1": board}, "rewards": rewards}
        old = self.create(legacy)
        key = self.create()
        first = dict(legacy, games={"1": dict(board, marks=clue)},
                     rewards=dict(rewards, stages={"1": dict(entry, clue=clue)}))
        update = {"revision": 1, "progress": first}
        latest = dict(update, revision=2)
        self.assertEqual(self.request("PUT", SAVE, 200, update, key)[1], latest)
        # A 1.3 purchase has no original clue. The second purchase cannot invent it.
        original = {"revision": 1, "progress": legacy}
        self.assertEqual(self.request("PUT", SAVE, 409, update, old)[1], original)
        second = dict(legacy, rewards=dict(rewards, candy=2, stages={"1": dict(entry, used=2)}))
        self.request("PUT", SAVE, 200, dict(original, progress=second), old)
        self.stop()
        self.start()
        self.assertEqual(self.request("GET", SAVE, 200, key=old)[1], {"revision": 2, "progress": second})
        self.assertEqual(self.request("GET", SAVE, 200, key=key)[1], latest)

        # Retries, a second purchase and medals can all arrive in one offline upload.
        crown = dict(entry, used=2, assisted=False, medal=2, clue=clue)
        progress = dict(first, games={"1": solved}, rewards=dict(rewards, candy=2, stages={"1": crown}))
        latest = {"revision": 3, "progress": progress}
        self.assertEqual(self.request("PUT", SAVE, 200, dict(latest, revision=2), key)[1], latest)
        for replacement in (entry, dict(crown, clue=board["marks"]), None):
            stages = {"1": replacement} if replacement else {}
            changed = dict(progress, rewards=dict(progress["rewards"], stages=stages))
            self.assertEqual(self.request("PUT", SAVE, 409, dict(latest, progress=changed), key)[1], latest)
        consent = {"X-Udoku-Replace-Rewards": "1"}
        replacement = {"revision": 3, "progress": legacy}
        self.assertEqual(self.request("PUT", SAVE, 409, dict(replacement, revision=2), key, **consent)[1], latest)
        self.assertEqual(self.request("PUT", SAVE, 200, replacement, key, **consent)[1], dict(replacement, revision=4))

    def test_invalid_clues_preserve_revision(self):
        board = game(self.levels[0], solved=True)
        marks = board["marks"]
        live = marks.replace("o", ".", 1)
        entry = {"used": 1, "assisted": False, "medal": 1, "clue": live}
        rewards = {"candy": 4, "progress": 0, "streak": 0, "stages": {"1": entry}}
        progress = {"stage": 1, "games": {"1": board}, "rewards": rewards}
        key = self.create(progress)
        invalid = [dict(entry, used=0), dict(entry, draft=live)]
        invalid.extend(dict(entry, clue=clue) for clue in (
            None, False, 1, [], {}, "", live[:-1], live + ".", live.replace(".", "?"),
            live.replace("x", "o", 1), live.replace("o", "!", 1), live.replace("x", "!", 3), marks))
        for value in invalid:
            with self.subTest(entry=value):
                bad = dict(progress, rewards=dict(rewards, stages={"1": value}))
                self.request("POST", CREATE, 400, {"progress": bad})
                self.request("PUT", SAVE, 400, {"revision": 1, "progress": bad}, key,
                             **{"X-Udoku-Replace-Rewards": "1"})
        self.assertEqual(self.request("GET", SAVE, 200, key=key)[1], {"revision": 1, "progress": progress})

    def test_rewards_and_legacy_replacement(self):
        games = {"1": game(self.levels[0], solved=True), "2": game(self.levels[1]),
                 "3": dict(game(self.levels[2]), cleared=True), "4": game(self.levels[3])}
        legacy = {"stage": 2, "games": games}
        key = self.create(legacy)
        stages = {"1": {"used": 0, "assisted": False, "medal": 1},
                  "2": {"used": 1, "assisted": True, "medal": 0},
                  "3": {"used": 2, "assisted": False, "medal": 2}}
        rewards = {"candy": 0, "progress": 0, "streak": 0, "stages": stages}
        progress = dict(legacy, rewards=rewards)
        latest = {"revision": 2, "progress": progress}
        self.assertEqual(self.request("PUT", SAVE, 200, dict(latest, revision=1), key)[1], latest)
        self.assertEqual(self.request("GET", SAVE, 200, key=key)[1], latest)
        # Losing the field is a conflict even if an old tab knows the latest revision.
        update = {"revision": 2, "progress": legacy}
        for headers in ({}, {"X-Udoku-Replace-Rewards": "0"}):
            self.assertEqual(self.request("PUT", SAVE, 409, update, key, **headers)[1], latest)
        consent = {"X-Udoku-Replace-Rewards": "1"}
        self.assertEqual(self.request("PUT", SAVE, 409, dict(update, revision=1), key, **consent)[1], latest)
        self.assertEqual(self.request("PUT", SAVE, 200, update, key, **consent)[1], dict(update, revision=3))
        self.assertEqual(self.request("GET", SAVE, 200, key=key)[1], dict(update, revision=3))

    def test_invalid_rewards_preserve_revision(self):
        base = {"stage": 1, "games": {"1": game(self.levels[0])}}
        rewards = {"candy": 5, "progress": 0, "streak": 0, "stages": {}}
        entry = {"used": 1, "assisted": True, "medal": 0}
        original = {"revision": 1, "progress": dict(base, rewards=rewards)}
        key = self.create(original["progress"])
        invalid = [None, [], {}, dict(rewards, extra=0), dict(rewards, stages=[])]
        invalid.extend({k: v for k, v in rewards.items() if k != omit} for omit in rewards)
        for field, upper in (("candy", 11), ("progress", 5), ("streak", 3)):
            invalid.extend({**rewards, field: value} for value in (-1, upper, True, 1.0, "1", None))
        for number in ("0", "01", "2", "1001", "1.0", "__proto__"):
            invalid.append(dict(rewards, stages={number: entry}))
        entries = [None, [], {}, dict(entry, extra=0), dict(entry, used=0)]
        entries.extend({k: v for k, v in entry.items() if k != omit} for omit in entry)
        for field in ("used", "medal"):
            entries.extend({**entry, field: value} for value in (-1, 3, False, 1.0, "1", None))
        entries.extend(dict(entry, assisted=value) for value in (0, 1, "true", None))
        entries.extend(dict(entry, medal=value) for value in (1, 2))
        invalid.extend(dict(rewards, stages={"1": value}) for value in entries)
        for value in invalid:
            with self.subTest(rewards=value):
                self.request("PUT", SAVE, 400, {"revision": 1, "progress": dict(base, rewards=value)}, key)
        self.request("POST", CREATE, 400, {"progress": dict(base, rewards=rewards, extra=1)})
        self.request("POST", PLAYERS, 400, {"name": "달", "pin": self.pin, "avatar": 0,
                                            "progress": dict(base, rewards=False)})
        self.assertEqual(self.request("GET", SAVE, 200, key=key)[1], original)

    def test_complete_save_replay_and_invalid_boards(self):
        records = {str(i): game(level) for i, level in enumerate(self.levels, 1)}
        records["300"]["cleared"] = True
        first = self.levels[0]
        records["1"] = game(first, solved=True)
        marks = records["1"]["marks"]
        data = {"stage": 1000, "games": records}
        key = self.create(data)
        self.assertEqual(self.request("GET", SAVE, 200, key=key)[1]["progress"], data)
        invalid = [{"stage": i, "games": {}} for i in (0, 1001, True, 1.5, "1")]
        invalid.extend([{"stage": 1, "games": []}, dict(EMPTY, extra=True)])
        blank = game(first)
        for name in ("01", "0", "1001", "1.0"):
            invalid.append({"stage": 1, "games": {name: blank}})
        for fields in ({"layout": "[]"}, {"layout": []}, {"layout": {}}, {"marks": ""}, {"marks": "?" * len(marks)},
                       {"marks": marks.replace("x", "o", 1)}, {"marks": marks.replace("o", "!", 1)},
                       {"marks": marks.replace("x", "!", 3), "cleared": True},
                       {"marks": marks.replace("o", ".").replace("x", "!", 4)},
                       {"marks": marks}, {"cleared": 1}, {"extra": False}):
            invalid.append({"stage": 1, "games": {"1": {**blank, **fields}}})
        for progress in invalid:
            self.request("PUT", SAVE, 400, {"revision": 1, "progress": progress}, key)
        for revision in (True, 0, 1.5, "1", 2**63):
            self.request("PUT", SAVE, 400, {"revision": revision, "progress": EMPTY}, key)
        self.assertEqual(self.request("GET", SAVE, 200, key=key)[1], {"revision": 1, "progress": data})

    def test_request_size_boundary(self):
        key = self.create()
        limit = 1024 * 1024
        # Creation must reject an oversized declaration before reading a body.
        self.request("POST", CREATE, 413, b"", **{"Content-Length": str(limit + 1)})
        update = {"revision": 1, "progress": {"stage": 1000, "games": {}}}
        body = json.dumps(update).encode().ljust(limit)
        self.request("PUT", SAVE, 413, body + b" ", key)
        self.assertEqual(self.request("GET", SAVE, 200, key=key)[1], {"revision": 1, "progress": EMPTY})
        self.assertEqual(self.request("PUT", SAVE, 200, body, key)[1], dict(update, revision=2))

    def test_requests_and_origin(self):
        payload = {"progress": EMPTY}
        for code in (None, "wrong", "0" * 32):
            self.request("GET", SAVE, 401, key=code)
            self.request("PUT", SAVE, 401, dict(payload, revision=1), code)
        for origin in ("null", "https://example.org", self.origin + ".invalid", self.origin.replace("http:", "https:")):
            self.request("POST", CREATE, 403, payload, Origin=origin)
        self.request("POST", CREATE, 403, payload, **{"Sec-Fetch-Site": "same-site"})
        self.request("OPTIONS", SAVE, 403, Origin="https://example.org")
        self.request("POST", CREATE, 415, payload, **{"Content-Type": "text/plain"})
        for raw in (b"\xff", b"{", b"[]", b'{"progress":null,"progress":{"stage":1,"games":{}}}'):
            self.request("POST", CREATE, 400, raw)
        self.request("GET", CREATE, 405)
        self.request("POST", SAVE, 405, payload)
        self.stop()
        self.start("--origin", "https://udoku.example.org")
        self.request("POST", CREATE, 403, payload, Origin=self.origin)
        self.request("POST", CREATE, 201, payload, Origin="https://udoku.example.org")

    def test_portal_navigation_only_opens_the_game(self):
        page = (ROOT / "index.html").read_bytes()
        for site in ("cross-site", "same-site"):
            navigation = {"Sec-Fetch-Site": site, "Sec-Fetch-Mode": "navigate",
                          "Sec-Fetch-Dest": "document"}
            self.assertEqual(self.request("GET", "/", 200, **navigation), page)
            self.assertEqual(self.request("GET", "/index.html", 200, **navigation), page)
            self.assertEqual(self.request("HEAD", "/", 200, **navigation), b"")
            self.request("GET", "/", 403, **{**navigation, "Sec-Fetch-Dest": "iframe"})
            self.request("GET", "/", 403, **{**navigation, "Sec-Fetch-Mode": "cors"})
            self.request("GET", "/sync.js", 403, **navigation)
            self.request("GET", SAVE, 403, **navigation)
            self.request("POST", CREATE, 403, {"progress": EMPTY}, **navigation)

    def test_direct_and_configured_origins(self):
        payload = {"progress": EMPTY}
        for name in ("localhost", "127.0.0.1", "[::1]"):
            host = f"{name}:{self.port}"
            self.request("POST", CREATE, 201, payload, Host=host, Origin="http://" + host)
        host = "udoku.example.org:8765"
        self.request("POST", CREATE, 403, payload, Host=host, Origin="http://" + host)
        self.request("GET", "/", 403, Host=host, **{"Sec-Fetch-Mode": "navigate"})
        self.stop()
        self.start("--origin", "http://" + host)
        self.request("POST", CREATE, 201, payload, Host=host, Origin="http://" + host)
        self.request("POST", CREATE, 403, payload, Host="other.example.org", Origin="http://other.example.org")

    def test_static_allowlist(self):
        names = ("index.html", "game.js", "style.css", "levels.js", "legacy.js", "challenge.js", "zoom.js",
                 "hints.js", "sync.js",
                 "assets/title.svg", "assets/pudding.svg", "assets/meadow.svg", "assets/usagi.png")
        for name in names:
            self.assertEqual(self.request("GET", "/" + name, 200), (ROOT / name).read_bytes())
        self.assertEqual(self.request("GET", "/", 200), (ROOT / "index.html").read_bytes())
        for path in ("/README.md", "/NAS.md", "/compose.yaml", "/server/app.py", "/Dockerfile",
                     "/assets/", "/assets/unknown.png", "/assets/../NAS.md", "/data/udoku.sqlite3",
                     "/api/progress?test=1", "/%2e%2e/server/app.py", "/puzzles/logic.mjs"):
            self.request("GET", path, 404)

    def test_separate_creation_and_save_budgets(self):
        a, b = self.create(), self.create()
        for _ in range(30):
            self.create()
        self.request("POST", CREATE, 429, {"progress": EMPTY})
        player = {"name": "바다", "avatar": 3, "pin": self.pin}
        self.request("POST", PLAYERS, 429, dict(player, progress=EMPTY))
        self.request("POST", PLAYERS, 200, player, a)
        _, logged_in = self.request("POST", LOGIN, 200, {"name": player["name"], "pin": self.pin})
        device = logged_in.pop("key")
        update = {"revision": 1, "progress": EMPTY}
        self.request("PUT", SAVE, 200, update, a)
        for _ in range(299):
            self.request("PUT", SAVE, 409, update, device)
        self.request("PUT", SAVE, 429, update, a)
        self.request("PUT", SAVE, 429, update, device)
        self.request("PUT", SAVE, 200, update, b)

    def test_profile_capacity_persists(self):
        for _ in range(4):
            for _ in range(32):
                key = self.create()
            self.stop()
            self.start()
        _, error = self.request("POST", CREATE, 429, {"progress": EMPTY})
        self.assertEqual(error.get("error"), "profile_limit")
        data = {"name": "정원", "avatar": 2, "pin": self.pin}
        self.request("POST", PLAYERS, 429, dict(data, progress=EMPTY))
        self.request("POST", PLAYERS, 200, data, key)
        self.request("POST", LOGIN, 200, {"name": data["name"], "pin": self.pin})
        self.request("PUT", SAVE, 200, {"revision": 1, "progress": EMPTY}, key)


if __name__ == "__main__":
    unittest.main()
