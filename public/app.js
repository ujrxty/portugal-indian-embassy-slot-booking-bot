// WebSocket connection
let ws;
let selectedProfileId = null;
let profiles = [];
let botRunning = false;

// DOM Elements
const statusBadge = document.getElementById('status-badge');
const statusText = statusBadge.querySelector('.status-text');
const profilesList = document.getElementById('profiles-list');
const startBtn = document.getElementById('start-btn');
const stopBtn = document.getElementById('stop-btn');
const logsContainer = document.getElementById('logs');
const progressBar = document.getElementById('progress-bar');
const progressText = document.getElementById('progress-text');
const currentStep = document.getElementById('current-step');

// Modals
const profileModal = document.getElementById('profile-modal');
const otpModal = document.getElementById('otp-modal');

// Initialize
document.addEventListener('DOMContentLoaded', () => {
    connectWebSocket();
    loadProfiles();
    setupEventListeners();
});

// WebSocket Connection
function connectWebSocket() {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(`${protocol}//${window.location.host}`);

    ws.onopen = () => {
        console.log('WebSocket connected');
        statusBadge.classList.add('connected');
        statusBadge.classList.remove('running');
        statusText.textContent = 'Connected';
    };

    ws.onclose = () => {
        console.log('WebSocket disconnected');
        statusBadge.classList.remove('connected', 'running');
        statusText.textContent = 'Disconnected';

        // Reconnect after 3 seconds
        setTimeout(connectWebSocket, 3000);
    };

    ws.onerror = (error) => {
        console.error('WebSocket error:', error);
    };

    ws.onmessage = (event) => {
        const message = JSON.parse(event.data);
        handleWebSocketMessage(message);
    };
}

// Handle WebSocket Messages
function handleWebSocketMessage(message) {
    switch (message.type) {
        case 'init':
            profiles = message.data.profiles || [];
            botRunning = message.data.botRunning;
            renderProfiles();
            updateBotStatus(botRunning);
            break;

        case 'log':
            addLog(message.data.level, message.data.message);
            break;

        case 'status':
            botRunning = message.data.running;
            updateBotStatus(botRunning);
            if (message.data.step) {
                currentStep.textContent = message.data.step;
            }
            break;

        case 'progress':
            updateProgress(message.data.attempt, message.data.total);
            break;

        case 'profiles':
            profiles = message.data;
            renderProfiles();
            break;

        case 'step':
            currentStep.textContent = message.data.step;
            break;

        case 'otp-required':
            showOTPModal();
            break;

        case 'error':
            addLog('error', message.data.message);
            break;
    }
}

// Load Profiles from API
async function loadProfiles() {
    try {
        const response = await fetch('/api/profiles');
        profiles = await response.json();
        renderProfiles();
    } catch (error) {
        console.error('Failed to load profiles:', error);
        addLog('error', 'Failed to load profiles');
    }
}

// Render Profiles List
function renderProfiles() {
    if (profiles.length === 0) {
        profilesList.innerHTML = `
            <div class="empty-state">
                <div class="icon">📋</div>
                <p>No profiles yet.<br>Click "Add Profile" to get started.</p>
            </div>
        `;
        startBtn.disabled = true;
        return;
    }

    profilesList.innerHTML = profiles.map(profile => `
        <div class="profile-card ${selectedProfileId === profile.id ? 'selected' : ''}"
             data-id="${profile.id}" onclick="selectProfile(${profile.id})">
            <div class="profile-name">
                <span>${profile.name || 'Unnamed'}</span>
                <span class="profile-status ${profile.status || 'pending'}">${profile.status || 'pending'}</span>
            </div>
            <div class="profile-arn">${profile.arnNumber || 'No ARN'}</div>
            <div class="profile-actions">
                <button class="btn btn-secondary btn-small" onclick="event.stopPropagation(); editProfile(${profile.id})">Edit</button>
                <button class="btn btn-danger btn-small" onclick="event.stopPropagation(); deleteProfile(${profile.id})">Delete</button>
            </div>
        </div>
    `).join('');
}

// Select Profile
function selectProfile(id) {
    selectedProfileId = id;
    renderProfiles();
    updateStartButton();
}

// Update Start Button
function updateStartButton() {
    startBtn.disabled = !selectedProfileId || botRunning;
    stopBtn.disabled = !botRunning;
}

// Update Bot Status
function updateBotStatus(running) {
    botRunning = running;

    if (running) {
        statusBadge.classList.add('running');
        statusText.textContent = 'Running';
        startBtn.disabled = true;
        stopBtn.disabled = false;
    } else {
        statusBadge.classList.remove('running');
        statusText.textContent = 'Connected';
        stopBtn.disabled = true;
        updateStartButton();
    }
}

// Update Progress
function updateProgress(attempt, total) {
    const percent = (attempt / total) * 100;
    progressBar.style.width = `${percent}%`;
    progressText.textContent = `Attempt ${attempt} of ${total}`;
}

// Add Log Entry
function addLog(level, message) {
    const entry = document.createElement('div');
    entry.className = `log-entry ${level}`;

    const time = new Date().toLocaleTimeString();
    entry.innerHTML = `<span class="log-time">[${time}]</span> ${escapeHtml(message)}`;

    logsContainer.appendChild(entry);
    logsContainer.scrollTop = logsContainer.scrollHeight;
}

// Clear Logs
function clearLogs() {
    logsContainer.innerHTML = '';
    addLog('info', 'Logs cleared');
}

// Escape HTML
function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}

// Setup Event Listeners
function setupEventListeners() {
    // Add Profile Button
    document.getElementById('add-profile-btn').addEventListener('click', () => {
        openProfileModal();
    });

    // Close Profile Modal
    document.getElementById('close-profile-modal').addEventListener('click', closeProfileModal);
    document.getElementById('cancel-profile-btn').addEventListener('click', closeProfileModal);

    // Save Profile
    document.getElementById('save-profile-btn').addEventListener('click', saveProfile);

    // Start Bot
    startBtn.addEventListener('click', startBot);

    // Stop Bot
    stopBtn.addEventListener('click', stopBot);

    // Clear Logs
    document.getElementById('clear-logs-btn').addEventListener('click', clearLogs);

    // ARN Auto-format
    document.getElementById('profile-arn').addEventListener('input', (e) => {
        let value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
        if (value.length > 2) {
            value = value.substring(0, 2) + '-' + value.substring(2, 12);
        }
        e.target.value = value;
    });

    // Passport Auto-format
    document.getElementById('profile-passport').addEventListener('input', (e) => {
        e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').substring(0, 8);
    });

    // OTP Input Navigation
    document.querySelectorAll('.otp-input').forEach((input, index, inputs) => {
        input.addEventListener('input', (e) => {
            if (e.target.value && index < inputs.length - 1) {
                inputs[index + 1].focus();
            }
        });

        input.addEventListener('keydown', (e) => {
            if (e.key === 'Backspace' && !e.target.value && index > 0) {
                inputs[index - 1].focus();
            }
        });
    });

    // Submit OTP
    document.getElementById('submit-otp-btn').addEventListener('click', submitOTP);

    // Close modal on backdrop click
    [profileModal, otpModal].forEach(modal => {
        modal.addEventListener('click', (e) => {
            if (e.target === modal) {
                modal.classList.remove('active');
            }
        });
    });
}

// Profile Modal Functions
function openProfileModal(profile = null) {
    const title = document.getElementById('profile-modal-title');
    const form = document.getElementById('profile-form');

    form.reset();
    document.getElementById('profile-id').value = '';

    if (profile) {
        title.textContent = 'Edit Profile';
        document.getElementById('profile-id').value = profile.id;
        document.getElementById('profile-name').value = profile.name || '';
        document.getElementById('profile-arn').value = profile.arnNumber || '';
        document.getElementById('profile-passport').value = profile.passportNumber || '';
        document.getElementById('profile-firstname').value = profile.firstName || '';
        document.getElementById('profile-lastname').value = profile.lastName || '';
        document.getElementById('profile-phone').value = profile.phoneNumber || '';
        document.getElementById('profile-email').value = profile.email || '';
        document.getElementById('profile-service').value = profile.serviceType || 'renewal';
    } else {
        title.textContent = 'Add New Profile';
    }

    profileModal.classList.add('active');
}

function closeProfileModal() {
    profileModal.classList.remove('active');
}

async function saveProfile() {
    const id = document.getElementById('profile-id').value;
    const profileData = {
        name: document.getElementById('profile-name').value,
        arnNumber: document.getElementById('profile-arn').value,
        passportNumber: document.getElementById('profile-passport').value,
        firstName: document.getElementById('profile-firstname').value,
        lastName: document.getElementById('profile-lastname').value,
        phoneNumber: document.getElementById('profile-phone').value,
        email: document.getElementById('profile-email').value,
        serviceType: document.getElementById('profile-service').value
    };

    try {
        const url = id ? `/api/profiles/${id}` : '/api/profiles';
        const method = id ? 'PUT' : 'POST';

        const response = await fetch(url, {
            method: method,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(profileData)
        });

        if (response.ok) {
            closeProfileModal();
            loadProfiles();
            addLog('success', `Profile ${id ? 'updated' : 'added'} successfully`);
        } else {
            throw new Error('Failed to save profile');
        }
    } catch (error) {
        addLog('error', `Failed to save profile: ${error.message}`);
    }
}

function editProfile(id) {
    const profile = profiles.find(p => p.id === id);
    if (profile) {
        openProfileModal(profile);
    }
}

async function deleteProfile(id) {
    if (!confirm('Are you sure you want to delete this profile?')) {
        return;
    }

    try {
        const response = await fetch(`/api/profiles/${id}`, { method: 'DELETE' });
        if (response.ok) {
            if (selectedProfileId === id) {
                selectedProfileId = null;
            }
            loadProfiles();
            addLog('info', 'Profile deleted');
        }
    } catch (error) {
        addLog('error', 'Failed to delete profile');
    }
}

// Bot Control
async function startBot() {
    if (!selectedProfileId) {
        addLog('warning', 'Please select a profile first');
        return;
    }

    try {
        addLog('info', 'Starting bot...');

        const response = await fetch('/api/start', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ profileId: selectedProfileId })
        });

        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || 'Failed to start bot');
        }

        updateBotStatus(true);
        progressBar.style.width = '0%';
        progressText.textContent = 'Starting...';
        currentStep.textContent = 'INIT';

    } catch (error) {
        addLog('error', error.message);
    }
}

async function stopBot() {
    try {
        await fetch('/api/stop', { method: 'POST' });
        addLog('warning', 'Stopping bot...');
    } catch (error) {
        addLog('error', 'Failed to stop bot');
    }
}

// OTP Modal
function showOTPModal() {
    otpModal.classList.add('active');
    document.querySelectorAll('.otp-input').forEach(input => input.value = '');
    document.querySelector('.otp-input').focus();
}

function submitOTP() {
    const otpInputs = document.querySelectorAll('.otp-input');
    const otp = Array.from(otpInputs).map(input => input.value).join('');

    if (otp.length !== 6) {
        addLog('warning', 'Please enter all 6 digits');
        return;
    }

    ws.send(JSON.stringify({
        action: 'submitOTP',
        data: { otp: otp }
    }));

    otpModal.classList.remove('active');
    addLog('info', 'OTP submitted');
}

// Make functions globally available
window.selectProfile = selectProfile;
window.editProfile = editProfile;
window.deleteProfile = deleteProfile;
