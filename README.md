# Portugal Indian Embassy Slot Booking Bot

An automated appointment booking bot for the Indian Embassy in Portugal. This tool helps you secure passport appointment slots by automatically monitoring and booking available slots.

## Features

- Automated slot monitoring and booking
- Multi-profile support (book for multiple applicants)
- Web-based GUI for easy configuration
- OTP verification handling with manual input
- Desktop notifications when slots are found
- Stealth mode to avoid detection
- Configurable retry attempts and delays

## Prerequisites

- [Node.js](https://nodejs.org/) (v16 or higher)
- Google Chrome browser
- Valid ARN (Application Reference Number) from the embassy

## Installation

1. Clone the repository:
   ```bash
   git clone https://github.com/ujrxty/portugal-indian-embassy-slot-booking-bot.git
   cd portugal-indian-embassy-slot-booking-bot
   ```

2. Install dependencies:
   ```bash
   npm install
   ```

3. Create a `config.json` file with your details:
   ```json
   {
     "profiles": [
       {
         "name": "Your Name",
         "arnNumber": "XX-XXXXXXXXXX",
         "passportNumber": "XXXXXXXX",
         "firstName": "Your",
         "lastName": "Name",
         "phoneNumber": "+351XXXXXXXXX",
         "email": "your@email.com",
         "serviceType": "renewal"
       }
     ],
     "settings": {
       "maxAttempts": 50,
       "verificationTimeout": 60000,
       "reloadDelay": 1000
     }
   }
   ```

## Usage

### Option 1: Web GUI (Recommended)

Start the web interface for easy profile management:

```bash
npm run gui
```

Or use the batch file:
```bash
start-gui.bat
```

Then open `http://localhost:3000` in your browser.

### Option 2: Command Line

Run the bot directly:

```bash
npm start
```

Or use the batch file:
```bash
Embassy-Bot.bat
```

### Option 3: Run Both

Start both the bot and GUI together:

```bash
start-all.bat
```

### Test Mode

Run in test/dry-run mode without actual submission:

```bash
node embassy-bot-correct.js --test
```

## Configuration Options

| Setting | Description | Default |
|---------|-------------|---------|
| `maxAttempts` | Maximum number of booking attempts | 50 |
| `verificationTimeout` | Time to wait for OTP verification (ms) | 60000 |
| `reloadDelay` | Delay between page reloads (ms) | 1000 |

## How It Works

1. The bot opens the embassy appointment portal
2. Fills in your ARN, passport number, and phone number
3. Monitors for available slots
4. When a slot is found, it notifies you and waits for OTP verification
5. After OTP verification, it proceeds to book the appointment
6. Desktop notification alerts you of success or failure

## Troubleshooting

- **"Slots are taken" error**: The bot will automatically retry. This is normal when slots are in high demand.
- **OTP not received**: Check your phone number format (should include country code like +351)
- **Browser closes unexpectedly**: Ensure Chrome is installed and up to date

## Disclaimer

This tool is for personal use only. Use responsibly and in accordance with the embassy's terms of service. The authors are not responsible for any misuse or consequences arising from using this bot.

## License

MIT
