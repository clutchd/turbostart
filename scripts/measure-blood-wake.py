#!/usr/bin/env python3
"""Measure suspended Sprite -> verified Blood response. Uses only the QA sandbox.

Run with SPRITES2_API_TOKEN in the environment. The sandbox must be suspended
and reserved for this run. Results are JSON Lines with wall timings in ms.
A preconnected trial opens TLS only and verifies suspension again before the
request. The API race never replays the public request.
"""
import argparse
import http.client
import json
import os
import ssl
import time
from concurrent.futures import ThreadPoolExecutor

NAME = "ts-blood-preview"
HOST = NAME + "-b7t4l.sprites.app"
MODES = ("direct", "preconnected", "race-fresh", "race-reused")
CONTEXT = ssl.create_default_context()


def connection(host):
    return http.client.HTTPSConnection(host, timeout=20, context=CONTEXT)


def elapsed(start):
    return round(1000 * (time.monotonic() - start), 2)


class Sprite:
    def __init__(self, token):
        self.headers = {
            "Authorization": "Bearer " + token,
            "Sprites-Api-Beta": "2026-12-01",
        }
        self.api = connection("api.sprites.dev")

    def call(self, action=""):
        self.api.request("POST" if action else "GET", "/v1/sprites/" + NAME + action,
                         headers=self.headers)
        response = self.api.getresponse()
        body = response.read()
        if response.status // 100 != 2:
            raise RuntimeError(f"Fly API {action} returned {response.status}")
        return body

    def metadata(self):
        data = json.loads(self.call())
        sprite = data.get("data", data)
        if not (sprite["name"] == NAME and sprite["url"] == "https://" + HOST
                and "blood-preview" in sprite["labels"]
                and sprite["config"]["auto_idle"] == "suspend"):
            raise RuntimeError("Unexpected target. Aborting.")
        return sprite

    def suspend(self):
        requested = False
        for _ in range(30):
            status = self.metadata()["status"]
            if status == "suspended":
                return
            if status == "running" and not requested:
                self.call("/suspend")
                requested = True
            time.sleep(.3)
        raise RuntimeError("Could not confirm suspension")

    def start(self, start):
        body = self.call("/start")
        events = [json.loads(line) for line in body.splitlines() if line]
        if not events or events[-1].get("status") != "running" or any(e.get("error") for e in events):
            raise RuntimeError("Fly did not confirm start")
        return elapsed(start)


def lookup(client, start):
    client.request("GET", "/api/public/availability?handle=acme",
                   headers={"Cache-Control": "no-cache"})
    response = client.getresponse()
    data = response.read()
    ms = elapsed(start)
    if response.status != 200 or json.loads(data).get("available") is not True:
        raise RuntimeError(f"Unexpected sandbox response ({response.status})")
    return ms


def trial(sprite, pool, mode):
    sprite.suspend()
    time.sleep(.4)
    client = connection(HOST)
    try:
        if mode == "preconnected":
            client.connect()
        before = sprite.metadata()
        if before["status"] != "suspended":
            raise RuntimeError("Sandbox already awake")
        if mode == "race-fresh":
            sprite.api.close()
        if mode == "race-reused" and not sprite.api.sock:
            raise RuntimeError("No Fly API connection to reuse")
        start = time.monotonic()
        race = pool.submit(sprite.start, start) if mode.startswith("race") else None
        try:
            if not client.sock:
                client.connect()
            connected = elapsed(start)
            ready = lookup(client, start)
        finally:
            resumed = race.result() if race else None
        warm = lookup(client, time.monotonic())
    finally:
        client.close()
    after = sprite.metadata()
    last = after["last_start"]
    if (after["status"] != "running" or last["from"] != "suspended" or not last["resumed"]
            or last["at_ms"] <= (before.get("last_start") or {}).get("at_ms", 0)):
        raise RuntimeError("Fly did not confirm a new resume from suspension")
    return dict(mode=mode, connected_ms=connected, response_ms=ready, start_ms=resumed, warm_ms=warm)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rounds", type=int, choices=range(1, 11), default=3)
    parser.add_argument("--modes", nargs="+", choices=MODES, default=MODES)
    args = parser.parse_args()
    sprite = Sprite(os.environ["SPRITES2_API_TOKEN"])
    if sprite.metadata()["status"] != "suspended":
        raise SystemExit("Sandbox in use. Aborting.")
    try:
        with ThreadPoolExecutor(1) as pool:
            for i in range(args.rounds):
                for j in range(len(args.modes)):
                    mode = args.modes[(i + j) % len(args.modes)]
                    print(json.dumps(trial(sprite, pool, mode)), flush=True)
    finally:
        sprite.api.close()
        sprite.suspend()
        sprite.api.close()


if __name__ == "__main__":
    main()
