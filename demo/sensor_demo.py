#!/usr/bin/env python3
"""
AgriTwin sensor demo: behaves like a set of field modules reporting over HTTP.

Every module identifies itself exactly like real hardware would: its SERIAL number and its secret KEY
(sent in the x-device-key header). Nothing here talks to the database; everything goes through POST /api/ingest.

Only the Python standard library is used.

Quick start
    npm run seed:demo                       # creates a demo farm and writes demo/devices.json
    npm start                               # in another terminal
    python demo/sensor_demo.py              # in a third terminal, then open the dashboard

Useful options
    --url URL            server address (default http://localhost:3000, or $AGRITWIN_URL)
    --devices FILE       credentials written by `npm run seed:demo` / `npm run provision` (default demo/devices.json).
                         The file is re-read every round, so modules you provision later start reporting by themselves.
    --interval SEC       seconds between rounds (default 10; real modules use REPORT_INTERVAL_SECONDS, 300)
    --speed MIN          simulated minutes that pass per round (default 30, so a day takes ~8 minutes at 10 s)
    --dry SERIAL|none    one sensor starts dry and dries faster, so an alert appears soon (default: the last one)
    --rain-after SEC     make it rain after this many real seconds
    --heatwave           push temperatures above the heat-alert threshold in the afternoon
    --silence S:SEC      stop sending from serial S after SEC seconds (shows the "offline" alert)
    --once               send a single round and exit

For quick alert demos start the server with:  ALERT_INTERVAL_SECONDS=15 OFFLINE_MINUTES=1 npm start
"""

import argparse
import json
import math
import os
import random
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime

FIRMWARE = "1.0.3"


# --------------------------------------------------------------------------- simulated hardware
class Weather:
    """Weather shared by the whole field: a daily temperature cycle and occasional rain."""

    def __init__(self, start_minute, heatwave=False, rain_chance_per_hour=0.015):
        self.minute = start_minute  # simulated minutes since midnight (keeps counting past 1440)
        self.heatwave = heatwave
        self.rain_chance = rain_chance_per_hour
        self.rain_left_h = 0.0

    @property
    def hour(self):
        return (self.minute / 60.0) % 24

    def air_temp(self):
        # coolest around 03:00, warmest around 15:00
        t = 26 + 7 * math.sin(2 * math.pi * (self.hour - 9) / 24)
        if self.heatwave:
            t += 9
        if self.raining:
            t -= 4
        return t

    @property
    def raining(self):
        return self.rain_left_h > 0

    def start_rain(self, hours=None):
        self.rain_left_h = hours if hours is not None else random.uniform(1.0, 3.0)

    def advance(self, dt_min):
        dt_h = dt_min / 60.0
        if self.raining:
            self.rain_left_h = max(0.0, self.rain_left_h - dt_h)
        elif random.random() < self.rain_chance * dt_h:
            self.start_rain()
        self.minute += dt_min


class Module:
    """One sensor module in the field."""

    def __init__(self, serial, key, index, dry=False):
        self.serial = serial
        self.key = key
        self.moisture = random.uniform(30, 37) - (index % 3) * 1.2  # a little spatial variety
        self.dry_rate = random.uniform(0.8, 1.25)                    # sandier spots dry faster
        self.battery = random.uniform(3.9, 4.1)
        self.temp_offset = random.uniform(-1.0, 1.0)
        self.silenced = False
        if dry:
            self.moisture = random.uniform(22.6, 23.8)
            self.dry_rate *= 5.0

    def step(self, weather, dt_min):
        dt_h = dt_min / 60.0
        air = weather.air_temp()
        # evaporation grows with heat; rain soaks in
        self.moisture -= self.dry_rate * 0.45 * max(0.0, air - 10) / 20.0 * dt_h
        if weather.raining:
            self.moisture += random.uniform(4.0, 7.0) * dt_h
        self.moisture = min(52.0, max(6.0, self.moisture))
        self.battery = max(3.0, self.battery - 0.0006 * dt_h)

    def reading(self, weather):
        air = weather.air_temp() + self.temp_offset
        humidity = 80 - 2.2 * (air - 20) + (18 if weather.raining else 0)
        return {
            "serial": self.serial,
            "moisture": round(self.moisture + random.gauss(0, 0.15), 2),
            "temperature": round(air + random.gauss(0, 0.25), 2),
            "humidity": round(min(98.0, max(20.0, humidity + random.gauss(0, 1.5))), 1),
            "battery": round(self.battery + random.gauss(0, 0.005), 3),
            "fw": FIRMWARE,
            "rssi": int(random.gauss(-68, 6)),
        }


# --------------------------------------------------------------------------- HTTP
def post_reading(url, module, payload, retries=3):
    """POST one reading. Returns (status_code, body_dict). Retries on connection problems (e.g. a sleeping host)."""
    data = json.dumps(payload).encode()
    delay = 2
    for attempt in range(retries + 1):
        req = urllib.request.Request(
            url + "/api/ingest",
            data=data,
            method="POST",
            headers={"Content-Type": "application/json", "x-device-key": module.key},
        )
        try:
            with urllib.request.urlopen(req, timeout=15) as r:
                return r.status, json.loads(r.read() or b"{}")
        except urllib.error.HTTPError as e:
            try:
                body = json.loads(e.read() or b"{}")
            except ValueError:
                body = {}
            return e.code, body
        except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
            if attempt == retries:
                return 0, {"error": f"server not reachable ({getattr(e, 'reason', e)})"}
            print(f"  .. {module.serial}: server not reachable, retrying in {delay}s")
            time.sleep(delay)
            delay *= 2
    return 0, {}


def describe(status, body):
    if status == 200:
        return "ok"
    if status == 202:
        return "recognised, NOT CLAIMED yet (claim it in the app)"
    if status == 401:
        return "REJECTED: wrong serial or key"
    if status == 429:
        return "slow down (rate limited)"
    return f"error {status}: {body.get('error', '')}"


# --------------------------------------------------------------------------- main
def load_devices(path, limit):
    try:
        with open(path) as f:
            devices = json.load(f)
    except FileNotFoundError:
        sys.exit(f"{path} not found. Run `npm run seed:demo` (or `npm run provision`) first.")
    if not devices:
        sys.exit(f"{path} has no devices.")
    return devices[:limit] if limit else devices


def read_creds(path, limit):
    """Like load_devices, but never exits: used to pick up modules added while the script is running."""
    try:
        with open(path) as f:
            devices = json.load(f)
        return devices[:limit] if limit else devices
    except (OSError, ValueError):
        return None  # file missing or half-written: try again next round


def main():
    ap = argparse.ArgumentParser(description="AgriTwin sensor demo", formatter_class=argparse.RawDescriptionHelpFormatter, epilog=__doc__)
    ap.add_argument("--url", default=os.environ.get("AGRITWIN_URL", "http://localhost:3000"))
    ap.add_argument("--devices", default="demo/devices.json")
    ap.add_argument("--count", type=int, default=0, help="use only the first N devices")
    ap.add_argument("--interval", type=float, default=10.0)
    ap.add_argument("--speed", type=float, default=30.0)
    ap.add_argument("--dry", default=None)
    ap.add_argument("--rain-after", type=float, default=None)
    ap.add_argument("--heatwave", action="store_true")
    ap.add_argument("--silence", default=None, metavar="SERIAL:SECONDS")
    ap.add_argument("--once", action="store_true")
    args = ap.parse_args()

    url = args.url.rstrip("/")
    creds = load_devices(args.devices, args.count)

    dry_serial = creds[-1]["serial"] if args.dry is None else (None if args.dry.lower() == "none" else args.dry.upper())
    silence_serial, silence_after = None, None
    if args.silence:
        try:
            s, sec = args.silence.rsplit(":", 1)
            silence_serial, silence_after = s.upper(), float(sec)
        except ValueError:
            sys.exit("--silence expects SERIAL:SECONDS")

    now = datetime.now()
    weather = Weather(now.hour * 60 + now.minute, heatwave=args.heatwave)
    modules = [Module(c["serial"], c["key"], i, dry=(c["serial"] == dry_serial)) for i, c in enumerate(creds)]

    print(f"Sending to {url}/api/ingest as {len(modules)} module(s); a round every {args.interval:g}s = {args.speed:g} simulated minutes.")
    if dry_serial:
        print(f"{dry_serial} starts dry: expect a low-moisture alert soon.")
    print("Press Ctrl+C to stop.\n")

    started = time.time()
    rained = False
    n = 0
    try:
        while True:
            n += 1
            elapsed = time.time() - started
            if args.rain_after is not None and not rained and elapsed >= args.rain_after:
                weather.start_rain(2.0)
                rained = True
                print("  *** rain starts ***")

            # modules provisioned while the script runs (npm run provision) start reporting without a restart
            fresh = read_creds(args.devices, args.count)
            if fresh:
                known = {m.serial for m in modules}
                for c in fresh:
                    if c["serial"] not in known:
                        modules.append(Module(c["serial"], c["key"], len(modules), dry=(c["serial"] == dry_serial)))
                        print(f"  + picked up new module {c['serial']} from {args.devices}")

            weather.advance(args.speed)
            clock = f"{int(weather.hour):02d}:{int((weather.hour % 1) * 60):02d}"
            print(f"round {n}  simulated time {clock}  air {weather.air_temp():.1f} C{'  rain' if weather.raining else ''}")

            for m in modules:
                m.step(weather, args.speed)
                if silence_serial == m.serial and elapsed >= silence_after:
                    if not m.silenced:
                        print(f"  {m.serial}  *** going silent (simulating a failed module) ***")
                    m.silenced = True
                    continue
                payload = m.reading(weather)
                status, body = post_reading(url, m, payload)
                print(
                    f"  {m.serial}  moisture {payload['moisture']:5.1f}%  temp {payload['temperature']:4.1f}C  "
                    f"hum {payload['humidity']:4.1f}%  batt {payload['battery']:.2f}V  -> {describe(status, body)}"
                )
                if status == 401:
                    print("     (check that demo/devices.json belongs to this database)")
                time.sleep(0.05)

            if args.once:
                break
            time.sleep(args.interval)
    except KeyboardInterrupt:
        print("\nStopped.")


if __name__ == "__main__":
    main()
