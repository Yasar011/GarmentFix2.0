# GarmentFix 2.0

IoT monitoring for sewing machines on the factory floor.
An **Arduino Nano** reads the machine (motor encoder, vibration, temperature),
an **ESP32** shows status on an LCD + LED tower and uploads to **Firebase**,
and this **web dashboard** shows everything live.

## Dashboard

| Login | Page | What you see |
|---|---|---|
| `admin` / `123` | `admin.html` | Every machine: live state, RPM, temperature and vibration graphs (last 5 min), speed history, time in each state, running %, all requests, emergency banner |
| `needle` / `123` | `needle.html` | Needle-change requests by **line** and machine, waiting timers, "I'm going" / "Needle changed" buttons, sound alert, requests per line, response times |

> The login is a simple demo (passwords are in `assets/auth.js`). For real use,
> switch to Firebase Authentication and lock the database rules.

It is a plain static site (HTML + JavaScript, no build step):
Firebase JS SDK and Chart.js load from CDNs.

### Run locally

Any static web server works, for example:

```
python -m http.server 8000
```

then open http://localhost:8000

### Host on Vercel

1. Go to https://vercel.com and sign in with GitHub.
2. **Add New → Project**, pick the `GarmentFix2.0` repository, click **Import**.
3. Framework preset: **Other**. Leave build command and output directory empty.
4. Click **Deploy**. Every push to GitHub redeploys automatically.

## Firebase data layout (Realtime Database)

```
garmentfix/
  live/<machineId>        latest values, overwritten every 1 s by the ESP32
  history/<machineId>/    one record every 30 s and on every state change
  requests/<pushId>       needle / emergency button presses
```

Live / history record:

```json
{ "machine": "machine1", "line": "Line 1", "count": 15230, "dir": 1, "dirText": "FWD",
  "rpm": 3950, "state": 0, "stateText": "RUNNING", "tempC": 28.5, "vibration": 0.012,
  "ax": 0.02, "ay": -0.05, "az": 1.01, "nanoOnline": true, "updatedAt": 1764660000000 }
```

Machine states: `0` Running · `5` Stopped (RPM 0, under 2 min) · `3` Idle 2 min ·
`2` Emergency / breakage · `4` Needle change · `1` 2+ changes.

Request record:

```json
{ "type": "needle", "machine": "machine1", "line": "Line 1", "status": "pending",
  "requestedAt": 1764660000000, "acceptedAt": 1764660030000, "doneAt": 1764660200000,
  "doneBy": "needle room" }
```

`status` goes `pending` → `accepted` (needle room pressed "I'm going") → `done`
(needle room pressed "Needle changed", or the operator pressed the machine button again).

Test-mode database rules (open - anyone can read/write):

```json
{ "rules": { ".read": true, ".write": true } }
```

## Firmware

`firmware/` holds the Arduino sketches:

- `garmentfix_nano` - Arduino Nano: encoder (QEA D2, QEB D4), MPU6050 (A4/A5),
  MAX6675 K-type (CS D10, SCK D11, SO D12); sends `ENC:` lines on D9 at 115200.
- `garmentfix_esp32` - ESP32: receives on GPIO16, LCD (GPIO21/22), 10× WS2812B (GPIO23),
  buttons emergency GPIO26 / needle GPIO27, uploads to Firebase.

Fill in `WIFI_SSID`, `WIFI_PASSWORD`, `MACHINE_ID` and `LINE_NAME` in the ESP32 sketch before uploading.

### Wiring

| From | To |
|---|---|
| Encoder QEA / QEB / +5V / GND | Nano D2 / D4 / 5V / GND |
| MPU6050 VCC / GND / SDA / SCL | Nano 5V / GND / A4 / A5 |
| MAX6675 VCC / GND / CS / SCK / SO | Nano 5V / GND / D10 / D11 / D12 |
| Nano D9 | ESP32 GPIO16 (RX2) |
| Nano GND | ESP32 GND |
| LCD SDA / SCL / VCC / GND | ESP32 GPIO21 / GPIO22 / 3V3 / GND |
| WS2812B DIN / 5V / GND | ESP32 GPIO23 / 5V / GND |
| Emergency button | ESP32 GPIO26 ↔ GND |
| Needle button | ESP32 GPIO27 ↔ GND |
