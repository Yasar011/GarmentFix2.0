// ===== GarmentFix - ESP32 Gateway (3.3V side) =====
// - Receives from the Nano on GPIO16 (Nano D9 -> GPIO16, common GND):
//     ENC:<count>:<dir>:<rpm>:<state>:<tempC>:<vib>:<ax>:<ay>:<az>
// - LCD (GPIO21 SDA / GPIO22 SCL), 10 WS2812B LEDs (GPIO23)
// - Buttons: GPIO26 = emergency (state 2), GPIO27 = needle change (state 4)
// - Uploads to Firebase Realtime Database (project: apparel-maintenance):
//     /garmentfix/live/<MACHINE_ID>               every 1 s
//     /garmentfix/history/<MACHINE_ID>            every 30 s + on every state change
//     /garmentfix/requests                        needle / emergency button requests
//
// Machine states (LCD / LEDs / Firebase):
//   0 RUNNING        motor turning           -> solid GREEN
//   5 STOPPED        RPM 0, less than 2 min  -> solid YELLOW
//   3 IDLE 2 MIN     RPM 0 for 2 minutes     -> YELLOW + RED flash
//   2 EMERGENCY      button GPIO26           -> RED flash
//   4 NEEDLE CHANGE  button GPIO27           -> BLUE flash
//   1 2+ CHANGES     (not used now)          -> RED/YELLOW/GREEN

#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <Wire.h>
#include <LiquidCrystal_I2C.h>
#include <Adafruit_NeoPixel.h>

// ---------------- FILL IN YOUR DETAILS ----------------
#define WIFI_SSID      "YOUR_WIFI_NAME"   // must match the hotspot name EXACTLY (see WiFi scan at boot)
#define WIFI_PASSWORD  "YOUR_WIFI_PASSWORD"
#define API_KEY        "AIzaSyBUbE6WtnWnHQsCul_5bDDPHz78jlaHCxs"
#define DATABASE_URL   "https://apparel-maintenance-default-rtdb.firebaseio.com"
#define USE_AUTH       0   // 0 = OPEN database (test mode), 1 = log in with the user below
#define USER_EMAIL     "YOUR_DEVICE_USER_EMAIL"
#define USER_PASSWORD  "YOUR_DEVICE_USER_PASSWORD"
#define MACHINE_ID     "machine1"   // unique per machine (letters/numbers, no spaces)
#define LINE_NAME      "Line 1"     // production line this machine is on (shown on the dashboard)
// -------------------------------------------------------

const unsigned long LIVE_INTERVAL_MS    = 1000;
const unsigned long HISTORY_INTERVAL_MS = 30000;
const unsigned long NANO_TIMEOUT_MS     = 2000;
const unsigned long TOKEN_LIFETIME_MS   = 50UL * 60UL * 1000UL;

#define NANO_RX_PIN 16
#define NANO_TX_PIN 17     // not used
#define NANO_BAUD   115200 // must match LINK_BAUD on the Nano

#define LED_PIN        23
#define NUM_LEDS       10
#define LED_BRIGHTNESS 40

#define LCD_COLS 16
#define LCD_ROWS 2

#define BTN_EMERGENCY   26
#define BTN_NEEDLE      27

#define STATE_RUNNING   0
#define STATE_CHANGES   1
#define STATE_EMERGENCY 2
#define STATE_IDLE      3
#define STATE_NEEDLE    4
#define STATE_STOPPED   5

LiquidCrystal_I2C *lcd = nullptr;
Adafruit_NeoPixel strip(NUM_LEDS, LED_PIN, NEO_GRB + NEO_KHZ800);

// ---------------- shared machine data ----------------
struct MachineData {
  long count;
  int dir;
  long rpm;
  int state;
  unsigned long lastRx;
  bool valid;
  float tempC;     // -999 = thermocouple not connected
  float vib;       // -1 = MPU6050 not found
  float ax, ay, az;
};

MachineData machine = {0, 0, 0, 0, 0, false, -999, -1, 0, 0, 0};
portMUX_TYPE dataMux = portMUX_INITIALIZER_UNLOCKED;
volatile bool cloudOk = false;
volatile int alertState = 0;

// Button requests waiting to be sent to Firebase (index = state code 2 or 4)
volatile bool reqOpen[5]  = {false, false, false, false, false};
volatile bool reqClose[5] = {false, false, false, false, false};

// Nano link diagnostics
unsigned long nanoBytes = 0;
unsigned long nanoNoise = 0;
unsigned long nanoBadLines = 0;
char lastBadLine[64] = "";

// Turns the Nano's state into what we show: button alert first, then RUNNING vs STOPPED
int effectiveState(int nanoState, int dir) {
  int alert = alertState;
  if (alert != 0) return alert;
  if (nanoState == STATE_RUNNING && dir == 0) return STATE_STOPPED;   // RPM 0 but not 2 min yet
  return nanoState;
}

MachineData getMachine() {
  MachineData d;
  portENTER_CRITICAL(&dataMux);
  d = machine;
  portEXIT_CRITICAL(&dataMux);
  d.state = effectiveState(d.state, d.dir);
  return d;
}

bool nanoOnline(const MachineData &d) {
  return d.valid && (millis() - d.lastRx < NANO_TIMEOUT_MS);
}

const char *dirText(int dir) {
  if (dir > 0) return "FWD";
  if (dir < 0) return "REV";
  return "STP";
}

const char *stateText(int s) {
  switch (s) {
    case STATE_RUNNING:   return "RUNNING";
    case STATE_CHANGES:   return "2+ CHANGES";
    case STATE_EMERGENCY: return "EMERGENCY";
    case STATE_IDLE:      return "IDLE 2 MIN";
    case STATE_NEEDLE:    return "NEEDLE CHANGE";
    case STATE_STOPPED:   return "STOPPED";
  }
  return "UNKNOWN";
}

const char *wifiReason(wl_status_t s) {
  switch (s) {
    case WL_CONNECTED:       return "CONNECTED";
    case WL_NO_SSID_AVAIL:   return "NOT CONNECTED - hotspot name not found";
    case WL_CONNECT_FAILED:  return "NOT CONNECTED - wrong password?";
    case WL_CONNECTION_LOST: return "NOT CONNECTED - connection lost";
    case WL_DISCONNECTED:    return "NOT CONNECTED - trying...";
    case WL_IDLE_STATUS:     return "NOT CONNECTED - starting...";
    default:                 return "NOT CONNECTED";
  }
}

// ---------------- Nano serial receive ----------------
char lineBuf[96];
uint8_t lineLen = 0;

void handleLine(const char *line) {
  long c, r;
  int d, s;
  float t, v, x, y, z;
  bool ok = sscanf(line, "ENC:%ld:%d:%ld:%d:%f:%f:%f:%f:%f", &c, &d, &r, &s, &t, &v, &x, &y, &z) == 9 &&
            d >= -1 && d <= 1 && r >= 0 && s >= 0 && s <= 4;
  if (!ok) {
    nanoBadLines++;
    strncpy(lastBadLine, line, sizeof(lastBadLine) - 1);
    lastBadLine[sizeof(lastBadLine) - 1] = '\0';
    return;
  }

  unsigned long now = millis();
  portENTER_CRITICAL(&dataMux);
  machine.count = c;
  machine.dir = d;
  machine.rpm = r;
  machine.state = s;
  machine.lastRx = now;
  machine.valid = true;
  machine.tempC = t;
  machine.vib = v;
  machine.ax = x;
  machine.ay = y;
  machine.az = z;
  portEXIT_CRITICAL(&dataMux);

  Serial.printf("RX: %s %ldrpm %s  T:%.1fC  Vib:%.3fg  X:%.2f Y:%.2f Z:%.2f\n",
                dirText(d), r, stateText(effectiveState(s, d)), t, v, x, y, z);
}

void readNano() {
  while (Serial2.available()) {
    int ch = Serial2.read();
    nanoBytes++;
    if (ch == '\n') {
      lineBuf[lineLen] = '\0';
      if (lineLen > 0) handleLine(lineBuf);
      lineLen = 0;
    } else if (ch == '\r') {
      // ignore
    } else if (ch < 32 || ch > 126) {
      nanoNoise++;
      lineLen = 0;
    } else if (lineLen < sizeof(lineBuf) - 1) {
      lineBuf[lineLen++] = (char)ch;
    } else {
      lineLen = 0;
    }
  }
}

// ---------------- LCD ----------------
void lcdLine(uint8_t row, const char *text) {
  if (!lcd) return;
  char buf[LCD_COLS + 1];
  snprintf(buf, sizeof(buf), "%-*s", LCD_COLS, text);
  lcd->setCursor(0, row);
  lcd->print(buf);
}

void updateLcd(const MachineData &d, bool online) {
  char cloud = (WiFi.status() != WL_CONNECTED) ? '?' : (cloudOk ? '*' : '!');
  char l0[32], l1[32];
  snprintf(l0, sizeof(l0), "%s %5ldRPM   %c", dirText(d.dir), d.rpm, cloud);

  if (alertState != 0)  snprintf(l1, sizeof(l1), "%s", stateText(alertState));
  else if (!d.valid)    snprintf(l1, sizeof(l1), "WAITING NANO...");
  else if (!online)     snprintf(l1, sizeof(l1), "NANO NO DATA!");
  else {
    int page = (millis() / 2000) % 3;
    if (page == 0) {
      snprintf(l1, sizeof(l1), "%s", stateText(d.state));
    } else if (page == 1) {
      snprintf(l1, sizeof(l1), "CNT:%ld", d.count);
    } else {
      char tbuf[8], vbuf[8];
      if (d.tempC <= -900) snprintf(tbuf, sizeof(tbuf), "--");
      else                 snprintf(tbuf, sizeof(tbuf), "%.0fC", d.tempC);
      if (d.vib < 0)       snprintf(vbuf, sizeof(vbuf), "--");
      else                 snprintf(vbuf, sizeof(vbuf), "%.2fg", d.vib);
      snprintf(l1, sizeof(l1), "T:%s V:%s", tbuf, vbuf);
    }
  }
  lcdLine(0, l0);
  lcdLine(1, l1);
}

// ---------------- LEDs ----------------
void updateLeds(int state, bool online) {
  unsigned long t = millis();
  bool fast = (t / 250) % 2;
  bool slow = (t / 500) % 2;

  const uint32_t RED    = strip.Color(255, 0, 0);
  const uint32_t GREEN  = strip.Color(0, 255, 0);
  const uint32_t YELLOW = strip.Color(255, 150, 0);
  const uint32_t BLUE   = strip.Color(0, 0, 255);
  const uint32_t WHITE  = strip.Color(120, 120, 120);
  const uint32_t OFF    = 0;
  const uint32_t RYG[3] = {RED, YELLOW, GREEN};

  for (int i = 0; i < NUM_LEDS; i++) {
    uint32_t c = OFF;
    if (!online) {
      c = (i == 0 && slow) ? WHITE : OFF;           // no data from Nano: LED 1 blinks white
    } else {
      switch (state) {
        case STATE_RUNNING:   c = GREEN; break;                         // running
        case STATE_STOPPED:   c = YELLOW; break;                        // stopped (< 2 min)
        case STATE_CHANGES:   c = RYG[(i + t / 300) % 3]; break;        // 2+ changes
        case STATE_EMERGENCY: c = fast ? RED : OFF; break;              // emergency / breakage
        case STATE_IDLE:      c = slow ? YELLOW : RED; break;           // idle 2 min
        case STATE_NEEDLE:    c = slow ? BLUE : OFF; break;             // needle change
      }
    }
    strip.setPixelColor(i, c);
  }
  strip.show();
}

// ---------------- Firebase (REST API) ----------------
String idToken;
unsigned long tokenTime = 0;
WiFiClientSecure dbClient;
HTTPClient dbHttp;

String jsonField(const String &json, const char *key) {
  String k = "\"";
  k += key;
  k += "\"";
  int i = json.indexOf(k);
  if (i < 0) return "";
  i = json.indexOf(':', i + k.length());
  if (i < 0) return "";
  i = json.indexOf('"', i);
  if (i < 0) return "";
  int j = json.indexOf('"', i + 1);
  if (j < 0) return "";
  return json.substring(i + 1, j);
}

bool firebaseSignIn() {
  WiFiClientSecure authClient;
  authClient.setInsecure();
  HTTPClient http;
  String url = "https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=";
  url += API_KEY;
  if (!http.begin(authClient, url)) return false;
  http.addHeader("Content-Type", "application/json");
  String body = "{\"email\":\"";
  body += USER_EMAIL;
  body += "\",\"password\":\"";
  body += USER_PASSWORD;
  body += "\",\"returnSecureToken\":true}";
  int code = http.POST(body);
  String resp = http.getString();
  http.end();
  if (code != 200) {
    Serial.printf("Firebase sign-in failed (%d): %s\n", code, resp.c_str());
    return false;
  }
  idToken = jsonField(resp, "idToken");
  if (idToken.length() == 0) return false;
  tokenTime = millis();
  Serial.println("Firebase sign-in OK");
  return true;
}

// Sends one request to Firebase; the reply body is stored in resp
bool firebaseSend(const char *method, const String &path, const String &json, String &resp) {
  String url = DATABASE_URL;
  url += path;
  url += ".json";
  if (USE_AUTH) {
    url += "?auth=";
    url += idToken;
  }
  if (!dbHttp.begin(dbClient, url)) return false;
  dbHttp.addHeader("Content-Type", "application/json");
  int code = dbHttp.sendRequest(method, json);
  resp = (code > 0) ? dbHttp.getString() : "";
  if (code != 200) {
    Serial.printf("Firebase %s %s failed (%d): %s\n", method, path.c_str(), code, resp.c_str());
  }
  dbHttp.end();
  if (code == 401) {
    if (USE_AUTH) idToken = "";
    else Serial.println("Firebase refused the write (401): set Realtime Database rules to open (.read/.write = true)");
  }
  return code == 200;
}

bool firebaseWrite(const char *method, const String &path, const String &json) {
  String resp;
  return firebaseSend(method, path, json, resp);
}

String buildJson(const MachineData &d, bool online, const char *timeKey) {
  String s = "{\"machine\":\"" MACHINE_ID "\",\"line\":\"" LINE_NAME "\",\"count\":";
  s += d.count;
  s += ",\"dir\":";
  s += d.dir;
  s += ",\"dirText\":\"";
  s += dirText(d.dir);
  s += "\",\"rpm\":";
  s += d.rpm;
  s += ",\"state\":";
  s += d.state;
  s += ",\"stateText\":\"";
  s += stateText(d.state);
  s += "\",\"tempC\":";
  if (d.tempC <= -900) s += "null";
  else                 s += String(d.tempC, 2);
  s += ",\"vibration\":";
  if (d.vib < 0) s += "null";
  else           s += String(d.vib, 3);
  s += ",\"ax\":";
  s += String(d.ax, 2);
  s += ",\"ay\":";
  s += String(d.ay, 2);
  s += ",\"az\":";
  s += String(d.az, 2);
  s += ",\"nanoOnline\":";
  s += online ? "true" : "false";
  s += ",\"";
  s += timeKey;
  s += "\":{\".sv\":\"timestamp\"}}";
  return s;
}

const char *LIVE_PATH     = "/garmentfix/live/" MACHINE_ID;
const char *HISTORY_PATH  = "/garmentfix/history/" MACHINE_ID;
const char *REQUESTS_PATH = "/garmentfix/requests";

String requestKey[5];   // Firebase key of the open request for each alert type

// Sends button presses to /garmentfix/requests so the dashboard (needle login) sees them
void syncRequests() {
  for (int type = 2; type <= 4; type += 2) {          // 2 = emergency, 4 = needle
    if (reqClose[type]) {
      if (requestKey[type].length() > 0) {
        String path = String(REQUESTS_PATH) + "/" + requestKey[type];
        String body = "{\"status\":\"done\",\"machineClearedAt\":{\".sv\":\"timestamp\"}}";
        if (!firebaseWrite("PATCH", path, body)) continue;   // retry next time
        requestKey[type] = "";
      }
      reqClose[type] = false;
    }
    if (reqOpen[type]) {
      String body = "{\"type\":\"";
      body += (type == STATE_NEEDLE) ? "needle" : "emergency";
      body += "\",\"machine\":\"" MACHINE_ID "\",\"line\":\"" LINE_NAME "\",\"status\":\"pending\","
              "\"requestedAt\":{\".sv\":\"timestamp\"}}";
      String resp;
      if (!firebaseSend("POST", REQUESTS_PATH, body, resp)) continue;   // retry next time
      requestKey[type] = jsonField(resp, "name");   // Firebase replies {"name":"-Nxxxx"}
      reqOpen[type] = false;
      Serial.printf("Request sent: %s from %s (%s)\n", stateText(type), MACHINE_ID, LINE_NAME);
    }
  }
}

void firebaseTask(void *param) {
  unsigned long lastLive = 0;
  unsigned long lastHistory = 0;
  int lastHistoryState = -1;
  bool wifiWasUp = false;

  for (;;) {
    if (WiFi.status() != WL_CONNECTED) {
      if (wifiWasUp) Serial.println("WiFi lost, reconnecting...");
      wifiWasUp = false;
      cloudOk = false;
      vTaskDelay(pdMS_TO_TICKS(1000));
      continue;
    }
    if (!wifiWasUp) {
      wifiWasUp = true;
      Serial.print("WiFi connected, IP: ");
      Serial.println(WiFi.localIP());
    }

    if (USE_AUTH && (idToken.length() == 0 || millis() - tokenTime > TOKEN_LIFETIME_MS)) {
      if (!firebaseSignIn()) {
        cloudOk = false;
        vTaskDelay(pdMS_TO_TICKS(5000));
        continue;
      }
    }

    syncRequests();

    MachineData d = getMachine();
    bool online = nanoOnline(d);
    unsigned long now = millis();

    if (now - lastLive >= LIVE_INTERVAL_MS) {
      lastLive = now;
      cloudOk = firebaseWrite("PUT", LIVE_PATH, buildJson(d, online, "updatedAt"));
    }

    bool stateChanged = d.state != lastHistoryState;
    if ((d.valid && online && (stateChanged || now - lastHistory >= HISTORY_INTERVAL_MS)) ||
        (alertState != 0 && stateChanged)) {
      if (firebaseWrite("POST", HISTORY_PATH, buildJson(d, online, "time"))) {
        lastHistory = now;
        lastHistoryState = d.state;
      }
    }

    vTaskDelay(pdMS_TO_TICKS(50));
  }
}

// ---------------- Alert buttons ----------------
struct Button {
  uint8_t pin;
  int stateCode;
  bool lastReading;
  bool stable;
  unsigned long changedAt;
};

Button buttons[] = {
  {BTN_EMERGENCY, STATE_EMERGENCY, HIGH, HIGH, 0},
  {BTN_NEEDLE,    STATE_NEEDLE,    HIGH, HIGH, 0},
};

void readButtons() {
  unsigned long now = millis();
  for (Button &b : buttons) {
    bool r = digitalRead(b.pin);
    if (r != b.lastReading) {
      b.lastReading = r;
      b.changedAt = now;
    }
    if (now - b.changedAt > 50 && r != b.stable) {
      b.stable = r;
      if (r == LOW) {
        int prev = alertState;
        int next = (prev == b.stateCode) ? 0 : b.stateCode;
        if (prev != 0) reqClose[prev] = true;   // old alert finished
        if (next != 0) reqOpen[next] = true;    // new request for the dashboard
        alertState = next;
        Serial.printf("Button GPIO%d -> alert %s\n", b.pin,
                      alertState ? stateText(alertState) : "OFF");
      }
    }
  }
}

// ---------------- setup helpers ----------------
bool i2cPresent(uint8_t addr) {
  Wire.beginTransmission(addr);
  return Wire.endTransmission() == 0;
}

void ledTest() {
  const uint32_t colors[3] = {strip.Color(255, 0, 0), strip.Color(0, 255, 0), strip.Color(0, 0, 255)};
  for (int c = 0; c < 3; c++) {
    for (int i = 0; i < NUM_LEDS; i++) strip.setPixelColor(i, colors[c]);
    strip.show();
    delay(300);
  }
  strip.clear();
  strip.show();
}

void scanWifi() {
  Serial.println("[BOOT 7] Scanning WiFi networks (2.4 GHz only)...");
  int n = WiFi.scanNetworks();
  bool match = false;
  if (n <= 0) Serial.println("         No networks found!");
  for (int i = 0; i < n; i++) {
    String ssid = WiFi.SSID(i);
    bool same = (ssid == WIFI_SSID);
    if (same) match = true;
    Serial.printf("         %2d) \"%s\"  signal %d dBm %s\n", i + 1, ssid.c_str(), WiFi.RSSI(i),
                  same ? "<-- MATCHES WIFI_SSID" : "");
  }
  if (!match) {
    Serial.printf("         !! \"%s\" NOT FOUND. Copy the exact name from the list into WIFI_SSID,\n", WIFI_SSID);
    Serial.println("            or on the iPhone turn ON Settings > Personal Hotspot > Maximize Compatibility");
    Serial.println("            and keep the Personal Hotspot screen open while the ESP32 connects.");
  }
  WiFi.scanDelete();
}

// ---------------- setup / loop ----------------
unsigned long lastLedUpdate = 0;
unsigned long lastLcdUpdate = 0;

void setup() {
  Serial.begin(115200);
  delay(300);
  Serial.println();
  Serial.println("[BOOT 1] GarmentFix ESP32 starting");

  Serial2.setRxBufferSize(1024);
  Serial2.begin(NANO_BAUD, SERIAL_8N1, NANO_RX_PIN, NANO_TX_PIN);
  Serial.printf("[BOOT 2] Listening to Nano on GPIO16 at %d baud\n", NANO_BAUD);

  Wire.begin(21, 22);
  Serial.print("[BOOT 3] I2C devices found:");
  int found = 0;
  for (uint8_t a = 1; a < 127; a++) {
    if (i2cPresent(a)) { Serial.printf(" 0x%02X", a); found++; }
  }
  Serial.println(found ? "" : " NONE");

  uint8_t lcdAddr = 0;
  if (i2cPresent(0x27)) lcdAddr = 0x27;
  else if (i2cPresent(0x3F)) lcdAddr = 0x3F;
  if (lcdAddr) {
    lcd = new LiquidCrystal_I2C(lcdAddr, LCD_COLS, LCD_ROWS);
    lcd->init();
    lcd->backlight();
    lcdLine(0, "GarmentFix");
    lcdLine(1, "Starting...");
    Serial.printf("[BOOT 4] LCD OK at 0x%02X\n", lcdAddr);
  } else {
    Serial.println("[BOOT 4] LCD NOT FOUND - check SDA->GPIO21, SCL->GPIO22, VCC, GND");
  }

  for (Button &b : buttons) pinMode(b.pin, INPUT_PULLUP);
  Serial.println("[BOOT 5] Buttons ready: GPIO26 = EMERGENCY, GPIO27 = NEEDLE CHANGE");

  strip.begin();
  strip.setBrightness(LED_BRIGHTNESS);
  ledTest();
  Serial.println("[BOOT 6] LED test done (should have flashed red, green, blue)");

  WiFi.mode(WIFI_STA);
  WiFi.disconnect();
  delay(100);
  scanWifi();
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.printf("[BOOT 8] Connecting to WiFi \"%s\" ...\n", WIFI_SSID);

  dbClient.setInsecure();
  dbHttp.setReuse(true);
  dbHttp.setTimeout(5000);

  xTaskCreatePinnedToCore(firebaseTask, "firebase", 16384, NULL, 1, NULL, 0);
  Serial.println("[BOOT 9] Setup done - running");
}

void printStatus() {
  MachineData d = getMachine();
  Serial.printf("[STATUS] WiFi: %s | Firebase: %s | State: %s\n",
                wifiReason(WiFi.status()),
                cloudOk ? "OK" : "NOT OK",
                stateText(d.state));

  if (nanoOnline(d)) {
    Serial.println("         Nano: OK");
  } else if (nanoBytes == 0) {
    Serial.println("         Nano: NOTHING RECEIVED on GPIO16 -> check wire Nano D9 -> ESP32 GPIO16, GND <-> GND,");
    Serial.println("               Nano powered, and the NEW garmentfix_nano code uploaded to the Nano");
  } else if (nanoNoise > nanoBytes / 4) {
    Serial.printf("         Nano: receiving GARBAGE (%lu bytes, %lu noise) -> baud rate mismatch:\n", nanoBytes, nanoNoise);
    Serial.println("               upload the NEW garmentfix_nano code (115200 on D9)");
  } else if (nanoBadLines > 0) {
    Serial.printf("         Nano: receiving text but WRONG FORMAT (%lu bad lines). Last line: \"%s\"\n",
                  nanoBadLines, lastBadLine);
    Serial.println("               -> the Nano is running OLD code. Upload the NEW garmentfix_nano code");
  } else {
    Serial.printf("         Nano: LOST (no packet for %lu s)\n", (millis() - d.lastRx) / 1000);
  }
}

void loop() {
  readNano();
  readButtons();

  unsigned long now = millis();
  if (now - lastLedUpdate >= 50) {
    lastLedUpdate = now;
    MachineData d = getMachine();
    updateLeds(d.state, nanoOnline(d) || alertState != 0);
  }
  if (now - lastLcdUpdate >= 500) {
    lastLcdUpdate = now;
    MachineData d = getMachine();
    updateLcd(d, nanoOnline(d));
  }
  static unsigned long lastStatus = 0;
  if (now - lastStatus >= 5000) {
    lastStatus = now;
    printStatus();
  }
}
