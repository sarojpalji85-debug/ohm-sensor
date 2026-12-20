#include <Wire.h>
#include <U8g2lib.h>
#include <MAX30105.h>
#include "heartRate.h"
#include <OneWire.h>
#include <DallasTemperature.h>
#include <math.h>

#define OLED_ADDR_78_AS_7BIT 0x3C
#define OLED_ADDR_7A_AS_7BIT 0x3D

#define ECG_OUTPUT_PIN 35
#define LO_PLUS_PIN 5
#define LO_MINUS_PIN 18
#define MQ135_PIN 34
#define ONE_WIRE_BUS 4

const long FINGER_IR_THRESHOLD = 30000;
const byte RATE_SIZE = 4;

U8G2_SH1106_128X64_NONAME_F_HW_I2C u8g2(U8G2_R0, U8X8_PIN_NONE);
MAX30105 particleSensor;
OneWire oneWire(ONE_WIRE_BUS);
DallasTemperature tempSensor(&oneWire);

bool oledOk = false;
bool oledLocked = false;
bool maxOk = false;
bool tempOk = false;
bool touchDetected = false;
uint8_t activeOledAddr = 0;

byte rates[RATE_SIZE] = {};
byte rateSpot = 0;
long lastBeat = 0;
float beatsPerMinute = 0;
int beatAvg = 0;
int dashBpm = -1;
unsigned long lastDashBpmMs = 0;
unsigned long lastTempReq = 0;
unsigned long lastSerial = 0;
unsigned long lastOled = 0;
float lastTempF = NAN;
String serialRxLine;

bool probeI2C(uint8_t address) {
  Wire.beginTransmission(address);
  return Wire.endTransmission() == 0;
}

bool initSh1106(uint8_t address) {
  if (!probeI2C(address)) return false;
  u8g2.setI2CAddress(address << 1);
  return u8g2.begin();
}

void drawLoadingScreen() {
  if (!oledOk) return;
  for (int percent = 0; percent <= 100; percent += 25) {
    u8g2.clearBuffer();
    u8g2.setFont(u8g2_font_ncenB10_tr);
    u8g2.drawStr(10, 22, "OHM SENSOR");
    u8g2.setFont(u8g2_font_6x10_tf);
    u8g2.drawStr(24, 36, "Loading...");
    int barWidth = map(percent, 0, 100, 0, 104);
    u8g2.drawFrame(12, 43, 104, 11);
    if (barWidth > 0) u8g2.drawBox(12, 43, barWidth, 11);
    u8g2.sendBuffer();
    delay(120);
  }
}

void drawGridDashboard(long irValue, int aqiValue, float tempF) {
  if (!oledOk || oledLocked) return;

  Wire.setClock(100000);
  u8g2.clearBuffer();
  u8g2.drawHLine(0, 32, 128);
  u8g2.drawVLine(64, 0, 64);

  int displayBpm = -1;
  if (touchDetected && dashBpm > 0 && millis() - lastDashBpmMs < 3000) {
    displayBpm = dashBpm;
  } else if (touchDetected && irValue > FINGER_IR_THRESHOLD && beatAvg > 0) {
    displayBpm = beatAvg;
  }

  u8g2.setFont(u8g2_font_6x10_tf);
  u8g2.drawStr(4, 10, "BPM");
  u8g2.setFont(u8g2_font_ncenB12_tr);
  char bpmBuffer[8];
  if (displayBpm > 0) snprintf(bpmBuffer, sizeof(bpmBuffer), "%d", displayBpm);
  else snprintf(bpmBuffer, sizeof(bpmBuffer), "--");
  u8g2.drawStr(8, 28, bpmBuffer);

  u8g2.setFont(u8g2_font_6x10_tf);
  u8g2.drawStr(68, 10, "AQI");
  u8g2.setFont(u8g2_font_ncenB12_tr);
  char aqiBuffer[8];
  snprintf(aqiBuffer, sizeof(aqiBuffer), "%d", aqiValue);
  u8g2.drawStr(72, 28, aqiBuffer);

  u8g2.setFont(u8g2_font_6x10_tf);
  u8g2.drawStr(4, 42, "TEMP");
  u8g2.setFont(u8g2_font_ncenB12_tr);
  char tempBuffer[10];
  if (isnan(tempF)) snprintf(tempBuffer, sizeof(tempBuffer), "--");
  else snprintf(tempBuffer, sizeof(tempBuffer), "%dF", (int)round(tempF));
  u8g2.drawStr(8, 60, tempBuffer);

  u8g2.setFont(u8g2_font_6x10_tf);
  u8g2.drawStr(68, 42, "SpO2");
  u8g2.setFont(u8g2_font_ncenB12_tr);
  u8g2.drawStr(72, 60, "--%");
  u8g2.sendBuffer();
}

void pollSerialCommands() {
  while (Serial.available() > 0) {
    char character = (char)Serial.read();
    if (character == '\n' || character == '\r') {
      serialRxLine.trim();
      if (serialRxLine.startsWith("LOCK=")) {
        String value = serialRxLine.substring(5);
        if (value == "1") oledLocked = true;
        else if (value == "0") oledLocked = false;
      } else if (serialRxLine.startsWith("SET_BPM=")) {
        String value = serialRxLine.substring(8);
        if (value == "--" || value == "NONE" || value.length() == 0) {
          dashBpm = -1;
        } else {
          int parsed = value.toInt();
          if (parsed > 20 && parsed < 250) {
            dashBpm = parsed;
            lastDashBpmMs = millis();
          }
        }
      }
      serialRxLine = "";
    } else if (serialRxLine.length() < 48) {
      serialRxLine += character;
    }
  }
}

void setup() {
  Serial.begin(115200);
  delay(400);

  pinMode(LO_PLUS_PIN, INPUT);
  pinMode(LO_MINUS_PIN, INPUT);
  analogReadResolution(12);
  Wire.begin(21, 22);
  Wire.setClock(100000);

  if (initSh1106(OLED_ADDR_78_AS_7BIT)) {
    oledOk = true;
    activeOledAddr = OLED_ADDR_78_AS_7BIT;
  } else if (initSh1106(OLED_ADDR_7A_AS_7BIT)) {
    oledOk = true;
    activeOledAddr = OLED_ADDR_7A_AS_7BIT;
  }
  Serial.printf("OLED_OK=%d|OLED_ADDR=0x%02X\n", oledOk ? 1 : 0, activeOledAddr);
  drawLoadingScreen();

  maxOk = particleSensor.begin(Wire, 100000);
  if (maxOk) {
    particleSensor.setup();
    particleSensor.setPulseAmplitudeRed(0x1F);
    particleSensor.setPulseAmplitudeIR(0x2A);
  }
  Wire.setClock(100000);

  tempSensor.begin();
  tempSensor.setWaitForConversion(false);
  tempOk = tempSensor.getDeviceCount() > 0;
  if (tempOk) {
    tempSensor.requestTemperatures();
    lastTempReq = millis();
  }
}

void loop() {
  pollSerialCommands();

  bool leadOff = digitalRead(LO_PLUS_PIN) == HIGH || digitalRead(LO_MINUS_PIN) == HIGH;
  int ecgRaw = leadOff ? 0 : analogRead(ECG_OUTPUT_PIN);
  long irValue = maxOk ? particleSensor.getIR() : 0;
  touchDetected = maxOk && irValue > FINGER_IR_THRESHOLD;

  if (touchDetected) {
    if (checkForBeat(irValue)) {
      long delta = millis() - lastBeat;
      lastBeat = millis();
      beatsPerMinute = delta > 0 ? 60.0f / (delta / 1000.0f) : 0;
      if (beatsPerMinute < 255 && beatsPerMinute > 20) {
        rates[rateSpot++] = (byte)beatsPerMinute;
        rateSpot %= RATE_SIZE;
        beatAvg = 0;
        for (byte index = 0; index < RATE_SIZE; index++) beatAvg += rates[index];
        beatAvg /= RATE_SIZE;
      }
    }
  } else {
    beatAvg = 0;
    beatsPerMinute = 0;
    dashBpm = -1;
    for (byte index = 0; index < RATE_SIZE; index++) rates[index] = 0;
    rateSpot = 0;
  }

  int adc = analogRead(MQ135_PIN);
  int aqiValue = map(constrain(adc, 0, 4095), 0, 4095, 300, 350);
  aqiValue = constrain(aqiValue, 300, 350);

  unsigned long now = millis();
  if (tempOk && now - lastTempReq >= 1200) {
    float celsius = tempSensor.getTempCByIndex(0);
    if (celsius > -55.0f && celsius < 125.0f) {
      lastTempF = celsius * 9.0f / 5.0f + 32.0f;
    }
    tempSensor.requestTemperatures();
    lastTempReq = now;
  }

  if (!oledLocked && now - lastOled >= 300) {
    lastOled = now;
    drawGridDashboard(irValue, aqiValue, lastTempF);
  }

  if (now - lastSerial >= 100) {
    lastSerial = now;
    int outputBpm = touchDetected && dashBpm > 0 && now - lastDashBpmMs < 3000
      ? dashBpm
      : (touchDetected ? beatAvg : 0);
    String bpmValue = outputBpm > 0 ? String(outputBpm) : String("--");
    String tempValue = isnan(lastTempF) ? String("--.-") : String(lastTempF, 1);
    String ecgValue = leadOff ? String("OFF") : String(ecgRaw);
    Serial.printf(
      "DEVICE=OHM-ESP32|BPM=%s|SPO2=--|TEMP_F=%s|AQI=%d|TOUCH=%d|LOCK=%d|ECG=%s|IR=%ld\n",
      bpmValue.c_str(),
      tempValue.c_str(),
      aqiValue,
      touchDetected ? 1 : 0,
      oledLocked ? 1 : 0,
      ecgValue.c_str(),
      irValue
    );
  }
}
