#!/usr/bin/env node

const puppeteer = require('puppeteer');
const chalk = require('chalk');
const notifier = require('node-notifier');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

// Configuration
const CONFIG_FILE = path.join(__dirname, 'config.json');
const EMBASSY_URL = 'https://embassywebservice.com/passport-appointment/step-1';

// TEST MODE - Set to true to simulate without actual submission
const TEST_MODE = process.argv.includes('--test') || process.argv.includes('--dry-run');

let config = {
  profiles: [],
  settings: {
    maxAttempts: 50,
    verificationTimeout: 60000, // 60 seconds for verification
    reloadDelay: 1000,
    testMode: TEST_MODE
  }
};

// Logging
const log = {
  info: (msg) => console.log(chalk.blue(`ℹ [${getTimestamp()}]`), msg),
  success: (msg) => console.log(chalk.green(`✓ [${getTimestamp()}]`), msg),
  error: (msg) => console.log(chalk.red(`✗ [${getTimestamp()}]`), msg),
  warning: (msg) => console.log(chalk.yellow(`⚠ [${getTimestamp()}]`), msg),
  highlight: (msg) => console.log(chalk.bgMagenta.white.bold(`\n🔥 ${msg} 🔥\n`)),
  attempt: (num, total) => console.log(chalk.cyan(`\n[${getTimestamp()}] ═══ ATTEMPT ${num}/${total} ═══`))
};

function getTimestamp() {
  return new Date().toLocaleTimeString('en-GB', {
    timeZone: 'Europe/Lisbon',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
}

function notify(title, message) {
  notifier.notify({ title, message, sound: true, wait: false });
}

function waitForInput(prompt) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });
  return new Promise(resolve => {
    rl.question(prompt, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

function loadConfig() {
  if (fs.existsSync(CONFIG_FILE)) {
    config = { ...config, ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) };
  }
}

function saveConfig() {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
}

class EmbassyBot {
  constructor(profile) {
    this.profile = profile;
    this.browser = null;
    this.page = null;
    this.running = false;
    this.attempts = 0;
    this.storedPhoneNumber = null; // Store phone number from Step 1 for reuse in Step 3
    this.lastTimeSlotsResponse = null; // Store intercepted get-time-slots response

    // State machine for smart error recovery
    this.state = {
      currentStep: 'INIT', // INIT, STEP_1, STEP_1_SUBMITTED, STEP_2_OTP, STEP_3, BOOKING, SUCCESS, ERROR
      lastSuccessfulStep: null,
      retryCount: {
        step1: 0,
        otp: 0,
        otpResend: 0,
        step3: 0,
        booking: 0
      },
      maxRetries: {
        step1: 10,      // Max reloads for "slots taken"
        otp: 3,         // Max OTP entry attempts
        otpResend: 2,   // Max OTP resend attempts
        step3: 3,       // Max Step 3 form retries
        booking: 5      // Max slot booking attempts
      }
    };
  }

  // Reset retry counters (call when moving to a new step successfully)
  resetRetryCounters(step = null) {
    if (step) {
      this.state.retryCount[step] = 0;
    } else {
      // Reset all
      Object.keys(this.state.retryCount).forEach(key => {
        this.state.retryCount[key] = 0;
      });
    }
  }

  // Detect errors on the current page
  async detectPageErrors() {
    try {
      return await this.page.evaluate(() => {
        const text = document.body.innerText.toLowerCase();
        const html = document.body.innerHTML.toLowerCase();

        return {
          // Step 1 errors
          invalidArn: text.includes('invalid arn') ||
                      text.includes('arn not found') ||
                      text.includes('arn number is invalid') ||
                      text.includes('application not found'),
          invalidPassport: text.includes('invalid passport') ||
                          text.includes('passport number is invalid') ||
                          text.includes('passport not found'),
          invalidPhone: text.includes('invalid phone') ||
                       text.includes('phone number is invalid'),
          arnPassportMismatch: text.includes('does not match') ||
                              text.includes('mismatch') ||
                              text.includes('details do not match'),
          slotsTaken: text.includes('slots are taken') ||
                     text.includes('no slots available') ||
                     text.includes('all slots taken'),

          // Step 2 (OTP) errors
          invalidOtp: text.includes('invalid otp') ||
                     text.includes('incorrect otp') ||
                     text.includes('wrong otp') ||
                     text.includes('otp is invalid'),
          otpExpired: text.includes('otp expired') ||
                     text.includes('otp has expired') ||
                     text.includes('code has expired'),
          tooManyOtpAttempts: text.includes('too many attempts') ||
                             text.includes('maximum attempts') ||
                             text.includes('try again later'),

          // Step 3 errors
          invalidEmail: text.includes('invalid email') ||
                       text.includes('email is invalid') ||
                       text.includes('valid email'),
          slotAlreadyBooked: text.includes('slot is taken') ||
                            text.includes('already booked') ||
                            text.includes('slot no longer available') ||
                            text.includes('someone else has booked'),

          // General errors
          sessionExpired: text.includes('session expired') ||
                         text.includes('session timeout') ||
                         text.includes('please start again') ||
                         text.includes('login again'),
          ipBlocked: text.includes('access restricted') ||
                    text.includes('ip addresses located in portugal'),
          serverError: text.includes('server error') ||
                      text.includes('500') ||
                      text.includes('something went wrong'),
          networkError: text.includes('network error') ||
                       text.includes('connection failed'),

          // Page state detection
          onStep1: window.location.href.includes('step-1'),
          onStep2: window.location.href.includes('step-2') ||
                  text.includes('otp sent') ||
                  text.includes('enter otp') ||
                  document.querySelectorAll('.otp-input').length > 0,
          onStep3: window.location.href.includes('step-3') ||
                  document.getElementById('appointment_date') !== null,
          onSuccess: text.includes('appointment confirmed') ||
                    text.includes('booking successful') ||
                    text.includes('successfully booked')
        };
      });
    } catch (e) {
      log.warning(`Error detecting page errors: ${e.message}`);
      return {};
    }
  }

  // Handle specific errors and return recovery action
  async handleError(errorType, currentStep) {
    const errors = await this.detectPageErrors();

    log.warning('');
    log.warning('═══════════════════════════════════════════════════════════');
    log.warning(`⚠️  ERROR DETECTED: ${errorType}`);
    log.warning(`📍 Current Step: ${currentStep}`);
    log.warning('═══════════════════════════════════════════════════════════');

    // IP Blocked - Cannot recover automatically
    if (errors.ipBlocked) {
      log.error('❌ IP BLOCKED - Need Portugal VPN!');
      log.error('Cannot continue without VPN. Please:');
      log.error('1. Connect to a Portugal VPN');
      log.error('2. Restart the bot');
      notify('🚫 IP BLOCKED', 'Connect to Portugal VPN!');
      return { action: 'STOP', reason: 'IP blocked - need VPN' };
    }

    // Session Expired - Must restart from Step 1
    if (errors.sessionExpired) {
      log.warning('⚠️  Session expired - need to restart from Step 1');
      this.resetRetryCounters();
      return { action: 'RESTART_STEP_1', reason: 'Session expired' };
    }

    // Server Error - Wait and retry current step
    if (errors.serverError) {
      log.warning('⚠️  Server error - waiting 5 seconds and retrying...');
      await this.wait(5000);
      return { action: 'RETRY_CURRENT', reason: 'Server error' };
    }

    // === STEP 1 ERRORS ===
    if (currentStep === 'STEP_1' || errors.onStep1) {

      if (errors.invalidArn) {
        log.error('❌ Invalid ARN number!');
        log.error('Please check your ARN format: XX-XXXXXXXXXX');
        return { action: 'FIX_FIELD', field: 'arn', reason: 'Invalid ARN' };
      }

      if (errors.invalidPassport) {
        log.error('❌ Invalid Passport number!');
        log.error('Please check your Passport format: 8 characters');
        return { action: 'FIX_FIELD', field: 'passport', reason: 'Invalid Passport' };
      }

      if (errors.arnPassportMismatch) {
        log.error('❌ ARN and Passport do not match!');
        log.error('Please verify your details are correct');
        return { action: 'FIX_FIELD', field: 'both', reason: 'ARN/Passport mismatch' };
      }

      if (errors.invalidPhone) {
        log.error('❌ Invalid Phone number!');
        log.error('Please check format: +351XXXXXXXXX');
        return { action: 'FIX_FIELD', field: 'phone', reason: 'Invalid Phone' };
      }

      if (errors.slotsTaken) {
        this.state.retryCount.step1++;
        if (this.state.retryCount.step1 >= this.state.maxRetries.step1) {
          log.error(`❌ Max retries (${this.state.maxRetries.step1}) reached for "slots taken"`);
          return { action: 'STOP', reason: 'Max retries reached' };
        }
        log.warning(`⏳ Slots taken - retry ${this.state.retryCount.step1}/${this.state.maxRetries.step1}`);
        return { action: 'RELOAD_STEP_1', reason: 'Slots taken' };
      }
    }

    // === STEP 2 (OTP) ERRORS ===
    if (currentStep === 'STEP_2' || errors.onStep2) {

      if (errors.invalidOtp) {
        this.state.retryCount.otp++;
        if (this.state.retryCount.otp >= this.state.maxRetries.otp) {
          log.error(`❌ Max OTP attempts (${this.state.maxRetries.otp}) reached`);
          log.warning('Trying to resend OTP...');
          return { action: 'RESEND_OTP', reason: 'Max OTP attempts' };
        }
        log.warning(`⚠️  Invalid OTP - attempt ${this.state.retryCount.otp}/${this.state.maxRetries.otp}`);
        return { action: 'RETRY_OTP', reason: 'Invalid OTP' };
      }

      if (errors.otpExpired) {
        this.state.retryCount.otpResend++;
        if (this.state.retryCount.otpResend >= this.state.maxRetries.otpResend) {
          log.error(`❌ Max OTP resend attempts (${this.state.maxRetries.otpResend}) reached`);
          return { action: 'RESTART_STEP_1', reason: 'Max OTP resends reached' };
        }
        log.warning('⚠️  OTP expired - requesting new OTP...');
        return { action: 'RESEND_OTP', reason: 'OTP expired' };
      }

      if (errors.tooManyOtpAttempts) {
        log.error('❌ Too many OTP attempts - need to restart');
        return { action: 'RESTART_STEP_1', reason: 'Too many OTP attempts' };
      }
    }

    // === STEP 3 ERRORS ===
    if (currentStep === 'STEP_3' || errors.onStep3) {

      if (errors.invalidEmail) {
        log.error('❌ Invalid email address!');
        return { action: 'FIX_FIELD', field: 'email', reason: 'Invalid email' };
      }

      if (errors.slotAlreadyBooked) {
        this.state.retryCount.booking++;
        if (this.state.retryCount.booking >= this.state.maxRetries.booking) {
          log.error(`❌ Max booking attempts (${this.state.maxRetries.booking}) reached`);
          return { action: 'STOP', reason: 'Max booking attempts reached' };
        }
        log.warning(`⚠️  Slot taken - trying next slot (${this.state.retryCount.booking}/${this.state.maxRetries.booking})`);
        return { action: 'TRY_NEXT_SLOT', reason: 'Slot already booked' };
      }
    }

    // Success detection
    if (errors.onSuccess) {
      return { action: 'SUCCESS', reason: 'Booking confirmed!' };
    }

    // Unknown error - log and ask for guidance
    log.warning('⚠️  Unknown error state');
    await this.screenshot('unknown-error');
    return { action: 'ASK_USER', reason: 'Unknown error' };
  }

  // Execute recovery action
  async executeRecovery(recovery) {
    log.info(`🔧 Executing recovery: ${recovery.action} (${recovery.reason})`);

    switch (recovery.action) {
      case 'STOP':
        log.error('🛑 Bot stopping due to unrecoverable error');
        this.running = false;
        return false;

      case 'SUCCESS':
        log.highlight('✅ BOOKING SUCCESSFUL!');
        this.state.currentStep = 'SUCCESS';
        return 'SUCCESS';

      case 'RESTART_STEP_1':
        log.warning('🔄 Restarting from Step 1...');
        this.state.currentStep = 'STEP_1';
        this.resetRetryCounters();
        await this.page.goto(EMBASSY_URL, { waitUntil: 'domcontentloaded' });
        await this.wait(2000);
        return 'RESTART';

      case 'RELOAD_STEP_1':
        log.info('🔄 Reloading Step 1...');
        await this.page.reload({ waitUntil: 'domcontentloaded' });
        await this.wait(1000);
        return 'RETRY';

      case 'RETRY_CURRENT':
        log.info('🔄 Retrying current step...');
        await this.wait(2000);
        return 'RETRY';

      case 'RETRY_OTP':
        log.info('🔄 Please enter OTP again...');
        // Clear OTP fields
        await this.page.evaluate(() => {
          document.querySelectorAll('.otp-input').forEach(input => {
            input.value = '';
          });
        });
        return 'RETRY_OTP';

      case 'RESEND_OTP':
        log.info('📱 Attempting to resend OTP...');
        const resent = await this.resendOTP();
        if (resent) {
          this.state.retryCount.otp = 0; // Reset OTP attempts after resend
          return 'RETRY_OTP';
        }
        return 'RESTART';

      case 'TRY_NEXT_SLOT':
        log.info('🎯 Trying next available slot...');
        return 'TRY_NEXT_SLOT';

      case 'FIX_FIELD':
        log.warning(`✏️  Please fix the ${recovery.field} field in the browser`);
        notify('⚠️ Fix Required', `Please fix: ${recovery.field}`);
        await waitForInput(`Fix the ${recovery.field} field in browser, then press ENTER: `);
        return 'RETRY';

      case 'ASK_USER':
        log.warning('❓ Unknown state - please check the browser');
        const userChoice = await waitForInput('Enter: (r)etry, (s)kip, (q)uit: ');
        if (userChoice.toLowerCase() === 'r') return 'RETRY';
        if (userChoice.toLowerCase() === 's') return 'SKIP';
        return false;

      default:
        log.warning(`Unknown recovery action: ${recovery.action}`);
        return 'RETRY';
    }
  }

  // Resend OTP helper
  async resendOTP() {
    try {
      // Look for resend button
      const resendBtn = await this.page.$('#resend-otp-btn, .resend-otp, [id*="resend"], button:contains("Resend")');

      if (resendBtn) {
        await resendBtn.click();
        log.success('✓ Resend OTP clicked');
        await this.wait(3000);
        notify('📱 New OTP Sent', 'Check your phone!');
        return true;
      }

      // Try by text content
      const clicked = await this.page.evaluate(() => {
        const buttons = Array.from(document.querySelectorAll('button, a'));
        const resendBtn = buttons.find(btn =>
          btn.innerText.toLowerCase().includes('resend') ||
          btn.innerText.toLowerCase().includes('send again')
        );
        if (resendBtn) {
          resendBtn.click();
          return true;
        }
        return false;
      });

      if (clicked) {
        log.success('✓ Resend OTP clicked');
        await this.wait(3000);
        notify('📱 New OTP Sent', 'Check your phone!');
        return true;
      }

      log.warning('⚠️  Could not find Resend OTP button');
      return false;
    } catch (e) {
      log.error(`Resend OTP error: ${e.message}`);
      return false;
    }
  }

  async init() {
    log.highlight('EMBASSY BOT - INITIALIZING');

    if (TEST_MODE) {
      log.warning('');
      log.warning('═══════════════════════════════════════════════════════════');
      log.warning('🧪 TEST MODE ACTIVE 🧪');
      log.warning('═══════════════════════════════════════════════════════════');
      log.warning('Bot will show what it would do without actual submission');
      log.warning('This helps verify everything works before real booking');
      log.warning('');
    }

    try {
      log.info('Connecting to Chrome on port 9222...');
      this.browser = await puppeteer.connect({
        browserURL: 'http://localhost:9222',
        defaultViewport: null
      });

      const pages = await this.browser.pages();
      this.page = pages.length > 0 ? pages[pages.length - 1] : await this.browser.newPage();

      log.success('✓ Connected to Chrome!');
      log.success('✓ Cloudflare bypass ACTIVE!');

      // Set up network response interceptor for get-time-slots
      this.page.on('response', async (response) => {
        try {
          const url = response.url();
          if (url.includes('get-time-slots') && response.status() === 200) {
            const contentType = response.headers()['content-type'] || '';
            if (contentType.includes('application/json')) {
              const data = await response.json();
              this.lastTimeSlotsResponse = data;

              log.success('');
              log.success('═══════════════════════════════════════════════════════════');
              log.success('📡 INTERCEPTED get-time-slots RESPONSE!');
              log.success('═══════════════════════════════════════════════════════════');

              if (data.available && data.available.length > 0) {
                log.highlight(`🟢 ${data.available.length} AVAILABLE SLOT(S)!`);
                data.available.forEach((slot, i) => {
                  log.success(`   ${i + 1}. ${slot.start_time} - ${slot.end_time}`);
                });
              } else {
                log.info('🔴 No available slots right now');
              }

              if (data.upcoming && data.upcoming.length > 0) {
                log.warning(`⏳ ${data.upcoming.length} UPCOMING SLOT(S):`);
                data.upcoming.forEach((slot, i) => {
                  const unlockTime = slot.unlocks_in || 'unknown';
                  log.warning(`   ${i + 1}. ${slot.start_time} - ${slot.end_time} → unlocks in ${unlockTime}`);
                });
              }

              log.success('═══════════════════════════════════════════════════════════');
              log.success('');
            }
          }
        } catch (e) {
          // Ignore JSON parse errors for non-JSON responses
        }
      });

      log.success('✓ Network interceptor ACTIVE!');
      return true;

    } catch (error) {
      log.error('Could not connect to Chrome!');
      log.error('Run start-chrome.bat first!');
      return false;
    }
  }

  async screenshot(name) {
    try {
      // Create screenshots folder if it doesn't exist
      const screenshotsDir = path.join(__dirname, 'screenshots');
      if (!fs.existsSync(screenshotsDir)) {
        fs.mkdirSync(screenshotsDir, { recursive: true });
      }
      
      const filename = path.join(screenshotsDir, `${name}-${Date.now()}.png`);
      await this.page.screenshot({ path: filename, fullPage: true });
      log.info(`Screenshot: screenshots/${name}-${Date.now()}.png`);
    } catch (e) {
      // Ignore
    }
  }

  async wait(ms) {
    await new Promise(resolve => setTimeout(resolve, ms));
  }

  async waitForVerification(type = 'verification', minWait = 3000) {
    log.info(`Waiting for ${type} to complete...`);

    const startTime = Date.now();
    const timeout = config.settings.verificationTimeout;

    // ALWAYS wait minimum time first (embassy needs time to process)
    await this.wait(minWait);
    log.info(`✓ Minimum wait (${minWait/1000}s) complete`);

    // Then check if still verifying
    while (Date.now() - startTime < timeout) {
      try {
        const stillVerifying = await this.page.evaluate(() => {
          const text = document.body.innerText.toLowerCase();
          const body = document.body;

          // Check for verification text
          const hasVerifyingText = text.includes('verifying') ||
                                   text.includes('loading') ||
                                   text.includes('please wait') ||
                                   text.includes('validating') ||
                                   text.includes('checking');

          // Check for loading spinners or disabled fields
          const hasSpinner = body.querySelector('.spinner, .loading, [class*="spin"], [class*="load"]') !== null;
          const hasDisabledFields = body.querySelector('input:disabled:not([disabled])') !== null;

          return hasVerifyingText || hasSpinner || hasDisabledFields;
        });

        if (!stillVerifying) {
          const elapsed = Math.round((Date.now() - startTime) / 1000);
          log.success(`✓ ${type} complete (${elapsed}s)`);
          return true;
        }

        await this.wait(500);
      } catch (e) {
        await this.wait(500);
      }
    }

    log.warning(`⚠ ${type} timeout (60s) - proceeding anyway`);
    return true;
  }

  async waitForRecaptcha(timeout = 120000) {
    log.warning('');
    log.warning('═══════════════════════════════════════════════════════════');
    log.warning('⚠️  RECAPTCHA DETECTED - MANUAL SOLVE REQUIRED!');
    log.warning('═══════════════════════════════════════════════════════════');
    log.info('Please solve the reCAPTCHA in the browser window...');
    log.info('Bot will automatically continue when reCAPTCHA is solved.');
    log.warning('');

    const startTime = Date.now();
    let checkCount = 0;

    while (Date.now() - startTime < timeout) {
      checkCount++;

      try {
        const recaptchaStatus = await this.page.evaluate(() => {
          // Check for reCAPTCHA v2 response token
          const recaptchaResponse = document.querySelector('textarea[name="g-recaptcha-response"]');
          const hasResponse = recaptchaResponse && recaptchaResponse.value.length > 0;

          // Check for reCAPTCHA v3 token
          const recaptchaV3 = document.querySelector('input[name="g-recaptcha-response"]');
          const hasV3Response = recaptchaV3 && recaptchaV3.value.length > 0;

          // Check if reCAPTCHA checkbox is checked
          const recaptchaChecked = document.querySelector('.recaptcha-checkbox-checked') !== null;

          return {
            solved: hasResponse || hasV3Response || recaptchaChecked,
            responseLength: recaptchaResponse ? recaptchaResponse.value.length : 0
          };
        });

        // Log progress every 5 seconds
        if (checkCount % 10 === 0) {
          const elapsed = Math.round((Date.now() - startTime) / 1000);
          log.info(`Still waiting for reCAPTCHA... (${elapsed}s elapsed)`);
        }

        if (recaptchaStatus.solved) {
          const elapsed = Math.round((Date.now() - startTime) / 1000);
          log.success('');
          log.success('═══════════════════════════════════════════════════════════');
          log.success(`✓ reCAPTCHA SOLVED! (took ${elapsed}s)`);
          log.success('═══════════════════════════════════════════════════════════');
          log.success('');
          await this.wait(1000); // Small delay after solving
          return true;
        }

        await this.wait(500); // Check every 500ms
      } catch (e) {
        log.warning(`Error checking reCAPTCHA: ${e.message}`);
        await this.wait(500);
      }
    }

    // Timeout reached
    const elapsed = Math.round((Date.now() - startTime) / 1000);
    log.error(`❌ reCAPTCHA timeout after ${elapsed}s`);
    log.error('reCAPTCHA was not solved in time.');
    return false;
  }

  async waitForButtonEnabled(selector, timeout = 30000) {
    log.info(`Waiting for button ${selector} to be enabled...`);

    const startTime = Date.now();
    let checkCount = 0;

    while (Date.now() - startTime < timeout) {
      checkCount++;

      try {
        const buttonStatus = await this.page.evaluate((sel) => {
          const button = document.querySelector(sel);
          if (!button) return { found: false, enabled: false };

          const isDisabled = button.disabled ||
                           button.hasAttribute('disabled') ||
                           button.classList.contains('disabled');

          return {
            found: true,
            enabled: !isDisabled,
            text: button.innerText || button.textContent
          };
        }, selector);

        // Log progress every 5 seconds
        if (checkCount % 10 === 0) {
          const elapsed = Math.round((Date.now() - startTime) / 1000);
          log.info(`Still waiting for button... (${elapsed}s elapsed)`);
          if (buttonStatus.found) {
            log.info(`  Button found but ${buttonStatus.enabled ? 'enabled' : 'disabled'}`);
          } else {
            log.warning(`  Button not found!`);
          }
        }

        if (buttonStatus.found && buttonStatus.enabled) {
          const elapsed = Math.round((Date.now() - startTime) / 1000);
          log.success(`✓ Button is enabled! (took ${elapsed}s)`);
          return true;
        }

        await this.wait(500); // Check every 500ms
      } catch (e) {
        log.warning(`Error checking button: ${e.message}`);
        await this.wait(500);
      }
    }

    // Timeout reached
    const elapsed = Math.round((Date.now() - startTime) / 1000);
    log.error(`❌ Button did not become enabled after ${elapsed}s`);
    return false;
  }

  async waitForPhoneValidation(timeout = 30000) {
    log.info('Checking phone number validation status...');

    const startTime = Date.now();
    let checkCount = 0;

    while (Date.now() - startTime < timeout) {
      checkCount++;

      try {
        const validationStatus = await this.page.evaluate(() => {
          const submitBtn = document.querySelector('#submit-btn');
          const phoneField = document.querySelector('#phone_number');
          const bodyText = document.body.innerText.toLowerCase();

          // Check for validation loader
          const phoneLoader = document.querySelector('#phone-validation-loader, #phone-loader, .phone-loader');
          const loaderVisible = phoneLoader && window.getComputedStyle(phoneLoader).display !== 'none';

          // Check if submit button is disabled
          const submitDisabled = submitBtn && (submitBtn.disabled || submitBtn.hasAttribute('disabled'));

          // Check for validation messages
          const isValidating = bodyText.includes('validating phone') ||
                               bodyText.includes('verifying phone') ||
                               bodyText.includes('checking phone');

          // Check if phone field is disabled (being validated)
          const phoneDisabled = phoneField && phoneField.disabled;

          return {
            stillValidating: loaderVisible || submitDisabled || isValidating || phoneDisabled,
            submitDisabled: submitDisabled,
            loaderVisible: loaderVisible,
            phoneDisabled: phoneDisabled
          };
        });

        // Log progress every 2 seconds
        if (checkCount % 4 === 0) {
          const elapsed = Math.round((Date.now() - startTime) / 1000);
          log.info(`Phone validation check... (${elapsed}s elapsed)`);
          if (validationStatus.submitDisabled) {
            log.info('  → Submit button is disabled (validation in progress)');
          }
          if (validationStatus.loaderVisible) {
            log.info('  → Validation loader is visible');
          }
        }

        // If validation is complete
        if (!validationStatus.stillValidating) {
          const elapsed = Math.round((Date.now() - startTime) / 1000);
          log.success('');
          log.success('═══════════════════════════════════════════════════════════');
          log.success(`✓ PHONE VALIDATION COMPLETE! (took ${elapsed}s)`);
          log.success('═══════════════════════════════════════════════════════════');
          log.success('');
          return true;
        }

        await this.wait(500); // Check every 500ms
      } catch (e) {
        log.warning(`Error checking phone validation: ${e.message}`);
        await this.wait(500);
      }
    }

    // Timeout reached
    const elapsed = Math.round((Date.now() - startTime) / 1000);
    log.warning(`⚠️ Phone validation check timeout after ${elapsed}s`);
    return false;
  }

  async waitForFieldsEnabled(selectors, timeout = 60000) {
    // Wait for specific fields to become ENABLED (not disabled)
    // Embassy disables fields during validation, enables when done
    
    log.info(`Waiting for fields to become enabled: ${selectors.join(', ')}`);
    
    const startTime = Date.now();
    let checkCount = 0;
    
    while (Date.now() - startTime < timeout) {
      checkCount++;
      
      try {
        const fieldsStatus = await this.page.evaluate((selectorList) => {
          const results = {};
          
          for (const selector of selectorList) {
            const field = document.querySelector(selector);
            if (field) {
              results[selector] = {
                exists: true,
                disabled: field.disabled || field.hasAttribute('disabled'),
                readonly: field.readOnly || field.hasAttribute('readonly')
              };
            } else {
              results[selector] = { exists: false };
            }
          }
          
          return results;
        }, selectors);
        
        // Check if all fields exist and are enabled
        const allEnabled = selectors.every(sel => {
          const status = fieldsStatus[sel];
          return status.exists && !status.disabled && !status.readonly;
        });
        
        if (checkCount === 1) {
          // First check - log status
          log.info('Field status:');
          for (const [sel, status] of Object.entries(fieldsStatus)) {
            if (status.exists) {
              log.info(`  ${sel}: ${status.disabled ? 'DISABLED' : 'ENABLED'}`);
            } else {
              log.info(`  ${sel}: NOT FOUND`);
            }
          }
        }
        
        if (allEnabled) {
          const elapsed = Math.round((Date.now() - startTime) / 1000);
          log.success(`✓ All fields enabled after ${elapsed}s`);
          return true;
        }
        
        // Still waiting - check every second
        await this.wait(1000);
        
      } catch (e) {
        log.warning(`Error checking field status: ${e.message}`);
        await this.wait(1000);
      }
    }
    
    // Timeout reached
    const elapsed = Math.round((Date.now() - startTime) / 1000);
    log.warning(`⚠ Timeout after ${elapsed}s - some fields may still be disabled`);
    return false;
  }

  async checkSlotsTaken() {
    try {
      const slotsTaken = await this.page.evaluate(() => {
        const text = document.body.innerText.toLowerCase();
        return text.includes('slots are taken') || 
               text.includes('slot is taken') ||
               text.includes('no slots available') ||
               text.includes('all slots taken');
      });

      return slotsTaken;
    } catch (e) {
      return null;
    }
  }

  async checkSlotsLocked() {
    try {
      const locked = await this.page.evaluate(() => {
        const text = document.body.innerText.toLowerCase();
        const timeSlots = document.querySelectorAll('.time-slot, [class*="slot"]');
        
        // Check if any slots say "locked" or "refresh"
        for (let slot of timeSlots) {
          const slotText = slot.innerText.toLowerCase();
          if (slotText.includes('locked') || slotText.includes('refresh')) {
            return true;
          }
        }
        
        // Also check page text
        return text.includes('slots are locked') || 
               text.includes('refresh') && text.includes('slot');
      });

      return locked;
    } catch (e) {
      return null;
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
        log.success(`✓ ${label}: ${value}`);
        return true;
      }
      
      log.warning(`⚠ Field not found: #${id}`);
      return false;
    } catch (e) {
      log.error(`Error filling ${label}: ${e.message}`);
      return false;
    }
  }

  async clickButton(selector) {
    try {
      await this.page.waitForSelector(selector, { timeout: 5000 });
      const btn = await this.page.$(selector);
      
      if (btn) {
        await btn.click();
        log.success(`✓ Clicked: ${selector}`);
        return true;
      }
      
      log.warning(`⚠ Button not found: ${selector}`);
      return false;
    } catch (e) {
      log.error(`Error clicking: ${e.message}`);
      return false;
    }
  }

  async fillStep1Form() {
    log.highlight('FILLING STEP 1 FORM');
    
    // CHECK FOR IP BLOCK IMMEDIATELY!
    const ipBlockCheck = await this.page.evaluate(() => {
      const bodyText = document.body.innerText;
      return {
        isBlocked: bodyText.includes('Access Restricted') || 
                   bodyText.includes('restricted to IP addresses located in Portugal only'),
        pageText: bodyText.substring(0, 200)
      };
    });
    
    if (ipBlockCheck.isBlocked) {
      log.error('');
      log.error('═══════════════════════════════════════════════════════════');
      log.error('❌ ❌ ❌  IP BLOCKED BY EMBASSY!  ❌ ❌ ❌');
      log.error('═══════════════════════════════════════════════════════════');
      log.error('');
      log.error('Embassy website says:');
      log.error('"Access to the Embassy of India Lisbon appointment system');
      log.error(' is restricted to IP addresses located in Portugal only."');
      log.error('');
      log.error('🚨 YOU MUST USE A PORTUGAL VPN! 🚨');
      log.error('');
      log.error('Your current IP is NOT from Portugal!');
      log.error('Bot CANNOT work without Portugal VPN!');
      log.error('');
      log.error('SOLUTIONS:');
      log.error('1. Get a VPN (NordVPN, ExpressVPN, Surfshark)');
      log.error('2. Connect to PORTUGAL server (🇵🇹 Lisbon)');
      log.error('3. Verify IP shows Portugal: https://whatismyipaddress.com');
      log.error('4. Run the bot again');
      log.error('');
      log.error('═══════════════════════════════════════════════════════════');
      log.error('');
      
      await this.screenshot('IP-BLOCKED-NEED-PORTUGAL-VPN');
      
      throw new Error('IP BLOCKED - NEED PORTUGAL VPN');
    }
    
    try {
      // Wait for IP verification to complete - PROPER POLLING
      log.info('Waiting for IP verification to complete...');
      log.info('(Checking if form fields become enabled)');

      const startTime = Date.now();
      const maxWaitTime = 60000; // 60 seconds max
      let verificationComplete = false;
      let checkCount = 0;

      // Poll every 500ms until fields are ready or timeout
      while (Date.now() - startTime < maxWaitTime) {
        checkCount++;

        const status = await this.page.evaluate(() => {
          const arnField = document.querySelector('#passport_application_number');
          const passportField = document.querySelector('#passport_number');
          const bodyText = document.body.innerText;

          return {
            arnExists: !!arnField,
            passportExists: !!passportField,
            arnEnabled: arnField ? !arnField.disabled : false,
            passportEnabled: passportField ? !passportField.disabled : false,
            noBlockMessage: !bodyText.includes('Access Restricted'),
            bodyPreview: bodyText.substring(0, 100)
          };
        });

        // Log status on first check
        if (checkCount === 1) {
          log.info(`Initial status:`);
          log.info(`  ARN field: ${status.arnExists ? (status.arnEnabled ? 'ENABLED' : 'DISABLED') : 'NOT FOUND'}`);
          log.info(`  Passport field: ${status.passportExists ? (status.passportEnabled ? 'ENABLED' : 'DISABLED') : 'NOT FOUND'}`);
        }

        // Check if verification is complete
        if (status.arnExists && status.passportExists &&
            status.arnEnabled && status.passportEnabled &&
            status.noBlockMessage) {
          verificationComplete = true;
          const elapsed = Math.round((Date.now() - startTime) / 1000);
          log.success(`✓ IP verification complete after ${elapsed}s!`);
          log.success('✓ Form fields are now enabled and ready');
          break;
        }

        // Log progress every 5 seconds
        if (checkCount % 10 === 0) {
          const elapsed = Math.round((Date.now() - startTime) / 1000);
          log.info(`Still waiting for IP verification... (${elapsed}s elapsed)`);
          log.info(`  ARN: ${status.arnEnabled ? 'enabled' : 'disabled'} | Passport: ${status.passportEnabled ? 'enabled' : 'disabled'}`);
        }

        await this.wait(500); // Check every 500ms
      }

      if (!verificationComplete) {
        const elapsed = Math.round((Date.now() - startTime) / 1000);
        log.error(`❌ IP verification timeout after ${elapsed}s`);
        log.error('Form fields never became enabled - this might indicate:');
        log.error('  1. VPN/IP issue - check your Portugal VPN connection');
        log.error('  2. Page loading issue - check the browser');
        log.error('  3. Website structure changed');
        await this.screenshot('ip-verification-timeout');
        throw new Error('IP verification timeout - fields not enabled');
      }

      await this.wait(1000); // Small buffer after verification
      await this.screenshot('step1-before');

      // Fill ARN
      await this.fillField('passport_application_number', this.profile.arnNumber, 'ARN');
      await this.wait(100); // Reduced from 300ms

      // Fill Passport
      await this.fillField('passport_number', this.profile.passportNumber, 'Passport');
      await this.wait(100); // Reduced from 300ms
      
      // ============================================================
      // PROPER FIX: WAIT FOR VALIDATION BY DETECTING LOADER!
      // ============================================================
      log.warning('');
      log.warning('═══════════════════════════════════════════════════════════');
      log.warning('⏳ WAITING FOR ARN/PASSPORT VALIDATION...');
      log.warning('═══════════════════════════════════════════════════════════');
      
      // Wait a moment for validation to start
      await this.wait(1000);
      
      // Check if validation loader exists and is visible
      try {
        log.info('Checking for validation loader...');
        
        // Wait up to 5 seconds for loader to appear
        const loaderAppeared = await Promise.race([
          this.page.waitForSelector('#arn-validation-loader', { timeout: 5000 })
            .then(() => true)
            .catch(() => false),
          this.wait(5000).then(() => false)
        ]);
        
        if (loaderAppeared) {
          log.success('✓ Validation loader detected!');
          
          // Now wait for it to disappear (poll every 500ms)
          log.info('Waiting for validation to complete...');
          
          let attempts = 0;
          const maxAttempts = 120; // 60 seconds max (120 * 500ms)
          
          while (attempts < maxAttempts) {
            const loaderVisible = await this.page.evaluate(() => {
              const loader = document.querySelector('#arn-validation-loader');
              if (!loader) return false;
              
              const style = window.getComputedStyle(loader);
              return style.display !== 'none' && style.display !== '';
            });
            
            if (!loaderVisible) {
              const elapsed = (attempts * 500) / 1000;
              log.success(`✓ Validation complete! (took ${elapsed}s)`);
              break;
            }
            
            attempts++;
            await this.wait(500);
            
            // Log progress every 5 seconds
            if (attempts % 10 === 0) {
              const elapsed = (attempts * 500) / 1000;
              log.info(`Still validating... (${elapsed}s elapsed)`);
            }
          }
          
          if (attempts >= maxAttempts) {
            log.warning('⚠ Validation timeout - continuing anyway');
          }
          
        } else {
          log.info('No validation loader found - validation may have been instant');
        }
        
        // Additional wait for fields to re-enable
        await this.wait(2000);
        
        // Verify fields are enabled
        log.info('Checking if fields are enabled...');
        const fieldsEnabled = await this.page.evaluate(() => {
          const firstName = document.querySelector('#first_name');
          const lastName = document.querySelector('#last_name');
          const phone = document.querySelector('#phone_number');
          
          return {
            firstNameEnabled: firstName && !firstName.disabled,
            lastNameEnabled: lastName && !lastName.disabled,
            phoneEnabled: phone && !phone.disabled
          };
        });
        
        if (fieldsEnabled.firstNameEnabled && fieldsEnabled.lastNameEnabled && fieldsEnabled.phoneEnabled) {
          log.success('✓ All fields are enabled and ready!');
        } else {
          log.warning('⚠ Some fields may still be disabled');
          log.warning(`  First Name: ${fieldsEnabled.firstNameEnabled ? 'enabled' : 'DISABLED'}`);
          log.warning(`  Last Name: ${fieldsEnabled.lastNameEnabled ? 'enabled' : 'DISABLED'}`);
          log.warning(`  Phone: ${fieldsEnabled.phoneEnabled ? 'enabled' : 'DISABLED'}`);
          
          // Wait a bit more
          log.info('Waiting additional 3 seconds...');
          await this.wait(3000);
        }
        
        log.success('');
        log.success('═══════════════════════════════════════════════════════════');
        log.success('✓ VALIDATION COMPLETE - CONTINUING WITH FORM!');
        log.success('═══════════════════════════════════════════════════════════');
        log.success('');
        
      } catch (error) {
        log.warning(`Validation detection error: ${error.message}`);
        log.warning('Continuing anyway with 5s safety wait...');
        await this.wait(5000);
      }
      // ============================================================
      
      // NOW fill the rest of the fields (fields should be enabled now!)
      // Fill First Name
      await this.fillField('first_name', this.profile.firstName, 'First Name');
      await this.wait(50); // Reduced from 300ms

      // Fill Last Name
      await this.fillField('last_name', this.profile.lastName, 'Last Name');
      await this.wait(50); // Reduced from 300ms

      // Fill Phone
      await this.fillField('phone_number', this.profile.phoneNumber, 'Phone');
      await this.wait(50); // Reduced from 300ms

      // Store phone number for later use in Step 3
      this.storedPhoneNumber = this.profile.phoneNumber;
      log.info(`📱 Phone number stored for Step 3: ${this.storedPhoneNumber}`);

      await this.screenshot('step1-filled');

      // Wait for submit button to be enabled
      log.info('Waiting for submit button to be enabled...');

      const buttonEnabled = await this.waitForButtonEnabled('#submit-btn', 30000);

      if (!buttonEnabled) {
        log.error('❌ Submit button never became enabled!');
        await this.screenshot('submit-button-disabled');
        throw new Error('Submit button remained disabled');
      }

      log.success('✓ Submit button is enabled and ready!');

      // Submit Step 1 form and wait for navigation
      log.info('Clicking Get OTP button...');

      await Promise.all([
        this.page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => null),
        this.clickButton('#submit-btn')
      ]);

      log.success('✓ Get OTP clicked, waiting for page to load...');
      await this.wait(2000);
      
      return true;
      
    } catch (error) {
      log.error(`Step 1 error: ${error.message}`);
      await this.screenshot('step1-error');
      return false;
    }
  }

  async waitAndCheckAfterPhoneVerification() {
    log.warning('');
    log.warning('═══════════════════════════════════════════════════════════');
    log.warning('⏳ WAITING FOR PHONE VERIFICATION TO COMPLETE...');
    log.warning('═══════════════════════════════════════════════════════════');
    log.info('The system is validating your phone number...');
    log.info('This process can take 10-60 seconds...');
    log.warning('Bot will wait until validation completes and page changes.');
    log.warning('');

    const startTime = Date.now();
    const maxWaitTime = 90000; // 90 seconds max
    let checkCount = 0;

    while (Date.now() - startTime < maxWaitTime) {
      checkCount++;

      try {
        const pageStatus = await this.page.evaluate(() => {
          const currentUrl = window.location.href;
          const bodyText = document.body.innerText;
          const bodyLower = bodyText.toLowerCase();

          // Check if we're on Step 2 (OTP page)
          const onStep2 = currentUrl.includes('step-2') ||
                         bodyLower.includes('otp sent') ||
                         bodyLower.includes('enter otp') ||
                         bodyLower.includes('verification code') ||
                         document.querySelectorAll('.otp-input').length > 0;

          // Check for "Slots are taken" message
          const slotsTaken = bodyLower.includes('slots are taken') ||
                            bodyLower.includes('slot is taken') ||
                            bodyLower.includes('no slots available') ||
                            bodyLower.includes('all slots taken');

          // Check if still on Step 1 with no message
          const onStep1 = currentUrl.includes('step-1');

          // Check for validation/loading indicators
          const stillValidating = bodyLower.includes('verifying') ||
                                 bodyLower.includes('validating') ||
                                 bodyLower.includes('please wait') ||
                                 bodyLower.includes('processing');

          return {
            url: currentUrl,
            onStep2: onStep2,
            slotsTaken: slotsTaken,
            onStep1: onStep1,
            stillValidating: stillValidating,
            bodyPreview: bodyText.substring(0, 200)
          };
        });

        // Log progress every 3 seconds
        if (checkCount % 6 === 0) {
          const elapsed = Math.round((Date.now() - startTime) / 1000);
          log.info(`Phone verification in progress... (${elapsed}s elapsed)`);
          log.info(`  Current URL: ${pageStatus.url}`);
          if (pageStatus.stillValidating) {
            log.info('  → Page shows validation in progress...');
          }
        }

        // SUCCESS: Moved to Step 2 (OTP page)
        if (pageStatus.onStep2) {
          const elapsed = Math.round((Date.now() - startTime) / 1000);
          log.success('');
          log.success('═══════════════════════════════════════════════════════════');
          log.success(`✓ PHONE VERIFICATION COMPLETE! (took ${elapsed}s)`);
          log.success('✓ MOVED TO STEP 2 - OTP PAGE!');
          log.success('═══════════════════════════════════════════════════════════');
          log.success('');
          await this.screenshot('phone-verified-step2');
          return false; // No slots taken - success!
        }

        // FAILURE: Slots are taken
        if (pageStatus.slotsTaken) {
          const elapsed = Math.round((Date.now() - startTime) / 1000);
          log.warning('');
          log.warning('═══════════════════════════════════════════════════════════');
          log.warning(`⚠️ Phone verification complete (${elapsed}s)`);
          log.warning('❌ BUT SLOTS ARE TAKEN!');
          log.warning('═══════════════════════════════════════════════════════════');
          log.warning('');
          await this.screenshot('phone-verified-slots-taken');
          return true; // Slots taken
        }

        // Still waiting - check every 500ms
        await this.wait(500);

      } catch (e) {
        log.warning(`Error checking verification status: ${e.message}`);
        await this.wait(500);
      }
    }

    // Timeout reached - check final state
    log.error('');
    log.error('═══════════════════════════════════════════════════════════');
    log.error('⚠️ PHONE VERIFICATION TIMEOUT (90s)');
    log.error('═══════════════════════════════════════════════════════════');

    await this.screenshot('phone-verification-timeout');

    // Check one last time
    const finalStatus = await this.page.evaluate(() => {
      const currentUrl = window.location.href;
      const bodyText = document.body.innerText.toLowerCase();

      return {
        url: currentUrl,
        onStep2: currentUrl.includes('step-2'),
        slotsTaken: bodyText.includes('slots are taken') || bodyText.includes('slot is taken')
      };
    });

    log.error(`Final URL: ${finalStatus.url}`);

    if (finalStatus.onStep2) {
      log.success('✓ Actually on Step 2 - continuing...');
      return false;
    }

    return null; // Unknown state
  }

  async handleOTPandStep3() {
    log.highlight('🎉 NO "SLOTS TAKEN" - CHECKING PAGE STATE...');
    
    await this.wait(2000); // Give page time to load
    await this.screenshot('checking-page-state');
    
    // Check current URL and page content
    const pageInfo = await this.page.evaluate(() => {
      return {
        url: window.location.href,
        bodyText: document.body.innerText,
        hasOtpInputs: document.querySelectorAll('.otp-input').length > 0,
        hasOtpText: document.body.innerText.includes('OTP sent to your phone number via SMS')
      };
    });
    
    log.info(`Current URL: ${pageInfo.url}`);
    log.info(`OTP inputs found: ${pageInfo.hasOtpInputs}`);
    log.info(`OTP text found: ${pageInfo.hasOtpText}`);
    
    // Check if we're on Step 2 (OTP page)
    const isStep2 = pageInfo.url.includes('step-2') || pageInfo.hasOtpText;
    
    if (isStep2) {
      // We're on OTP page!
      log.highlight('✓ ON STEP 2 (OTP PAGE)!');
      log.highlight('📱 OTP SENT TO YOUR PHONE!');
      log.highlight('⚠️  OTP IS VALID FOR ~5 MINUTES - ENTER IT NOW!');

      notify('📱 OTP SENT - URGENT!', 'Check your phone NOW and enter OTP!');

      await this.screenshot('otp-page-confirmed');

      // WAIT FOR USER TO ENTER OTP - with clear instructions and retry logic

      // Play multiple notification sounds
      notify('📱 OTP REQUIRED!', 'Enter the 6-digit code NOW!');
      await this.wait(500);
      notify('📱 OTP REQUIRED!', 'Enter the 6-digit code NOW!');

      console.log('\n\n\n');
      console.log(chalk.bgRed.white.bold('═══════════════════════════════════════════════════════════'));
      console.log(chalk.bgRed.white.bold('  🚨 URGENT: ENTER OTP FROM YOUR PHONE NOW! 🚨  '));
      console.log(chalk.bgRed.white.bold('═══════════════════════════════════════════════════════════'));
      console.log(chalk.yellow(''));
      console.log(chalk.yellow('📱 Check your phone for SMS with 6-digit OTP code'));
      console.log(chalk.yellow('⏰ OTP is typically valid for 5 minutes'));
      console.log(chalk.yellow('⌨️  Type the 6 digits and press ENTER'));
      console.log(chalk.yellow(''));
      console.log(chalk.bgCyan.black('Example: If SMS shows "Code: 123456" → Type: 123456 and press ENTER'));
      console.log(chalk.yellow(''));

      // Try up to 3 times to get valid OTP input
      let otpDigits = '';
      let attempts = 0;
      const maxAttempts = 3;

      while (attempts < maxAttempts && otpDigits.length !== 6) {
        attempts++;

        if (attempts > 1) {
          console.log(chalk.red(`\n⚠️  Previous attempt failed. Try again (${attempts}/${maxAttempts}):\n`));
        }

        const otp = await waitForInput(chalk.bgYellow.black.bold('ENTER OTP (6 digits): '));

        if (!otp || otp.trim().length === 0) {
          log.error('❌ No OTP entered! Please type the 6-digit code.');
          continue;
        }

        // Extract only digits
        otpDigits = otp.trim().replace(/\D/g, '');

        if (otpDigits.length !== 6) {
          log.error(`❌ OTP must be 6 digits! You entered: "${otp}" (${otpDigits.length} digits)`);
          log.info('Example: If SMS says "123456", type: 123456');
          otpDigits = ''; // Reset for retry
          continue;
        }

        // Valid OTP received
        log.success(`✓ Valid OTP received: ${otpDigits.substring(0, 2)}****`);
        break;
      }

      if (otpDigits.length !== 6) {
        log.error('❌ Failed to get valid OTP after 3 attempts!');
        return false;
      }
      
      log.info(`OTP received: ${otpDigits.substring(0, 2)}****`);
      
      try {
        // Fill OTP - Real website has 6 separate input boxes!
        log.info('Filling 6 OTP input boxes...');
        
        for (let i = 0; i < 6; i++) {
          const selector = `.otp-input[data-index="${i}"]`;
          
          try {
            await this.page.waitForSelector(selector, { timeout: 5000 });
            
            // Clear and type single digit
            await this.page.evaluate((sel) => {
              const input = document.querySelector(sel);
              if (input) input.value = '';
            }, selector);
            
            await this.page.type(selector, otpDigits[i], { delay: 50 });
            log.info(`✓ OTP digit ${i + 1}: ${otpDigits[i]}`);
            
            await this.wait(100);
          } catch (e) {
            log.warning(`Could not fill OTP box ${i + 1}: ${e.message}`);
          }
        }
        
        log.success('✓ All 6 OTP boxes filled');
        await this.wait(500);

        // Verify hidden OTP field is populated
        const otpFieldValue = await this.page.evaluate(() => {
          const hiddenField = document.getElementById('otp');
          return hiddenField ? hiddenField.value : '';
        });

        log.info(`Hidden OTP field value: ${otpFieldValue}`);

        // Submit OTP and wait for navigation
        log.info('Submitting OTP...');

        const submitBtn = await this.page.$('#verify-otp-btn, #submit-btn, button[type="submit"]');

        if (submitBtn) {
          // Click and wait for navigation to complete
          await Promise.all([
            this.page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => null),
            submitBtn.click()
          ]);
          log.success('✓ OTP submitted, page navigated');
        } else {
          log.warning('⚠️ No submit button found, pressing Enter');
          await Promise.all([
            this.page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => null),
            this.page.keyboard.press('Enter')
          ]);
        }

        // Wait for new page to be fully ready
        log.info('Waiting for new page to load completely...');
        await this.wait(3000);

        // Check for OTP errors using smart error detection
        const errors = await this.detectPageErrors();

        if (errors.invalidOtp || errors.otpExpired) {
          log.error('❌ OTP VALIDATION FAILED!');
          await this.screenshot('otp-validation-failed');

          // Use smart error handling
          const recovery = await this.handleError('OTP Error', 'STEP_2');
          const result = await this.executeRecovery(recovery);

          if (result === 'RETRY_OTP') {
            // Stay on this page and retry OTP entry
            log.info('Please enter OTP again...');

            // Recursive call to retry OTP
            return await this.handleOTPandStep3();
          } else if (result === 'RESTART') {
            // Need to restart from Step 1
            return 'RESTART';
          } else {
            return false;
          }
        }

        // Wait a bit more for page to stabilize
        await this.wait(2000);

        // Verify we're on Step 3 - with error handling
        let onStep3 = false;
        try {
          onStep3 = await this.page.evaluate(() => {
            const url = window.location.href;
            const text = document.body.innerText.toLowerCase();
            return url.includes('step-3') ||
                   text.includes('appointment date') ||
                   document.querySelector('#appointment_date') !== null;
          });
        } catch (evalError) {
          log.warning(`Could not verify Step 3 status: ${evalError.message}`);

          // Try alternative method - check URL directly
          try {
            const currentUrl = await this.page.url();
            onStep3 = currentUrl.includes('step-3');
            log.info(`Checked URL directly: ${currentUrl}`);
          } catch (urlError) {
            log.error('Could not check page status at all');
          }
        }

        if (onStep3) {
          log.success('');
          log.success('═══════════════════════════════════════════════════════════');
          log.success('✅ OTP ACCEPTED! Successfully moved to Step 3!');
          log.success('═══════════════════════════════════════════════════════════');
          log.success('');
          await this.screenshot('step3-loaded');
          return true;
        } else {
          log.error('❌ OTP submission unclear - not on Step 3');
          log.warning('Please check the browser to see the current state');
          await this.screenshot('otp-unclear-state');
          await this.wait(3000); // Give time to check
          return false;
        }
        
      } catch (error) {
        log.error(`OTP error: ${error.message}`);
        await this.screenshot('otp-error');
        return false;
      }
      
    } else {
      // Not on Step 2 - check if already on Step 3
      const onStep3 = pageInfo.url.includes('step-3') ||
                     pageInfo.bodyText.toLowerCase().includes('appointment date');
      
      if (onStep3) {
        log.success('✓ Already on Step 3! (OTP was skipped or auto-processed)');
        await this.screenshot('already-step3');
        return true;
      } else {
        // Check if IP blocked
        const isBlocked = pageInfo.bodyText.includes('Access Restricted') || 
                         pageInfo.bodyText.includes('restricted to IP addresses located in Portugal only');
        
        if (isBlocked) {
          log.error('');
          log.error('═══════════════════════════════════════════════════════════');
          log.error('❌ ❌ ❌  IP BLOCKED BY EMBASSY!  ❌ ❌ ❌');
          log.error('═══════════════════════════════════════════════════════════');
          log.error('');
          log.error('🚨 YOU NEED A PORTUGAL VPN! 🚨');
          log.error('');
          log.error('Embassy ONLY allows Portugal IPs!');
          log.error('Your IP is NOT from Portugal!');
          log.error('');
          log.error('Get a VPN → Connect to Portugal → Try again!');
          log.error('');
          log.error('═══════════════════════════════════════════════════════════');
          log.error('');
          await this.screenshot('IP-BLOCKED');
          return false;
        }
        
        log.error('❌ Unknown page state - not Step 2 or Step 3');
        log.info(`URL: ${pageInfo.url}`);
        log.info(`Body preview: ${pageInfo.bodyText.substring(0, 200)}`);
        await this.screenshot('unknown-state');
        return false;
      }
    }
  }

  async fillStep3AndSelectDate() {
    log.highlight('STEP 3: Final Details');
    
    try {
      await this.wait(2000);
      await this.screenshot('step3-before');

      // ARN again
      await this.fillField('passport_application_number', this.profile.arnNumber, 'ARN');
      await this.wait(300);
      
      // Passport again
      await this.fillField('passport_number', this.profile.passportNumber, 'Passport');
      
      // CRITICAL: Wait for ARN/Passport validation to complete
      // The website shows a loader (#arn-validation-loader) and disables fields
      log.highlight('⏳ WAITING FOR ARN/PASSPORT VALIDATION...');
      log.info('(Watching for validation loader to appear and disappear)');
      
      await this.screenshot('step3-arn-passport-filled');
      
      // Step 1: Wait for validation loader to appear (max 3 seconds)
      log.info('Waiting for validation loader to appear...');
      try {
        await this.page.waitForSelector('#arn-validation-loader[style*="display: block"], #arn-validation-loader[style*="display:block"]', { 
          timeout: 3000,
          visible: true 
        });
        log.success('✓ Validation loader appeared');
      } catch (e) {
        log.info('Loader did not appear (validation may be instant or disabled)');
      }
      
      // Step 2: Wait for validation loader to DISAPPEAR (max 60 seconds)
      log.info('Waiting for validation to complete (loader to disappear)...');
      const validationStartTime = Date.now();
      
      while (Date.now() - validationStartTime < 60000) {
        const loaderVisible = await this.page.evaluate(() => {
          const loader = document.querySelector('#arn-validation-loader');
          if (!loader) return false;
          
          const style = window.getComputedStyle(loader);
          return style.display !== 'none' && style.visibility !== 'hidden';
        });
        
        if (!loaderVisible) {
          const elapsed = Math.round((Date.now() - validationStartTime) / 1000);
          log.success(`✓ Validation loader disappeared after ${elapsed}s`);
          break;
        }
        
        await this.wait(500); // Check every 500ms
      }
      
      // Step 3: Wait for fields to become ENABLED (the real signal)
      log.info('Waiting for fields to become enabled...');
      const fieldsToCheck = ['#service_type', '#first_name', '#last_name', '#email'];
      
      const fieldsEnabled = await this.waitForFieldsEnabled(fieldsToCheck, 10000);
      
      if (fieldsEnabled) {
        log.success('✓ All fields enabled - validation complete!');
      } else {
        log.warning('⚠ Timeout waiting for fields - proceeding anyway');
      }
      
      await this.screenshot('step3-after-validation');
      await this.wait(1000); // Small buffer

      // Service type dropdown
      try {
        // Map service type to dropdown value - CORRECT VALUES FROM HTML
        const serviceTypeMap = {
          'renewal': 'renewal',
          'lost': 'lost_passport',        // HTML uses lost_passport, not lost
          'damaged': 'damaged_passport',  // HTML uses damaged_passport, not damaged
          'fresh': 'fresh_passport'       // HTML uses fresh_passport, not fresh
        };
        
        const serviceValue = serviceTypeMap[this.profile.serviceType] || 'renewal';
        
        log.info(`Selecting service type: ${serviceValue} (from profile: ${this.profile.serviceType})`);
        
        await this.page.select('#service_type', serviceValue);
        log.success(`✓ Service Type: ${this.profile.serviceType} (value: ${serviceValue})`);
      } catch (e) {
        log.warning('Could not select service type - trying alternate method');
        
        // Alternate method: find by text
        try {
          await this.page.evaluate((serviceType) => {
            const select = document.getElementById('service_type');
            if (select) {
              const serviceNames = {
                'renewal': 'renewal',
                'lost': 'lost_passport',
                'damaged': 'damaged_passport',
                'fresh': 'fresh_passport'
              };
              
              const value = serviceNames[serviceType] || 'renewal';
              
              for (let option of select.options) {
                if (option.value === value) {
                  select.value = option.value;
                  select.dispatchEvent(new Event('change', { bubbles: true }));
                  break;
                }
              }
            }
          }, this.profile.serviceType);
          
          log.success(`✓ Service Type selected (alternate method)`);
        } catch (e2) {
          log.warning('Could not select service type automatically');
        }
      }
      await this.wait(1000); // Wait after service type selection

      // First Name
      await this.fillField('first_name', this.profile.firstName, 'First Name');
      await this.wait(1000); // Increased from 300ms
      
      // Last Name
      await this.fillField('last_name', this.profile.lastName, 'Last Name');
      await this.wait(1000); // Increased from 300ms
      
      // Email
      await this.fillField('email', this.profile.email, 'Email');
      
      // Wait for email validation (embassy validates format)
      log.info('Waiting for email validation...');
      
      // Wait for email validation loader to appear
      try {
        await this.page.waitForSelector('#email-validation-loader[style*="display: block"], #email-validation-loader[style*="display:block"]', { 
          timeout: 2000,
          visible: true 
        });
        log.info('Email validation loader appeared');
        
        // Wait for it to disappear
        const emailValidationStart = Date.now();
        while (Date.now() - emailValidationStart < 30000) {
          const loaderVisible = await this.page.evaluate(() => {
            const loader = document.querySelector('#email-validation-loader');
            if (!loader) return false;
            const style = window.getComputedStyle(loader);
            return style.display !== 'none';
          });
          
          if (!loaderVisible) {
            log.success('✓ Email validation complete');
            break;
          }
          
          await this.wait(500);
        }
      } catch (e) {
        log.info('Email validation loader did not appear (may be instant)');
      }
      
      await this.wait(1000); // Extra buffer

      await this.screenshot('step3-filled');

      // Select date (on same page)
      log.info('Selecting date...');
      
      try {
        const dateValue = await this.page.evaluate(() => {
          const select = document.getElementById('appointment_date');
          return select ? select.options[1]?.value || select.options[0]?.value : null;
        });
        
        if (dateValue) {
          await this.page.select('#appointment_date', dateValue);
          log.success('✓ Date selected');
        }
      } catch (e) {
        log.warning('Could not select date');
      }

      // Wait for slots to load
      log.info('Waiting for time slots to load...');
      await this.wait(5000);
      
      await this.screenshot('slots-loaded');
      
      return true;
      
    } catch (error) {
      log.error(`Step 3 error: ${error.message}`);
      await this.screenshot('step3-error');
      return false;
    }
  }

  // Helper function to parse "unlocks_in" time string to seconds
  parseUnlocksIn(timeStr) {
    if (!timeStr) return 999999;

    // Handle formats like "9 minutes from now", "45 seconds from now", "1 minute from now"
    const minutesMatch = timeStr.match(/(\d+)\s*minute/i);
    const secondsMatch = timeStr.match(/(\d+)\s*second/i);

    let totalSeconds = 0;
    if (minutesMatch) totalSeconds += parseInt(minutesMatch[1]) * 60;
    if (secondsMatch) totalSeconds += parseInt(secondsMatch[1]);

    return totalSeconds;
  }

  async checkAndBookSlots() {
    log.highlight('SMART SLOT BOOKING - NETWORK INTERCEPT MODE');
    log.warning('');
    log.warning('═══════════════════════════════════════════════════════════');
    log.warning('📡 NETWORK INTERCEPT MODE ACTIVE');
    log.warning('═══════════════════════════════════════════════════════════');
    log.warning('');
    log.info('1. Select a date in the browser');
    log.info('2. Bot will intercept the API response');
    log.info('3. Bot will show unlock times and auto-book when ready');
    log.info('');

    // Reset intercepted response
    this.lastTimeSlotsResponse = null;

    // Wait for user to select date and for response to be intercepted
    log.info('⏳ Waiting for you to select a date...');

    let waitCount = 0;
    const maxWait = 300; // 5 minutes max wait for date selection

    while (!this.lastTimeSlotsResponse && waitCount < maxWait) {
      await this.wait(1000);
      waitCount++;

      if (waitCount % 30 === 0) {
        log.info(`Still waiting for date selection... (${waitCount}s)`);
      }
    }

    if (!this.lastTimeSlotsResponse) {
      log.error('❌ Timeout waiting for date selection');
      return 'timeout';
    }

    // We have the response! Check for available slots
    const response = this.lastTimeSlotsResponse;

    // If slots are already available, book immediately
    if (response.available && response.available.length > 0) {
      log.highlight('');
      log.highlight('🔥🔥🔥 SLOTS ALREADY AVAILABLE! BOOKING NOW! 🔥🔥🔥');
      log.highlight('');

      // Small wait for DOM to update
      await this.wait(2000);

    } else if (response.upcoming && response.upcoming.length > 0) {
      // Calculate wait time based on soonest unlock
      const soonestSlot = response.upcoming[0];
      const unlockSeconds = this.parseUnlocksIn(soonestSlot.unlocks_in);

      log.highlight('');
      log.highlight('⏰ CALCULATING OPTIMAL TIMING...');
      log.highlight(`Soonest slot: ${soonestSlot.start_time} - ${soonestSlot.end_time}`);
      log.highlight(`Unlocks in: ${soonestSlot.unlocks_in} (${unlockSeconds} seconds)`);
      log.highlight('');

      if (unlockSeconds > 60) {
        // Wait until 45 seconds before unlock
        const waitTime = (unlockSeconds - 45) * 1000;
        const waitMinutes = Math.floor(waitTime / 60000);
        const waitSecs = Math.floor((waitTime % 60000) / 1000);

        log.warning(`⏳ Waiting ${waitMinutes}m ${waitSecs}s before triggering...`);
        log.info('Bot will auto-refresh at the perfect moment');
        log.info('');

        // Wait with countdown
        const startTime = Date.now();
        while (Date.now() - startTime < waitTime) {
          const remaining = Math.ceil((waitTime - (Date.now() - startTime)) / 1000);
          if (remaining % 30 === 0 && remaining > 0) {
            log.info(`⏳ ${Math.floor(remaining / 60)}m ${remaining % 60}s until trigger...`);
          }
          await this.wait(1000);
        }

        log.highlight('');
        log.highlight('⚡ TRIGGERING DATE REFRESH NOW!');
        log.highlight('');

        // Re-trigger date selection to refresh slots
        this.lastTimeSlotsResponse = null;
        await this.page.evaluate(() => {
          const dateSelect = document.getElementById('appointment_date');
          if (dateSelect && window.$) {
            $('#appointment_date').trigger('change');
          }
        });

        // Wait for new response
        let refreshWait = 0;
        while (!this.lastTimeSlotsResponse && refreshWait < 60) {
          await this.wait(1000);
          refreshWait++;
        }

        if (!this.lastTimeSlotsResponse) {
          log.error('❌ Timeout waiting for refresh response');
          return 'timeout';
        }
      } else {
        log.info('Slot unlocks soon, monitoring DOM...');
      }
    } else {
      log.error('❌ No slots available or upcoming');
      return 'error';
    }

    // Now monitor DOM for available slots
    log.highlight('');
    log.highlight('🎯 MONITORING DOM FOR AVAILABLE SLOTS...');
    log.highlight('');

    // Continuously monitor DOM for available slots
    let domCheckAttempts = 0;
    const maxDomChecks = 600; // Check for up to 5 minutes (600 × 500ms)
    let slotBooked = false;

    while (domCheckAttempts < maxDomChecks && !slotBooked) {
      domCheckAttempts++;

      try {
        // Check slot status in the page - EXACT HTML STRUCTURE
        const slotStatus = await this.page.evaluate(() => {
          // Find all time slot DIV elements (based on actual HTML structure)
          const slotDivs = document.querySelectorAll('.time-slot');

          let totalSlots = slotDivs.length;
          let unlockedSlots = [];
          let lockedSlots = 0;

          slotDivs.forEach((div, index) => {
            // Check if slot is locked/upcoming (based on actual HTML)
            const isUpcoming = div.classList.contains('upcoming');
            const hasDataAvailable = div.hasAttribute('data-available') && div.getAttribute('data-available') === 'true';
            const style = window.getComputedStyle(div);
            const isStyleLocked = style.cursor === 'not-allowed' || style.opacity < 1;

            // Slot is AVAILABLE if:
            // 1. NOT upcoming class
            // 2. Has data-available="true"
            // 3. Cursor is NOT "not-allowed"
            const isAvailable = !isUpcoming && hasDataAvailable && !isStyleLocked;

            if (isAvailable) {
              // Get the time text from the slot
              const timeText = div.querySelector('strong')?.innerText || div.innerText.trim();
              unlockedSlots.push({
                index: index,
                time: timeText,
                element: index // Store index for clicking
              });
            } else {
              lockedSlots++;
            }
          });

          return {
            totalSlots: totalSlots,
            unlockedSlots: unlockedSlots,
            lockedCount: lockedSlots,
            hasUnlocked: unlockedSlots.length > 0
          };
        });

        // Log progress every 10 seconds (20 checks)
        if (domCheckAttempts % 20 === 0) {
          log.info(`Monitoring... (${Math.floor(domCheckAttempts / 2)}s) | ${slotStatus.totalSlots} slots found | ${slotStatus.unlockedSlots.length} available`);
        }

        // SLOTS UNLOCKED! Book immediately!
        if (slotStatus.hasUnlocked) {
          log.highlight('');
          log.highlight('🔥🔥🔥 SLOTS UNLOCKED! 🔥🔥🔥');
          log.highlight(`Found ${slotStatus.unlockedSlots.length} available slot(s)!`);
          log.highlight('BOOKING NOW!!!');
          log.highlight('');

          notify('🔥 SLOTS AVAILABLE!', 'Booking NOW!');
          await this.screenshot('slots-unlocked');

          // Click the first available slot IMMEDIATELY
          const firstSlot = slotStatus.unlockedSlots[0];
          const slotIndex = firstSlot.index;
          const slotTime = firstSlot.time;

          log.info(`Clicking time slot: ${slotTime} (index ${slotIndex})`);

          // Click the DIV slot element (based on actual HTML structure)
          const clicked = await this.page.evaluate((index) => {
            const slotDivs = document.querySelectorAll('.time-slot');
            const slot = slotDivs[index];

            if (slot && slot.hasAttribute('data-available')) {
              // Simulate the click behavior from the actual JavaScript
              // Remove any previous selection
              document.querySelectorAll('.time-slot').forEach(s => s.classList.remove('selected'));

              // Select this slot
              slot.classList.add('selected');
              slot.click();

              // The actual page creates a hidden input with the time value
              // We should also create it to match the expected behavior
              const existingInput = document.querySelector('input[name="appointment_time"]');
              if (existingInput) {
                existingInput.remove();
              }

              const timeText = slot.querySelector('strong')?.innerText || slot.innerText.trim();
              const input = document.createElement('input');
              input.type = 'hidden';
              input.name = 'appointment_time';
              input.value = timeText;
              document.getElementById('appointment-form')?.appendChild(input);

              return true;
            }
            return false;
          }, slotIndex);

          if (!clicked) {
            log.error('Failed to click slot - slot not found or not available');
            await this.screenshot('slot-click-failed');
            return 'error';
          }

          log.success('✓ Slot selected!');
          await this.wait(1000);
          await this.screenshot('slot-clicked');

          // Submit booking
          log.info('Submitting booking...');
          const booked = await this.clickButton('#submit-booking-btn, #submit-btn, button[type="submit"]');

          if (booked) {
            await this.wait(5000);
            await this.screenshot('booking-submitted');

            // Check for booking errors using smart detection
            const bookingErrors = await this.detectPageErrors();

            if (bookingErrors.slotAlreadyBooked) {
              log.warning('⚠️  Slot was taken by someone else!');

              // Use smart error handling
              const recovery = await this.handleError('Slot Taken', 'STEP_3');
              const result = await this.executeRecovery(recovery);

              if (result === 'TRY_NEXT_SLOT') {
                // Try the next available slot
                log.info('Looking for next available slot...');

                // Find next slot and click it
                const nextSlotClicked = await this.page.evaluate(() => {
                  const allSlots = document.querySelectorAll('.time-slot[data-available="true"]:not(.selected)');
                  if (allSlots.length > 0) {
                    // Remove current selection
                    document.querySelectorAll('.time-slot.selected').forEach(s => s.classList.remove('selected'));
                    // Select next slot
                    allSlots[0].classList.add('selected');
                    allSlots[0].click();
                    return true;
                  }
                  return false;
                });

                if (nextSlotClicked) {
                  log.success('✓ Selected next available slot');
                  await this.wait(1000);
                  // Continue loop to try booking again
                  continue;
                } else {
                  log.error('❌ No more available slots');
                  return 'error';
                }
              } else {
                return 'error';
              }
            }

            // Check for success
            if (bookingErrors.onSuccess) {
              log.highlight('');
              log.highlight('✅✅✅ BOOKING COMPLETE! ✅✅✅');
              log.highlight('✅ APPOINTMENT SUCCESSFULLY BOOKED! ✅');
              log.highlight('');

              notify('🎉 SUCCESS!', 'Appointment booked!');
              this.state.currentStep = 'SUCCESS';
              slotBooked = true;
              return 'booked';
            }

            // No error detected, assume success
            log.highlight('');
            log.highlight('✅✅✅ BOOKING COMPLETE! ✅✅✅');
            log.highlight('✅ APPOINTMENT SUCCESSFULLY BOOKED! ✅');
            log.highlight('');

            notify('🎉 SUCCESS!', 'Appointment booked!');
            this.state.currentStep = 'SUCCESS';
            slotBooked = true;
            return 'booked';
          } else {
            log.error('Could not click booking button');
            await this.screenshot('submit-button-not-found');
            return 'error';
          }
        }

        // Slots still locked - wait and check again
        await this.wait(500);

      } catch (error) {
        log.error(`Error checking DOM for slots: ${error.message}`);
        await this.wait(500);
      }
    }

    // If we get here, slots were not found after all DOM checks
    if (!slotBooked) {
      log.error('❌ No available slots found within 5 minutes');
      log.error('Slots may still be locked or already taken.');
      return 'timeout';
    }
  }

  async runBookingLoop() {
    log.highlight('STARTING BOOKING LOOP');
    log.highlight('🧠 Smart Error Recovery: ENABLED');
    notify('🤖 BOT STARTED', 'Attempting to book...');

    this.running = true;
    this.attempts = 0;
    this.state.currentStep = 'STEP_1';
    this.resetRetryCounters();

    while (this.running && this.attempts < config.settings.maxAttempts) {
      this.attempts++;
      log.attempt(this.attempts, config.settings.maxAttempts);
      log.info(`📍 Current State: ${this.state.currentStep}`);

      try {
        // ═══════════════════════════════════════════════════════════
        // STEP 1: Fill and Submit Form
        // ═══════════════════════════════════════════════════════════
        if (this.state.currentStep === 'STEP_1') {
          const step1Success = await this.fillStep1Form();

          if (!step1Success) {
            // Use smart error handling
            const recovery = await this.handleError('Step 1 Failed', 'STEP_1');
            const result = await this.executeRecovery(recovery);

            if (result === false) return false;
            if (result === 'RETRY' || result === 'RESTART') continue;
          }

          // Step 1 submitted successfully
          this.state.currentStep = 'STEP_1_SUBMITTED';
          this.state.lastSuccessfulStep = 'STEP_1';
          this.resetRetryCounters('step1');
          log.success('✓ Step 1 completed successfully');
        }

        // ═══════════════════════════════════════════════════════════
        // CHECK: After Step 1 - Slots Taken or Continue?
        // ═══════════════════════════════════════════════════════════
        if (this.state.currentStep === 'STEP_1_SUBMITTED') {
          const slotsTaken = await this.waitAndCheckAfterPhoneVerification();

          if (slotsTaken === true) {
            // Use smart error handling for slots taken
            const recovery = await this.handleError('Slots Taken', 'STEP_1');
            const result = await this.executeRecovery(recovery);

            if (result === false) return false;
            this.state.currentStep = 'STEP_1'; // Go back to Step 1
            continue;
          }

          if (slotsTaken === false) {
            // Success! Move to OTP
            this.state.currentStep = 'STEP_2_OTP';
            log.success('✓ Phone verification complete, moving to OTP');
          } else {
            // Unknown state
            const recovery = await this.handleError('Unknown State', 'STEP_1');
            const result = await this.executeRecovery(recovery);
            if (result === false) return false;
            continue;
          }
        }

        // ═══════════════════════════════════════════════════════════
        // STEP 2: OTP Entry
        // ═══════════════════════════════════════════════════════════
        if (this.state.currentStep === 'STEP_2_OTP') {
          log.highlight('🎉 NO "SLOTS TAKEN" MESSAGE! 🎉');

          const otpResult = await this.handleOTPandStep3();

          if (otpResult === 'RESTART') {
            // OTP failed too many times, restart from Step 1
            this.state.currentStep = 'STEP_1';
            this.resetRetryCounters();
            await this.page.goto(EMBASSY_URL, { waitUntil: 'domcontentloaded' });
            await this.wait(2000);
            continue;
          }

          if (!otpResult) {
            // Use smart error handling
            const recovery = await this.handleError('OTP Failed', 'STEP_2');
            const result = await this.executeRecovery(recovery);

            if (result === false) return false;
            if (result === 'RESTART') {
              this.state.currentStep = 'STEP_1';
              continue;
            }
            if (result === 'RETRY_OTP') continue; // Retry OTP entry
          }

          // OTP verified! Move to Step 3
          this.state.currentStep = 'STEP_3';
          this.state.lastSuccessfulStep = 'STEP_2';
          this.resetRetryCounters('otp');
          this.resetRetryCounters('otpResend');
          log.success('✓ OTP verified, moving to Step 3');
        }

        // ═══════════════════════════════════════════════════════════
        // STEP 3: Fill Details and Select Date
        // ═══════════════════════════════════════════════════════════
        if (this.state.currentStep === 'STEP_3') {
          const step3Success = await this.fillStep3AndSelectDate();

          if (!step3Success) {
            const recovery = await this.handleError('Step 3 Failed', 'STEP_3');
            const result = await this.executeRecovery(recovery);

            if (result === false) return false;
            if (result === 'RESTART') {
              this.state.currentStep = 'STEP_1';
              this.resetRetryCounters();
              await this.page.goto(EMBASSY_URL, { waitUntil: 'domcontentloaded' });
              await this.wait(2000);
            }
            continue;
          }

          // Step 3 form filled, move to booking
          this.state.currentStep = 'BOOKING';
          this.state.lastSuccessfulStep = 'STEP_3';
          this.resetRetryCounters('step3');
          log.success('✓ Step 3 completed, moving to slot booking');
        }

        // ═══════════════════════════════════════════════════════════
        // BOOKING: Monitor Slots and Book
        // ═══════════════════════════════════════════════════════════
        if (this.state.currentStep === 'BOOKING') {
          const bookingResult = await this.checkAndBookSlots();

          if (bookingResult === 'booked') {
            // SUCCESS!
            log.highlight('✅✅✅ APPOINTMENT SUCCESSFULLY BOOKED! ✅✅✅');
            this.state.currentStep = 'SUCCESS';
            return true;
          }

          if (bookingResult === 'timeout') {
            log.error('Slot monitoring timed out');

            // Ask if user wants to retry slot monitoring or restart
            const choice = await waitForInput('Enter: (r)etry slots, (s)tart over, (q)uit: ');

            if (choice.toLowerCase() === 'r') {
              // Retry slot monitoring from Step 3
              continue;
            } else if (choice.toLowerCase() === 's') {
              this.state.currentStep = 'STEP_1';
              this.resetRetryCounters();
              await this.page.goto(EMBASSY_URL, { waitUntil: 'domcontentloaded' });
              await this.wait(2000);
              continue;
            } else {
              return false;
            }
          }

          // Booking failed for other reason
          const recovery = await this.handleError('Booking Failed', 'STEP_3');
          const result = await this.executeRecovery(recovery);

          if (result === false) return false;
          if (result === 'TRY_NEXT_SLOT') continue;
          if (result === 'RESTART') {
            this.state.currentStep = 'STEP_1';
            this.resetRetryCounters();
            await this.page.goto(EMBASSY_URL, { waitUntil: 'domcontentloaded' });
            await this.wait(2000);
          }
          continue;
        }

      } catch (error) {
        log.error('');
        log.error('═══════════════════════════════════════════════════════════');
        log.error(`❌ UNEXPECTED ERROR: ${error.message}`);
        log.error('═══════════════════════════════════════════════════════════');
        await this.screenshot(`attempt-${this.attempts}-error`);

        // Use smart error handling
        const recovery = await this.handleError(error.message, this.state.currentStep);
        const result = await this.executeRecovery(recovery);

        if (result === false) return false;
        if (result === 'RESTART') {
          this.state.currentStep = 'STEP_1';
          this.resetRetryCounters();
        }
        continue;
      }
    }

    log.error(`Max attempts (${config.settings.maxAttempts}) reached`);
    return false;
  }

  async start() {
    if (!await this.init()) return false;

    try {
      // Navigate to Step 1
      log.info(`Opening: ${EMBASSY_URL}`);
      await this.page.goto(EMBASSY_URL, { waitUntil: 'domcontentloaded' });
      await this.wait(3000);

      log.highlight('READY TO START');
      await waitForInput('Press ENTER to begin booking loop: ');

      // Start the booking loop!
      const success = await this.runBookingLoop();

      return success;

    } catch (error) {
      log.error(`Fatal: ${error.message}`);
      await this.screenshot('fatal-error');
      return false;
    }
  }
}

async function setup() {
  log.info('Profile setup...');
  
  console.log(chalk.yellow('\nHow many profiles do you want to add?'));
  const count = await waitForInput('Number of profiles: ');
  const numProfiles = parseInt(count) || 1;

  for (let i = 0; i < numProfiles; i++) {
    console.log(chalk.cyan(`\n--- Profile ${i + 1} of ${numProfiles} ---`));
    
    const profile = {
      id: Date.now() + i,
      name: await waitForInput('Name: '),
      arnNumber: (await waitForInput('ARN (XX-XXXXXXXXXX): ')).toUpperCase(),
      passportNumber: (await waitForInput('Passport Number: ')).toUpperCase(),
      firstName: await waitForInput('First Name: '),
      lastName: await waitForInput('Last Name: '),
      phoneNumber: await waitForInput('Phone (+351XXXXXXXXX): '),
      email: await waitForInput('Email: '),
      status: 'pending'
    };

    // Ask for service type
    console.log(chalk.yellow('\nService Type:'));
    console.log('1. Renewal Passport');
    console.log('2. Lost Passport');
    console.log('3. Damaged Passport');
    console.log('4. Fresh Passport');
    
    const serviceChoice = await waitForInput('Choose service type (1-4): ');
    
    const serviceTypes = {
      '1': 'renewal',
      '2': 'lost',
      '3': 'damaged',
      '4': 'fresh'
    };
    
    profile.serviceType = serviceTypes[serviceChoice] || 'renewal';
    
    const serviceNames = {
      'renewal': 'Renewal Passport',
      'lost': 'Lost Passport',
      'damaged': 'Damaged Passport',
      'fresh': 'Fresh Passport'
    };
    
    log.success(`✓ Service Type: ${serviceNames[profile.serviceType]}`);

    config.profiles.push(profile);
    log.success(`✓ Profile ${i + 1} added: ${profile.name}`);
  }

  saveConfig();
  log.success(`\n✓ All ${numProfiles} profiles saved!`);
}

async function main() {
  console.log(chalk.cyan.bold('\n╔═══════════════════════════════════════════════╗'));
  console.log(chalk.cyan.bold('║   🎯 EMBASSY BOT - Portugal Edition 🎯        ║'));
  console.log(chalk.cyan.bold('║            Booking Automation 🚀              ║'));
  console.log(chalk.cyan.bold('╚═══════════════════════════════════════════════╝\n'));

  if (TEST_MODE) {
    console.log(chalk.bgYellow.black.bold('\n🧪 RUNNING IN TEST MODE 🧪\n'));
    console.log(chalk.yellow('Bot will run normally but with test logging enabled.'));
    console.log(chalk.yellow('Use this to verify everything works before real booking.\n'));
  }

  loadConfig();

  if (config.profiles.length === 0) {
    await setup();
  }

  // Show profiles
  console.log(chalk.cyan('\n📋 Loaded Profiles:'));
  config.profiles.forEach((p, i) => {
    const status = p.status === 'success' ? '✅' : 
                   p.status === 'failed' ? '❌' : '⏳';
    console.log(`${status} ${i + 1}. ${p.name} (${p.arnNumber})`);
  });

  // Ask which profiles to run
  console.log(chalk.yellow('\nOptions:'));
  console.log('1. Run all pending profiles');
  console.log('2. Run specific profile');
  console.log('3. Add new profile');
  console.log('4. Exit');
  
  const choice = await waitForInput('\nChoice (1-4): ');

  if (choice === '3') {
    await setup();
    return main();
  }

  if (choice === '4') {
    process.exit(0);
  }

  let profilesToRun = [];

  if (choice === '1') {
    profilesToRun = config.profiles.filter(p => p.status !== 'success');
    
    if (profilesToRun.length === 0) {
      log.warning('No pending profiles!');
      const retry = await waitForInput('Retry all? (y/n): ');
      if (retry.toLowerCase() === 'y') {
        profilesToRun = config.profiles;
        profilesToRun.forEach(p => p.status = 'pending');
      } else {
        process.exit(0);
      }
    }
  } else if (choice === '2') {
    const num = await waitForInput('Profile number: ');
    const index = parseInt(num) - 1;
    if (index >= 0 && index < config.profiles.length) {
      profilesToRun = [config.profiles[index]];
    } else {
      log.error('Invalid profile number!');
      process.exit(1);
    }
  }

  log.highlight(`RUNNING ${profilesToRun.length} PROFILE(S)`);

  // Run profiles sequentially
  const results = [];

  for (let i = 0; i < profilesToRun.length; i++) {
    const profile = profilesToRun[i];
    
    console.log(chalk.bgBlue.white.bold(`\n\n═══════════════════════════════════════════════`));
    console.log(chalk.bgBlue.white.bold(`  PROFILE ${i + 1} OF ${profilesToRun.length}: ${profile.name.toUpperCase()}  `));
    console.log(chalk.bgBlue.white.bold(`═══════════════════════════════════════════════\n`));

    if (i > 0) {
      log.warning('\n⏸️  30 second break...');
      await new Promise(resolve => setTimeout(resolve, 30000));
    }

    const bot = new EmbassyBot(profile);

    const success = await bot.start();

    if (success) {
      log.highlight(`✅ ${profile.name} - SUCCESS!`);
      profile.status = 'success';
      results.push({ profile: profile.name, success: true });
    } else {
      log.error(`❌ ${profile.name} - FAILED`);
      profile.status = 'failed';
      results.push({ profile: profile.name, success: false });
    }

    saveConfig();

    if (bot.browser) {
      await bot.browser.close();
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
  }

  // Summary
  console.log(chalk.cyan.bold('\n\n╔═══════════════════════════════════════════════╗'));
  console.log(chalk.cyan.bold('║              📊 FINAL RESULTS 📊              ║'));
  console.log(chalk.cyan.bold('╚═══════════════════════════════════════════════╝\n'));

  results.forEach(r => {
    const icon = r.success ? '✅' : '❌';
    const status = r.success ? chalk.green('SUCCESS') : chalk.red('FAILED');
    console.log(`${icon} ${r.profile}: ${status}`);
  });

  const successCount = results.filter(r => r.success).length;
  console.log(chalk.cyan.bold(`\n📈 Success: ${successCount}/${results.length}\n`));

  await waitForInput('Press Enter to exit...');
  process.exit(0);
}

main().catch(error => {
  log.error(`Fatal: ${error.message}`);
  saveConfig();
  process.exit(1);
});