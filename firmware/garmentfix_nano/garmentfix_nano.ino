// ===== GarmentFix - Arduino Nano (5V side) =====
// Reads: motor encoder, MPU6050 accelerometer, MAX6675 K-type thermocouple.
// Every 300 ms it prints TWO lines (Serial Monitor 115200):
//
//   ENC:<count>:<dir>:<rpm>:<state>:<tempC>:<vib>:<ax>:<ay>:<az>   <- for the ESP32
//   # RPM: 3950 FWD | Temp: 28.5 C | Vib: 0.012 g | X:.. Y:.. Z:.. | OK   <- for you
//
// The ESP32 only uses lines starting with "ENC:", so the "#" line is ignored there.
//
//   ENC fields:
//     count = signed encoder count
//     dir   = 1 forward, -1 reverse, 0 stopped
//     rpm   = machine speed (handwheel RPM)
//     state = 0 running, 3 idle 2 min (alerts 2 / 4 come from ESP32 buttons)
//     tempC = K-type temperature in C (-999 = thermocouple / MAX6675 error)
//     vib   = vibration level in g (-1 = MPU6050 not found)
//     ax/ay/az = average acceleration in g
//
// Optional I2C LCD on the Nano (A4/A5, address 0x27 or 0x3F): found automatically.
// If one is connected it shows RPM, temperature, vibration and errors.
//
// Wiring:
//   Encoder QEA -> D2   QEB -> D4   (UP -> D3, not used)   +5V -> 5V   GND -> GND
//   MPU6050  VCC -> 5V   GND -> GND   SDA -> A4   SCL -> A5
//   MAX6675  VCC -> 5V   GND -> GND   CS -> D10   SCK -> D11   SO -> D12
//   (optional) I2C LCD  VCC -> 5V   GND -> GND   SDA -> A4   SCL -> A5
//   Nano D9 -> ESP32 GPIO16 (RX2)      (LINK_ON_D9 = 1, your current wiring)
//   Nano GND -> ESP32 GND
//   Only the ENC: line goes to the ESP32 on D9; the "#" line goes to USB only.

#include <Wire.h>
#include <LiquidCrystal_I2C.h>

#define LINK_ON_D9 1           // 1 = SoftwareSerial on D9 (your current wiring), 0 = hardware TX D1
const long LINK_BAUD = 115200; // must match NANO_BAUD on the ESP32

#if LINK_ON_D9
#include <SoftwareSerial.h>
SoftwareSerial espSerial(A3, 9);   // RX A3 not used, TX D9
#endif

// ---------- CALIBRATED ENCODER VALUES ----------
const float PULSES_PER_REV = 182.05; // 364.1 counts per handwheel turn (10-turn hand test)
const float GEAR_RATIO     = 1.0;
const bool  INVERT_DIR     = true;   // count went negative in normal sewing direction
const long  MIN_MOVING_RPM = 5;
// ------------------------------------------------

const unsigned long SEND_INTERVAL_MS = 300;
const unsigned long LCD_INTERVAL_MS  = 600;
const unsigned long IDLE_TIME_MS     = 120000UL;   // 2 minutes
const unsigned long ACCEL_SAMPLE_US  = 4000;       // 250 samples per second

#define ENC_QEA 2
#define ENC_UP  3
#define ENC_QEB 4
#define TC_CS   10
#define TC_SCK  11
#define TC_SO   12

const float COUNTS_PER_REV = PULSES_PER_REV * 2.0 * GEAR_RATIO;

// ---------------- Encoder ----------------
volatile long encCount = 0;

void encoderISR() {
  uint8_t p = PIND;
  bool a = p & _BV(2);   // QEA = D2
  bool b = p & _BV(4);   // QEB = D4
  if (a != b) encCount++;
  else        encCount--;
}

// ---------------- I2C helpers ----------------
bool i2cPresent(uint8_t addr) {
  Wire.beginTransmission(addr);
  return Wire.endTransmission() == 0;
}

// ---------------- MPU6050 ----------------
const uint8_t MPU_ADDR = 0x68;
bool mpuOk = false;
unsigned long lastMpuRetry = 0;
uint16_t badSamples = 0;     // readings thrown away in the last 300 ms

float sumMag = 0, sumMag2 = 0, sumX = 0, sumY = 0, sumZ = 0;
uint16_t nSamples = 0;

void mpuWrite(uint8_t reg, uint8_t val) {
  Wire.beginTransmission(MPU_ADDR);
  Wire.write(reg);
  Wire.write(val);
  Wire.endTransmission();
}

bool mpuInit() {
  if (!i2cPresent(MPU_ADDR)) return false;
  mpuWrite(0x6B, 0x00);   // wake up
  mpuWrite(0x1A, 0x02);   // low-pass filter ~94 Hz
  mpuWrite(0x1C, 0x10);   // accel range +-8 g (4096 per g)
  return true;
}

bool mpuReadAccel(float &x, float &y, float &z) {
  Wire.beginTransmission(MPU_ADDR);
  Wire.write(0x3B);
  if (Wire.endTransmission(false) != 0) return false;
  if (Wire.requestFrom((int)MPU_ADDR, 6) != 6) return false;
  uint8_t b[6];
  for (int i = 0; i < 6; i++) b[i] = Wire.read();
  x = (int16_t)((b[0] << 8) | b[1]) / 4096.0;
  y = (int16_t)((b[2] << 8) | b[3]) / 4096.0;
  z = (int16_t)((b[4] << 8) | b[5]) / 4096.0;
  return true;
}

void sampleAccel() {
  float x, y, z;
  if (!mpuReadAccel(x, y, z)) {
    mpuOk = false;            // MPU stopped answering
    return;
  }
  float mag = sqrt(x * x + y * y + z * z);
  if (mag < 0.2 || mag > 7.5) {   // impossible value = bad I2C read -> ignore it
    badSamples++;
    return;
  }
  sumMag += mag;
  sumMag2 += mag * mag;
  sumX += x;
  sumY += y;
  sumZ += z;
  nSamples++;
}

// ---------------- MAX6675 ----------------
enum { TC_OK = 0, TC_OPEN = 1, TC_NO_MODULE = 2 };

float readThermocouple(int &status) {
  uint16_t v = 0;
  digitalWrite(TC_CS, LOW);
  delayMicroseconds(10);
  for (int i = 15; i >= 0; i--) {
    digitalWrite(TC_SCK, LOW);
    delayMicroseconds(10);
    if (digitalRead(TC_SO)) v |= (uint16_t)(1u << i);
    digitalWrite(TC_SCK, HIGH);
    delayMicroseconds(10);
  }
  digitalWrite(TC_CS, HIGH);

  if (v == 0xFFFF || v == 0x0000) { status = TC_NO_MODULE; return NAN; }  // module not answering
  if (v & 0x0004)                 { status = TC_OPEN;      return NAN; }  // probe not connected
  status = TC_OK;
  return (v >> 3) * 0.25;
}

// ---------------- Optional LCD on the Nano ----------------
LiquidCrystal_I2C *lcd = nullptr;

void lcdPrintLine(uint8_t row, const char *text) {
  char buf[17];
  snprintf(buf, sizeof(buf), "%-16s", text);
  lcd->setCursor(0, row);
  lcd->print(buf);
}

void updateLcd(long rpm, int dir, int state, float tempC, int tcStatus, float vib) {
  if (!lcd) return;
  char l0[24], l1[24], t[10], v[10];

  const char *ds = dir > 0 ? "FWD" : (dir < 0 ? "REV" : (state == 3 ? "IDLE" : "STOP"));
  snprintf(l0, sizeof(l0), "RPM:%5ld %s", rpm, ds);

  if (tcStatus == TC_OK) { dtostrf(tempC, 1, 1, t); strcat(t, "C"); }
  else                   strcpy(t, tcStatus == TC_OPEN ? "OPEN" : "ERR");
  if (mpuOk)             { dtostrf(vib, 1, 2, v); strcat(v, "g"); }
  else                   strcpy(v, "ERR");
  snprintf(l1, sizeof(l1), "T:%s V:%s", t, v);

  lcdPrintLine(0, l0);
  lcdPrintLine(1, l1);
}

// ---------------- Output ----------------
void printPacket(Print &out, long count, int dir, long rpm, int state,
                 float tempC, float vib, float ax, float ay, float az) {
  out.print(F("ENC:"));
  out.print(count);  out.print(':');
  out.print(dir);    out.print(':');
  out.print(rpm);    out.print(':');
  out.print(state);  out.print(':');
  if (isnan(tempC)) out.print(F("-999")); else out.print(tempC, 2);
  out.print(':');
  out.print(vib, 3); out.print(':');
  out.print(ax, 2);  out.print(':');
  out.print(ay, 2);  out.print(':');
  out.println(az, 2);
}

// Human-readable line with all errors spelled out
void printReadable(long rpm, int dir, int state, float tempC, int tcStatus,
                   float vib, float ax, float ay, float az, uint16_t bad) {
  Serial.print(F("# RPM: "));
  Serial.print(rpm);
  Serial.print(' ');
  Serial.print(dir > 0 ? F("FWD") : dir < 0 ? F("REV") : state == 3 ? F("IDLE 2 MIN") : F("STOP"));

  Serial.print(F(" | Temp: "));
  if (tcStatus == TC_OK) { Serial.print(tempC, 1); Serial.print(F(" C")); }
  else Serial.print(F("--"));

  Serial.print(F(" | Vib: "));
  if (mpuOk) {
    Serial.print(vib, 3); Serial.print(F(" g | X:"));
    Serial.print(ax, 2);  Serial.print(F(" Y:"));
    Serial.print(ay, 2);  Serial.print(F(" Z:"));
    Serial.print(az, 2);
  } else {
    Serial.print(F("--"));
  }

  bool anyError = false;
  Serial.print(F(" | "));
  if (!mpuOk)                    { Serial.print(F("ERR: MPU6050 not found (check A4/A5) ")); anyError = true; }
  if (mpuOk && bad > 0)          { Serial.print(F("WARN: ")); Serial.print(bad); Serial.print(F(" bad accel reads ")); anyError = true; }
  if (tcStatus == TC_OPEN)       { Serial.print(F("ERR: thermocouple probe not connected ")); anyError = true; }
  if (tcStatus == TC_NO_MODULE)  { Serial.print(F("ERR: MAX6675 not answering (check D10/D11/D12, 5V) ")); anyError = true; }
  if (!anyError) Serial.print(F("OK"));
  Serial.println();
}

long prevCount = 0;
unsigned long prevTime = 0;
unsigned long lastMoveTime = 0;
unsigned long lastSampleUs = 0;
unsigned long lastLcdTime = 0;

void sendPacket(unsigned long now) {
  // --- encoder ---
  noInterrupts();
  long count = encCount;
  interrupts();
  if (INVERT_DIR) count = -count;

  long delta = count - prevCount;
  float minutes = (now - prevTime) / 60000.0;
  long rpm = (long)((labs(delta) / COUNTS_PER_REV) / minutes + 0.5);

  int dir = 0;
  if (rpm >= MIN_MOVING_RPM) {
    dir = (delta > 0) ? 1 : -1;
    lastMoveTime = now;
  }
  int state = (now - lastMoveTime >= IDLE_TIME_MS) ? 3 : 0;

  // --- accelerometer ---
  float vib = -1, ax = 0, ay = 0, az = 0;
  if (mpuOk && nSamples > 0) {
    float mean = sumMag / nSamples;
    float var = sumMag2 / nSamples - mean * mean;
    vib = var > 0 ? sqrt(var) : 0;
    ax = sumX / nSamples;
    ay = sumY / nSamples;
    az = sumZ / nSamples;
  }
  uint16_t bad = badSamples;
  sumMag = sumMag2 = sumX = sumY = sumZ = 0;
  nSamples = 0;
  badSamples = 0;

  // --- thermocouple ---
  int tcStatus;
  float tempC = readThermocouple(tcStatus);

  // --- output ---
#if LINK_ON_D9
  printPacket(espSerial, count, dir, rpm, state, tempC, vib, ax, ay, az);
#endif
  printPacket(Serial, count, dir, rpm, state, tempC, vib, ax, ay, az);
  printReadable(rpm, dir, state, tempC, tcStatus, vib, ax, ay, az, bad);

  if (now - lastLcdTime >= LCD_INTERVAL_MS) {
    lastLcdTime = now;
    updateLcd(rpm, dir, state, tempC, tcStatus, vib);
  }

  prevCount = count;
  prevTime = now;
}

void setup() {
  Serial.begin(LINK_BAUD);
#if LINK_ON_D9
  espSerial.begin(LINK_BAUD);
  espSerial.stopListening();
#endif

  pinMode(ENC_QEA, INPUT_PULLUP);
  pinMode(ENC_UP,  INPUT_PULLUP);
  pinMode(ENC_QEB, INPUT_PULLUP);
  attachInterrupt(digitalPinToInterrupt(ENC_QEA), encoderISR, CHANGE);

  pinMode(TC_CS, OUTPUT);
  pinMode(TC_SCK, OUTPUT);
  pinMode(TC_SO, INPUT_PULLUP);   // reads 0xFFFF if the MAX6675 is missing
  digitalWrite(TC_CS, HIGH);
  digitalWrite(TC_SCK, LOW);

  Wire.begin();
  Wire.setClock(100000);              // 100 kHz = more reliable with long wires

  // Optional LCD on the Nano
  uint8_t lcdAddr = 0;
  if (i2cPresent(0x27)) lcdAddr = 0x27;
  else if (i2cPresent(0x3F)) lcdAddr = 0x3F;
  if (lcdAddr) {
    lcd = new LiquidCrystal_I2C(lcdAddr, 16, 2);
    lcd->init();
    lcd->backlight();
    lcdPrintLine(0, "GarmentFix Nano");
    lcdPrintLine(1, "Starting...");
    Wire.setClock(100000);
  }
  Wire.setWireTimeout(3000, true);    // never hang if an I2C wire comes loose

  mpuOk = mpuInit();

  Serial.println(F("# GarmentFix Nano ready"));
  Serial.println(mpuOk ? F("# MPU6050: OK") : F("# MPU6050: NOT FOUND - check SDA A4 / SCL A5"));
  if (lcdAddr) { Serial.print(F("# LCD found at 0x")); Serial.println(lcdAddr, HEX); }
  else         Serial.println(F("# No LCD on the Nano (OK if the LCD is on the ESP32)"));

  delay(250);   // MAX6675 needs ~220 ms for its first reading
  prevTime = millis();
  lastMoveTime = prevTime;
}

void loop() {
  unsigned long nowUs = micros();
  if (mpuOk && nowUs - lastSampleUs >= ACCEL_SAMPLE_US) {
    lastSampleUs = nowUs;
    sampleAccel();
  }

  unsigned long now = millis();
  if (!mpuOk && now - lastMpuRetry >= 2000) {   // MPU lost -> try again every 2 s
    lastMpuRetry = now;
    mpuOk = mpuInit();
  }

  if (now - prevTime >= SEND_INTERVAL_MS) sendPacket(now);
}
