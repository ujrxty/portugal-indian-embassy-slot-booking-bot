#!/usr/bin/env node

const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const path = require('path');
const fs = require('fs');

// Import the bot class (we'll modify it to work with the server)
const { EmbassyBot, config, loadConfig, saveConfig } = require('./embassy-bot-gui');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const PORT = 3000;
const CONFIG_FILE = path.join(__dirname, 'config.json');

// Middleware
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Store connected clients
let clients = [];
let currentBot = null;
let botRunning = false;

// Broadcast to all connected clients
function broadcast(type, data) {
  const message = JSON.stringify({ type, data, timestamp: new Date().toISOString() });
  clients.forEach(client => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(message);
    }
  });
}

// Log interceptor - sends logs to UI
function createUILogger() {
  return {
    info: (msg) => {
      console.log(`[INFO] ${msg}`);
      broadcast('log', { level: 'info', message: msg });
    },
    success: (msg) => {
      console.log(`[SUCCESS] ${msg}`);
      broadcast('log', { level: 'success', message: msg });
    },
    error: (msg) => {
      console.log(`[ERROR] ${msg}`);
      broadcast('log', { level: 'error', message: msg });
    },
    warning: (msg) => {
      console.log(`[WARNING] ${msg}`);
      broadcast('log', { level: 'warning', message: msg });
    },
    highlight: (msg) => {
      console.log(`[HIGHLIGHT] ${msg}`);
      broadcast('log', { level: 'highlight', message: msg });
    },
    attempt: (num, total) => {
      console.log(`[ATTEMPT] ${num}/${total}`);
      broadcast('log', { level: 'attempt', message: `Attempt ${num}/${total}` });
      broadcast('progress', { attempt: num, total: total });
    }
  };
}

// WebSocket connection handler
wss.on('connection', (ws) => {
  console.log('Client connected');
  clients.push(ws);

  // Send current state to new client
  ws.send(JSON.stringify({
    type: 'init',
    data: {
      botRunning: botRunning,
      profiles: config.profiles || [],
      settings: config.settings || {}
    }
  }));

  ws.on('close', () => {
    clients = clients.filter(c => c !== ws);
    console.log('Client disconnected');
  });

  ws.on('message', async (message) => {
    try {
      const { action, data } = JSON.parse(message);

      switch (action) {
        case 'start':
          if (!botRunning && data.profileId) {
            startBot(data.profileId);
          }
          break;
        case 'stop':
          stopBot();
          break;
        case 'getProfiles':
          ws.send(JSON.stringify({ type: 'profiles', data: config.profiles }));
          break;
      }
    } catch (e) {
      console.error('WebSocket message error:', e);
    }
  });
});

// API Routes

// Get all profiles
app.get('/api/profiles', (req, res) => {
  loadConfig();
  res.json(config.profiles || []);
});

// Add new profile
app.post('/api/profiles', (req, res) => {
  loadConfig();
  const profile = {
    id: Date.now(),
    ...req.body,
    status: 'pending',
    createdAt: new Date().toISOString()
  };

  if (!config.profiles) config.profiles = [];
  config.profiles.push(profile);
  saveConfig();

  broadcast('profiles', config.profiles);
  res.json({ success: true, profile });
});

// Update profile
app.put('/api/profiles/:id', (req, res) => {
  loadConfig();
  const id = parseInt(req.params.id);
  const index = config.profiles.findIndex(p => p.id === id);

  if (index !== -1) {
    config.profiles[index] = { ...config.profiles[index], ...req.body };
    saveConfig();
    broadcast('profiles', config.profiles);
    res.json({ success: true, profile: config.profiles[index] });
  } else {
    res.status(404).json({ error: 'Profile not found' });
  }
});

// Delete profile
app.delete('/api/profiles/:id', (req, res) => {
  loadConfig();
  const id = parseInt(req.params.id);
  config.profiles = config.profiles.filter(p => p.id !== id);
  saveConfig();

  broadcast('profiles', config.profiles);
  res.json({ success: true });
});

// Get settings
app.get('/api/settings', (req, res) => {
  loadConfig();
  res.json(config.settings || {});
});

// Update settings
app.put('/api/settings', (req, res) => {
  loadConfig();
  config.settings = { ...config.settings, ...req.body };
  saveConfig();
  res.json({ success: true, settings: config.settings });
});

// Bot status
app.get('/api/status', (req, res) => {
  res.json({
    running: botRunning,
    currentStep: currentBot?.state?.currentStep || 'IDLE',
    attempts: currentBot?.attempts || 0
  });
});

// Start bot
app.post('/api/start', async (req, res) => {
  const { profileId } = req.body;

  if (botRunning) {
    return res.status(400).json({ error: 'Bot is already running' });
  }

  loadConfig();
  const profile = config.profiles.find(p => p.id === profileId);

  if (!profile) {
    return res.status(404).json({ error: 'Profile not found' });
  }

  res.json({ success: true, message: 'Bot starting...' });
  startBot(profileId);
});

// Stop bot
app.post('/api/stop', (req, res) => {
  stopBot();
  res.json({ success: true, message: 'Bot stopped' });
});

// Bot control functions
async function startBot(profileId) {
  loadConfig();
  const profile = config.profiles.find(p => p.id === profileId);

  if (!profile) {
    broadcast('error', { message: 'Profile not found' });
    return;
  }

  botRunning = true;
  broadcast('status', { running: true, profile: profile.name });
  broadcast('log', { level: 'highlight', message: `Starting bot for ${profile.name}...` });

  try {
    // Create bot instance with UI logger
    const { EmbassyBotGUI } = require('./embassy-bot-gui');
    currentBot = new EmbassyBotGUI(profile, createUILogger(), broadcast);

    const success = await currentBot.start();

    if (success) {
      profile.status = 'success';
      broadcast('log', { level: 'success', message: 'Appointment booked successfully!' });
    } else {
      profile.status = 'failed';
      broadcast('log', { level: 'error', message: 'Booking failed' });
    }

    saveConfig();
    broadcast('profiles', config.profiles);

  } catch (error) {
    broadcast('log', { level: 'error', message: `Error: ${error.message}` });
    profile.status = 'failed';
    saveConfig();
  }

  botRunning = false;
  currentBot = null;
  broadcast('status', { running: false });
}

function stopBot() {
  if (currentBot) {
    currentBot.running = false;
    broadcast('log', { level: 'warning', message: 'Bot stopped by user' });
  }
  botRunning = false;
  broadcast('status', { running: false });
}

// Load config on startup
loadConfig();

// Start server
server.listen(PORT, () => {
  console.log(`
╔═══════════════════════════════════════════════════════════╗
║                                                           ║
║   🇮🇳  Embassy Appointment Bot - Web UI                   ║
║                                                           ║
║   Server running at: http://localhost:${PORT}              ║
║                                                           ║
║   Open this URL in your browser to use the bot            ║
║                                                           ║
╚═══════════════════════════════════════════════════════════╝
  `);
});
