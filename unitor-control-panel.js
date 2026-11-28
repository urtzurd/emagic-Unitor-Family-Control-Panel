let midiAccess = null;
let selectedOutputPort = null;
let selectedInputPort = null;
let listenedInputPorts = []; // The input ports the panel listens on (see listenToInterfaceInputs)
let deviceDetected = false;
let animationInProgress = false;
let messageListeners = []; // Chain of message listeners
let chainUnits = []; // Every unit found by the scan, in box order: { box, deviceType, deviceTypeByte, version, versionNumber }
let detectedDeviceInfo = null; // The unit being edited (one of chainUnits, the first unit unless another is selected)
let currentPatch = 1; // Currently selected patch (1-64)
let patchData = {}; // Store routing data for all patches
let clipboardBuffer = null; // Buffer for copy/paste operations

const mainContainer = document.getElementById('mainContainer');
const detectionPanel = document.getElementById('detectionPanel');
const patchesPanel = document.getElementById('patchesPanel');
const copyBtn = document.getElementById('copyBtn');
const pasteBtn = document.getElementById('pasteBtn');
const resetBtn = document.getElementById('resetBtn');

const outputSelect = document.getElementById('outputSelect');
const inputSelect = document.getElementById('inputSelect');
const scanButton = document.getElementById('scanButton');
const nextButton = document.getElementById('nextButton');
const statusMessage = document.getElementById('statusMessage');

// Constants
const RESPONSE_TIMEOUT_MS = 1000; // 1 second timeout for message responses

// Chained units (Unitor8/AMT8): up to 8 units on one computer port, numbered 0-7 from the computer.
// A message reaches one unit through the box byte, which holds the box number in bits 3-5 (box << 3)
const MAX_CHAIN_UNITS = 8;
// Time to wait for each chained unit (boxes 1-7) to answer the version request during the scan
const CHAIN_SCAN_TIMEOUT_MS = 500;
// The 8 MIDI ports of each unit are numbered on from the previous unit's (unit 2 has ports 9-16)
const PORTS_PER_UNIT = 8;

// Set Computer Mode, to all chained units (7F)
const SET_COMPUTER_MODE_MSG = [0xF0, 0x00, 0x20, 0x31, 0x64, 0x0F, 0x00, 0x7F, 0xF7];

// Box byte addressing a unit: the box number in bits 3-5
function boxByte(box) {
    return (box & 0x07) << 3;
}

// Box byte of the unit being edited
function unitBoxByte() {
    return boxByte(detectedDeviceInfo ? detectedDeviceInfo.box : 0);
}

// Whether a received box byte comes from the given box. Replies may also carry the model (bits 0-2)
// and ROM mode (bit 6) bits, so only the box number bits are compared
function isFromBox(receivedBoxByte, box) {
    return ((receivedBoxByte >> 3) & 0x07) === box;
}

// Version request to a unit: F0 00 20 31 64 0B 00 [box << 3] F7
// Besides identifying the unit, it makes a unit that has been in Patch Mode answer requests again
// (tested on the AMT8, see sendSetComputerMode)
function versionRequestMsg(box) {
    return [0xF0, 0x00, 0x20, 0x31, 0x64, 0x0B, 0x00, boxByte(box), 0xF7];
}

// Version request to the first unit
const VERSION_REQUEST_MSG = versionRequestMsg(0);

// Master MIDI message handler that chains to all registered listeners
function masterMessageHandler(event) {
    // Always call debug logger first
    debugMessageHandler(event);

    // Then call all other registered listeners in order
    for (const listener of messageListeners) {
        listener(event);
    }
}

// Debug handler - always first in chain
function debugMessageHandler(event) {
    const data = Array.from(event.data);
    // Only log SysEx messages (start with 0xF0)
    if (data[0] === 0xF0) {
        logDebug('received', data, event.target && event.target.name);
    }
}

// Add a listener to the chain
function addMessageListener(listener) {
    messageListeners.push(listener);
}

// Remove a listener from the chain
function removeMessageListener(listener) {
    const index = messageListeners.indexOf(listener);
    if (index > -1) {
        messageListeners.splice(index, 1);
    }
}

// Clear all listeners (except debug which is in master handler)
function clearMessageListeners() {
    messageListeners = [];
}

// Debug console functions - now only logs to JavaScript console
function getTimestamp() {
    const now = new Date();
    return now.toLocaleTimeString('en-US', {hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit'}) +
        '.' + now.getMilliseconds().toString().padStart(3, '0');
}

function logDebug(direction, data, portName) {
    const timestamp = getTimestamp();
    const directionLabel = direction === 'sent' ? '→ SENT:' : '← RECV:';
    const hexData = toHexString(data);
    console.log(`[${timestamp}] ${directionLabel} ${hexData}${portName ? ` (${portName})` : ''}`);
}

function logInfo(message) {
    const timestamp = getTimestamp();
    console.log(`[${timestamp}] ${message}`);
}

// Debug listener: logs whenever a port's "state" or "connection" attribute changes.
// Attached once per port using a stable function reference, so re-selecting the
// same port from the dropdown does not register duplicate listeners.
function handlePortStateChange(event) {
    const port = event.port;
    logInfo(`Port state change: ${port.name} (${port.type}) - state: "${port.state}", connection: "${port.connection}"`);
}

// Ensure a port's "connection" attribute is "open" before we use it for I/O,
// opening it (and awaiting completion) if it is not.
async function ensurePortOpen(port, label) {
    if (port.connection !== 'open') {
        logInfo(`${label} port connection is "${port.connection}" (state: "${port.state}") - opening...`);
        await port.open();
        logInfo(`${label} port connection is now "${port.connection}" (state: "${port.state}")`);
    }
}

// Initialize Web MIDI API
async function initMIDI() {
    try {
        midiAccess = await navigator.requestMIDIAccess({sysex: true});
        updateDeviceList();
        showStatus('MIDI access granted. Select a device to scan.', 'info');

        // Listen for device changes
        midiAccess.addEventListener('statechange', updateDeviceList);
    } catch (error) {
        showStatus('Failed to access MIDI devices. Make sure you granted MIDI permissions.', 'error');
        console.error('MIDI Access Error:', error);
    }
}

// Fill a port dropdown with the given ports, keeping the selected port selected
// Options are keyed by port id, which stays the same when other ports are added or removed
// (the list position doesn't). Returns false if the selected port is no longer in the list
function fillPortSelect(select, ports, selectedPort, label) {
    if (ports.length === 0) {
        select.innerHTML = `<option value="">No MIDI ${label} devices found</option>`;
        select.disabled = true;
        return selectedPort === null;
    }

    select.innerHTML = `<option value="">-- Select a MIDI ${label.charAt(0).toUpperCase() + label.slice(1)} --</option>`;
    ports.forEach(port => {
        const option = document.createElement('option');
        option.value = port.id;
        option.textContent = `${port.name} (${port.manufacturer || 'Unknown'})`;
        select.appendChild(option);
    });
    select.disabled = false;

    if (selectedPort === null) return true;
    if (!ports.some(port => port.id === selectedPort.id)) return false;
    select.value = selectedPort.id;
    return true;
}

// Whether an input port belongs to the same interface as the selected input port
// The macOS driver shows a chain as one device with 8 ports per unit, and each unit's replies come
// back on its own ports (unit 2 replies on one of ports 9-16), not on the port the panel sends to.
// Like the prefPane (which attaches to all sources), the panel listens on every input port of the
// interface. The ports of one interface share the manufacturer name.
function isInterfaceInput(port) {
    if (!selectedInputPort) return false;
    if (port.id === selectedInputPort.id) return true;
    return !!selectedInputPort.manufacturer && port.manufacturer === selectedInputPort.manufacturer;
}

// Listen on the selected input port and the other input ports of its interface
function listenToInterfaceInputs() {
    const ports = midiAccess
        ? Array.from(midiAccess.inputs.values()).filter(port => port.state !== 'disconnected' && isInterfaceInput(port))
        : [];
    const changed = ports.length !== listenedInputPorts.length ||
        ports.some(port => !listenedInputPorts.some(listened => listened.id === port.id));

    listenedInputPorts.forEach(port => { port.onmidimessage = null; });
    listenedInputPorts = ports;
    // Setting onmidimessage also opens the port
    listenedInputPorts.forEach(port => { port.onmidimessage = masterMessageHandler; });
    if (changed && listenedInputPorts.length > 1) {
        logInfo(`Listening on ${listenedInputPorts.length} input ports: ${listenedInputPorts.map(port => port.name).join(', ')}`);
    }
}

// Update the device dropdown lists
function updateDeviceList() {
    const outputs = Array.from(midiAccess.outputs.values());
    const inputs = Array.from(midiAccess.inputs.values());

    // A selected port that is no longer available is deselected, so the dropdown
    // and the port in use always match
    if (!fillPortSelect(outputSelect, outputs, selectedOutputPort, 'output')) {
        logInfo(`Output device no longer available: ${selectedOutputPort.name}`);
        selectedOutputPort = null;
        deviceDetected = false;
    }
    if (!fillPortSelect(inputSelect, inputs, selectedInputPort, 'input')) {
        logInfo(`Input device no longer available: ${selectedInputPort.name}`);
        selectedInputPort = null;
        deviceDetected = false;
    }
    // Ports of the interface may have been added or removed
    listenToInterfaceInputs();

    // Update scan button state
    updateScanButtonState();
}

// Update button state based on device selections and detection
function updateScanButtonState() {
    const bothSelected = (selectedOutputPort !== null && selectedInputPort !== null);

    if (deviceDetected && !animationInProgress) {
        // Device detected - transition from scan to next button
        animationInProgress = true;

        // Step 1: Disable scan button and add fading class (fades background and opacity)
        scanButton.disabled = true;
        scanButton.classList.add('button-disabled');

        setTimeout(() => {
            // Step 2: Hide scan button, show next button (disabled/faded)
            scanButton.style.display = 'none';
            scanButton.classList.remove('button-disabled');

            nextButton.style.display = 'block';
            nextButton.disabled = true;
            nextButton.classList.add('button-disabled'); // Starts faded

            // Step 3: Enable next button (reverse fade animation)
            setTimeout(() => {
                nextButton.classList.remove('button-disabled');
                nextButton.disabled = false;
            }, 50);
        }, 600); // Wait for scan button to fade to disabled state

    } else if (!deviceDetected) {
        // No device detected - show scan button, hide next button (no animation)
        animationInProgress = false;
        scanButton.disabled = !bothSelected;
        scanButton.style.display = 'block';
        scanButton.classList.remove('button-disabled');
        nextButton.style.display = 'none';
        nextButton.classList.remove('button-disabled');
    }
}

// Handle output device selection
outputSelect.addEventListener('change', async (e) => {
    if (e.target.value === '') {
        selectedOutputPort = null;
        logInfo('Output device deselected');
    } else {
        selectedOutputPort = midiAccess.outputs.get(e.target.value);
        logInfo(`Output device selected: ${selectedOutputPort.name} (manufacturer: ${selectedOutputPort.manufacturer || 'Unknown'}, id: ${selectedOutputPort.id})`);

        // Debug: log state/connection changes for this port
        selectedOutputPort.addEventListener('statechange', handlePortStateChange);

        // Open the port as soon as it's selected, rather than waiting until send time
        try {
            await ensurePortOpen(selectedOutputPort, 'Output');
        } catch (error) {
            logInfo(`Failed to open output port: ${error.message}`);
        }
    }
    deviceDetected = false; // Reset detection state when device changes
    updateScanButtonState();
});

// Handle input device selection
inputSelect.addEventListener('change', async (e) => {
    if (e.target.value === '') {
        selectedInputPort = null;
        logInfo('Input device deselected');
    } else {
        selectedInputPort = midiAccess.inputs.get(e.target.value);

        logInfo(`Input device selected: ${selectedInputPort.name} (manufacturer: ${selectedInputPort.manufacturer || 'Unknown'}, id: ${selectedInputPort.id})`);

        // Debug: log state/connection changes for this port
        selectedInputPort.addEventListener('statechange', handlePortStateChange);

        // Open the port as soon as it's selected, rather than waiting until send time
        try {
            await ensurePortOpen(selectedInputPort, 'Input');
        } catch (error) {
            logInfo(`Failed to open input port: ${error.message}`);
        }
    }
    // Listen on the selected port and the other ports of its interface (chained units reply on their own ports).
    // Setting onmidimessage opens the ports and makes them ready to receive messages
    listenToInterfaceInputs();
    deviceDetected = false; // Reset detection state when device changes
    updateScanButtonState();
});

// Show status message
function showStatus(message, type = 'info') {
    statusMessage.innerHTML = `<div class="status ${type}">${message}</div>`;
}

// Convert array to hex string
function toHexString(arr) {
    return Array.from(arr).map(b => b.toString(16).padStart(2, '0').toUpperCase()).join(' ');
}

// Parse firmware version from ASCII bytes
function parseFirmwareVersion(bytes) {
    // Convert ASCII bytes to string (e.g., [0x32, 0x30, 0x32] -> "202" -> "2.0.2")
    const versionString = String.fromCharCode(...bytes);

    // Format as X.Y.Z
    if (versionString.length === 3) {
        return `${versionString[0]}.${versionString[1]}.${versionString[2]}`;
    }
    return versionString;
}

// Firmware version as a number, the way emagic's software compares versions: the three ASCII digits
// read as a decimal number (e.g. "106" -> 106 for 1.0.6). NaN if the version isn't three digits
function firmwareVersionNumber(bytes) {
    const versionString = String.fromCharCode(...bytes);
    return /^\d{3}$/.test(versionString) ? parseInt(versionString, 10) : NaN;
}

// Unitor8 firmware older than 1.0.6 can't edit the Computer, Patch or Click setup
// (emagic's software warns about it after a scan; the AMT8 and MT4 aren't affected)
const UNITOR8_MIN_SETUP_VERSION = 106;

function isOldUnitor8(unit) {
    return unit.deviceType === 'Unitor8' && unit.versionNumber < UNITOR8_MIN_SETUP_VERSION;
}

// Whether the unit being edited can edit its Computer and Patch setup
function supportsModeSetups() {
    return !(detectedDeviceInfo && isOldUnitor8(detectedDeviceInfo));
}

const OLD_UNITOR8_MESSAGE = "Unitor8 firmware older than 1.0.6 can't edit the Computer and Patch setup. This firmware can't be updated over MIDI: the EPROM chip has to be replaced with a newer version.";

// emagic's software warns about a Unitor8 running exactly 1.0.6 in a chain of more than one unit
const UNITOR8_CHAIN_POWER_ON_VERSION = 106;
const CHAIN_POWER_ON_MESSAGE = "A Unitor8 with firmware 1.0.6 is in the chain: switch the units on in order, from the unit connected to the computer to the end of the chain.";

// Name of a unit for the user, numbered from 1 like emagic's software (box 0 is unit 1)
function unitLabel(unit) {
    return `Unit ${unit.box + 1}: ${unit.deviceType} ${unit.version}`;
}

// Check if response matches expected pattern
function isUnitor8ScanResponse(data) {
    // Expected: F0 00 20 31 64 04 00 40 F7
    const expected = [0xF0, 0x00, 0x20, 0x31, 0x64, 0x04, 0x00, 0x40, 0xF7];

    if (data.length !== expected.length) return false;

    for (let i = 0; i < expected.length; i++) {
        if (data[i] !== expected[i]) return false;
    }

    return true;
}

// Model from the model bits (0-2) of a box byte
const DEVICE_TYPES = { 0x00: 'Unitor8', 0x01: 'AMT8', 0x02: 'MT4' };

// Parse a version reply: F0 00 20 31 64 7B 00 [box byte] [ASCII digits] F7
// The box byte is 0rbbbggg: r = ROM (boot) mode, bbb = box number in a chain,
// ggg = model (000 = Unitor8, 001 = AMT8, 010 = MT4)
// Returns null if the message isn't a version reply
function parseVersionResponse(data) {
    if (data.length < 9) return null;
    if (data[0] !== 0xF0) return null;
    if (data[1] !== 0x00 || data[2] !== 0x20 || data[3] !== 0x31) return null;
    if (data[4] !== 0x64 || data[5] !== 0x7B) return null;
    if (data[6] !== 0x00) return null;
    if (data[data.length - 1] !== 0xF7) return null;

    const deviceTypeByte = data[7] & 0x07;
    const versionBytes = data.slice(8, data.length - 1);

    return {
        box: (data[7] >> 3) & 0x07,
        romMode: (data[7] & 0x40) !== 0,
        deviceType: DEVICE_TYPES[deviceTypeByte] || 'Unknown',
        deviceTypeByte: deviceTypeByte,
        version: parseFirmwareVersion(versionBytes),
        versionNumber: firmwareVersionNumber(versionBytes)
    };
}

// Send messages back to back and wait for a reply
// match(data) returns a result for the expected reply, or null for any other message.
// Resolves with the first result, or null if nothing matches within the timeout
function sendAndWaitForReply(messages, match, timeoutMs) {
    return new Promise(resolve => {
        const handler = (event) => {
            const result = match(Array.from(event.data));
            if (result) {
                clearTimeout(timeout);
                removeMessageListener(handler);
                resolve(result);
            }
        };

        const timeout = setTimeout(() => {
            removeMessageListener(handler);
            resolve(null);
        }, timeoutMs);

        addMessageListener(handler);

        messages.forEach(msg => {
            logDebug('sent', msg);
            selectedOutputPort.send(msg);
        });
    });
}

// The EEPROM (normal mode) version reply of the given box
function versionReplyFromBox(box) {
    return data => {
        const reply = parseVersionResponse(data);
        return reply && reply.box === box && !reply.romMode ? reply : null;
    };
}

// Scan for the Unitor8/AMT8 or MT4, and for the units chained to a Unitor8/AMT8
// Like emagic's software and the Unitor 8-64 prefPane, the scan sends the scan message (03) to all
// units once, then a version request (0B) to each box from 0 to 7, and keeps every box that answers.
// The version reply's box byte gives each unit's box number and model
async function scanDevice() {
    scanButton.disabled = true;

    // Use requestAnimationFrame to ensure transition triggers
    requestAnimationFrame(() => {
        scanButton.classList.add('button-disabled');
    });

    const scanMessage = [0xF0, 0x00, 0x20, 0x31, 0x64, 0x03, 0x00, 0x7F, 0xF7];

    // Logs the scan reply, which comes from the first unit (its box byte is always 40)
    const scanReplyLogger = (event) => {
        if (isUnitor8ScanResponse(Array.from(event.data))) {
            logInfo('Unitor8/AMT8 scan response detected');
        }
    };

    try {
        if (!selectedInputPort || !selectedOutputPort) {
            throw new Error('No input/output port available');
        }

        // Ensure both ports are fully open before sending — the dropdown handlers
        // already open ports on selection, but this is a safety net in case a
        // port's connection dropped (e.g. device unplugged/replugged) in the meantime.
        await ensurePortOpen(selectedOutputPort, 'Output');
        await ensurePortOpen(selectedInputPort, 'Input');

        addMessageListener(scanReplyLogger);

        // First unit (box 0)
        // Start in Computer Mode: the units may be in Patch Mode (set from the front panel, by a driver
        // that doesn't send Set Computer Mode such as the Windows one, or by a previous session).
        // In Patch Mode a unit doesn't answer, and the version request makes it answer again.
        // emagic's update files start with the same two messages.
        // The MT4 requires the scan and version request to be sent back to back, without delay
        logInfo('Sending Set Computer Mode, scan message and version request to the first unit');
        const firstUnit = await sendAndWaitForReply(
            [SET_COMPUTER_MODE_MSG, scanMessage, VERSION_REQUEST_MSG],
            versionReplyFromBox(0),
            RESPONSE_TIMEOUT_MS);

        if (!firstUnit) {
            throw new Error('No response received from device');
        }

        // The rest of the panel only supports the known models
        if (firstUnit.deviceType === 'Unknown') {
            throw new Error(`Unsupported device model (ID byte 0x${firstUnit.deviceTypeByte.toString(16).padStart(2, '0')})`);
        }

        logInfo(`Device detected: ${firstUnit.deviceType} with firmware version ${firstUnit.version}`);
        const units = [firstUnit];

        // Chained units (boxes 1-7). The MT4 can't be chained.
        // Every box is asked, even after one that doesn't answer, like the original software
        if (firstUnit.deviceType !== 'MT4') {
            for (let box = 1; box < MAX_CHAIN_UNITS; box++) {
                showStatus(`Detected ${firstUnit.deviceType} with firmware version ${firstUnit.version}<br>Looking for chained units (unit ${box + 1} of ${MAX_CHAIN_UNITS})...`, 'info');
                logInfo(`Sending version request to box ${box}`);

                const unit = await sendAndWaitForReply([versionRequestMsg(box)], versionReplyFromBox(box),
                    CHAIN_SCAN_TIMEOUT_MS);

                if (!unit) {
                    logInfo(`No unit found at box ${box}`);
                } else if (unit.deviceType === 'Unknown') {
                    logInfo(`Ignoring box ${box}: unsupported model (ID byte 0x${unit.deviceTypeByte.toString(16).padStart(2, '0')})`);
                } else {
                    logInfo(`Chained unit detected at box ${box}: ${unit.deviceType} with firmware version ${unit.version}`);
                    units.push(unit);
                }
            }
        }

        // Device successfully detected - disable scan, enable next
        chainUnits = units;
        detectedDeviceInfo = units[0]; // The first unit is edited until another one is selected
        deviceDetected = true;
        updateScanButtonState();

        const warnings = [];
        if (units.some(isOldUnitor8)) {
            warnings.push(OLD_UNITOR8_MESSAGE);
        }
        if (units.length > 1 && units.some(unit =>
            unit.deviceType === 'Unitor8' && unit.versionNumber === UNITOR8_CHAIN_POWER_ON_VERSION)) {
            warnings.push(CHAIN_POWER_ON_MESSAGE);
        }

        // The first unit, then the number of chained units found after it (the MT4 can't be chained),
        // followed by the list of chained units
        const detected = [`Successfully detected ${firstUnit.deviceType} with firmware version ${firstUnit.version}`];
        if (firstUnit.deviceType !== 'MT4') {
            const chained = units.slice(1);
            detected.push(`Chained units detected: ${chained.length}`, ...chained.map(unitLabel));
        }
        showStatus([...detected, ...warnings].join('<br>'), 'success');

    } catch (error) {
        showStatus(`Error: ${error.message}`, 'error');
        logInfo(`Scan error: ${error.message}`);
    } finally {
        removeMessageListener(scanReplyLogger);

        // Re-enable button and remove disabled styling (only if device not detected)
        // If device was detected, updateScanButtonState handles the transition
        if (!deviceDetected) {
            scanButton.disabled = false;
            scanButton.classList.remove('button-disabled');
        }
    }
}

// Scan button click handler
scanButton.addEventListener('click', scanDevice);

// Next button click handler
nextButton.addEventListener('click', () => {
    logInfo('Next button clicked - showing patches panel');
    showPatchesPanel();
});

// Show patches panel
function showPatchesPanel() {
    // Expand container
    mainContainer.classList.add('wide');

    // Hide detection panel, show patches panel
    detectionPanel.style.display = 'none';
    patchesPanel.style.display = 'block';

    // Populate header with logo and device name
    const header = document.getElementById('patchesPanelHeader');
    const logo = document.querySelector('#detectionPanel h1 svg').cloneNode(true);
    header.innerHTML = '';
    header.appendChild(logo);
    const title = chainUnits.length > 1
        ? `Unitor Chain Control Panel (${chainUnits.length} units)`
        : detectedDeviceInfo.deviceType + ' Control Panel';
    header.appendChild(document.createTextNode(title));

    // With several units, a selector picks the unit edited by every tab
    unitSelect.innerHTML = '';
    chainUnits.forEach((unit, index) => {
        const option = document.createElement('option');
        option.value = index;
        option.textContent = `${unit.box + 1}: ${unit.deviceType} ${unit.version}`;
        unitSelect.appendChild(option);
    });
    unitSelect.value = chainUnits.indexOf(detectedDeviceInfo);
    unitSelectWrapper.hidden = chainUnits.length < 2;

    // Generate patch list, matrix, message filters and patch change options based on device
    generatePatchList();
    generateUnitViews();

    // The scan sets Computer Mode
    operatingMode = 'computer';
    updateOperatingModeButtons();

    // Lock the tab panel to the largest tab's size so switching tabs doesn't resize the window
    const tabPaneWrapper = document.querySelector('.tab-pane-wrapper');
    const tabContents = document.querySelectorAll('.tab-content');
    const activeTabContent = document.querySelector('.tab-content.active');
    let maxWidth = 0;
    let maxHeight = 0;
    tabContents.forEach(content => {
        tabContents.forEach(c => c.classList.remove('active'));
        content.classList.add('active');
        maxWidth = Math.max(maxWidth, tabPaneWrapper.offsetWidth);
        maxHeight = Math.max(maxHeight, tabPaneWrapper.offsetHeight);
    });
    tabContents.forEach(c => c.classList.remove('active'));
    activeTabContent.classList.add('active');
    tabPaneWrapper.style.width = maxWidth + 'px';
    tabPaneWrapper.style.height = maxHeight + 'px';
}

// Generate list of 32 patches
function generatePatchList() {
    const patchList = document.getElementById('patchList');
    patchList.innerHTML = '';

    for (let i = 1; i <= 32; i++) {
        const patchItem = document.createElement('div');
        patchItem.className = 'patch-item' + (i === 1 ? ' selected' : '');
        patchItem.textContent = `Patch ${i}`;
        patchItem.dataset.patch = i;

        patchItem.addEventListener('click', () => {
            // Update selection
            document.querySelectorAll('.patch-item').forEach(p => p.classList.remove('selected'));
            patchItem.classList.add('selected');
            currentPatch = i;
            requestPatchData(i);
        });

        patchList.appendChild(patchItem);
    }

    // Initialize all patches with empty routing
    clearPatchData();

    // Request first patch data
    currentPatch = 1;
    requestPatchData(1);
}

// Forget the routing read from the unit (each unit holds its own patches)
function clearPatchData() {
    for (let i = 1; i <= 32; i++) {
        patchData[i] = {};
    }
}

// Build the views that depend on the unit being edited: the routing matrix (its output numbers),
// the message filters and patch change options (its model) and the LED brightness (not on the MT4)
function generateUnitViews() {
    generateRoutingMatrix();
    setupComputerAndPatchTabs();

    // The MT4 has no LED brightness setting
    document.getElementById('ledBrightnessSection').style.display = supportsLedBrightness() ? '' : 'none';
}

// Chained unit selector
const unitSelect = document.getElementById('unitSelect');
const unitSelectWrapper = document.getElementById('unitSelectWrapper');

// Every tab edits the selected unit, so its data is read again from that unit.
// The selected patch stays selected, and the copy/paste buffer is kept, so a routing can be
// copied from one unit to another
unitSelect.addEventListener('change', () => {
    detectedDeviceInfo = chainUnits[parseInt(unitSelect.value, 10)];
    logInfo(`Editing ${unitLabel(detectedDeviceInfo)} (box ${detectedDeviceInfo.box})`);

    clearPatchData();
    generateUnitViews();

    // In Patch Mode the units don't answer, and the Patches tab is disabled
    if (operatingMode !== 'patch') {
        requestPatchData(currentPatch);
    }

    // Re-open the active tab to read its settings from the new unit. A tab the new unit can't
    // edit (the setup tabs of an old Unitor8) falls back to the Global tab
    const activeTab = document.querySelector('.tab.active');
    (activeTab.disabled ? document.querySelector('.tab[data-tab="global"]') : activeTab).click();
});

// Generate routing matrix based on device type
function generateRoutingMatrix() {
    const matrixContainer = document.getElementById('matrixContainer');
    matrixContainer.innerHTML = '';

    if (!detectedDeviceInfo) return;

    let numInputs, numOutputs;

    if (detectedDeviceInfo.deviceType === 'MT4') {
        numInputs = 2;
        numOutputs = 4;
    } else {
        // Unitor8 or AMT8
        numInputs = 8;
        numOutputs = 8;
    }

    // Output labels, with the port numbers of the chain (unit 2 has Out 9-16)
    const firstPort = detectedDeviceInfo.box * PORTS_PER_UNIT;
    const outputLabels = document.createElement('div');
    outputLabels.className = 'output-labels';
    for (let o = 1; o <= numOutputs; o++) {
        const label = document.createElement('div');
        label.className = 'output-label';
        label.textContent = `Out ${firstPort + o}`;
        outputLabels.appendChild(label);
    }
    matrixContainer.appendChild(outputLabels);

    // Create matrix grid
    const matrixGrid = document.createElement('div');
    matrixGrid.className = 'matrix-grid';

    for (let i = 1; i <= numInputs; i++) {
        const row = document.createElement('div');
        row.className = 'matrix-row';

        // Input label
        // In Patch Mode, the inputs with the same number on every chained unit are merged,
        // so a patch routes 8 inputs to the outputs of every unit
        const label = document.createElement('div');
        label.className = 'matrix-label';
        label.textContent = `In ${i}`;
        if (chainUnits.length > 1) {
            label.title = `In ${i} of every unit: in Patch Mode, the inputs with the same number on the chained units are merged`;
        }
        row.appendChild(label);

        // Checkboxes for each output
        for (let o = 1; o <= numOutputs; o++) {
            const checkbox = document.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.className = 'matrix-checkbox';
            checkbox.dataset.input = i;
            checkbox.dataset.output = o;

            checkbox.addEventListener('change', () => {
                savePatchRouting(i, o, checkbox.checked);
            });

            row.appendChild(checkbox);
        }

        matrixGrid.appendChild(row);
    }

    matrixContainer.appendChild(matrixGrid);
}

// Save routing for current patch
// Request patch data from device
async function requestPatchData(patchNumber) {
    if (!selectedOutputPort || !selectedInputPort) {
        logInfo(`Cannot request patch ${patchNumber} - no MIDI ports selected`);
        return;
    }

    // Make sure both ports are open before we send/expect a response
    await ensurePortOpen(selectedOutputPort, 'Output');
    await ensurePortOpen(selectedInputPort, 'Input');

    // Request Patch SysEx message: F0 00 20 31 64 12 00 [box] [patch-1] F7
    // Patch number is 0-indexed in the message (0x00 to 0x1F for patches 1-32)
    const unit = detectedDeviceInfo;
    const requestPatchMsg = [0xF0, 0x00, 0x20, 0x31, 0x64, 0x12, 0x00, unitBoxByte(), patchNumber - 1, 0xF7];

    logInfo(`Requesting patch ${patchNumber} from box ${unit.box}`);
    logDebug('sent', requestPatchMsg);

    // Until the routing of the selected patch arrives, the matrix still shows the previous patch,
    // so sending is disabled to avoid writing that routing to this patch
    sendBtn.disabled = true;

    // Set up listener for patch response
    const patchHandler = (event) => {
        const data = Array.from(event.data);

        // Check if this is a patch response
        const patchResponse = parsePatchResponse(data);
        if (patchResponse && patchResponse.patchNumber === patchNumber && patchResponse.box === unit.box) {
            // Remove this handler after receiving response
            removeMessageListener(patchHandler);

            // Another patch or unit was selected while waiting: its own request updates the matrix
            if (patchNumber !== currentPatch || unit !== detectedDeviceInfo) {
                logInfo(`Ignoring patch ${patchNumber} data of box ${unit.box} - another patch or unit is now selected`);
                return;
            }

            logInfo(`Received patch ${patchNumber} data`);

            // Update matrix with routing data
            updateMatrixFromPatchData(patchResponse.routing);
            sendBtn.disabled = false;
        }
    };

    // Add handler to listener chain
    addMessageListener(patchHandler);

    // Send request
    selectedOutputPort.send(requestPatchMsg);

    // Set timeout to remove handler if no response
    setTimeout(() => {
        removeMessageListener(patchHandler);
    }, RESPONSE_TIMEOUT_MS);
}

// Parse patch response message
function parsePatchResponse(data) {
    // Expected pattern: F0 00 20 31 64 7A 00 [box] [patch-num] 00 [routing-data...] F7
    // Example: F0 00 20 31 64 7A 00 00 05 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 F7
    // Patch number is at byte 8 (0-indexed: 0x00-0x1F for patches 1-32)
    // Routing data starts at byte 10 (after the 0x00 separator)

    logInfo('Parsing potential patch response, length: ' + data.length);

    if (data.length < 20) {
        logInfo('Response too short: ' + data.length + ' bytes');
        return null;
    }
    if (data[0] !== 0xF0) return null;
    if (data[1] !== 0x00 || data[2] !== 0x20 || data[3] !== 0x31) return null;
    if (data[4] !== 0x64) {
        logInfo('Not an Emagic message');
        return null;
    }

    logInfo('Response command byte: 0x' + data[5].toString(16).padStart(2, '0'));

    if (data[5] !== 0x7A) {
        logInfo('Not a patch response (expected 0x7A)');
        return null;
    }
    if (data[6] !== 0x00) return null;
    if (data[data.length - 1] !== 0xF7) return null;

    const box = (data[7] >> 3) & 0x07;
    const patchNumber = data[8] + 1; // Convert from 0-indexed to 1-indexed

    logInfo('Patch response detected for patch ' + patchNumber);

    // Routing data starts at byte 10 (index 9 is 0x00 separator)
    // Each output has 2 bytes: bytes 10-11 for output 1, 12-13 for output 2, etc.
    const routingBytes = data.slice(10, data.length - 1);

    logInfo('Routing bytes: ' + routingBytes.length + ' bytes');

    // Parse routing data based on device type
    const routing = parseRoutingData(routingBytes);

    logInfo('Parsed routing: ' + JSON.stringify(routing));

    return {
        box: box,
        patchNumber: patchNumber,
        routing: routing
    };
}

// Parse routing data bytes into input/output mapping
function parseRoutingData(routingBytes) {
    const routing = {};

    if (!detectedDeviceInfo) return routing;

    let numInputs, numOutputs;
    if (detectedDeviceInfo.deviceType === 'MT4') {
        numInputs = 2;
        numOutputs = 4;
    } else {
        numInputs = 8;
        numOutputs = 8;
    }

    // Each output has 2 bytes representing which inputs are routed to it
    // The 8 bits are split into 4-bit nibbles across two MIDI bytes (7-bit format)
    // First byte contains bits 4-7 (inputs 5-8)
    // Second byte contains bits 0-3 (inputs 1-4)
    //
    // Examples:
    // 00 00 = no inputs
    // 00 01 = input 1 (bit 0)
    // 00 02 = input 2 (bit 1)
    // 00 04 = input 3 (bit 2)
    // 00 08 = input 4 (bit 3)
    // 01 00 = input 5 (bit 4)
    // 02 00 = input 6 (bit 5)
    // 04 00 = input 7 (bit 6)
    // 08 00 = input 8 (bit 7)
    // 0F 0E = 0xFE = all inputs except input 1 (bits 1-7 set)

    for (let o = 0; o < numOutputs; o++) {
        const byteIndex = o * 2;
        if (byteIndex + 1 >= routingBytes.length) break;

        const highNibble = routingBytes[byteIndex];     // Bits 4-7 (inputs 5-8)
        const lowNibble = routingBytes[byteIndex + 1];  // Bits 0-3 (inputs 1-4)

        // Reconstruct the 8-bit bitmap
        const bitmap = lowNibble | (highNibble << 4);

        const outputNum = o + 1;

        logInfo('Output ' + outputNum + ': bytes [' +
            highNibble.toString(16).padStart(2, '0') + ' ' +
            lowNibble.toString(16).padStart(2, '0') + '] = bitmap 0x' +
            bitmap.toString(16).padStart(2, '0'));

        // Check each input bit
        for (let i = 0; i < numInputs; i++) {
            const inputNum = i + 1;
            const isRouted = (bitmap & (1 << i)) !== 0;

            if (!routing[inputNum]) {
                routing[inputNum] = {};
            }
            routing[inputNum][outputNum] = isRouted;
        }
    }

    return routing;
}

// Update matrix checkboxes from routing data
function updateMatrixFromPatchData(routing) {
    const checkboxes = document.querySelectorAll('.matrix-checkbox');
    checkboxes.forEach(cb => {
        const input = parseInt(cb.dataset.input);
        const output = parseInt(cb.dataset.output);
        const enabled = routing[input]?.[output] || false;
        cb.checked = enabled;
    });

    // Store in local patch data
    patchData[currentPatch] = routing;
}

// Save routing for current patch
function savePatchRouting(input, output, enabled) {
    if (!patchData[currentPatch]) {
        patchData[currentPatch] = {};
    }
    if (!patchData[currentPatch][input]) {
        patchData[currentPatch][input] = {};
    }
    patchData[currentPatch][input][output] = enabled;

    logInfo(`Patch ${currentPatch}: Input ${input} to Output ${output} = ${enabled}`);
}

// Load patch data into matrix (kept for local data loading)
function loadPatchData(patchNumber) {
    const checkboxes = document.querySelectorAll('.matrix-checkbox');
    checkboxes.forEach(cb => {
        const input = parseInt(cb.dataset.input);
        const output = parseInt(cb.dataset.output);
        const enabled = patchData[patchNumber]?.[input]?.[output] || false;
        cb.checked = enabled;
    });

    logInfo(`Loaded patch ${patchNumber} from local data`);
}

// Copy button handler
copyBtn.addEventListener('click', () => {
    const routing = {};
    const checkboxes = document.querySelectorAll('.matrix-checkbox');

    checkboxes.forEach(cb => {
        const input = parseInt(cb.dataset.input);
        const output = parseInt(cb.dataset.output);

        if (!routing[input]) routing[input] = {};
        routing[input][output] = cb.checked;
    });

    clipboardBuffer = JSON.parse(JSON.stringify(routing));
    pasteBtn.disabled = false;
    logInfo('Matrix copied to clipboard buffer');
});

// Paste button handler
pasteBtn.addEventListener('click', () => {
    if (!clipboardBuffer) return;
    updateMatrixFromPatchData(clipboardBuffer);
    patchData[currentPatch] = JSON.parse(JSON.stringify(clipboardBuffer));
    logInfo('Clipboard buffer pasted to matrix');
});

// Reset button handler
resetBtn.addEventListener('click', () => {
    const resetBytes = [0x0F, 0x0E, 0x0F, 0x0D, 0x0F, 0x0B, 0x0F, 0x07,
        0x0E, 0x0F, 0x0D, 0x0F, 0x0B, 0x0F, 0x07, 0x0F];
    const routing = parseRoutingData(resetBytes);
    updateMatrixFromPatchData(routing);
    patchData[currentPatch] = routing;
    logInfo('Matrix reset to default routing (all except same input)');
});

// Build routing bytes from patch routing data (inverse of parseRoutingData)
function buildRoutingBytes(patchNumber) {
    if (!detectedDeviceInfo) return null;

    let numInputs, numOutputs;
    if (detectedDeviceInfo.deviceType === 'MT4') {
        numInputs = 2;
        numOutputs = 4;
    } else {
        numInputs = 8;
        numOutputs = 8;
    }

    const routing = patchData[patchNumber] || {};
    const routingBytes = [];

    for (let o = 1; o <= numOutputs; o++) {
        let bitmap = 0;
        for (let i = 0; i < numInputs; i++) {
            const inputNum = i + 1;
            if (routing[inputNum] && routing[inputNum][o]) {
                bitmap |= (1 << i);
            }
        }
        // Split into two 4-bit nibbles across two MIDI bytes (same format as received)
        const highNibble = (bitmap >> 4) & 0x0F;  // bits 4-7 (inputs 5-8)
        const lowNibble = bitmap & 0x0F;  // bits 0-3 (inputs 1-4)
        routingBytes.push(highNibble, lowNibble);
    }

    return routingBytes;
}

// Send current patch routing to the unit being edited
// SysEx: F0 00 20 31 64 11 00 [box] [patch-1] 00 [routingBytes...] F7
async function sendPatchToDevice(patchNumber) {
    if (!selectedOutputPort || !selectedInputPort) {
        logInfo('Cannot send patch - no MIDI ports selected');
        return;
    }

    const routingBytes = buildRoutingBytes(patchNumber);
    if (!routingBytes) {
        logInfo('Cannot send patch - no device info');
        return;
    }

    const msg = [0xF0, 0x00, 0x20, 0x31, 0x64, 0x11, 0x00, unitBoxByte(),
        patchNumber - 1, 0x00].concat(routingBytes).concat([0xF7]);

    // Make sure both ports are open before sending
    await ensurePortOpen(selectedOutputPort, 'Output');
    await ensurePortOpen(selectedInputPort, 'Input');

    logInfo(`Sending patch ${patchNumber} to box ${detectedDeviceInfo.box}`);
    logDebug('sent', msg);
    selectedOutputPort.send(msg);
}

// Send button handler
const sendBtn = document.getElementById('sendBtn');
sendBtn.addEventListener('click', () => {
    sendPatchToDevice(currentPatch);
});

// LED brightness (Global tab)
// SysEx: F0 00 20 31 64 13 00 [box] 00 [led] 00 [brightness-hi] [brightness-lo] F7
const LED_SELECT_BYTE = { io: 0x07, rs: 0x08 };

// Brightness level (0-8) as the two-byte value expected by the device
const LED_BRIGHTNESS_BYTES = [
    [0x00, 0x00], // Off
    [0x00, 0x01], // 1
    [0x00, 0x02], // 2
    [0x00, 0x04], // 3
    [0x00, 0x08], // 4
    [0x01, 0x00], // 5
    [0x02, 0x00], // 6
    [0x04, 0x00], // 7
    [0x08, 0x00]  // 8
];

async function sendLedBrightness(ledType, level) {
    if (!selectedOutputPort) {
        logInfo('Cannot send LED brightness - no MIDI output selected');
        return;
    }

    const [brightnessHi, brightnessLo] = LED_BRIGHTNESS_BYTES[level];
    const msg = [0xF0, 0x00, 0x20, 0x31, 0x64, 0x13, 0x00, unitBoxByte(), 0x00,
        LED_SELECT_BYTE[ledType], 0x00, brightnessHi, brightnessLo, 0xF7];

    // Make sure the output port is open before sending
    await ensurePortOpen(selectedOutputPort, 'Output');

    logInfo(`Setting ${ledType === 'io' ? 'I/O' : 'RS'} LED brightness to ${level === 0 ? 'Off' : level}`);
    logDebug('sent', msg);
    selectedOutputPort.send(msg);
}

function bindBrightnessSlider(sliderId, valueId, ledType) {
    const slider = document.getElementById(sliderId);
    const valueLabel = document.getElementById(valueId);

    slider.addEventListener('input', () => {
        valueLabel.textContent = slider.value === '0' ? 'Off' : slider.value;
    });

    slider.addEventListener('change', () => {
        sendLedBrightness(ledType, parseInt(slider.value, 10));
    });
}

bindBrightnessSlider('ioLedBrightness', 'ioLedBrightnessValue', 'io');
bindBrightnessSlider('rsLedBrightness', 'rsLedBrightnessValue', 'rs');

// Global Setup block, holding the LED brightness at 00 07 (I/O) and 00 08 (RS)
const GLOBAL_SETUP_BLOCK = [0x00, 0x00];
const GLOBAL_SETUP_COUNT_MINUS_ONE = 0x1F; // 32 addresses, as emagic's software reads it

// Brightness level (0-8) from the two bytes read from the device
// Each level is a single bit (see LED_BRIGHTNESS_BYTES). If more than one bit is set, the highest wins
function parseLedBrightness(hi, lo) {
    const value = ((hi & 0x0F) << 4) | (lo & 0x0F);
    let level = 0;
    for (let bit = 0; bit < 8; bit++) {
        if (value & (1 << bit)) level = bit + 1;
    }
    return level;
}

// Show a brightness level on its slider (setting the value doesn't fire events, so nothing is sent back)
function setBrightnessSlider(sliderId, valueId, level) {
    document.getElementById(sliderId).value = level;
    document.getElementById(valueId).textContent = level === 0 ? 'Off' : level;
}

// LED brightness is a Unitor8/AMT8 setting. The MT4 has none: it ignores reads of the Global Setup
// block and writes to it have no visible effect, and emagic's MT4 Global Setup page only has
// the program change setting (block 04 40)
function supportsLedBrightness() {
    return detectedDeviceInfo && detectedDeviceInfo.deviceType !== 'MT4';
}

// Request the Global Setup block of the unit being edited and show the LED brightness on the sliders
// SysEx: F0 00 20 31 64 14 00 [box] 00 00 1F F7
// Skipped in Patch Mode, where the unit doesn't answer: the sliders keep the last values read
async function requestGlobalConfig() {
    if (!supportsLedBrightness()) return;

    if (!selectedOutputPort || !selectedInputPort) {
        logInfo('Cannot request global config - no MIDI ports selected');
        return;
    }

    if (operatingMode === 'patch') {
        logInfo('Global config not requested - the unit does not answer in Patch Mode');
        return;
    }

    const unit = detectedDeviceInfo;
    const block = GLOBAL_SETUP_BLOCK;
    const msg = [0xF0, 0x00, 0x20, 0x31, 0x64, 0x14, 0x00, unitBoxByte(), block[0], block[1],
        GLOBAL_SETUP_COUNT_MINUS_ONE, 0xF7];

    // Make sure both ports are open before we send/expect a response
    await ensurePortOpen(selectedOutputPort, 'Output');
    await ensurePortOpen(selectedInputPort, 'Input');

    logInfo(`Requesting global config from box ${unit.box}`);
    logDebug('sent', msg);

    const ledOffset = ledType => 11 + (LED_SELECT_BYTE[ledType] - block[1]) * 2;

    const globalHandler = (event) => {
        const data = Array.from(event.data);
        if (!isConfigBlockResponse(data, block, ledOffset('rs') + 3, GLOBAL_SETUP_COUNT_MINUS_ONE, unit.box)) return;

        removeMessageListener(globalHandler);

        // Another unit was selected while waiting
        if (unit !== detectedDeviceInfo) return;

        const ioLevel = parseLedBrightness(data[ledOffset('io')], data[ledOffset('io') + 1]);
        const rsLevel = parseLedBrightness(data[ledOffset('rs')], data[ledOffset('rs') + 1]);
        logInfo(`Received LED brightness: I/O ${ioLevel}, RS ${rsLevel}`);

        setBrightnessSlider('ioLedBrightness', 'ioLedBrightnessValue', ioLevel);
        setBrightnessSlider('rsLedBrightness', 'rsLedBrightnessValue', rsLevel);
    };

    addMessageListener(globalHandler);
    selectedOutputPort.send(msg);

    // Set timeout to remove handler if no response
    setTimeout(() => {
        removeMessageListener(globalHandler);
    }, RESPONSE_TIMEOUT_MS);
}

// Active message filters (Computer and Patch tabs, Unitor8/AMT8 only)
const MESSAGE_FILTER_TYPES = [
    { id: 'mtc', label: 'MTC' },
    { id: 'sysex', label: 'SysEx' },
    { id: 'activeSensing', label: 'Active Sensing' },
    { id: 'tuneRequest', label: 'Tune Request' },
    { id: 'realtime', label: 'Realtime' },
    { id: 'systemReset', label: 'System Reset' },
    { id: 'songSelect', label: 'Song Select' }
];
const NUM_FILTER_PORTS = 8;

// Filter state: messageFilters[mode][direction][filterType][port] = enabled
// mode is 'computer' (Computer tab) or 'patch' (Patch tab)
let messageFilters = {};

// "Send to Device" button of each mode's filters. It is only enabled once the switches hold known
// values (read from the unit, or set with Reset). Otherwise a failed read would leave every switch
// off, and sending would replace the unit's filters with "nothing filtered"
let filterSendButtons = {};

function setFilterSendEnabled(mode, enabled) {
    if (filterSendButtons[mode]) {
        filterSendButtons[mode].disabled = !enabled;
    }
}

// Generate the active message filters grid into the given container
// An optional leading element is placed above the filters, spanning both filter
// columns, so it lines up with the filter heading and switches
function generateMessageFilters(container, mode, leadingElement = null) {
    container.innerHTML = '';

    messageFilters[mode] = { input: {}, output: {} };

    const grid = document.createElement('div');
    grid.className = 'filters-grid';

    if (leadingElement) {
        grid.appendChild(document.createElement('div'));
        leadingElement.classList.add('filters-span');
        grid.appendChild(leadingElement);
    }

    // Title spanning both filter columns
    grid.appendChild(document.createElement('div'));
    const title = document.createElement('div');
    title.className = 'section-title filters-title';
    title.textContent = 'Active Message Filters';
    grid.appendChild(title);

    // Column headers
    grid.appendChild(document.createElement('div'));
    ['Input Filters', 'Output Filters'].forEach(text => {
        const header = document.createElement('div');
        header.className = 'filters-column-header';
        header.textContent = text;
        grid.appendChild(header);
    });

    // Port number labels
    grid.appendChild(document.createElement('div'));
    for (let column = 0; column < 2; column++) {
        const portLabels = document.createElement('div');
        portLabels.className = 'filter-switches';
        for (let p = 1; p <= NUM_FILTER_PORTS; p++) {
            const label = document.createElement('div');
            label.className = 'output-label';
            label.textContent = p;
            portLabels.appendChild(label);
        }
        grid.appendChild(portLabels);
    }

    // One row per filter type, with a switch for each input and output
    MESSAGE_FILTER_TYPES.forEach(filterType => {
        const label = document.createElement('div');
        label.className = 'filter-label';
        label.textContent = filterType.label;
        grid.appendChild(label);

        ['input', 'output'].forEach(direction => {
            messageFilters[mode][direction][filterType.id] = {};

            const switches = document.createElement('div');
            switches.className = 'filter-switches';

            for (let p = 1; p <= NUM_FILTER_PORTS; p++) {
                messageFilters[mode][direction][filterType.id][p] = false;

                const checkbox = document.createElement('input');
                checkbox.type = 'checkbox';
                checkbox.className = 'filter-checkbox';
                checkbox.dataset.direction = direction;
                checkbox.dataset.filter = filterType.id;
                checkbox.dataset.port = p;
                checkbox.title = `${filterType.label} - ${direction === 'input' ? 'In' : 'Out'} ${p}`;

                checkbox.addEventListener('change', () => {
                    saveMessageFilter(mode, direction, filterType.id, p, checkbox.checked);
                });

                switches.appendChild(checkbox);
            }

            grid.appendChild(switches);
        });
    });

    // Action buttons below the filters
    grid.appendChild(document.createElement('div'));
    const actions = document.createElement('div');
    actions.className = 'matrix-actions filters-actions filters-span';

    const resetButton = document.createElement('button');
    resetButton.innerHTML = '<span>Reset</span>';
    resetButton.addEventListener('click', () => resetMessageFilters(mode));
    actions.appendChild(resetButton);

    const sendButton = document.createElement('button');
    sendButton.className = 'button-success';
    sendButton.innerHTML = '<span>Send to Device</span>';
    sendButton.addEventListener('click', () => sendMessageFilters(mode));
    actions.appendChild(sendButton);

    // Disabled until the filters are read from the unit (or reset)
    sendButton.disabled = true;
    filterSendButtons[mode] = sendButton;

    grid.appendChild(actions);

    container.appendChild(grid);
}

// Save a message filter switch state (sent to the device with "Send to Device")
function saveMessageFilter(mode, direction, filterType, port, enabled) {
    messageFilters[mode][direction][filterType][port] = enabled;

    logInfo(`Message filter (${mode}) ${filterType}: ${direction === 'input' ? 'Input' : 'Output'} ${port} = ${enabled}`);
}

// Set a message filter state and its switch
function setMessageFilter(mode, direction, filterType, port, enabled) {
    messageFilters[mode][direction][filterType][port] = enabled;
    document.getElementById(mode + 'FiltersContainer')
        .querySelector(`.filter-checkbox[data-direction="${direction}"][data-filter="${filterType}"][data-port="${port}"]`)
        .checked = enabled;
}

// Default filters: only Active Sensing and System Reset active on every port
const DEFAULT_MESSAGE_FILTERS = ['activeSensing', 'systemReset'];

// Reset button handler: restore the default filters (not sent until "Send to Device")
function resetMessageFilters(mode) {
    ['input', 'output'].forEach(direction => {
        for (let p = 1; p <= NUM_FILTER_PORTS; p++) {
            MESSAGE_FILTER_TYPES.forEach(filterType => {
                setMessageFilter(mode, direction, filterType.id, p, DEFAULT_MESSAGE_FILTERS.includes(filterType.id));
            });
        }
    });

    // The switches now hold known values, so they can be sent
    setFilterSendEnabled(mode, true);

    logInfo(`Message filters (${mode}) reset to default (Active Sensing and System Reset)`);
}

// Send to Device button handler: send the filters of every input and output port
async function sendMessageFilters(mode) {
    for (const direction of ['input', 'output']) {
        for (let p = 1; p <= NUM_FILTER_PORTS; p++) {
            await sendMessageFilter(mode, direction, p);
        }
    }

    // Re-send Set Computer Mode to make the new computer filters take effect. Patch filters take effect
    // the next time the unit enters Patch Mode (filters can only be edited in Computer Mode)
    if (mode === 'computer') {
        await sendSetComputerMode();
    }
}

// Operating mode (Global tab)
// There is no known message to read the current mode, so this is the last mode set from here.
// It starts as Computer Mode, as the scan sends Set Computer Mode
let operatingMode = 'computer';

const modeButtons = document.querySelectorAll('.mode-button');

const patchModeNote = document.getElementById('patchModeNote');

// Highlight the button of the current mode, and enable the tabs available in it
function updateOperatingModeButtons() {
    modeButtons.forEach(button => {
        const active = button.dataset.mode === operatingMode;
        button.classList.toggle('active', active);
        button.setAttribute('aria-pressed', active);
    });

    updateTabAvailability();
}

// In Patch Mode the unit doesn't answer requests, so the tabs that read from it are disabled
// (writes would still work, but over stale data). Only the Global tab stays available.
// The MT4 has no message filters, so its Computer tab is always disabled.
// Unitor8 firmware older than 1.0.6 can't edit the Computer and Patch setup, so those tabs are disabled
function updateTabAvailability() {
    const patchMode = operatingMode === 'patch';
    const supportsFilters = detectedDeviceInfo && detectedDeviceInfo.deviceType !== 'MT4';
    const modeSetups = supportsModeSetups();

    const computerTab = document.querySelector('.tab[data-tab="computer"]');
    const patchTab = document.querySelector('.tab[data-tab="patch"]');

    document.querySelector('.tab[data-tab="patches"]').disabled = patchMode;
    computerTab.disabled = patchMode || !supportsFilters || !modeSetups;
    patchTab.disabled = patchMode || !modeSetups;

    // Explain on hover why the setup tabs are disabled on an old Unitor8
    computerTab.title = modeSetups ? '' : OLD_UNITOR8_MESSAGE;
    patchTab.title = modeSetups ? '' : OLD_UNITOR8_MESSAGE;

    patchModeNote.classList.toggle('visible', patchMode);
}

// Switch all chained units to Computer Mode
// SysEx: F0 00 20 31 64 0F 00 7F F7 (7F = all units)
// In Patch Mode the unit stops sending anything to the computer, and Set Computer Mode alone doesn't
// re-enable it: the unit stays silent until it receives a version request (tested on the AMT8).
// So a version request to each unit of the chain follows, like the macOS driver, which sends one to
// each unit when it starts. The replies are ignored
// SysEx: F0 00 20 31 64 0B 00 [box] F7
async function sendSetComputerMode() {
    if (!selectedOutputPort) {
        logInfo('Cannot send Set Computer Mode - no MIDI output selected');
        return;
    }

    await ensurePortOpen(selectedOutputPort, 'Output');

    logInfo('Sending Set Computer Mode');
    logDebug('sent', SET_COMPUTER_MODE_MSG);
    selectedOutputPort.send(SET_COMPUTER_MODE_MSG);

    const boxes = chainUnits.length > 0 ? chainUnits.map(unit => unit.box) : [0];
    boxes.forEach(box => {
        const msg = versionRequestMsg(box);
        logInfo(`Sending version request to box ${box} to re-enable its replies`);
        logDebug('sent', msg);
        selectedOutputPort.send(msg);
    });

    operatingMode = 'computer';
    updateOperatingModeButtons();
}

// Switch all chained units to Patch Mode, using the stored active patch (left unchanged)
// This is the message the macOS driver uses: a Patch Select to all units with the
// 0x40 (EPROM) bit set and patch number 0
// SysEx: F0 00 20 31 64 10 00 7F 40 F7
async function sendSetPatchMode() {
    if (!selectedOutputPort) {
        logInfo('Cannot send Set Patch Mode - no MIDI output selected');
        return;
    }

    const msg = [0xF0, 0x00, 0x20, 0x31, 0x64, 0x10, 0x00, 0x7F, 0x40, 0xF7];

    await ensurePortOpen(selectedOutputPort, 'Output');

    logInfo('Sending Set Patch Mode');
    logDebug('sent', msg);
    selectedOutputPort.send(msg);

    operatingMode = 'patch';
    updateOperatingModeButtons();
}

// Clicking a mode always sends it, even if it is already highlighted, in case the
// unit was switched from somewhere else
modeButtons.forEach(button => {
    button.addEventListener('click', () => {
        if (button.dataset.mode === 'patch') {
            sendSetPatchMode();
        } else {
            sendSetComputerMode();
        }
    });
});

// Message filter base address per mode
// Inputs 1-8 are at base + 0x00-0x07, outputs 1-8 at base + 0x08-0x0F
const MESSAGE_FILTER_ADDRESSES = {
    computer: [0x01, 0x00],
    patch: [0x02, 0x00]
};

// Check if a message is a config block response from the given box for the given block address
// Expected pattern: F0 00 20 31 64 79 00 [box] [block-hi] [block-lo] [count-1] [2 bytes per address from block...] F7
// count-1 is 3F (64 addresses) for the computer and patch mode blocks
function isConfigBlockResponse(data, block, minLength, countMinusOne, box) {
    const header = [0xF0, 0x00, 0x20, 0x31, 0x64, 0x79, 0x00, null, block[0], block[1], countMinusOne];

    if (data.length < minLength) return false;
    for (let i = 0; i < header.length; i++) {
        if (header[i] !== null && data[i] !== header[i]) return false;
    }
    return isFromBox(data[7], box) && data[data.length - 1] === 0xF7;
}

// Address offset of a port's filter setting from the mode's base address
function messageFilterOffset(direction, port) {
    return (direction === 'output' ? NUM_FILTER_PORTS : 0) + port - 1;
}

// Send the filters of one port to the device
// SysEx: F0 00 20 31 64 13 00 [box] [addr-hi] [addr-lo] 00 [bitmap-hi] [bitmap-lo] F7
// The bitmap has one bit per filter type, in MESSAGE_FILTER_TYPES order (bit 0 = MTC ... bit 6 = Song Select),
// split into two 4-bit nibbles like the routing data
async function sendMessageFilter(mode, direction, port) {
    if (!selectedOutputPort) {
        logInfo('Cannot send message filter - no MIDI output selected');
        return;
    }

    const base = MESSAGE_FILTER_ADDRESSES[mode];

    let bitmap = 0;
    MESSAGE_FILTER_TYPES.forEach((filterType, bit) => {
        if (messageFilters[mode][direction][filterType.id][port]) {
            bitmap |= (1 << bit);
        }
    });

    const msg = [0xF0, 0x00, 0x20, 0x31, 0x64, 0x13, 0x00, unitBoxByte(),
        base[0], base[1] + messageFilterOffset(direction, port), 0x00,
        (bitmap >> 4) & 0x0F, bitmap & 0x0F, 0xF7];

    // Make sure the output port is open before sending
    await ensurePortOpen(selectedOutputPort, 'Output');

    logInfo(`Sending message filters (${mode}) for ${direction === 'input' ? 'Input' : 'Output'} ${port}: bitmap 0x${bitmap.toString(16).padStart(2, '0')}`);
    logDebug('sent', msg);
    selectedOutputPort.send(msg);
}

// Update the message filter state and switches of a mode from a config block response
// data: the full response, block: start address of the response data
function updateMessageFiltersFromResponse(mode, data, block) {
    const base = MESSAGE_FILTER_ADDRESSES[mode];

    ['input', 'output'].forEach(direction => {
        for (let p = 1; p <= NUM_FILTER_PORTS; p++) {
            const index = 11 + (base[1] + messageFilterOffset(direction, p) - block[1]) * 2;
            const bitmap = (data[index] << 4) | data[index + 1];

            MESSAGE_FILTER_TYPES.forEach((filterType, bit) => {
                setMessageFilter(mode, direction, filterType.id, p, (bitmap & (1 << bit)) !== 0);
            });
        }
    });

    setFilterSendEnabled(mode, true);

    logInfo(`Updated message filters (${mode}) from device`);
}

// Request the computer mode config (message filters) from the Unitor8/AMT8 being edited
// SysEx: F0 00 20 31 64 14 00 [box] 01 00 3F F7
async function requestComputerModeConfig() {
    if (!selectedOutputPort || !selectedInputPort) {
        logInfo('Cannot request computer mode config - no MIDI ports selected');
        return;
    }

    if (!messageFilters.computer) return;

    const unit = detectedDeviceInfo;
    const block = MESSAGE_FILTER_ADDRESSES.computer;
    const msg = [0xF0, 0x00, 0x20, 0x31, 0x64, 0x14, 0x00, unitBoxByte(), block[0], block[1], 0x3F, 0xF7];

    // Make sure both ports are open before we send/expect a response
    await ensurePortOpen(selectedOutputPort, 'Output');
    await ensurePortOpen(selectedInputPort, 'Input');

    logInfo(`Requesting computer mode config from box ${unit.box}`);
    logDebug('sent', msg);

    // Until the reply arrives the switches may not match the unit
    setFilterSendEnabled('computer', false);

    // Set up listener for computer mode config response
    const computerModeHandler = (event) => {
        const data = Array.from(event.data);
        // Filters cover 16 addresses of 2 bytes each after the 11 byte header
        if (isConfigBlockResponse(data, block, 11 + NUM_FILTER_PORTS * 2 * 2 + 1, 0x3F, unit.box)) {
            // Remove this handler after receiving response
            removeMessageListener(computerModeHandler);

            // Another unit was selected while waiting: its own request updates the filters
            if (unit !== detectedDeviceInfo) return;

            updateMessageFiltersFromResponse('computer', data, block);
        }
    };

    // Add handler to listener chain
    addMessageListener(computerModeHandler);

    // Send request
    selectedOutputPort.send(msg);

    // Set timeout to remove handler if no response
    setTimeout(() => {
        removeMessageListener(computerModeHandler);
    }, RESPONSE_TIMEOUT_MS);
}

// Patch change (Patch tab)
// Selects the active patch from a program change on the given input port and MIDI channel
let patchChange = { enabled: false, inputPort: 1, midiChannel: 1 };

const patchChangeEnabled = document.getElementById('patchChangeEnabled');
const patchChangeInputPort = document.getElementById('patchChangeInputPort');
const patchChangeChannel = document.getElementById('patchChangeChannel');
const patchChangeSettings = document.getElementById('patchChangeSettings');
const activePatchControl = document.getElementById('activePatchControl');
const activePatchSelect = document.getElementById('activePatch');

// Whether the patch mode config (active patch and program change) has been read from the unit.
// Until then the controls show defaults, not the unit's values. Each change writes the whole
// program change setting, so changing one control would also write the defaults of the others
let patchModeConfigLoaded = false;

// The controls are only enabled once the patch mode config has been read.
// Input port and channel only apply while program change switching is enabled
function updatePatchChangeEnabledState() {
    activePatchSelect.disabled = !patchModeConfigLoaded;
    patchChangeEnabled.disabled = !patchModeConfigLoaded;
    patchChangeInputPort.disabled = !patchModeConfigLoaded || !patchChange.enabled;
    patchChangeChannel.disabled = !patchModeConfigLoaded || !patchChange.enabled;
    patchChangeSettings.classList.toggle('disabled', !patchModeConfigLoaded || !patchChange.enabled);
}

// Show the patch change state in the controls
// (setting them programmatically doesn't fire change events, so nothing is sent back)
function updatePatchChangeControls() {
    patchChangeEnabled.checked = patchChange.enabled;
    patchChangeInputPort.value = patchChange.inputPort;
    patchChangeChannel.value = patchChange.midiChannel;
    updatePatchChangeEnabledState();
}

// Fill the patch change dropdowns based on device type
function generatePatchChangeOptions() {
    const numInputs = detectedDeviceInfo.deviceType === 'MT4' ? 2 : 8;

    // Only show the active patch when its address in the patch mode block is known
    activePatchControl.style.display = PATCH_CHANGE_ADDRESSES[detectedDeviceInfo.deviceType].activePatch ? '' : 'none';
    activePatchSelect.innerHTML = '';
    for (let p = 1; p <= 32; p++) {
        const option = document.createElement('option');
        option.value = p;
        option.textContent = `Patch ${p}`;
        activePatchSelect.appendChild(option);
    }

    patchChangeInputPort.innerHTML = '';
    for (let p = 1; p <= numInputs; p++) {
        const option = document.createElement('option');
        option.value = p;
        option.textContent = `In ${p}`;
        patchChangeInputPort.appendChild(option);
    }

    patchChangeChannel.innerHTML = '';
    for (let c = 1; c <= 16; c++) {
        const option = document.createElement('option');
        option.value = c;
        option.textContent = c;
        patchChangeChannel.appendChild(option);
    }

    patchChange = { enabled: false, inputPort: 1, midiChannel: 1 };
    patchModeConfigLoaded = false;
    updatePatchChangeControls();
}

// Patch change config addresses per device
// block: start address of the config block read with the request (SysEx 0x14)
// param: address of the patch change setting, written with SysEx 0x13
// inputMask: flag bits holding the input port (1 bit for the 2 MT4 inputs, 3 bits for 8 inputs)
// activePatch: address of the active patch number
// (on the MT4 04 40, just before the patch change setting like on the Unitor8/AMT8,
// with the same (patch-1) << 3 encoding; a program change in patch mode updates it too)
// The response holds 2 bytes per address starting at the block address
const PATCH_CHANGE_ADDRESSES = {
    MT4: { block: [0x04, 0x40], param: [0x04, 0x41], inputMask: 0x01, activePatch: [0x04, 0x40] },
    Unitor8: { block: [0x02, 0x00], param: [0x02, 0x11], inputMask: 0x07, activePatch: [0x02, 0x10] },
    AMT8: { block: [0x02, 0x00], param: [0x02, 0x11], inputMask: 0x07, activePatch: [0x02, 0x10] }
};

// Read the active patch (1-32) from a patch mode config response
// The value is [hi nibble] [lo nibble], with the 0-indexed patch number in bits 3-7
function parseActivePatch(data) {
    const { block, activePatch } = PATCH_CHANGE_ADDRESSES[detectedDeviceInfo.deviceType];
    if (!activePatch) return null;

    const offset = 11 + (activePatch[1] - block[1]) * 2;
    if (data.length < offset + 3) return null;

    const value = (data[offset] << 4) | data[offset + 1];
    return (value >> 3) + 1;
}

// Store the active patch, used when the unit enters patch mode (it stays in computer mode)
// SysEx: F0 00 20 31 64 13 00 [box] [addr-hi] [addr-lo] 00 [value-hi] [value-lo] F7
// (value = (patch-1) << 3, split into two 4-bit nibbles)
// Patch Select (0x10) is not used: addressed to box 00 it has no effect in computer mode,
// and addressed to all boxes (7F) it also switches the unit to patch mode
async function sendActivePatch(patchNumber) {
    if (!selectedOutputPort) {
        logInfo('Cannot store active patch - no MIDI output selected');
        return;
    }

    const { activePatch } = PATCH_CHANGE_ADDRESSES[detectedDeviceInfo.deviceType];
    if (!activePatch) return;

    // Make sure the output port is open before sending
    await ensurePortOpen(selectedOutputPort, 'Output');

    const value = (patchNumber - 1) << 3;
    const storeMsg = [0xF0, 0x00, 0x20, 0x31, 0x64, 0x13, 0x00, unitBoxByte(),
        activePatch[0], activePatch[1], 0x00, (value >> 4) & 0x0F, value & 0x0F, 0xF7];

    logInfo(`Storing patch ${patchNumber} as active patch`);
    logDebug('sent', storeMsg);
    selectedOutputPort.send(storeMsg);
}

// Parse the patch change config response
// Expected pattern: F0 00 20 31 64 79 00 [box] [block-hi] [block-lo] 3F [2 bytes per address from block...] F7
// The patch change setting is [flags] [channel-1]
// flags: bit 3 (0x08) = enabled, bit 0 (MT4) or bits 0-2 (Unitor8/AMT8) = input port - 1
function parsePatchChangeResponse(data, unit) {
    const { block, param, inputMask } = PATCH_CHANGE_ADDRESSES[unit.deviceType];
    const offset = 11 + (param[1] - block[1]) * 2;

    if (!isConfigBlockResponse(data, block, offset + 3, 0x3F, unit.box)) return null;

    const flags = data[offset];
    const channel = data[offset + 1];

    return {
        enabled: (flags & 0x08) !== 0,
        inputPort: (flags & inputMask) + 1,
        midiChannel: (channel & 0x0F) + 1
    };
}

// Request the patch mode config (patch change and, on the Unitor8/AMT8, message filters) from the unit being edited
// SysEx: F0 00 20 31 64 14 00 [box] [block-hi] [block-lo] 3F F7
// (04 40 for the MT4, 02 00 for the Unitor8/AMT8)
async function requestPatchModeConfig() {
    if (!selectedOutputPort || !selectedInputPort) {
        logInfo('Cannot request patch change config - no MIDI ports selected');
        return;
    }

    const unit = detectedDeviceInfo;
    const { block } = PATCH_CHANGE_ADDRESSES[unit.deviceType];
    const msg = [0xF0, 0x00, 0x20, 0x31, 0x64, 0x14, 0x00, unitBoxByte(), block[0], block[1], 0x3F, 0xF7];

    // Make sure both ports are open before we send/expect a response
    await ensurePortOpen(selectedOutputPort, 'Output');
    await ensurePortOpen(selectedInputPort, 'Input');

    logInfo(`Requesting patch mode config from box ${unit.box}`);
    logDebug('sent', msg);

    // Until the reply arrives the controls may not match the unit
    patchModeConfigLoaded = false;
    updatePatchChangeEnabledState();
    setFilterSendEnabled('patch', false);

    // Set up listener for patch change config response
    const patchModeHandler = (event) => {
        const data = Array.from(event.data);
        const response = parsePatchChangeResponse(data, unit);
        if (response) {
            // Remove this handler after receiving response
            removeMessageListener(patchModeHandler);

            // Another unit was selected while waiting: its own request updates the controls
            if (unit !== detectedDeviceInfo) return;

            logInfo(`Received patch change config: ${response.enabled ? 'enabled' : 'disabled'}, input ${response.inputPort}, channel ${response.midiChannel}`);

            patchChange = response;
            patchModeConfigLoaded = true;
            updatePatchChangeControls();

            // The same block holds the active patch
            const activePatch = parseActivePatch(data);
            if (activePatch) {
                logInfo(`Received active patch: ${activePatch}`);
                activePatchSelect.value = activePatch;
            }

            // The same block holds the patch mode message filters on the Unitor8/AMT8
            if (messageFilters.patch) {
                updateMessageFiltersFromResponse('patch', data, block);
            }
        }
    };

    // Add handler to listener chain
    addMessageListener(patchModeHandler);

    // Send request
    selectedOutputPort.send(msg);

    // Set timeout to remove handler if no response
    setTimeout(() => {
        removeMessageListener(patchModeHandler);
    }, RESPONSE_TIMEOUT_MS);
}

// Send the patch change config to the device
// SysEx: F0 00 20 31 64 13 00 [box] [param-hi] [param-lo] 00 [flags] [channel-1] F7
// (04 41 for the MT4, 02 11 for the Unitor8/AMT8)
// flags: bit 3 (0x08) = enabled, bit 0 (MT4) or bits 0-2 (Unitor8/AMT8) = input port - 1
async function sendPatchChange() {
    if (!selectedOutputPort) {
        logInfo('Cannot send patch change - no MIDI output selected');
        return;
    }

    const { param, inputMask } = PATCH_CHANGE_ADDRESSES[detectedDeviceInfo.deviceType];
    const flags = (patchChange.enabled ? 0x08 : 0x00) | ((patchChange.inputPort - 1) & inputMask);
    const msg = [0xF0, 0x00, 0x20, 0x31, 0x64, 0x13, 0x00, unitBoxByte(), param[0], param[1], 0x00,
        flags, patchChange.midiChannel - 1, 0xF7];

    // Make sure the output port is open before sending
    await ensurePortOpen(selectedOutputPort, 'Output');

    logInfo(`Sending patch change: ${patchChange.enabled ? 'enabled' : 'disabled'}, input ${patchChange.inputPort}, channel ${patchChange.midiChannel}`);
    logDebug('sent', msg);
    selectedOutputPort.send(msg);
}

activePatchSelect.addEventListener('change', () => {
    sendActivePatch(parseInt(activePatchSelect.value, 10));
});

patchChangeEnabled.addEventListener('change', () => {
    patchChange.enabled = patchChangeEnabled.checked;
    updatePatchChangeEnabledState();
    logInfo(`Patch change ${patchChange.enabled ? 'enabled' : 'disabled'}`);
    sendPatchChange();
});

patchChangeInputPort.addEventListener('change', () => {
    patchChange.inputPort = parseInt(patchChangeInputPort.value, 10);
    logInfo(`Patch change input port = ${patchChange.inputPort}`);
    sendPatchChange();
});

patchChangeChannel.addEventListener('change', () => {
    patchChange.midiChannel = parseInt(patchChangeChannel.value, 10);
    logInfo(`Patch change MIDI channel = ${patchChange.midiChannel}`);
    sendPatchChange();
});

// Set up the Computer and Patch tabs based on device type
// The MT4 doesn't support message filtering, so it has no Computer tab and
// only the patch change section on the Patch tab
function setupComputerAndPatchTabs() {
    const supportsFilters = detectedDeviceInfo.deviceType !== 'MT4';
    const computerFiltersContainer = document.getElementById('computerFiltersContainer');
    const patchFiltersContainer = document.getElementById('patchFiltersContainer');
    const patchChangeSection = document.getElementById('patchChangeSection');

    // Put the patch change section back in its standalone position before rebuilding
    patchChangeSection.classList.remove('filters-span');
    patchFiltersContainer.before(patchChangeSection);

    updateTabAvailability();
    generatePatchChangeOptions();
    filterSendButtons = {};

    if (supportsFilters) {
        generateMessageFilters(computerFiltersContainer, 'computer');
        generateMessageFilters(patchFiltersContainer, 'patch', patchChangeSection);
    } else {
        computerFiltersContainer.innerHTML = '';
        patchFiltersContainer.innerHTML = '';
        messageFilters = {};
    }
}

// Tab switching
document.querySelectorAll('.tab').forEach(tab => {
    tab.addEventListener('click', () => {
        const targetTab = tab.dataset.tab;

        document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
        document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));

        tab.classList.add('active');
        document.getElementById(targetTab + 'Tab').classList.add('active');

        if (targetTab === 'patch') {
            requestPatchModeConfig();
        } else if (targetTab === 'computer') {
            requestComputerModeConfig();
        } else if (targetTab === 'global') {
            requestGlobalConfig();
        }
    });
});

// Initialize on page load
initMIDI();
