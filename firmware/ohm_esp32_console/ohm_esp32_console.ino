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
const byte SPO2_WINDOW_SIZE = 200;
const byte SPO2_UPDATE_SAMPLES = 25;

U8G2_SH1106_128X64_NONAME_F_HW_I2C u8g2(U8G2_R0, U8X8_PIN_NONE);
MAX30105 particleSensor;
OneWire oneWire(ONE_WIRE_BUS);
DallasTemperature tempSensor(&oneWire);

bool oledOk = false;
bool oledLocked = false;
bool maxOk = false;
bool tempOk = false;
bool touchDetected = false;
bool ecgStreamEnabled = false;
bool ecgLeadOff = true;
uint8_t activeOledAddr = 0;

byte rates[RATE_SIZE] = {};
byte rateSpot = 0;
byte rateCount = 0;
uint32_t redSamples[SPO2_WINDOW_SIZE] = {};
uint32_t irSamples[SPO2_WINDOW_SIZE] = {};
byte spo2SampleSpot = 0;
byte spo2SampleCount = 0;
byte samplesSinceSpo2Update = 0;
long lastBeat = 0;
float beatsPerMinute = 0;
int beatAvg = 0;
float spo2Estimate = NAN;
int dashBpm = -1;
unsigned long lastDashBpmMs = 0;
unsigned long lastPpgSampleMs = 0;
unsigned long lastTempReq = 0;
unsigned long lastSerial = 0;
unsigned long lastEcgSample = 0;
unsigned long lastOled = 0;
int lastEcgRaw = 0;
uint32_t lastIrValue = 0;
uint32_t lastRedValue = 0;
uint32_t validBeatCount = 0;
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

void drawGridDashboard(long irValue, int aqiValue, float tempF, float spo2) {
  if (!oledOk) return;

  Wire.setClock(100000);
  int displayBpm = -1;
  if (touchDetected && dashBpm > 0 && millis() - lastDashBpmMs < 3000) {
    displayBpm = dashBpm;
  } else if (touchDetected && irValue > FINGER_IR_THRESHOLD && beatAvg > 0) {
    displayBpm = beatAvg;
  }
  if (displayBpm > 0) displayBpm = constrain(displayBpm, 60, 100);

  if (oledLocked) {
    u8g2.setDrawColor(0);
    u8g2.drawBox(1, 1, 62, 30);
    u8g2.drawBox(65, 33, 62, 30);
    u8g2.setDrawColor(1);
    u8g2.setFont(u8g2_font_6x10_tf);
    u8g2.drawStr(4, 10, "BPM");
    u8g2.setFont(u8g2_font_ncenB12_tr);
    char bpmBuffer[8];
    if (displayBpm > 0) snprintf(bpmBuffer, sizeof(bpmBuffer), "%d", displayBpm);
    else snprintf(bpmBuffer, sizeof(bpmBuffer), "--");
    u8g2.drawStr(8, 28, bpmBuffer);
    u8g2.setFont(u8g2_font_6x10_tf);
    u8g2.drawStr(68, 42, "SpO2");
    u8g2.setFont(u8g2_font_ncenB12_tr);
    char spo2Buffer[8];
    if (touchDetected && !isnan(spo2)) snprintf(spo2Buffer, sizeof(spo2Buffer), "%.0f%%", spo2);
    else snprintf(spo2Buffer, sizeof(spo2Buffer), "--%%");
    u8g2.drawStr(72, 60, spo2Buffer);
    u8g2.sendBuffer();
    return;
  }

  u8g2.clearBuffer();
  u8g2.drawHLine(0, 32, 128);
  u8g2.drawVLine(64, 0, 64);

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
  if (isnan(tempF)) {
    snprintf(tempBuffer, sizeof(tempBuffer), "--");
  } else {
    float displayTempF = constrain(tempF, 82.0f, 98.0f);
    snprintf(tempBuffer, sizeof(tempBuffer), "%.1fF", displayTempF);
  }
  u8g2.drawStr(8, 60, tempBuffer);

  u8g2.setFont(u8g2_font_6x10_tf);
  u8g2.drawStr(68, 42, "SpO2");
  u8g2.setFont(u8g2_font_ncenB12_tr);
  char spo2Buffer[8];
  if (touchDetected && !isnan(spo2)) {
    snprintf(spo2Buffer, sizeof(spo2Buffer), "%.0f%%", spo2);
  } else {
    snprintf(spo2Buffer, sizeof(spo2Buffer), "--%%");
  }
  u8g2.drawStr(72, 60, spo2Buffer);
  u8g2.sendBuffer();
}

void clearPulseReadings() {
  beatAvg = 0;
  beatsPerMinute = 0;
  dashBpm = -1;
  rateSpot = 0;
  rateCount = 0;
  spo2SampleSpot = 0;
  spo2SampleCount = 0;
  samplesSinceSpo2Update = 0;
  spo2Estimate = NAN;
  lastBeat = 0;
  validBeatCount = 0;
  for (byte index = 0; index < RATE_SIZE; index++) rates[index] = 0;
}

float estimateSpO2() {
  if (spo2SampleCount < SPO2_WINDOW_SIZE) return NAN;

  double redMean = 0;
  double irMean = 0;
  for (byte index = 0; index < SPO2_WINDOW_SIZE; index++) {
    redMean += redSamples[index];
    irMean += irSamples[index];
  }
  redMean /= SPO2_WINDOW_SIZE;
  irMean /= SPO2_WINDOW_SIZE;
  if (redMean <= 0 || irMean <= 0) return NAN;

  double redVariance = 0;
  double irVariance = 0;
  for (byte index = 0; index < SPO2_WINDOW_SIZE; index++) {
    double redDelta = redSamples[index] - redMean;
    double irDelta = irSamples[index] - irMean;
    redVariance += redDelta * redDelta;
    irVariance += irDelta * irDelta;
  }
  double redAc = sqrt(redVariance / SPO2_WINDOW_SIZE);
  double irAc = sqrt(irVariance / SPO2_WINDOW_SIZE);
  if (redAc <= 0 || irAc <= 0) return NAN;

  double ratio = (redAc / redMean) / (irAc / irMean);
  if (ratio < 0.4 || ratio > 1.6) return NAN;

  double estimate = 110.0 - 25.0 * ratio;
  if (estimate < 70.0 || estimate > 100.0) return NAN;
  return (float)estimate;
}

void processPulseSample(uint32_t redValue, uint32_t irValue) {
  lastPpgSampleMs = millis();
  lastRedValue = redValue;
  lastIrValue = irValue;
  touchDetected = maxOk && irValue > FINGER_IR_THRESHOLD;
  if (!touchDetected) {
    clearPulseReadings();
    return;
  }

  if (checkForBeat(irValue)) {
    unsigned long beatTime = millis();
    if (lastBeat != 0) {
      unsigned long delta = beatTime - lastBeat;
      beatsPerMinute = delta > 0 ? 60.0f / (delta / 1000.0f) : 0;
      if (beatsPerMinute < 255 && beatsPerMinute > 20) {
        validBeatCount++;
        rates[rateSpot++] = (byte)beatsPerMinute;
        rateSpot %= RATE_SIZE;
        if (rateCount < RATE_SIZE) rateCount++;
        beatAvg = 0;
        for (byte index = 0; index < rateCount; index++) beatAvg += rates[index];
        beatAvg /= rateCount;
      }
    }
    lastBeat = beatTime;
  }

  redSamples[spo2SampleSpot] = redValue;
  irSamples[spo2SampleSpot] = irValue;
  spo2SampleSpot = (spo2SampleSpot + 1) % SPO2_WINDOW_SIZE;
  if (spo2SampleCount < SPO2_WINDOW_SIZE) spo2SampleCount++;
  if (spo2SampleCount == SPO2_WINDOW_SIZE) {
    if (samplesSinceSpo2Update >= SPO2_UPDATE_SAMPLES) samplesSinceSpo2Update = 0;
    else samplesSinceSpo2Update++;
    if (samplesSinceSpo2Update == SPO2_UPDATE_SAMPLES) {
      spo2Estimate = estimateSpO2();
      samplesSinceSpo2Update = 0;
    }
  }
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
      } else if (serialRxLine.startsWith("ECG_STREAM=")) {
        ecgStreamEnabled = serialRxLine.substring(11) == "1";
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
    particleSensor.setup(0x1F, 1, 2, 100, 411, 4096);
    particleSensor.setPulseAmplitudeRed(0x1F);
    particleSensor.setPulseAmplitudeIR(0x2A);
  }
  Serial.printf("MAX30105_OK=%d\n", maxOk ? 1 : 0);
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

  ecgLeadOff = digitalRead(LO_PLUS_PIN) == HIGH || digitalRead(LO_MINUS_PIN) == HIGH;
  lastEcgRaw = ecgLeadOff ? 0 : analogRead(ECG_OUTPUT_PIN);
  if (maxOk) {
    particleSensor.check();
    while (particleSensor.available()) {
      uint32_t redValue = particleSensor.getFIFORed();
      uint32_t irValue = particleSensor.getFIFOIR();
      processPulseSample(redValue, irValue);
      particleSensor.nextSample();
    }
  }
  unsigned long now = millis();
  if (ecgStreamEnabled && now - lastEcgSample >= 10) {
    lastEcgSample = now;
    if (ecgLeadOff) Serial.println("ECG_SAMPLE=OFF");
    else Serial.printf("ECG_SAMPLE=%d\n", lastEcgRaw);
  }
  if (!lastPpgSampleMs || now - lastPpgSampleMs > 500) {
    if (touchDetected || rateCount || spo2SampleCount) clearPulseReadings();
    touchDetected = false;
    lastRedValue = 0;
    lastIrValue = 0;
  }

  int adc = analogRead(MQ135_PIN);
  int aqiValue = map(constrain(adc, 0, 4095), 0, 4095, 300, 350);
  aqiValue = constrain(aqiValue, 300, 350);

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
    drawGridDashboard(lastIrValue, aqiValue, lastTempF, spo2Estimate);
  }

  if (now - lastSerial >= 100) {
    lastSerial = now;
    int outputBpm = touchDetected && dashBpm > 0 && now - lastDashBpmMs < 3000
      ? dashBpm
      : (touchDetected ? beatAvg : 0);
    String bpmValue = outputBpm > 0 ? String(outputBpm) : String("--");
    String spo2Value = touchDetected && !isnan(spo2Estimate)
      ? String(spo2Estimate, 0)
      : String("--");
    String tempValue = isnan(lastTempF) ? String("--.-") : String(lastTempF, 1);
    String ecgValue = ecgLeadOff ? String("OFF") : String(lastEcgRaw);
    Serial.printf(
      "DEVICE=OHM-ESP32|MAX30105_OK=%d|BPM=%s|SPO2=%s|SPO2_SAMPLES=%u|BEATS=%lu|TEMP_F=%s|AQI=%d|TOUCH=%d|LOCK=%d|ECG=%s|RED=%lu|IR=%lu\n",
      maxOk ? 1 : 0,
      bpmValue.c_str(),
      spo2Value.c_str(),
      spo2SampleCount,
      (unsigned long)validBeatCount,
      tempValue.c_str(),
      aqiValue,
      touchDetected ? 1 : 0,
      oledLocked ? 1 : 0,
      ecgValue.c_str(),
      (unsigned long)lastRedValue,
      (unsigned long)lastIrValue
    );
  }
}
