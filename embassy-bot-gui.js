#!/usr/bin/env node

/**
 * Embassy Bot - GUI Compatible Version
 * This file exports the bot class for use with the web UI
 */

const puppeteer = require('puppeteer');
const fs = require('fs');
const path = require('path');

// Configuration
const CONFIG_FILE = path.join(__dirname, 'config.json');
const EMBASSY_URL = 'https://embassywebservice.com/passport-appointment/step-1';

let config = {
  profiles: [],
  settings: {
    maxAttempts: 50,
    verificationTimeout: 60000,
    reloadDelay: 1000
  }
};

function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const data = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      config = { ...config, ...data };
    }
  } catch (e) {
    console.error('Error loading config:', e.message);
  }
}

function saveConfig() {
  try {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
  } catch (e) {
    console.error('Error saving config:', e.message);
  }
}

// Default logger (console)
const defaultLog = {
  info: (msg) => console.log(`[INFO] ${msg}`),
  success: (msg) => console.log(`[SUCCESS] ${msg}`),
  error: (msg) => console.log(`[ERROR] ${msg}`),
  warning: (msg) => console.log(`[WARNING] ${msg}`),
  highlight: (msg) => console.log(`[HIGHLIGHT] ${msg}`),
  attempt: (num, total) => console.log(`[ATTEMPT] ${num}/${total}`)
};

class EmbassyBotGUI {
  constructor(profile, logger = defaultLog, broadcast = null) {
    this.profile = profile;
    this.log = logger;
    this.broadcast = broadcast || (() => {});
    this.browser = null;
    this.page = null;
    this.running = false;
    this.attempts = 0;
    this.storedPhoneNumber = null;
    this.lastTimeSlotsResponse = null;

    // State machine
    this.state = {
      currentStep: 'INIT',
      lastSuccessfulStep: null,
      retryCount: { step1: 0, otp: 0, otpResend: 0, step3: 0, booking: 0 },
      maxRetries: { step1: 10, otp: 3, otpResend: 2, step3: 3, booking: 5 }
    };
  }

  // Broadcast state update
  updateState(step) {
    this.state.currentStep = step;
    this.broadcast('step', { step: step });
  }

  resetRetryCounters(step = null) {
    if (step) {
      this.state.retryCount[step] = 0;
    } else {
      Object.keys(this.state.retryCount).forEach(key => {
        this.state.retryCount[key] = 0;
      });
    }
  }

  async init() {
    this.log.highlight('EMBASSY BOT - INITIALIZING');
    this.updateState('INIT');

    try {
      this.log.info('Connecting to Chrome on port 9222...');
      this.browser = await puppeteer.connect({
        browserURL: 'http://localhost:9222',
        defaultViewport: null
      });

      const pages = await this.browser.pages();
      this.page = pages.length > 0 ? pages[pages.length - 1] : await this.browser.newPage();

      // Set up network interceptor
      this.page.on('response', async (response) => {
        try {
          const url = response.url();
          if (url.includes('get-time-slots') && response.status() === 200) {
            const contentType = response.headers()['content-type'] || '';
            if (contentType.includes('application/json')) {
              const data = await response.json();
              this.lastTimeSlotsResponse = data;

              this.log.success('📡 INTERCEPTED get-time-slots RESPONSE!');

              if (data.available && data.available.length > 0) {
                this.log.highlight(`🟢 ${data.available.length} AVAILABLE SLOT(S)!`);
                data.available.forEach((slot, i) => {
                  this.log.success(`   ${i + 1}. ${slot.start_time} - ${slot.end_time}`);
                });
              }

              if (data.upcoming && data.upcoming.length > 0) {
                this.log.warning(`⏳ ${data.upcoming.length} UPCOMING SLOT(S):`);
                data.upcoming.forEach((slot, i) => {
                  this.log.warning(`   ${i + 1}. ${slot.start_time} - ${slot.end_time} → ${slot.unlocks_in || 'unknown'}`);
                });
              }
            }
          }
        } catch (e) {}
      });

      this.log.success('✓ Connected to Chrome!');
      this.log.success('✓ Network interceptor ACTIVE!');
      return true;

    } catch (error) {
      this.log.error('Could not connect to Chrome!');
      this.log.error('Make sure Chrome is running with --remote-debugging-port=9222');
      return false;
    }
  }

  async wait(ms) {
    await new Promise(resolve => setTimeout(resolve, ms));
  }

  async screenshot(name) {
    try {
      const screenshotsDir = path.join(__dirname, 'screenshots');
      if (!fs.existsSync(screenshotsDir)) {
        fs.mkdirSync(screenshotsDir, { recursive: true });
      }
      const filename = path.join(screenshotsDir, `${name}-${Date.now()}.png`);
      await this.page.screenshot({ path: filename, fullPage: true });
      this.log.info(`Screenshot saved: ${name}`);
    } catch (e) {}
  }

  async detectPageErrors() {
    try {
      return await this.page.evaluate(() => {
        const text = document.body.innerText.toLowerCase();
        return {
          invalidArn: text.includes('invalid arn') || text.includes('arn not found'),
          invalidPassport: text.includes('invalid passport'),
          invalidPhone: text.includes('invalid phone'),
          arnPassportMismatch: text.includes('does not match'),
          slotsTaken: text.includes('slots are taken') || text.includes('no slots available'),
          invalidOtp: text.includes('invalid otp') || text.includes('incorrect otp'),
          otpExpired: text.includes('otp expired'),
          tooManyOtpAttempts: text.includes('too many attempts'),
          invalidEmail: text.includes('invalid email'),
          slotAlreadyBooked: text.includes('slot is taken') || text.includes('already booked'),
          sessionExpired: text.includes('session expired'),
          ipBlocked: text.includes('access restricted'),
          serverError: text.includes('server error'),
          onStep1: window.location.href.includes('step-1'),
          onStep2: window.location.href.includes('step-2') || text.includes('otp sent'),
          onStep3: window.location.href.includes('step-3'),
          onSuccess: text.includes('appointment confirmed') || text.includes('successfully booked')
        };
      });
    } catch (e) {
      return {};
    }
  }

  async handleError(errorType, currentStep) {
    const errors = await this.detectPageErrors();

    this.log.warning(`⚠️ ERROR: ${errorType} at ${currentStep}`);

    if (errors.ipBlocked) {
      this.log.error('❌ IP BLOCKED - Need Portugal VPN!');
      return { action: 'STOP', reason: 'IP blocked' };
    }

    if (errors.sessionExpired) {
      return { action: 'RESTART_STEP_1', reason: 'Session expired' };
    }

    if (errors.slotsTaken) {
      this.state.retryCount.step1++;
      if (this.state.retryCount.step1 >= this.state.maxRetries.step1) {
        return { action: 'STOP', reason: 'Max retries reached' };
      }
      return { action: 'RELOAD_STEP_1', reason: 'Slots taken' };
    }

    if (errors.invalidOtp) {
      this.state.retryCount.otp++;
      if (this.state.retryCount.otp >= this.state.maxRetries.otp) {
        return { action: 'RESEND_OTP', reason: 'Max OTP attempts' };
      }
      return { action: 'RETRY_OTP', reason: 'Invalid OTP' };
    }

    if (errors.slotAlreadyBooked) {
      this.state.retryCount.booking++;
      if (this.state.retryCount.booking >= this.state.maxRetries.booking) {
        return { action: 'STOP', reason: 'Max booking attempts' };
      }
      return { action: 'TRY_NEXT_SLOT', reason: 'Slot taken' };
    }

    return { action: 'ASK_USER', reason: 'Unknown error' };
  }

  async executeRecovery(recovery) {
    this.log.info(`🔧 Recovery: ${recovery.action}`);

    switch (recovery.action) {
      case 'STOP':
        this.running = false;
        return false;
      case 'RESTART_STEP_1':
        this.updateState('STEP_1');
        this.resetRetryCounters();
        await this.page.goto(EMBASSY_URL, { waitUntil: 'domcontentloaded' });
        await this.wait(2000);
        return 'RESTART';
      case 'RELOAD_STEP_1':
        await this.page.reload({ waitUntil: 'domcontentloaded' });
        await this.wait(1000);
        return 'RETRY';
      case 'RETRY_OTP':
        await this.page.evaluate(() => {
          document.querySelectorAll('.otp-input').forEach(input => input.value = '');
        });
        return 'RETRY_OTP';
      case 'TRY_NEXT_SLOT':
        return 'TRY_NEXT_SLOT';
      default:
        return 'RETRY';
    }
  }

  async fillField(id, value, label) {
    try {
      await this.page.waitForSelector(`#${id}`, { timeout: 5000 });
      const el = await this.page.$(`#${id}`);
      if (el) {
        await el.click({ clickCount: 3 });
        await this.wait(100);
        await el.type(value, { delay: 30 });
        this.log.success(`✓ ${label}: ${value}`);
        return true;
      }
      return false;
    } catch (e) {
      this.log.error(`Error filling ${label}: ${e.message}`);
      return false;
    }
  }

  async clickButton(selector) {
    try {
      await this.page.waitForSelector(selector, { timeout: 5000 });
      const btn = await this.page.$(selector);
      if (btn) {
        await btn.click();
        this.log.success(`✓ Clicked: ${selector}`);
        return true;
      }
      return false;
    } catch (e) {
      return false;
    }
  }

  async waitForButtonEnabled(selector, timeout = 30000) {
    const startTime = Date.now();
    while (Date.now() - startTime < timeout) {
      const enabled = await this.page.evaluate((sel) => {
        const btn = document.querySelector(sel);
        return btn && !btn.disabled;
      }, selector);
      if (enabled) return true;
      await this.wait(500);
    }
    return false;
  }

  async fillStep1Form() {
    this.log.highlight('FILLING STEP 1 FORM');
    this.updateState('STEP_1');

    try {
      // Check IP block
      const ipBlocked = await this.page.evaluate(() => {
        return document.body.innerText.includes('Access Restricted');
      });

      if (ipBlocked) {
        this.log.error('❌ IP BLOCKED - Need Portugal VPN!');
        return false;
      }

      // Wait for fields to be enabled
      this.log.info('Waiting for form fields...');
      await this.wait(3000);

      // Fill form
      await this.fillField('passport_application_number', this.profile.arnNumber, 'ARN');
      await this.wait(100);
      await this.fillField('passport_number', this.profile.passportNumber, 'Passport');
      await this.wait(3000); // Wait for validation

      await this.fillField('first_name', this.profile.firstName, 'First Name');
      await this.fillField('last_name', this.profile.lastName, 'Last Name');
      await this.fillField('phone_number', this.profile.phoneNumber, 'Phone');

      this.storedPhoneNumber = this.profile.phoneNumber;
      await this.screenshot('step1-filled');

      // Wait for button and submit
      const buttonEnabled = await this.waitForButtonEnabled('#submit-btn', 30000);
      if (!buttonEnabled) {
        this.log.error('Submit button not enabled');
        return false;
      }

      this.log.info('Clicking Get OTP...');
      await Promise.all([
        this.page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => null),
        this.clickButton('#submit-btn')
      ]);

      this.log.success('✓ Step 1 submitted');
      return true;

    } catch (error) {
      this.log.error(`Step 1 error: ${error.message}`);
      return false;
    }
  }

  async waitAndCheckAfterPhoneVerification() {
    this.log.info('Waiting for phone verification...');

    const startTime = Date.now();
    while (Date.now() - startTime < 90000) {
      const status = await this.page.evaluate(() => {
        const url = window.location.href;
        const text = document.body.innerText.toLowerCase();
        return {
          onStep2: url.includes('step-2') || text.includes('otp sent'),
          slotsTaken: text.includes('slots are taken')
        };
      });

      if (status.onStep2) {
        this.log.success('✓ Phone verified - OTP page!');
        return false;
      }

      if (status.slotsTaken) {
        this.log.warning('❌ Slots are taken');
        return true;
      }

      await this.wait(500);
    }

    return null;
  }

  async handleOTPandStep3() {
    this.log.highlight('STEP 2: OTP Entry');
    this.updateState('STEP_2_OTP');

    // Request OTP from user via broadcast
    this.broadcast('otp-required', {});
    this.log.warning('📱 Please enter OTP from your phone');

    // For now, just wait and check if we moved to step 3
    // In a real implementation, the OTP would be submitted via websocket
    let waitCount = 0;
    while (waitCount < 300) { // Wait up to 5 minutes
      const onStep3 = await this.page.evaluate(() => {
        return window.location.href.includes('step-3') ||
               document.getElementById('appointment_date') !== null;
      });

      if (onStep3) {
        this.log.success('✓ OTP verified, on Step 3!');
        return true;
      }

      await this.wait(1000);
      waitCount++;
    }

    return false;
  }

  async fillStep3AndSelectDate() {
    this.log.highlight('STEP 3: Final Details');
    this.updateState('STEP_3');

    try {
      await this.wait(2000);

      await this.fillField('passport_application_number', this.profile.arnNumber, 'ARN');
      await this.fillField('passport_number', this.profile.passportNumber, 'Passport');
      await this.wait(3000);

      // Service type
      try {
        const serviceMap = { 'renewal': 'renewal', 'lost': 'lost_passport', 'damaged': 'damaged_passport', 'fresh': 'fresh_passport' };
        await this.page.select('#service_type', serviceMap[this.profile.serviceType] || 'renewal');
        this.log.success('✓ Service Type selected');
      } catch (e) {}

      await this.fillField('first_name', this.profile.firstName, 'First Name');
      await this.fillField('last_name', this.profile.lastName, 'Last Name');
      await this.fillField('email', this.profile.email, 'Email');
      await this.wait(2000);

      // Select date
      const dateValue = await this.page.evaluate(() => {
        const select = document.getElementById('appointment_date');
        return select?.options[1]?.value;
      });

      if (dateValue) {
        await this.page.select('#appointment_date', dateValue);
        this.log.success('✓ Date selected');
      }

      await this.wait(5000);
      return true;

    } catch (error) {
      this.log.error(`Step 3 error: ${error.message}`);
      return false;
    }
  }

  parseUnlocksIn(timeStr) {
    if (!timeStr) return 999999;
    const minutesMatch = timeStr.match(/(\d+)\s*minute/i);
    const secondsMatch = timeStr.match(/(\d+)\s*second/i);
    let total = 0;
    if (minutesMatch) total += parseInt(minutesMatch[1]) * 60;
    if (secondsMatch) total += parseInt(secondsMatch[1]);
    return total;
  }

  async checkAndBookSlots() {
    this.log.highlight('MONITORING FOR SLOTS');
    this.updateState('BOOKING');

    this.lastTimeSlotsResponse = null;
    this.log.info('⏳ Waiting for you to select a date...');

    // Wait for response
    let waitCount = 0;
    while (!this.lastTimeSlotsResponse && waitCount < 300) {
      await this.wait(1000);
      waitCount++;
    }

    if (!this.lastTimeSlotsResponse) {
      return 'timeout';
    }

    const response = this.lastTimeSlotsResponse;

    if (response.available?.length > 0) {
      this.log.highlight('🔥 SLOTS AVAILABLE!');
      await this.wait(2000);
    } else if (response.upcoming?.length > 0) {
      const soonest = response.upcoming[0];
      const seconds = this.parseUnlocksIn(soonest.unlocks_in);

      if (seconds > 60) {
        this.log.warning(`⏳ Waiting ${Math.floor(seconds / 60)}m for slot...`);
        await this.wait((seconds - 45) * 1000);

        this.lastTimeSlotsResponse = null;
        await this.page.evaluate(() => {
          if (window.$) $('#appointment_date').trigger('change');
        });

        waitCount = 0;
        while (!this.lastTimeSlotsResponse && waitCount < 60) {
          await this.wait(1000);
          waitCount++;
        }
      }
    }

    // Monitor for available slots
    let attempts = 0;
    while (attempts < 600 && this.running) {
      attempts++;

      const slotStatus = await this.page.evaluate(() => {
        const slots = document.querySelectorAll('.time-slot');
        let available = [];
        slots.forEach((slot, i) => {
          if (slot.getAttribute('data-available') === 'true' && !slot.classList.contains('upcoming')) {
            available.push({ index: i, time: slot.querySelector('strong')?.innerText });
          }
        });
        return { available };
      });

      if (slotStatus.available.length > 0) {
        this.log.highlight(`🔥 ${slotStatus.available.length} SLOT(S) AVAILABLE!`);

        const slot = slotStatus.available[0];
        await this.page.evaluate((idx) => {
          const slots = document.querySelectorAll('.time-slot');
          slots.forEach(s => s.classList.remove('selected'));
          slots[idx]?.classList.add('selected');
          slots[idx]?.click();
        }, slot.index);

        this.log.success('✓ Slot selected');
        await this.wait(1000);

        await this.clickButton('#submit-booking-btn, #submit-btn');
        await this.wait(5000);

        const errors = await this.detectPageErrors();
        if (errors.onSuccess) {
          this.log.highlight('✅ BOOKING COMPLETE!');
          return 'booked';
        }

        if (errors.slotAlreadyBooked) {
          this.log.warning('Slot was taken, trying next...');
          continue;
        }

        return 'booked';
      }

      if (attempts % 20 === 0) {
        this.log.info(`Monitoring... (${Math.floor(attempts / 2)}s)`);
      }

      await this.wait(500);
    }

    return 'timeout';
  }

  async runBookingLoop() {
    this.log.highlight('STARTING BOOKING LOOP');
    this.running = true;
    this.attempts = 0;
    this.updateState('STEP_1');

    while (this.running && this.attempts < config.settings.maxAttempts) {
      this.attempts++;
      this.log.attempt(this.attempts, config.settings.maxAttempts);

      try {
        if (this.state.currentStep === 'STEP_1') {
          if (!await this.fillStep1Form()) {
            const recovery = await this.handleError('Step 1 Failed', 'STEP_1');
            const result = await this.executeRecovery(recovery);
            if (!result) return false;
            continue;
          }
          this.updateState('STEP_1_SUBMITTED');
        }

        if (this.state.currentStep === 'STEP_1_SUBMITTED') {
          const slotsTaken = await this.waitAndCheckAfterPhoneVerification();
          if (slotsTaken === true) {
            const recovery = await this.handleError('Slots Taken', 'STEP_1');
            await this.executeRecovery(recovery);
            this.updateState('STEP_1');
            continue;
          }
          if (slotsTaken === false) {
            this.updateState('STEP_2_OTP');
          }
        }

        if (this.state.currentStep === 'STEP_2_OTP') {
          if (!await this.handleOTPandStep3()) {
            this.updateState('STEP_1');
            continue;
          }
          this.updateState('STEP_3');
        }

        if (this.state.currentStep === 'STEP_3') {
          if (!await this.fillStep3AndSelectDate()) {
            continue;
          }
          this.updateState('BOOKING');
        }

        if (this.state.currentStep === 'BOOKING') {
          const result = await this.checkAndBookSlots();
          if (result === 'booked') {
            this.updateState('SUCCESS');
            return true;
          }
        }

      } catch (error) {
        this.log.error(`Error: ${error.message}`);
        await this.screenshot('error');
      }
    }

    return false;
  }

  async start() {
    if (!await this.init()) return false;

    try {
      this.log.info(`Opening: ${EMBASSY_URL}`);
      await this.page.goto(EMBASSY_URL, { waitUntil: 'domcontentloaded' });
      await this.wait(3000);

      return await this.runBookingLoop();

    } catch (error) {
      this.log.error(`Fatal: ${error.message}`);
      return false;
    }
  }
}

// Export for use in server
module.exports = {
  EmbassyBotGUI,
  config,
  loadConfig,
  saveConfig
};
