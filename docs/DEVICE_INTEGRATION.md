# Device integration

How a sensor module identifies itself, how a farmer claims it, and how it sends data.

## Identity: three things per module

Created by `npm run provision` (the "factory" step). The database keeps only hashes of the secrets.

| | Example | Where it lives | Purpose |
|---|---|---|---|
| **Serial number** | `AGT-7K3M-92QX` | printed on the label / QR code, and in the firmware | the module's id everywhere in the app |
| **Claim code** | `K7M2-9QXA` | printed on the label only | typed once by the owner to claim the module |
| **Key** | `dk_Zr3…` (secret) | firmware only, never printed or shown | proves a reading really comes from that module |

Serials and claim codes avoid look-alike characters (no `O`, `I`, `L`, `U`) and are forgiving to type: case, spaces and dashes don't matter, and `O`/`0`, `I`/`L`/`1` mix-ups are accepted.

## Life of a module

```
provisioned  ──(owner enters serial + claim code in the app)──▶  active  ──(removed from farm)──▶  provisioned again
 (unclaimed)                                                      (in a farm,           (data deleted, can be
                                                                   data is stored)       claimed again by anyone with the code)
```

- **Unclaimed modules can already talk to the server.** Their readings are answered with `202` and *not* stored, which lets you confirm a module has Wi-Fi/connectivity before it is installed.
- Claiming places the module on the farm map. Wrong serial or code gives the same error for both mistakes, and attempts are rate limited.
- Releasing a module (removing it from a farm) deletes its readings from that farm. The module keeps its key, so it works for its next owner without re-flashing.

## Sending readings

```
POST https://<your-server>/api/ingest
Content-Type: application/json
x-device-key: dk_xxxxxxxxxxxxxxxxxxxx
```

```json
{ "serial": "AGT-7K3M-92QX", "moisture": 31.2, "temperature": 28.4, "humidity": 60, "battery": 3.9, "fw": "1.0.3", "rssi": -71 }
```

| Field | Required | Range | Unit |
|---|---|---|---|
| serial | yes | | |
| moisture, temperature, humidity | at least one | 0–100 %, −40–85 °C, 0–100 % | |
| battery | no | 0–6 | volts |
| fw | no | up to 24 characters | firmware version |
| rssi | no | −130–0 | dBm |

Unknown fields are ignored. The timestamp is set by the server, so modules need no clock.

### Replies

| Status | Meaning |
|---|---|
| `200` `{"ok":true,"claimed":true,"ts":…,"intervalSec":300}` | stored. `intervalSec` is how often the server would like readings |
| `202` `{"ok":true,"claimed":false,…}` | module recognised but not claimed yet; nothing stored |
| `400` | missing or invalid fields, or a value out of range |
| `401` | unknown serial or wrong key |
| `429` | too many readings; wait (`Retry-After` header). Limit: one reading per device every 2 s |
| `5xx` / no answer | server asleep or restarting: retry with backoff (a free host can take about a minute) |

A **physical** module that has been silent for 15 minutes (`OFFLINE_MINUTES`) raises an *offline* alert, and so does one that never reported after being claimed. A battery below 3.3 V raises a *battery* alert.

## Examples

curl:
```bash
curl -X POST http://localhost:3000/api/ingest \
  -H 'Content-Type: application/json' -H 'x-device-key: dk_xxx' \
  -d '{"serial":"AGT-7K3M-92QX","moisture":28.5,"temperature":27.1}'
```

ESP32 (Arduino):
```cpp
#include <WiFi.h>
#include <HTTPClient.h>

const char* URL = "https://your-app.onrender.com/api/ingest";
const char* SERIAL_NO = "AGT-7K3M-92QX";
const char* KEY = "dk_xxx";   // flashed at the factory

int sendReading(float moisture, float tempC, float battery) {
  HTTPClient http;
  http.begin(URL);                       // for https, use WiFiClientSecure and the server's certificate
  http.addHeader("Content-Type", "application/json");
  http.addHeader("x-device-key", KEY);
  String body = String("{\"serial\":\"") + SERIAL_NO + "\",\"moisture\":" + moisture +
                ",\"temperature\":" + tempC + ",\"battery\":" + battery + "}";
  int code = http.POST(body);
  http.end();
  return code;                           // 200 stored, 202 not claimed yet, 401 bad key...
}
```
Report every 5–15 minutes and deep-sleep in between. Calibrate raw ADC values to % volumetric moisture on the device before sending.

## Try it without hardware

```bash
npm run seed:demo            # demo account + farm + 8 claimed modules, secrets in demo/devices.json
npm start
python demo/sensor_demo.py   # behaves like 8 modules in a field
```

See `python demo/sensor_demo.py --help` for rain, heat-wave, dry-sensor and "module goes silent" scenarios. To see the alerts quickly, start the server with `ALERT_INTERVAL_SECONDS=15 OFFLINE_MINUTES=1 npm start`.

## Gateways (LoRaWAN, cellular, etc.)

Have the gateway or network server (for example a The Things Network webhook) forward each decoded reading to the same endpoint, one request per module, using that module's serial and key.
